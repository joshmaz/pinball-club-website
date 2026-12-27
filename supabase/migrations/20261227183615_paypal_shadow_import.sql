-- Shadow ledger only. The importer has no path to grant membership or write dues receipts.
create table private.paypal_jobs (
  singleton boolean primary key default true check (singleton),
  job_id uuid, claimed boolean not null default false,
  started timestamptz, window_start timestamptz, window_end timestamptz,
  covered timestamptz, succeeded timestamptz, failure text, failed_at timestamptz,
  batch_count integer
);
insert into private.paypal_jobs default values;

create table private.paypal_events (
  event_id bigint generated always as identity primary key,
  account text not null check (account <> ''),
  txn text not null check (txn <> ''),
  code text not null check (code ~ '^T[0-9]{4}$'),
  status text not null check (status <> ''),
  initiated timestamptz not null, updated timestamptz not null,
  gross numeric not null, currency text not null check (currency ~ '^[A-Z]{3}$'),
  direction smallint generated always as (sign(gross)::smallint) stored,
  fee numeric, fee_currency text, ref text, ref_kind text, payer_id text, email text,
  unique(account,txn,code,direction)
);
create index paypal_received on private.paypal_events(initiated);

-- No allocations are created by collection. A gift has no beneficiary.
create table private.paypal_allocations (
  id bigint generated always as identity primary key,
  event_id bigint not null references private.paypal_events,
  kind text not null check (kind in ('dues','gift')),
  member_id uuid references public.members(id),
  period_start date, amount numeric not null check (amount > 0),
  check ((kind='dues' and member_id is not null and period_start is not null)
      or (kind='gift' and member_id is null and period_start is null)),
  unique nulls not distinct (event_id,member_id,period_start)
);
alter table private.paypal_events enable row level security;
alter table private.paypal_jobs enable row level security;
alter table private.paypal_allocations enable row level security;
revoke all on private.paypal_jobs, private.paypal_events, private.paypal_allocations
  from public, anon, authenticated, service_role;

create function private.queue_paypal_sync(backfill boolean default false)
returns bigint language plpgsql security definer set search_path='' as $$
declare
  current_job private.paypal_jobs;
  endpoint text;
  token uuid := gen_random_uuid();
  cutoff timestamptz := date_trunc('second',now() - interval '3 hours');
begin
  select * into strict current_job from private.paypal_jobs for update;
  if current_job.job_id is not null and current_job.started > now() - interval '10 minutes' then
    return null;
  end if;
  select decrypted_secret into strict endpoint from vault.decrypted_secrets
    where name='snh_pinballmap_ingest_supabase_url';
  if endpoint !~ '^https://[a-z0-9]{20}[.]supabase[.]co$' then raise exception 'Invalid project URL'; end if;
  update private.paypal_jobs set job_id=token, claimed=false, started=now(),
    window_start=case when backfill or covered is null then cutoff - interval '2160 hours'
                      else covered - interval '48 hours' end,
    window_end=cutoff where singleton;
  return net.http_post(url:=endpoint || '/functions/v1/paypal-sync',
    headers:=jsonb_build_object('Content-Type','application/json','x-paypal-job',token),
    body:='{}'::jsonb, timeout_milliseconds:=145000);
end $$;
revoke all on function private.queue_paypal_sync(boolean) from public,anon,authenticated,service_role;

create function public.snh_paypal_claim(job uuid) returns jsonb
language sql security definer set search_path='' as $$
  update private.paypal_jobs set claimed=true
  where job_id=job and not claimed and started > now()-interval '5 minutes'
  returning jsonb_build_object('start',window_start,'end',window_end)
$$;

create function public.snh_paypal_finish(job uuid,payload jsonb,failure text)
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
    (account,txn,code,status,initiated,updated,gross,currency,fee,fee_currency,ref,ref_kind,payer_id,email)
  select r->>'account',r->>'id',r->>'event',r->>'status',(r->>'initiated')::timestamptz,
    (r->>'updated')::timestamptz,(r#>>'{gross,value}')::numeric,r#>>'{gross,currency_code}',
    (r#>>'{fee,value}')::numeric,r#>>'{fee,currency_code}',r->>'reference',r->>'referenceType',
    r->>'payerId',lower(trim(r->>'email'))
  from jsonb_array_elements(payload) r
  where r#>>'{gross,value}' ~ '^-?[0-9]+([.][0-9]+)?$'
  on conflict(account,txn,code,direction) do update set
    status=excluded.status,updated=excluded.updated,fee=excluded.fee,fee_currency=excluded.fee_currency,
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
revoke all on function public.snh_paypal_claim(uuid),public.snh_paypal_finish(uuid,jsonb,text)
  from public,anon,authenticated;
grant execute on function public.snh_paypal_claim(uuid),public.snh_paypal_finish(uuid,jsonb,text)
  to service_role;

-- Compare dynamically so later manual entries also resolve overlaps.
create view private.paypal_comparison with (security_invoker=true) as
select e.event_id, e.initiated, e.code, e.status, e.gross, e.currency,
  exists (select 1 from private.dues_receipts d where d.payer_email=e.email
    and d.received=date_trunc('second',e.initiated at time zone 'America/New_York')) as manual_match
from private.paypal_events e;
revoke all on private.paypal_comparison from public,anon,authenticated,service_role;

create function public.snh_paypal_status() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  if public.snh_member_has_effective_role('membership_admin') is not true then
    raise exception 'Membership administrator required' using errcode='42501';
  end if;
  return (select jsonb_build_object('success',succeeded,'through',covered,'lastFailure',failed_at,
    'failure',failure,'running',job_id is not null and started>now()-interval '10 minutes',
    'timeout',job_id is not null and started<=now()-interval '10 minutes',
    'total',(select count(*) from private.paypal_events),
    'matched',(select count(*) from private.paypal_comparison where manual_match),
    'unmatched',(select count(*) from private.paypal_comparison where gross>0 and not manual_match))
    from private.paypal_jobs);
end $$;
revoke all on function public.snh_paypal_status() from public,anon;
grant execute on function public.snh_paypal_status() to authenticated;

-- Enable only after comparison with the Treasurer's export.
select cron.schedule('snh-paypal-sync','17 * * * *','select private.queue_paypal_sync();');
select cron.alter_job(job_id:=jobid,active:=false) from cron.job where jobname='snh-paypal-sync';
