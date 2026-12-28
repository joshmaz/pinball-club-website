-- pg_cron runs in UTC. Only two of the four candidate hours pass the Eastern
-- time check, including on both DST transition days. Preserve the active flag.
create function private.paypal_sync_due(at_time timestamptz)
returns boolean language sql stable set search_path='' as $$
  select extract(hour from at_time at time zone 'America/New_York') in (6,18)
$$;
revoke all on function private.paypal_sync_due(timestamptz) from public,anon,authenticated,service_role;

do $$
declare sync_id bigint;
begin
  if coalesce(current_setting('cron.timezone',true),'GMT') not in ('GMT','UTC') then
    raise exception 'PayPal scheduler requires UTC cron';
  end if;
  select jobid into strict sync_id from cron.job where jobname='snh-paypal-sync';
  perform cron.alter_job(job_id:=sync_id,schedule:='0 10,11,22,23 * * *',
    command:='select private.queue_paypal_sync(false) where private.paypal_sync_due(now());');
end $$;

-- Allow three hours of PayPal reporting lag when evaluating the coverage watermark.
create or replace function private.dues_health(at_time timestamptz)
returns text language sql stable security definer set search_path='' as $$
  select case
    when succeeded is null or covered is null then 'missing'
    when succeeded<=at_time-interval '36 hours' or covered<=at_time-interval '39 hours' then 'stale'
    when failed_at>succeeded or (job_id is not null and started<=at_time-interval '10 minutes')
      or succeeded<=at_time-interval '18 hours' or covered<=at_time-interval '21 hours' then 'failed'
    else 'current' end
  from private.paypal_jobs
$$;
revoke all on function private.dues_health(timestamptz) from public,anon,authenticated,service_role;

create or replace function private.dues_notice_plan(at_time timestamptz)
returns table(kind text,notice_key text,condition text,review_count integer,subject text,body text)
language plpgsql stable security definer set search_path='' as $$
declare
  j private.paypal_jobs;
  zone_name constant text := 'America/New_York';
  local_time timestamp := at_time at time zone zone_name;
  details text;
begin
  select * into strict j from private.paypal_jobs;
  condition := private.dues_health(at_time);
  details := case when condition='current' then '' else 'No current import.'||chr(10) end;
  if j.succeeded is not null then
    details := details||'Last successful import '||to_char(j.succeeded at time zone zone_name,'Mon DD, YYYY HH24:MI')||' ET.'||chr(10);
  end if;
  if j.covered is not null then
    details := details||'Payments checked through '||to_char(j.covered at time zone zone_name,'Mon DD, YYYY HH24:MI')||' ET.'||chr(10);
  end if;
  if condition='current' then
    select count(*) into review_count from private.paypal_series
      where classification in ('review','hold') or missing_renewal;
    details := details||'Payment groups needing review — '||review_count::text||'.'||chr(10);
  end if;
  body := details||chr(10)||'Sign in and open Reconcile dues.'||chr(10)||
    'https://www.snhpinballclub.com/members.html?panel=member-admin&tab=dues';
  if extract(day from local_time)=1 and extract(hour from local_time)>=8 then
    kind := 'dues_digest';
    notice_key := 'month-'||to_char(local_time,'YYYY-MM');
    subject := 'Monthly dues review';
    return next;
  end if;
  if condition<>'current' then
    kind := 'dues_import_alert';
    notice_key := condition||'-'||coalesce(extract(epoch from j.succeeded)::text,'never');
    subject := case condition when 'stale' then 'Urgent — PayPal sync stale (36-hour threshold)'
      when 'missing' then 'No completed dues import' else 'Check the PayPal import' end;
    return next;
  end if;
end $$;
