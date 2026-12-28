-- Run on masked staging only. No external requests are sent.
begin;
do $$
declare
  admin_id uuid;
  token uuid;
  p jsonb := '{"account":"qa","id":"qa1","event":"T0002","status":"S","initiated":"2026-01-01T00:00:00Z","updated":"2026-01-01T00:00:00Z","gross":{"value":"40","currency_code":"USD"}}';
  counts jsonb;
  info jsonb;
begin
  if not exists(select from pg_trigger where tgrelid='private.paypal_events'::regclass and tgname='mask_new_paypal')
    then raise exception 'Masked staging required'; end if;
  if exists(select from private.paypal_jobs where job_id is not null for update)
    then raise exception 'Wait for the current job'; end if;
  begin
    perform public.snh_operations_paypal();
    raise exception 'Expected access denial';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.snh_operations_run_paypal();
    raise exception 'Expected access denial';
  exception when insufficient_privilege then null;
  end;
  select m.user_id into strict admin_id from public.members m join public.member_roles r on r.member_id=m.id
    where r.role_slug='club_admin' and m.user_id is not null limit 1;
  perform set_config('request.jwt.claim.sub',admin_id::text,true);
  for i in 1..4 loop
    token:=gen_random_uuid();
    update private.paypal_jobs set job_id=token,claimed=true,started=now()-i*interval '1 second',
      succeeded=now()-interval '1 hour',window_end=now()-interval '3 hours';
    if public.snh_operations_run_paypal() then raise exception 'Duplicate run queued'; end if;
    perform public.snh_paypal_finish(token,case i
      when 1 then jsonb_build_array(p,p||'{"id":"qa2"}'::jsonb)
      when 2 then jsonb_build_array(p,p||'{"id":"qa2","memo":"changed"}'::jsonb,p||'{"id":"qa3"}'::jsonb)
      when 3 then null else '[]'::jsonb end,case when i=3 then 'report' end);
    info:=public.snh_operations_paypal();
    counts:=info->'counts';
    if counts is distinct from (case i
      when 1 then '{"checked":2,"added":2,"changed":0,"unchanged":0}'::jsonb
      when 4 then '{"checked":0,"added":0,"changed":0,"unchanged":0}'::jsonb
      else '{"checked":3,"added":1,"changed":1,"unchanged":1}'::jsonb end)
      then raise exception 'Counters failed at %: %',i,counts; end if;
    if i=3 and info->>'failure' is distinct from 'report' then raise exception 'Missing failure'; end if;
    if not exists(select from jsonb_array_elements(public.snh_operations_system_log_page('paypal_sync')->'rows') r
       where r->>'id'<>token::text and (r->>'started_at')::timestamptz=now()-i*interval '1 second'
       and case when i=3 then r->'paypal'->>'failure'='report' else r->'paypal' @> counts end)
      then raise exception 'Missing activity at %',i; end if;
  end loop;
end $$;
rollback;
