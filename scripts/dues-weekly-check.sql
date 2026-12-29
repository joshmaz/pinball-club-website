-- Roll back all fixtures. Never call the dispatcher.
begin;
do $$
declare
  monday timestamptz := '2026-12-28 13:35+00';
  first_monday timestamptz := '2027-02-01 13:35+00';
  receipt bigint;
  msg record;
  j uuid := gen_random_uuid();
  before_count integer;
begin
  if not exists(select from pg_trigger where tgname='mask_new_paypal' and tgrelid='private.paypal_events'::regclass)
    then raise exception 'Masked staging required'; end if;
  select count(*) into before_count from public.notification_outbox;
  update private.paypal_jobs set succeeded=monday,covered=monday-interval '3 hours',job_id=null,failed_at=null;
  if not exists(select from private.paypal_series where classification in ('hold','review') or missing_renewal)
    and exists(select from private.dues_notice_plan(monday)) then raise exception 'Empty reminder'; end if;
  insert into private.paypal_events(account,txn,code,status,initiated,updated,gross,currency)
    values ('sample','weekly-test','T0000','S',monday-interval '3 days',monday,40,'USD') returning event_id into receipt;
  select * into strict msg from private.dues_notice_plan(monday) where kind='dues_digest';
  if not (private.dues_mail_data(msg.notice_key,'current',msg.review_count,monday) ?& array['PENDING','OLDEST'])
    then raise exception 'Missing reminder variables'; end if;
  if msg.notice_key<>'week-2026-12-28' or msg.review_count<1 or msg.body ~ '[@$]'
    then raise exception 'Invalid reminder'; end if;
  if exists(select from private.dues_notice_plan(monday-interval '1 hour') where kind='dues_digest')
    or exists(select from private.dues_notice_plan(monday+interval '1 hour') where kind='dues_digest')
    then raise exception 'Wrong time'; end if;
  if private.run_dues_notices(false,monday)<>1 or private.run_dues_notices(false,monday)<>0 then
    raise exception 'Duplicate reminder'; end if;
  insert into private.dues_notice_runs values ('live/'||msg.notice_key,now(),'current',1,1,msg.review_count);
  insert into public.notification_outbox(id,kind,subject,body,recipient_member_id,recipient_email,status,event_key)
    select j,'dues_digest',msg.subject,msg.body,id,email,'sending','dues/'||msg.notice_key||'/'||id
    from private.dues_notice_recipients limit 1;
  update private.paypal_jobs set succeeded=now(),covered=now()-interval '3 hours';
  if not public.snh_dues_notice_eligible(j) then raise exception 'Expected current reminder'; end if;
  delete from private.paypal_events where event_id=receipt;
  if public.snh_dues_notice_eligible(j) then raise exception 'Obsolete reminder still eligible'; end if;
  update private.paypal_jobs set succeeded=first_monday,covered=first_monday-interval '3 hours';
  select * into strict msg from private.dues_notice_plan(first_monday) where kind='dues_digest';
  if private.dues_mail_data(msg.notice_key,'current',0,first_monday)->>'MONTH' is distinct from 'January 2027'
    then raise exception 'Wrong summary month'; end if;
  if private.dues_mail_data('stale','stale',null,first_monday)->>'STATUS' is distinct from 'Urgent'
    then raise exception 'Missing escalation'; end if;
  update private.paypal_jobs set last_counts='{"added":2,"changed":1}';
  if not private.dues_mail_data('recovered','current',null,first_monday) @> '{"ADDED":"2","UPDATED":"1"}'
    then raise exception 'Wrong recovery totals'; end if;
  if msg.notice_key<>'month-2027-02' or msg.subject not like '%January 2027%' or msg.body not like '%Linked website accounts%'
    then raise exception 'Monthly precedence failed'; end if;
  if exists(select from private.dues_notice_plan(first_monday+interval '7 days') where kind='dues_digest')
    then raise exception 'Stale reminder'; end if;
  if (select count(*) from public.notification_outbox)<>before_count+1 then raise exception 'Unexpected queued notices'; end if;
end $$;
rollback;
