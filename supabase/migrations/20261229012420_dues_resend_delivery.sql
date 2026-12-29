create view private.dues_open_alerts with (security_invoker=true) as
  select distinct on (o.recipient_member_id) o.id,o.recipient_member_id,o.recipient_email
  from public.notification_outbox o
  join private.dues_notice_recipients r on r.id=o.recipient_member_id and r.email=o.recipient_email and r.is_admin
  join private.dues_notice_runs n on n.notice_key='live/'||split_part(o.event_key,'/',2)
  cross join private.paypal_jobs j
  where o.kind='dues_import_alert' and o.status='sent' and n.condition<>'current'
    and j.succeeded>n.observed
    and not exists(select from public.notification_outbox x where x.recipient_member_id=o.recipient_member_id
      and x.event_key like 'dues/recovered-%' and x.status='sent' and x.created_at>=o.created_at)
  order by o.recipient_member_id,o.created_at desc,o.id;
revoke all on private.dues_open_alerts from public,anon,authenticated,service_role;

-- Freeze aggregate data at enqueue time. Never pass provider errors or payer details.
create function private.dues_mail_data(k text,health text,pending int,t timestamptz)
returns jsonb language plpgsql stable set search_path='' as $$
declare
  j private.paypal_jobs;
  stats record;
  period_end date := date_trunc('month',t at time zone 'America/New_York')::date-1;
  fmt constant text := 'Mon DD, YYYY FMHH12:MI AM "ET"';
  success text;
  coverage text;
begin
  select * into strict j from private.paypal_jobs;
  success := coalesce(to_char(j.succeeded at time zone 'America/New_York',fmt),'None yet');
  coverage := coalesce(to_char(j.covered at time zone 'America/New_York',fmt),'Unknown');
  if k like 'month-%' then
    select * into stats from private.dues_month_counts(period_end);
    return jsonb_build_object('MONTH',to_char(period_end,'FMMonth YYYY'),'MEMBERS',stats.members,
      'PREVIOUS',stats.prior,'CHANGE',stats.members-stats.prior,'LINKED',stats.linked,
      'UNLINKED',stats.members-stats.linked,'PENDING',pending,'CHECKED_THROUGH',coverage);
  elsif k like 'week-%' then
    return jsonb_build_object('PENDING',pending,'OLDEST',(select to_char(min(last_at) at time zone 'America/New_York','Mon DD, YYYY')
      from private.paypal_series where classification in ('review','hold') or missing_renewal));
  elsif k='recovered' then
    return jsonb_build_object('RECOVERED',success,'CHECKED_THROUGH',coverage,
      'ADDED',coalesce(j.last_counts->>'added','Unknown'),'UPDATED',coalesce(j.last_counts->>'changed','Unknown'));
  end if;
  return jsonb_build_object('STATUS',case health when 'stale' then 'Urgent' when 'missing' then 'Missing' else 'Needs attention' end,
    'REASON',case health when 'stale' then 'The sync has reached the 36-hour escalation threshold.'
      when 'missing' then 'No completed import with payment coverage is available.'
      else 'The latest import failed, stalled or fell behind schedule.' end,
    'LAST_SUCCESS',success,'CHECKED_THROUGH',coverage);
end $$;
revoke all on function private.dues_mail_data(text,text,int,timestamptz) from public,anon,authenticated,service_role;

create or replace function private.run_dues_notices(deliver boolean default false, at_time timestamptz default now())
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
    -- Wait for coverage instead of sending a summary with incomplete figures.
    if item.kind='dues_digest' and (item.condition<>'current' or
        (item.notice_key like 'month-%' and (select covered at time zone 'America/New_York' from private.paypal_jobs)
          < date_trunc('month',at_time at time zone 'America/New_York'))) then continue; end if;
    run_key := (case when deliver then 'live/' else 'preview/' end)||item.notice_key;
    insert into private.dues_notice_runs(notice_key,observed,condition,audience,queued,review_count)
      select run_key,at_time,item.condition,count(*),0,item.review_count
      from private.dues_notice_recipients where item.kind='dues_digest' or is_admin
      on conflict do nothing;
    if not found then continue; end if;
    total := total+1;
    if deliver then
      insert into public.notification_outbox(event_key,kind,recipient_member_id,recipient_email,subject,body,template_variables)
        select 'dues/'||item.notice_key||'/'||r.id,item.kind,r.id,r.email,item.subject,item.body,
          private.dues_mail_data(item.notice_key,item.condition,item.review_count,at_time)
          from private.dues_notice_recipients r where item.kind='dues_digest' or r.is_admin
        on conflict(event_key) do nothing;
      get diagnostics sent_count = row_count;
      update private.dues_notice_runs set queued=sent_count where notice_key=run_key;
    end if;
  end loop;
  if deliver and private.dues_health(at_time)='current' then
    -- One recovery per administrator and incident, even after repeated healthy polls.
    with runs as (
      insert into private.dues_notice_runs(notice_key,observed,condition,audience,queued)
      select 'live/recovered-'||a.id,at_time,'current',1,1 from private.dues_open_alerts a
      on conflict do nothing returning notice_key
    )
    insert into public.notification_outbox(event_key,kind,recipient_member_id,recipient_email,subject,body,template_variables)
    select 'dues/recovered-'||a.id||'/'||a.recipient_member_id,'dues_import_alert',a.recipient_member_id,
      a.recipient_email,'SNHPC — PayPal sync recovered','PayPal sync is current again.',
      private.dues_mail_data('recovered','current',null,at_time)
    from private.dues_open_alerts a join runs on runs.notice_key='live/recovered-'||a.id;
    get diagnostics sent_count = row_count;
    total := total+sent_count;
  end if;
  return total;
end $$;
create or replace function public.snh_dues_notice_eligible(p_job_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select exists (
    select from public.notification_outbox o
    join private.dues_notice_recipients r on r.id=o.recipient_member_id and r.email=o.recipient_email
    join private.dues_notice_runs n on n.notice_key='live/'||split_part(o.event_key,'/',2)
    where o.id=p_job_id and o.status='sending' and o.delivery_deadline_at>now()
      and n.condition=private.dues_health(now())
      and ((o.kind='dues_digest' and (n.notice_key not like 'live/week-%' or (
        n.condition='current' and n.review_count>0 and n.review_count=(
          select count(*) from private.paypal_series where classification in ('review','hold') or missing_renewal)
        and o.body=private.dues_reminder_text(n.review_count,(
          select min(last_at at time zone 'America/New_York')::date from private.paypal_series
          where classification in ('review','hold') or missing_renewal))
      ))) or (o.kind='dues_import_alert' and r.is_admin
        and (exists(select from private.dues_notice_plan(now()) p where p.kind=o.kind
          and p.notice_key=split_part(o.event_key,'/',2)) or (n.condition='current' and exists(
            select from private.dues_open_alerts a where a.recipient_member_id=r.id
              and n.notice_key='live/recovered-'||a.id)))))
  )
$$;
