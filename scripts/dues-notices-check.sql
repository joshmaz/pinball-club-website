-- Staging rollback test. Never invoke a provider or commit a notification.
begin;
do $$
declare
  t timestamptz := '2031-06-01 12:35:00+00';
  j uuid := gen_random_uuid();
  before_count integer;
  plans integer;
begin
  if has_function_privilege('authenticated','private.run_dues_notices(boolean,timestamptz)','execute')
    or has_function_privilege('anon','public.snh_dues_notice_eligible(uuid)','execute')
    or has_table_privilege('authenticated','private.dues_notice_runs','select') then
    raise exception 'Unexpected permissions';
  end if;
  select count(*) into before_count from public.notification_outbox;
  update private.paypal_jobs set succeeded=t,covered=t-interval '3 hours',failed_at=null,job_id=null;
  if private.dues_health(t)<>'current' then raise exception 'Fresh import not detected'; end if;
  if exists(select from private.dues_notice_plan(t-interval '1 hour')) then raise exception 'Early digest'; end if;
  select count(*) into plans from private.dues_notice_plan(t) where kind='dues_digest'
    and review_count=(select count(*) from private.paypal_series where classification in ('review','hold') or missing_renewal)
    and body like '%members.html?panel=member-admin&tab=dues%' and body !~ '[@$]';
  if plans<>1 then raise exception 'Invalid digest'; end if;
  if private.run_dues_notices(false,t)<>1 then raise exception 'No monthly preview'; end if;
  if private.run_dues_notices(false,t+interval '1 hour')<>0 then raise exception 'Duplicate digest'; end if;
  if exists (
    select 1 from generate_series('2026-01-01'::date,'2026-12-31'::date,interval '1 day') d
    cross join (values (10),(11),(22),(23)) as candidate(h)
    cross join lateral (select (d::date+h*interval '1 hour') at time zone 'UTC' as moment) c
    group by d having array_agg(extract(hour from moment at time zone 'America/New_York')::int order by h)
      filter(where private.paypal_sync_due(moment)) is distinct from array[6,18]
  ) then raise exception 'Wrong local sync hours'; end if;
  if private.dues_health(t+interval '17 hours 59 minutes')<>'current'
    or private.dues_health(t+interval '18 hours')<>'failed'
    or private.dues_health(t+interval '35 hours 59 minutes')<>'failed'
    or private.dues_health(t+interval '36 hours')<>'stale'
    then raise exception 'Incorrect twice-daily health thresholds'; end if;
  if not exists(select from private.dues_notice_plan(t+interval '36 hours')
    where condition='stale' and subject like '%36-hour%') then raise exception 'Missing escalation'; end if;
  update private.paypal_jobs set failed_at=t+interval '2 hours';
  if private.run_dues_notices(false,t+interval '2 hours')<>1 then raise exception 'Missing failure alert'; end if;
  if private.run_dues_notices(false,t+interval '3 hours')<>0 then raise exception 'Repeated failure'; end if;
  update private.paypal_jobs set succeeded=t+interval '4 hours',covered=t+interval '1 hour';
  if private.dues_health(t+interval '4 hours')<>'current' then raise exception 'Recovery failed'; end if;
  update private.paypal_jobs set failed_at=t+interval '5 hours';
  if private.run_dues_notices(false,t+interval '5 hours')<>1 then raise exception 'Second incident suppressed'; end if;
  update private.paypal_jobs set succeeded=t-interval '36 days',covered=t-interval '37 days';
  if private.run_dues_notices(false,t)<>1 then raise exception 'Stale alert missing'; end if;
  if private.run_dues_notices(false,t+interval '7 days')<>0 then raise exception 'Repeated stale alert'; end if;
  update private.paypal_jobs set succeeded=null,covered=null;
  if not exists(select from private.dues_notice_plan(t) where condition='missing'
    and body like 'No current import.%' and review_count is null) then raise exception 'False all clear'; end if;
  if (select count(*) from public.notification_outbox)<>before_count then raise exception 'Preview wrote to outbox'; end if;
  if exists(select from vault.decrypted_secrets where name='snh_pinballmap_ingest_supabase_url'
    and decrypted_secret='https://eptbdrwmcwogxcjleudv.supabase.co') then
    begin
      perform private.run_dues_notices(true,t);
      raise exception 'Staging allowed live queue';
    exception when raise_exception then if sqlerrm<>'Live notices require production' then raise; end if; end;
  end if;
  update private.paypal_jobs set succeeded=now(),covered=now()-interval '3 hours',failed_at=null;
  insert into private.dues_notice_runs values ('live/fixture',now(),'current',1,1,0);
  insert into public.notification_outbox(id,kind,subject,body,recipient_member_id,recipient_email,status,event_key)
    select j,'dues_digest','Test','Test',id,email,'sending','dues/fixture/'||id
    from private.dues_notice_recipients limit 1;
  if not public.snh_dues_notice_eligible(j) then raise exception 'Expected eligible test recipient'; end if;
  update public.notification_outbox set recipient_email='changed@example.invalid' where id=j;
  if public.snh_dues_notice_eligible(j) then raise exception 'Changed address allowed'; end if;
end $$;
rollback;
