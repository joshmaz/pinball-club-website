-- Carry exact event identities through classification. Dates alone cannot identify a receipt.
create or replace view private.paypal_series with (security_invoker=true) as
with base as (
  select e.*,
    case when code='T0002' and ref_kind='RP' and ref is not null and payer_id is not null
           then 'subscription:'||ref
         when code='T0011' and payer_id is not null then 'mobile:'||payer_id
         else 'single:'||event_id end as series,
    status='S' and gross>0 and currency='USD' and code in ('T0002','T0011','T0000','T0013') as eligible
  from private.paypal_events e
  where not (code='T0403' and gross<0 and status='S')
), terms as (
  select b.*, exists(select from private.paypal_decisions h where h.anchor=b.event_id
      and h.coverage_start is not null) fixed_period, md5(jsonb_build_array(account,series,payer_id,code,status,gross,currency)::text) sig
  from base b
), changes as (
  select t.*, case when lag(sig) over w = sig
    and not coalesce(lag(fixed_period) over w,false)
    and initiated-lag(initiated) over w between interval '24 days' and interval '38 days'
    then 0 else 1 end as changed
  from terms t window w as (partition by account,series order by initiated,event_id)
), runs as (
  select c.*,sum(changed) over (partition by account,series order by initiated,event_id) as segment
  from changes c
), grouped as (
  select min(event_id) anchor, sig, code, status, gross, currency, eligible,
    case when series like 'subscription:%' then 'subscription'
         when series like 'mobile:%' then 'mobile' else 'single' end as source,
    coalesce(jsonb_agg(jsonb_build_object('date',initiated,'text',memo) order by initiated,event_id)
      filter (where memo is not null),'[]'::jsonb) notes,
    (array_agg(payer_name order by initiated desc,event_id desc) filter (where payer_name is not null))[1] payer_name,
    (array_agg(email order by initiated desc,event_id desc) filter (where email is not null))[1] email, array_agg(initiated order by initiated) dates,
    array_agg(event_id order by initiated,event_id) event_ids,
    min(initiated) first_at, max(initiated) last_at, count(*) n, segment, max(segment) over (partition by account,series) last_segment
  from runs group by account,series,segment,sig,code,status,gross,currency,eligible
)
select g.anchor,g.sig,g.code,g.status,g.gross,g.currency,g.eligible,g.source,
  g.email,g.dates,g.first_at,g.last_at,g.n,g.segment,g.last_segment,
  (g.source='mobile' and g.segment=g.last_segment and d.kind='family' and g.last_at + interval '38 days' <
    (select covered from private.paypal_jobs)) as missing_renewal,
  d.id decision, d.reason, d.split, d.decided,
  case when not eligible then 'hold'
       when g.source='mobile' and g.n<>d.reviewed_count and d.kind<>'family' then 'review'
       when d.kind='reopen' then 'review'
       when d.kind is not null then d.kind
       when g.source='subscription' and g.segment=1 and g.gross=40 and g.notes='[]'::jsonb then 'dues'
       when code='T0013' then 'gift'
       else 'review' end as classification,
  md5(jsonb_build_array(g.sig,g.dates,g.notes,d.id)::text) revision,
  g.notes,d.coverage_start,d.monthly_rate,d.months_paid,
  case when g.source='mobile' then (
    select prev.monthly_rate from private.paypal_events cur
    join private.paypal_events prior on prior.payer_id=cur.payer_id and prior.account=cur.account
      and prior.code=cur.code and prior.initiated < cur.initiated and prior.status='S'
    join lateral (select * from private.paypal_decisions h where h.anchor=prior.event_id
      order by h.id desc limit 1) prev on prev.monthly_rate is not null
    where cur.event_id=g.anchor order by prior.initiated desc limit 1
  ) end as suggested_rate, g.payer_name, g.event_ids
from grouped g left join lateral (
  select * from private.paypal_decisions h where h.anchor=g.anchor and h.signature=g.sig
  order by id desc limit 1
) d on true;

