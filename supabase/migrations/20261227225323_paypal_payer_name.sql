-- Display only. Keep names out of payment identity and all decision signatures.
alter table private.paypal_events add column payer_name text check (length(payer_name)<=256);

create or replace function private.mask_paypal_stage_event() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  salt text;
begin
  select decrypted_secret into strict salt from vault.decrypted_secrets
    where name='snh_paypal_staging_mask';
  new.account := encode(extensions.hmac(new.account,salt,'sha256'),'hex');
  new.txn := encode(extensions.hmac(new.txn,salt,'sha256'),'hex');
  new.ref := encode(extensions.hmac(new.ref,salt,'sha256'),'hex');
  new.payer_id := encode(extensions.hmac(new.payer_id,salt,'sha256'),'hex');
  new.email := encode(extensions.hmac(new.email,salt,'sha256'),'hex') || '@example.invalid';
  new.payer_name := null;
  return new;
end $$;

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
    (account,txn,code,status,initiated,updated,gross,currency,fee,fee_currency,ref,ref_kind,payer_id,email,memo,payer_name)
  select r->>'account',r->>'id',r->>'event',r->>'status',(r->>'initiated')::timestamptz,
    (r->>'updated')::timestamptz,(r#>>'{gross,value}')::numeric,r#>>'{gross,currency_code}',
    (r#>>'{fee,value}')::numeric,r#>>'{fee,currency_code}',r->>'reference',r->>'referenceType',
    r->>'payerId',lower(trim(r->>'email')), nullif(left(r->>'memo',1000),''),
    nullif(left(trim(r->>'payerName'),256),'')
  from jsonb_array_elements(payload) r
  where r#>>'{gross,value}' ~ '^-?[0-9]+([.][0-9]+)?$'
  on conflict(account,txn,code,direction) do update set
    payer_name=coalesce(excluded.payer_name,old.payer_name),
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
    (array_agg(payer_name order by initiated desc,event_id desc) filter (where payer_name is not null))[1] payer_name,
    (array_agg(email order by initiated desc,event_id desc) filter (where email is not null))[1] email, array_agg(initiated order by initiated) dates,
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
  ) end as suggested_rate, g.payer_name
from grouped g left join lateral (
  select * from private.paypal_decisions h where h.anchor=g.anchor and h.signature=g.sig
  order by id desc limit 1
) d on true;
