-- Classifications are projections only. No writes to receipts, access or allocations.
create table private.paypal_decisions (
  id bigint generated always as identity primary key,
  anchor bigint not null references private.paypal_events,
  signature text not null,
  reviewed_count integer not null,
  kind text not null check (kind in ('dues','special','family','gift','other','reopen')),
  split jsonb not null default '[]',
  reason text not null check (length(trim(reason)) between 1 and 240),
  actor uuid not null,
  decided timestamptz not null default now()
);
create index paypal_decision_history on private.paypal_decisions(anchor,id desc);
alter table private.paypal_decisions enable row level security;
revoke all on private.paypal_decisions from public,anon,authenticated,service_role;

-- Break a series on changed terms, missed months or unexpected additional receipts.
-- A mobile payment can recur only under an explicitly approved family decision.
create view private.paypal_series with (security_invoker=true) as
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
  select b.*, md5(jsonb_build_array(account,series,payer_id,code,status,gross,currency)::text) sig
  from base b
), changes as (
  select t.*, case when lag(sig) over w = sig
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
    max(email) email, array_agg(initiated order by initiated) dates,
    min(initiated) first_at, max(initiated) last_at, count(*) n, segment, max(segment) over (partition by account,series) last_segment
  from runs group by account,series,segment,sig,code,status,gross,currency,eligible
)
select g.*,
  (g.source='mobile' and g.segment=g.last_segment and d.kind='family' and g.last_at + interval '38 days' <
    (select covered from private.paypal_jobs)) as missing_renewal,
  d.id decision, d.reason, d.split, d.decided,
  case when not eligible then 'hold'
       when g.source='mobile' and g.n<>d.reviewed_count and d.kind<>'family' then 'review'
       when d.kind='reopen' then 'review'
       when d.kind is not null then d.kind
       when code='T0013' then 'gift'
       else 'review' end as classification,
  md5(jsonb_build_array(g.sig,g.dates,d.id)::text) revision
from grouped g left join lateral (
  select * from private.paypal_decisions h where h.anchor=g.anchor and h.signature=g.sig
  order by id desc limit 1
) d on true;
revoke all on private.paypal_series from public,anon,authenticated,service_role;

create function private.decide_paypal(p_anchor bigint,p_revision text,p_kind text,p_split jsonb,
  p_reason text,p_actor uuid) returns void language plpgsql security definer set search_path='' as $$
declare
  s private.paypal_series;
  item jsonb;
  total numeric := 0;
  seen text[] := '{}';
  beneficiary text;
begin
  lock table private.paypal_events in share mode;
  lock table private.paypal_decisions in share row exclusive mode;
  select * into s from private.paypal_series where anchor=p_anchor;
  if not found or s.revision is distinct from p_revision or not s.eligible then
    raise exception 'Payment changed or is unavailable. Refresh before reviewing.';
  end if;
  if nullif(trim(p_reason),'') is null or length(p_reason)>240 then raise exception 'Enter a reason.'; end if;
  if p_kind='reopen' and s.classification='review' then raise exception 'Already open.'; end if;
  if jsonb_typeof(p_split) is distinct from 'array' or jsonb_array_length(p_split)>20 then
    raise exception 'Invalid split.';
  end if;
  if p_kind='family' then
    if jsonb_array_length(p_split)<2 then raise exception 'Choose at least two beneficiaries.'; end if;
    for item in select value from jsonb_array_elements(p_split) loop
      if jsonb_typeof(item) <> 'object' or item - 'member' - 'roster' - 'amount' <> '{}'::jsonb
        or (item ? 'member')=(item ? 'roster') or coalesce(item->>'amount','') !~ '^[0-9]{1,7}([.][0-9]{1,2})?$'
        or (item->>'amount')::numeric<=0 then raise exception 'Invalid beneficiary or amount.'; end if;
      if item ? 'member' then
        if not exists(select from public.members where id=(item->>'member')::uuid) then
          raise exception 'Member not found.'; end if;
        beneficiary := 'id:'||((item->>'member')::uuid)::text;
      else
        if jsonb_typeof(item->'roster')<>'string' or coalesce(length(trim(item->>'roster')),0) not between 1 and 80 then
          raise exception 'Enter a roster name.'; end if;
        beneficiary := 'roster:'||lower(trim(item->>'roster'));
      end if;
      if beneficiary=any(seen) then raise exception 'Duplicate beneficiary.'; end if;
      seen := array_append(seen,beneficiary);
      total := total+(item->>'amount')::numeric;
    end loop;
    if total<>s.gross then raise exception 'Shares must total the gross payment.'; end if;
  elsif p_split <> '[]'::jsonb then raise exception 'Only family payments accept a split.';
  end if;
  insert into private.paypal_decisions(anchor,signature,reviewed_count,kind,split,reason,actor)
    values (s.anchor,s.sig,s.n,p_kind,p_split,trim(p_reason),p_actor);
end $$;
revoke all on function private.decide_paypal(bigint,text,text,jsonb,text,uuid) from public,anon,authenticated,service_role;

create function public.snh_paypal_review(p_anchor bigint default null,p_revision text default null,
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
      'reason',h.reason,'actor',h.actor,'split',h.split) order by h.id desc),'[]')
      from private.paypal_decisions h where h.anchor=s.anchor))
    order by s.last_at desc),'[]') from private.paypal_series s);
end $$;
revoke all on function public.snh_paypal_review(bigint,text,text,jsonb,text) from public,anon;
grant execute on function public.snh_paypal_review(bigint,text,text,jsonb,text) to authenticated;