-- A projection only. Never copy PayPal events into manual receipts or change access.
create view private.dues_coverage with (security_invoker=true) as
with payments as (
  select e.event_id,e.initiated,e.email,e.payer_name,s.classification,s.split,s.coverage_start,
    s.months_paid,s.source,s.anchor,
    min(e.event_id) over (partition by e.account,coalesce('payer:'||e.payer_id,
      'email:'||e.email,'event:'||e.event_id)) as account_key
  from private.paypal_series s
  cross join lateral unnest(s.event_ids) ids(id)
  join private.paypal_events e on e.event_id=ids.id
), addresses as (
  select email,min(account_key) account_key,count(distinct account_key)>1 ambiguous
    from payments where email is not null group by email
), credits as (
  select 'paypal:'||e.account_key payer_key,
    case when e.classification='family' then (share->>'member')::uuid
         when not coalesce(a.ambiguous,false) then p.member_id end member_id,
    case when e.classification='family' then 'family:'||e.account_key||':'||lower(trim(share->>'roster'))
         else 'paypal:'||e.account_key end roster_key,
    case when e.classification='family' then share->>'roster'
         else coalesce(e.payer_name,p.roster_name,'PayPal group #'||e.anchor) end as label,
    e.email, (e.initiated at time zone 'America/New_York')::date received,
    e.coverage_start, e.months_paid, (e.source='subscription' or e.classification='family'
      or coalesce(p.review_enabled,false)) monitored,
    e.classification as kind, e.event_id
  from payments e
  left join addresses a on a.email=e.email
  left join private.dues_payers p on p.email=e.email
  left join lateral jsonb_array_elements(case when e.classification='family' then e.split else '[]'::jsonb end) share on true
  where e.classification in ('dues','special','family')
    and (e.classification<>'family' or share is not null)
  union all
  select coalesce('paypal:'||a.account_key,'member:'||p.member_id,'manual:'||p.email),p.member_id,
    coalesce('paypal:'||a.account_key,'manual:'||p.email),p.roster_name,
    p.email,d.received::date,null,null,p.review_enabled,'manual',null
  from private.dues_receipts d join private.dues_payers p on p.email=d.payer_email
  left join addresses a on a.email=p.email and not a.ambiguous
  where not exists (
    select from private.paypal_events e where e.email=d.payer_email and d.received in (
      date_trunc('second',e.initiated at time zone 'America/Los_Angeles'),
      date_trunc('second',e.initiated at time zone 'America/New_York')))
    and not (p.email like '%@example.test' and exists (
      select from pg_trigger where tgrelid='private.paypal_events'::regclass
        and tgname='mask_new_paypal' and not tgisinternal))
)
select * from credits;
revoke all on private.dues_coverage from public,anon,authenticated,service_role;

create function public.snh_dues_history() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if auth.uid() is null or public.snh_member_has_effective_role('membership_admin') is not true then
    raise exception 'Membership administrator required' using errcode='42501';
  end if;
  return (select jsonb_build_object(
    'success',j.succeeded,'through',j.covered,'cutoff',(j.covered at time zone 'America/New_York')::date,
    'health',private.dues_health(now()),
    'scheduled',exists(select from cron.job where jobname='snh-paypal-sync' and active),
    'masked',exists(select from pg_trigger where tgrelid='private.paypal_events'::regclass
      and tgname='mask_new_paypal' and not tgisinternal),
    'pending',(select count(*) from private.paypal_series where classification in ('review','hold') or missing_renewal),
    'credits',(select coalesce(jsonb_agg((to_jsonb(c)-'email')||jsonb_build_object('email',
      case when c.email not like '%@example.invalid' then c.email end) order by c.received,c.event_id),'[]')
      from private.dues_coverage c)
  ) from private.paypal_jobs j);
end $$;
revoke all on function public.snh_dues_history() from public,anon;
grant execute on function public.snh_dues_history() to authenticated;
