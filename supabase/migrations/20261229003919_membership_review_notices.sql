-- Count people using the same month-end coverage and current links as the dashboard.
create function private.dues_month_counts(period_end date)
returns table(members int,prior int,linked int) language sql stable set search_path='' as $$
  with coverage as (
    select coalesce(member_id::text,roster_key) person, member_id,
      coalesce(coverage_start,received) starts,
      coalesce(coverage_start,received)+make_interval(months=>coalesce(months_paid,1)) ends
    from private.dues_coverage
  ), dates as (select date_trunc('month',period_end::timestamp)::date-1 prev)
  select count(distinct person) filter(where period_end>=starts and period_end<ends)::int,
    count(distinct person) filter(where prev>=starts and prev<ends)::int,
    count(distinct member_id) filter(where period_end>=starts and period_end<ends)::int
  from coverage cross join dates
$$;

create function private.dues_summary_text(period_end date,members int,prior int,linked int,pending int,checked timestamptz)
returns text language sql stable set search_path='' as $$
  select concat_ws(chr(10),
    'Southern New Hampshire Pinball Club', '',
    to_char(period_end,'FMMonth YYYY')||' membership at month end',
    'Members covered — '||members,
    'Previous month — '||prior,
    'Net change — '||case when members>prior then '+' else '' end||(members-prior),
    'Linked website accounts — '||linked,
    'Members without a website link — '||(members-linked),
    'Links reflect current account matches.', '',
    case when pending=0 then 'No payment groups need review.'
      when pending=1 then '1 payment group needs review.' else pending||' payment groups need review.' end,
    'Payments checked through '||to_char(checked at time zone 'America/New_York','Mon DD, YYYY HH12:MI AM')||' ET.', '',
    'Membership management','https://snhpinballclub.com/members.html?panel=member-admin','',
    'Reconcile dues','https://snhpinballclub.com/members.html?panel=member-admin&tab=dues')
$$;

create function private.dues_reminder_subject(pending int) returns text language sql immutable set search_path='' as $$
  select 'SNHPC — '||pending||case when pending=1 then ' payment group needs review' else ' payment groups need review' end
$$;
create function private.dues_reminder_text(pending int,oldest date) returns text language sql stable set search_path='' as $$
  select concat_ws(chr(10),'Southern New Hampshire Pinball Club','',
    case when pending=1 then '1 PayPal payment group needs review.' else pending||' PayPal payment groups need review.' end,
    'Oldest group by last payment — '||to_char(oldest,'Mon DD, YYYY')||'.','',
    'Check what each payment covers in Reconcile dues.',
    'https://snhpinballclub.com/members.html?panel=member-admin&tab=dues')
$$;
revoke all on function private.dues_month_counts(date),private.dues_summary_text(date,int,int,int,int,timestamptz),
  private.dues_reminder_subject(int),private.dues_reminder_text(int,date) from public,anon,authenticated,service_role;

create or replace function private.dues_notice_plan(at_time timestamptz)
returns table(kind text,notice_key text,condition text,review_count integer,subject text,body text)
language plpgsql stable security definer set search_path='' as $$
declare
  j private.paypal_jobs;
  zone_name constant text := 'America/New_York';
  local_time timestamp := at_time at time zone zone_name;
  details text;
  oldest date;
  stats record;
  previous_end date := date_trunc('month',local_time)::date-1;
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
    select count(*),min(last_at at time zone zone_name)::date into review_count,oldest from private.paypal_series
      where classification in ('review','hold') or missing_renewal;
    details := details||'Payment groups needing review — '||review_count::text||'.'||chr(10);
  end if;
  body := details||chr(10)||'Sign in and open Reconcile dues.'||chr(10)||
    'https://www.snhpinballclub.com/members.html?panel=member-admin&tab=dues';
  if extract(day from local_time)=1 and extract(hour from local_time)>=8 then
    kind := 'dues_digest';
    notice_key := 'month-'||to_char(local_time,'YYYY-MM');
    if condition='current' and (j.covered at time zone zone_name)::date>previous_end then
      select * into stats from private.dues_month_counts(previous_end);
      subject := 'SNHPC — '||to_char(previous_end,'FMMonth YYYY')||' membership review';
      body := private.dues_summary_text(previous_end,stats.members,stats.prior,stats.linked,review_count,j.covered);
    else
      subject := 'SNHPC — Monthly membership review pending sync';
      body := 'No current import. Membership counts are unavailable until PayPal catches up.'||chr(10)||
        'Please check Reconcile dues before changing access.'||chr(10)||
        'https://snhpinballclub.com/members.html?panel=member-admin&tab=dues';
    end if;
    return next;
  elsif extract(isodow from local_time)=1 and extract(hour from local_time)=8
    and condition='current' and review_count>0 then
    kind := 'dues_digest';
    notice_key := 'week-'||to_char(local_time,'YYYY-MM-DD');
    subject := private.dues_reminder_subject(review_count);
    body := private.dues_reminder_text(review_count,oldest);
    return next;
  end if;
  if condition<>'current' then
    kind := 'dues_import_alert';
    body := details||chr(10)||'Check the PayPal job before changing membership access.'||chr(10)||
      'https://snhpinballclub.com/members.html?panel=operations&section=jobs';
    notice_key := condition||'-'||coalesce(extract(epoch from j.succeeded)::text,'never');
    subject := case condition when 'stale' then 'Urgent — PayPal sync stale (36-hour threshold)'
      when 'missing' then 'No completed dues import' else 'Check the PayPal import' end;
    return next;
  end if;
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
        and exists(select from private.dues_notice_plan(now()) p where p.kind=o.kind
          and p.notice_key=split_part(o.event_key,'/',2))))
  )
$$;

-- Read-only samples. Never enqueue test mail or disclose actual recipient information.
create function public.snh_operations_dues_samples() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  perform private.snh_require_operations_admin();
  return jsonb_build_array(
    jsonb_build_object('subject','SNHPC — December 2026 membership review',
      'body',private.dues_summary_text('2026-12-31',31,31,11,0,'2027-01-01 08:00+00')),
    jsonb_build_object('subject',private.dues_reminder_subject(2),
      'body',private.dues_reminder_text(2,'2027-01-03')));
end $$;
revoke all on function public.snh_operations_dues_samples() from public,anon;
grant execute on function public.snh_operations_dues_samples() to authenticated;
