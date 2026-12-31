begin;

alter table public.notification_outbox
  add column acknowledged_at timestamptz,
  add column acknowledged_by uuid;

create function private.snh_reset_notification_acknowledgment()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.acknowledged_at := null;
  new.acknowledged_by := null;
  return new;
end;
$$;

create trigger reset_notification_acknowledgment
before update of status on public.notification_outbox
for each row when (old.status is distinct from new.status and old.acknowledged_at is not null)
execute function private.snh_reset_notification_acknowledgment();

create function public.snh_operations_acknowledge_notification(p_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform private.snh_require_operations_admin();
  update public.notification_outbox
  set acknowledged_at = now(), acknowledged_by = auth.uid()
  where id = p_id and status = 'failed' and acknowledged_at is null;
  if not found and not exists (
    select from public.notification_outbox where id = p_id and status = 'failed' and acknowledged_at is not null
  ) then
    raise exception 'Message is no longer failed' using errcode = '22023';
  end if;
end;
$$;
revoke all on function public.snh_operations_acknowledge_notification(uuid) from public, anon;
grant execute on function public.snh_operations_acknowledge_notification(uuid) to authenticated;

CREATE OR REPLACE FUNCTION public.snh_operations_snapshot()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare result jsonb;
begin
 perform private.snh_require_operations_admin();
 select jsonb_build_object(
  'integrations', (select coalesce(jsonb_agg(to_jsonb(s)), '[]') from public.integration_status s),
  'policies', (select jsonb_agg(jsonb_build_object('provider',d.provider,'policy',d.policy,
    'default_seconds',d.ttl_seconds,'seconds',coalesce(p.ttl_seconds,d.ttl_seconds),'overridden',p.provider is not null)
    order by d.provider,d.policy) from private.snh_cache_defaults() d left join public.external_api_cache_policies p using(provider,policy)),
  'cache', (select jsonb_build_object('total',count(*),'expired',count(*) filter(where expires_at<=now()),
    'cleanup_eligible',count(*) filter(where resource_type='search' and expires_at<now()-interval '7 days')) from public.external_api_cache),
  'messages', (select coalesce(jsonb_object_agg(status,n),'{}') from (select status,count(*) n from public.notification_outbox where status <> 'failed' or acknowledged_at is null group by status) counts),
  'notification_health', public.snh_notification_live_status() || (
    select jsonb_build_object(
      'last_successful_run_at', latest.finished_at,
      'last_successful_run_mode', latest.mode,
      'dispatcher_stale', latest.finished_at is null or latest.finished_at<=now()-interval '30 minutes',
      'last_backlog_detected_at', state.last_detected_at,
      'last_backlog_cleared_at', state.last_cleared_at,
      'peak_backlog_depth', state.peak_depth
    )
    from private.notification_backlog_state state
    left join lateral (
      select run.finished_at, run.result->>'mode' as mode
      from public.operations_job_runs run
      where run.job='notification_dispatch' and run.status='succeeded' and run.finished_at is not null
      order by run.finished_at desc limit 1
    ) latest on true
  ),
  'jobs', (select coalesce(jsonb_agg(to_jsonb(j)),'[]') from (
    select distinct on(job) * from public.operations_job_runs order by job,started_at desc,id desc) j)
 ) into result;
 return result;
end; $function$;
CREATE OR REPLACE FUNCTION public.snh_operations_messages(p_status text DEFAULT NULL::text, p_before timestamp with time zone DEFAULT NULL::timestamp with time zone, p_before_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  perform private.snh_require_operations_admin();
  if (p_status is not null and p_status not in ('pending','sending','sent','failed','canceled'))
     or (p_before is null) <> (p_before_id is null) then
    raise exception 'Invalid message filter' using errcode='22023';
  end if;
  return (
    select coalesce(jsonb_agg(to_jsonb(n) order by created_at desc,id desc),'[]')
    from (
      select id,kind,recipient_email,subject,body,status,attempts,created_at,available_at,sent_at,last_error,acknowledged_at,
        (status='failed' and delivery_deadline_at>now() and provider_id is null and lease_id is null) can_retry
      from public.notification_outbox
      where (p_status is null or status=p_status)
        and (p_before is null or (created_at,id)<(p_before,p_before_id))
      order by created_at desc,id desc
      limit 50
    ) n
  );
end;
$function$;

commit;
