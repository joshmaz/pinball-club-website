-- Existing records receive memos on the next reporting replay.
alter table private.paypal_events add column memo text check (length(memo)<=1000);
alter table private.paypal_decisions
  add column coverage_start date,
  add column monthly_rate numeric(12,2),
  add column months_paid integer,
  add constraint paypal_period_valid check (
    num_nonnulls(coverage_start,monthly_rate,months_paid)=0 or
    (num_nonnulls(coverage_start,monthly_rate,months_paid)=3 and kind='special'
      and extract(day from coverage_start)=1 and monthly_rate>0 and months_paid between 1 and 36)
  );

create or replace function public.snh_paypal_finish(job uuid,payload jsonb,failure text)
returns boolean language plpgsql security definer set search_path='' as $$
declare
  run private.paypal_jobs;
  written integer;
begin
  select * into strict run from private.paypal_jobs where job_id=job and claimed
    and started > now()-interval '10 minutes' for update;
  if $3 in ('report','publish') then
    update private.paypal_jobs set job_id=null, failure=$3, failed_at=now() where singleton;
    return true;
  end if;
  if $3 is not null or jsonb_typeof(payload) is distinct from 'array' then
    raise exception 'Invalid batch';
  end if;
  insert into private.paypal_events as old
    (account,txn,code,status,initiated,updated,gross,currency,fee,fee_currency,ref,ref_kind,payer_id,email,memo)
  select r->>'account',r->>'id',r->>'event',r->>'status',(r->>'initiated')::timestamptz,
    (r->>'updated')::timestamptz,(r#>>'{gross,value}')::numeric,r#>>'{gross,currency_code}',
    (r#>>'{fee,value}')::numeric,r#>>'{fee,currency_code}',r->>'reference',r->>'referenceType',
    r->>'payerId',lower(trim(r->>'email')), nullif(left(r->>'memo',1000),'')
  from jsonb_array_elements(payload) r
  where r#>>'{gross,value}' ~ '^-?[0-9]+([.][0-9]+)?$'
  on conflict(account,txn,code,direction) do update set
    memo=excluded.memo, status=excluded.status,updated=excluded.updated,fee=excluded.fee,fee_currency=excluded.fee_currency,
    email=coalesce(excluded.email,old.email),payer_id=coalesce(excluded.payer_id,old.payer_id),
    ref=coalesce(excluded.ref,old.ref),ref_kind=coalesce(excluded.ref_kind,old.ref_kind)
  where old.initiated=excluded.initiated and old.gross=excluded.gross
    and old.currency=excluded.currency and old.updated<=excluded.updated
    and (old.payer_id is null or excluded.payer_id is null or old.payer_id=excluded.payer_id)
    and (old.ref is null or excluded.ref is null or old.ref=excluded.ref);
  get diagnostics written = row_count;
  if written <> jsonb_array_length(payload) then raise exception 'Conflicting payment identity'; end if;
  update private.paypal_jobs set job_id=null, succeeded=now(), covered=window_end,
    batch_count=written where singleton;
  return true;
end $$;

-- Recognize successful USD recurring agreements only. A changed series,
-- explicit decision or payer memo takes priority over a price match.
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
    max(email) email, array_agg(initiated order by initiated) dates,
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
  ) end as suggested_rate
from grouped g left join lateral (
  select * from private.paypal_decisions h where h.anchor=g.anchor and h.signature=g.sig
  order by id desc limit 1
) d on true;

create or replace function public.snh_paypal_review(p_anchor bigint default null,p_revision text default null,
  p_kind text default null,p_split jsonb default '[]',p_reason text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null or public.snh_member_has_effective_role('membership_admin') is not true then
    raise exception 'Membership administrator required' using errcode='42501';
  end if;
  if p_anchor is not null then
    perform private.decide_paypal(p_anchor,p_revision,p_kind,p_split,p_reason,auth.uid());
  end if;
  return (select coalesce(jsonb_agg((to_jsonb(s)-'sig'-'email') || jsonb_build_object(
    'payer',case when s.email like '%@example.invalid' then 'Masked payer '||left(s.email,8) else s.email end,
    'history',(select coalesce(jsonb_agg(jsonb_build_object('kind',h.kind,'at',h.decided,
      'start',h.coverage_start,'months',h.months_paid,'rate',h.monthly_rate,'reason',h.reason,'actor',h.actor,'split',h.split) order by h.id desc),'[]')
      from private.paypal_decisions h where h.anchor=s.anchor))
    order by s.last_at desc),'[]') from private.paypal_series s);
end $$;
revoke all on function public.snh_paypal_review(bigint,text,text,jsonb,text) from public,anon;
grant execute on function public.snh_paypal_review(bigint,text,text,jsonb,text) to authenticated;


-- Assign consecutive months to one payment, never to every payment from that payer.
create function private.paypal_period(p_anchor bigint,p_revision text,p_start date,p_rate numeric,
  p_reason text,p_actor uuid) returns void language plpgsql security definer set search_path='' as $$
declare
  s private.paypal_series;
  months numeric;
begin
  perform private.decide_paypal(p_anchor,p_revision,'special','[]',
    coalesce(nullif(trim(p_reason),''),'Approved monthly rate and coverage'),p_actor);
  select * into strict s from private.paypal_series where anchor=p_anchor;
  if s.n<>1 or s.code not in ('T0011','T0000') or p_start is null or not isfinite(p_start)
    or extract(day from p_start)<>1 or p_rate is null or not (p_rate between 0.01 and s.gross)
    or round(p_rate,2)<>p_rate then
    raise exception 'Select a single payment, a starting month and a valid rate.';
  end if;
  months := s.gross/p_rate;
  if trunc(months)<>months or months>36 then
    raise exception 'The payment must cover a whole number of months (1 to 36).';
  end if;
  if exists (
    select from private.paypal_events cur
    join private.paypal_events prior on prior.account=cur.account and prior.payer_id=cur.payer_id
      and prior.event_id<>cur.event_id
    join private.paypal_series other on other.anchor=prior.event_id
    where cur.event_id=p_anchor and other.coverage_start is not null
      and other.coverage_start < p_start + make_interval(months=>months::int)
      and p_start < other.coverage_start + make_interval(months=>other.months_paid)
  ) then raise exception 'Another payment already covers part of this period.'; end if;
  update private.paypal_decisions set coverage_start=p_start,monthly_rate=p_rate,months_paid=months::int
    where id=s.decision;
end $$;
revoke all on function private.paypal_period(bigint,text,date,numeric,text,uuid)
  from public,anon,authenticated,service_role;

create function public.snh_paypal_period(p_anchor bigint,p_revision text,p_start date,p_rate numeric,
  p_reason text default null) returns jsonb language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null or public.snh_member_has_effective_role('membership_admin') is not true then
    raise exception 'Membership administrator required' using errcode='42501';
  end if;
  perform private.paypal_period(p_anchor,p_revision,p_start,p_rate,p_reason,auth.uid());
  return public.snh_paypal_review();
end $$;
revoke all on function public.snh_paypal_period(bigint,text,date,numeric,text) from public,anon;
grant execute on function public.snh_paypal_period(bigint,text,date,numeric,text) to authenticated;
