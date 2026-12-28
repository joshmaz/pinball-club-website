-- Keep the queue token private. Operations run IDs are generated independently.
alter table private.paypal_jobs add column last_counts jsonb;

-- Count the actual upsert outcomes after staging masking and conflict resolution.
-- Only the finish transaction enables these local counters.
create function private.paypal_count_replays() returns trigger
language plpgsql set search_path='' as $$
declare k text;
begin
  if current_setting('snh.count_paypal',true)='on' then
    k:=case when new is distinct from old then 'snh.paypal_changed' else 'snh.paypal_same' end;
    perform set_config(k,(current_setting(k)::int+1)::text,true);
  end if;
  return null;
end $$;
revoke all on function private.paypal_count_replays() from public,anon,authenticated,service_role;
create trigger paypal_count_replays after update on private.paypal_events
for each row execute function private.paypal_count_replays();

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
  perform set_config('snh.paypal_changed','0',true);
  perform set_config('snh.paypal_same','0',true);
  perform set_config('snh.count_paypal','on',true);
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
  perform set_config('snh.count_paypal','off',true);
  if written <> jsonb_array_length(payload) then raise exception 'Conflicting payment identity'; end if;
  update private.paypal_jobs set job_id=null, succeeded=now(), covered=window_end,
    last_counts=jsonb_build_object('checked',written,
      'added',written-current_setting('snh.paypal_changed')::int-current_setting('snh.paypal_same')::int,
      'changed',current_setting('snh.paypal_changed')::int,
      'unchanged',current_setting('snh.paypal_same')::int),
    batch_count=written where singleton;
  return true;
end $$;

create or replace function public.snh_paypal_status() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  if public.snh_member_has_effective_role('membership_admin') is not true then
    raise exception 'Membership administrator required' using errcode='42501';
  end if;
  return (select jsonb_build_object('success',succeeded,'through',covered,'lastFailure',failed_at,
    'failure',failure,'running',job_id is not null and started>now()-interval '10 minutes',
    'timeout',job_id is not null and started<=now()-interval '10 minutes',
    'checked',batch_count,'counts',last_counts,
    'total',(select count(*) from private.paypal_events),
    'matched',(select count(*) from private.paypal_comparison where manual_match),
    'unmatched',(select count(*) from private.paypal_comparison where gross>0 and not manual_match))
    from private.paypal_jobs);
end $$;

create function private.paypal_log_run() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.job_id is not distinct from old.job_id then return null; end if;
  if new.job_id is not null then
    update public.operations_job_runs set status='failed',error='timeout',
      finished_at=started_at+interval '10 minutes'
      where job='paypal_sync' and status='running';
    insert into public.operations_job_runs(job,started_at,result)
      values ('paypal_sync',new.started,jsonb_build_object(
        'trigger',case when current_setting('snh.paypal_manual',true)='on' then 'manual' else 'scheduled' end,
        'from',new.window_start,'through',new.window_end));
  else
    update public.operations_job_runs set finished_at=now(),
      status=case when new.succeeded is distinct from old.succeeded then 'succeeded' else 'failed' end,
      result=case when new.succeeded is distinct from old.succeeded then result||new.last_counts else result end,
      error=case when new.succeeded is not distinct from old.succeeded
        then case when new.failure in ('report','publish') then new.failure else 'unknown' end end
    where job='paypal_sync' and status='running' and started_at=old.started;
  end if;
  return null;
end $$;
revoke all on function private.paypal_log_run() from public,anon,authenticated,service_role;
create trigger paypal_log_run after update of job_id on private.paypal_jobs
for each row execute function private.paypal_log_run();

create function public.snh_operations_run_paypal() returns boolean
language plpgsql security definer set search_path='' as $$
begin
  perform private.snh_require_operations_admin();
  perform set_config('snh.paypal_manual','on',true);
  return private.queue_paypal_sync(false) is not null;
end $$;
revoke all on function public.snh_operations_run_paypal() from public,anon;
grant execute on function public.snh_operations_run_paypal() to authenticated;

