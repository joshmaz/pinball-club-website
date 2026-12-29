-- Retire only the spreadsheet intake. Do not delete ledger payments, links, holds or decisions.
-- Reject an unconverted installation or a changed receipt set.
set local lock_timeout = '5s';
select pg_advisory_xact_lock(73618021);
lock table private.dues_receipts in access exclusive mode;
create temp table coverage_before on commit drop as table private.dues_coverage;

do $$
declare
  j bigint;
begin
  if to_regclass('dues_book.payment') is not null then
    if (select count(*) from private.dues_receipts)<>232
      or exists(select from (select d.payer_email,d.received,count(p.id) hits from private.dues_receipts d left join dues_book.payment p on p.email=d.payer_email and p.origin='paypal' and p.code='T0002' and date_trunc('second',p.paid at time zone 'America/Los_Angeles')=d.received group by 1,2) m where hits<>1)
      or (select count(distinct p.id) from private.dues_receipts d join dues_book.payment p
          on p.email=d.payer_email and p.origin='paypal' and p.code='T0002'
          and date_trunc('second',p.paid at time zone 'America/Los_Angeles')=d.received)<>232
    then raise exception 'CSV history does not match the verified ledger'; end if;
    drop view dues_book.previous_coverage;
    -- The payer registry holds account links and reviewer choices. Refresh its legacy date cache.
    update private.dues_payers p set last_received=(
      select max(c.received) from coverage_before c where c.email=p.email)
      where exists(select from private.dues_receipts d where d.payer_email=p.email);
  elsif to_regclass('dues_stage.payment') is not null and
    exists(select from pg_trigger where tgname='mask_new_paypal' and tgrelid='private.paypal_events'::regclass)
  then
    if exists(select from private.dues_receipts where payer_email not like '%@example.test')
      then raise exception 'Unexpected non-fixture receipt'; end if;
    drop view dues_stage.previous_coverage;
    update private.dues_payers p set last_received=null
      where exists(select from private.dues_receipts d where d.payer_email=p.email);
  else
    raise exception 'A verified unified ledger is required';
  end if;
  select jobid into j from cron.job where jobname='snh-dues-reconciliation-retention';
  if j is not null then perform cron.unschedule(j); end if;
end $$;

CREATE OR REPLACE FUNCTION public.snh_paypal_review(p_anchor bigint DEFAULT NULL::bigint, p_revision text DEFAULT NULL::text, p_kind text DEFAULT NULL::text, p_split jsonb DEFAULT '[]'::jsonb, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if auth.uid() is null or public.snh_member_has_effective_role('membership_admin') is not true then
    raise exception 'Membership administrator required' using errcode='42501';
  end if;
  if p_anchor is not null then
    perform private.decide_paypal(p_anchor,p_revision,p_kind,p_split,p_reason,auth.uid());
  end if;
  return (select coalesce(jsonb_agg((to_jsonb(s)-'sig'-'email') || jsonb_build_object(
    'payer',case when s.email like '%@example.invalid' then 'Masked payer '||left(s.email,8) else s.email end,
    'history',(select coalesce(jsonb_agg(jsonb_build_object('kind',h.kind,'at',h.decided,
      'start',h.coverage_start,'months',h.months_paid,'rate',h.monthly_rate,'reason',h.reason,'actor',h.actor,'split',h.split) order by h.id desc),'[]')
      from private.paypal_decisions h where h.anchor=s.anchor))
    order by s.last_at desc),'[]') from private.paypal_series s);
end $function$;

CREATE OR REPLACE FUNCTION public.snh_paypal_status()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if public.snh_member_has_effective_role('membership_admin') is not true then
    raise exception 'Membership administrator required' using errcode='42501';
  end if;
  return (select jsonb_build_object('success',succeeded,'through',covered,'lastFailure',failed_at,
    'failure',failure,'running',job_id is not null and started>now()-interval '10 minutes',
    'timeout',job_id is not null and started<=now()-interval '10 minutes',
    'checked',batch_count,'counts',last_counts,
    'total',(select count(*) from private.paypal_events))
    from private.paypal_jobs);
end $function$;

drop function public.snh_reconcile_dues(text,text,timestamp[],uuid,text,text,date,boolean);
drop view private.paypal_comparison;
drop table private.dues_receipts;

do $$
begin
  if exists((table coverage_before except all table private.dues_coverage)
    union all (table private.dues_coverage except all table coverage_before))
    then raise exception 'Dues coverage changed'; end if;
end $$;
