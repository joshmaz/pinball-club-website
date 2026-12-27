alter table public.notification_outbox drop constraint notification_outbox_kind_check;
alter table public.notification_outbox
  add constraint notification_outbox_kind_check
  check (kind in (
    'member_signup',
    'pinballmap_failure',
    'pinballmap_game_changes',
    'club_note_created',
    'member_confirmation_reminder',
    'member_welcome',
    'member_role_granted',
    'member_role_revoked',
    'full_access_activated',
    'full_access_deactivated',
    'inbound_email',
    'email_forward_failure', 'dues_digest', 'dues_import_alert'
  ));

-- Preview counts remain private. Only the separately enabled production job
-- can enqueue messages, and the dispatcher verifies eligibility again.
create table private.dues_notice_runs (
  notice_key text primary key,
  observed timestamptz not null,
  condition text not null,
  audience integer not null,
  queued integer not null,
  review_count integer
);
alter table private.dues_notice_runs enable row level security;
revoke all on private.dues_notice_runs from public,anon,authenticated,service_role;

create view private.dues_notice_recipients with (security_invoker=true) as
select m.id, lower(trim(u.email)) email,
  private.snh_member_has_effective_role(m.id,'club_admin') is_admin
from public.members m join auth.users u on u.id=m.user_id
where private.snh_member_has_effective_role(m.id,'membership_admin')
  and u.email_confirmed_at is not null and u.deleted_at is null
  and (u.banned_until is null or u.banned_until<=now()) and nullif(trim(u.email),'') is not null;
revoke all on private.dues_notice_recipients from public,anon,authenticated,service_role;

create function private.dues_health(at_time timestamptz)
returns text language sql stable security definer set search_path='' as $$
  select case
    when succeeded is null or covered is null then 'missing'
    when least(succeeded,covered)<at_time-interval '840 hours' then 'stale'
    when failed_at>succeeded or (job_id is not null and started<=at_time-interval '10 minutes')
      or succeeded<at_time-interval '6 hours' then 'failed'
    else 'current' end
  from private.paypal_jobs
$$;
revoke all on function private.dues_health(timestamptz) from public,anon,authenticated,service_role;

create function private.dues_notice_plan(at_time timestamptz)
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
    subject := case condition when 'stale' then 'Dues import is more than five weeks old'
      when 'missing' then 'No completed dues import' else 'Check the PayPal import' end;
    return next;
  end if;
end $$;
revoke all on function private.dues_notice_plan(timestamptz) from public,anon,authenticated,service_role;

create function private.run_dues_notices(deliver boolean default false, at_time timestamptz default now())
returns integer language plpgsql security definer set search_path='' as $$
declare
  item record;
  total integer := 0;
  sent_count integer;
  run_key text;
begin
  if deliver is null or (deliver and not exists(select from vault.decrypted_secrets
    where name='snh_pinballmap_ingest_supabase_url' and decrypted_secret='https://dawypferbucqanrkcdkj.supabase.co')) then
    raise exception 'Live notices require production';
  end if;
  for item in select * from private.dues_notice_plan(at_time) loop
    run_key := (case when deliver then 'live/' else 'preview/' end)||item.notice_key;
    insert into private.dues_notice_runs(notice_key,observed,condition,audience,queued,review_count)
      select run_key,at_time,item.condition,count(*),0,item.review_count
      from private.dues_notice_recipients where item.kind='dues_digest' or is_admin
      on conflict do nothing;
    if not found then continue; end if;
    total := total+1;
    if deliver then
      insert into public.notification_outbox(event_key,kind,recipient_member_id,recipient_email,subject,body)
        select 'dues/'||item.notice_key||'/'||r.id,item.kind,r.id,r.email,item.subject,item.body
          from private.dues_notice_recipients r where item.kind='dues_digest' or r.is_admin
        on conflict(event_key) do nothing;
      get diagnostics sent_count = row_count;
      update private.dues_notice_runs set queued=sent_count where notice_key=run_key;
    end if;
  end loop;
  return total;
end $$;
revoke all on function private.run_dues_notices(boolean,timestamptz) from public,anon,authenticated,service_role;

create function public.snh_dues_notice_eligible(p_job_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select exists (
    select from public.notification_outbox o
    join private.dues_notice_recipients r on r.id=o.recipient_member_id and r.email=o.recipient_email
    join private.dues_notice_runs n on n.notice_key='live/'||split_part(o.event_key,'/',2)
    where o.id=p_job_id and o.status='sending' and o.delivery_deadline_at>now()
      and n.condition=private.dues_health(now())
      and (o.kind='dues_digest' or (o.kind='dues_import_alert' and r.is_admin
        and exists(select from private.dues_notice_plan(now()) p where p.kind=o.kind
          and p.notice_key=split_part(o.event_key,'/',2))))
  )
$$;
revoke all on function public.snh_dues_notice_eligible(uuid) from public,anon,authenticated;
grant execute on function public.snh_dues_notice_eligible(uuid) to service_role;

-- Check after collection. No email until production delivery is explicitly enabled.
select cron.schedule('snh-dues-notices','35 * * * *','select private.run_dues_notices(false);');
select cron.alter_job(job_id:=jobid,active:=false) from cron.job where jobname='snh-dues-notices';