create function public.snh_operations_paypal() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  perform private.snh_require_operations_admin();
  return (select jsonb_build_object(
    'health',private.dues_health(now()),'started',j.started,'success',j.succeeded,'through',j.covered,
    'running',j.job_id is not null and j.started>now()-interval '10 minutes',
    'timeout',j.job_id is not null and j.started<=now()-interval '10 minutes',
    'checked',j.batch_count,'counts',j.last_counts,
    'failure',case when j.failed_at>coalesce(j.succeeded,'-infinity') and j.failure in ('report','publish') then j.failure end,
    'failures',(select count(*) from public.operations_job_runs where job='paypal_sync'
      and status='failed' and started_at>coalesce(j.succeeded,'-infinity')),
    'duration',(select round(extract(epoch from finished_at-started_at),2) from public.operations_job_runs
      where job='paypal_sync' and status='succeeded' and finished_at=j.succeeded limit 1),
    'scheduled',coalesce(s.active,false),'schedule',s.schedule,
    'endpoint',exists(select from vault.secrets where name='snh_pinballmap_ingest_supabase_url'),
    'notices',jsonb_build_object('scheduled',coalesce(n.active,false),'schedule',n.schedule,
      'mode',case when n.command like '%run_dues_notices(false)%' then 'Preview'
                  when n.command like '%run_dues_notices(true)%' then 'Live' else 'Unknown' end,
      'started',r.start_time,'status',r.status,'finished',r.end_time,
      'lastQueued',(select max(observed) from private.dues_notice_runs where queued>0)))
    from private.paypal_jobs j
    left join cron.job s on s.jobname='snh-paypal-sync'
    left join cron.job n on n.jobname='snh-dues-notices'
    left join lateral (select start_time,status,end_time from cron.job_run_details
      where jobid=n.jobid order by runid desc limit 1) r on true);
end $$;
revoke all on function public.snh_operations_paypal() from public,anon;
grant execute on function public.snh_operations_paypal() to authenticated;

-- Preserve the existing activity filters and project only aggregate PayPal fields.
create or replace function public.snh_operations_system_log_page(
 p_source text default null, p_excluded text[] default '{}',
 p_before_started_at timestamptz default null, p_before_id uuid default null
) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_log jsonb; v_sources jsonb; v_has_more boolean;
begin
 perform private.snh_require_operations_admin();
 if (p_before_started_at is null) <> (p_before_id is null) then
   raise exception 'Both pagination cursor values are required' using errcode='22023';
 end if;

 select coalesce(jsonb_agg(job order by job),'[]'::jsonb) into v_sources
 from (
   select distinct job from public.operations_job_runs
   where coalesce(case when job='email_forward' then (result->>'received_at')::timestamptz end,started_at)
     >=now()-interval '30 days'
 ) sources;
 select coalesce(jsonb_agg(to_jsonb(recent) order by started_at desc,id desc),'[]') into v_log
 from (
   select id,job,event_time.started_at,finished_at,status,
     case when job='paypal_sync' then jsonb_build_object(
       'checked',result->'checked','added',result->'added','changed',result->'changed',
       'unchanged',result->'unchanged','failure',case when error in ('timeout','report','publish') then error end
     ) end paypal,
     case when job in ('email_forward','email_unassigned') then result->>'alias' end alias,
     case when job in ('email_forward','email_unassigned') then result->>'subject' end subject,
     case when job in ('email_forward','email_unassigned') then result->>'outcome' end outcome,
     case when job='email_forward' then result->>'bounced_at' end bounced_at,
     case when status='failed' then 'error'
          when nullif(result->>'warning','') is not null then 'warning'
          else 'info' end severity,
     case when result->>'trigger' in ('scheduled','manual') then result->>'trigger' end trigger,
     case when status='succeeded' then
       case job
         when 'pinballmap_ingest' then result->'change_count'
         when 'pintips_import' then to_jsonb(coalesce((result->>'added')::integer,0)
           +coalesce((result->>'changed')::integer,0)+coalesce((result->>'removed')::integer,0))
         when 'cache_cleanup' then result->'removed'
         when 'membership_snapshot' then to_jsonb(case when result->'already_captured'='true' then 0 else 1 end)
       end
     end change_count,
     case when job='pintips_import' and status='succeeded' and result ? 'unchanged' then
       jsonb_build_object('added',result->'added','changed',result->'changed','removed',result->'removed',
         'timestamp_only',result->'timestamp_only','unchanged',result->'unchanged')
     end pintips_counts,
     case when job='pintips_import' and status='succeeded'
       then result->'pintips_game_changes' end pintips_game_changes
   from public.operations_job_runs run
   cross join lateral (select coalesce(
     case when job='email_forward' then (result->>'received_at')::timestamptz end,run.started_at
   ) started_at) event_time
   where event_time.started_at>=now()-interval '30 days'
     and (p_source is null or job=p_source)
     and (p_source is not null or status='failed'
       or array_position(p_excluded,job) is null)
     and (p_before_started_at is null or (event_time.started_at,id)<(p_before_started_at,p_before_id))
   order by event_time.started_at desc,id desc limit 21
 ) recent;
 v_has_more := jsonb_array_length(v_log)>20;
 if v_has_more then v_log := v_log-20; end if;
 return jsonb_build_object('rows',v_log,'sources',v_sources,'has_more',v_has_more);
end; $$;
