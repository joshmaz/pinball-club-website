create or replace view private.dues_coverage with (security_invoker=true) as
with payments as (
  select e.event_id,e.initiated,e.email,e.payer_name,s.classification,s.split,s.coverage_start,
    s.months_paid,s.source,s.anchor,
    min(e.event_id) over (partition by e.account,coalesce('payer:'||e.payer_id,
      'email:'||e.email,'event:'||e.event_id)) as account_key
  from private.paypal_series s
  cross join lateral unnest(s.event_ids) ids(id)
  join private.paypal_events e on e.event_id=ids.id
), addresses as (
  select email,min(account_key) account_key,count(distinct account_key)>1 ambiguous
    from payments where email is not null group by email
), credits as (
  select 'paypal:'||e.account_key payer_key,
    case when e.classification='family' then (share->>'member')::uuid
         when not coalesce(a.ambiguous,false) then p.member_id end member_id,
    case when e.classification='family' then 'family:'||e.account_key||':'||lower(trim(share->>'roster'))
         else 'paypal:'||e.account_key end roster_key,
    case when e.classification='family' then share->>'roster'
         else coalesce(e.payer_name,p.roster_name,'PayPal group #'||e.anchor) end as label,
    e.email, (e.initiated at time zone 'America/New_York')::date received,
    e.coverage_start, e.months_paid, (e.source='subscription' or e.classification='family'
      or coalesce(p.review_enabled,false)) monitored,
    e.classification as kind, e.event_id, e.source='subscription' as subscription
  from payments e
  left join addresses a on a.email=e.email
  left join private.dues_payers p on p.email=e.email
  left join lateral jsonb_array_elements(case when e.classification='family' then e.split else '[]'::jsonb end) share on true
  where e.classification in ('dues','special','family')
    and (e.classification<>'family' or share is not null)
  union all
  select coalesce('paypal:'||a.account_key,'member:'||p.member_id,'manual:'||p.email),p.member_id,
    coalesce('paypal:'||a.account_key,'manual:'||p.email),p.roster_name,
    p.email,d.received::date,null,null,p.review_enabled,'manual',null,false
  from private.dues_receipts d join private.dues_payers p on p.email=d.payer_email
  left join addresses a on a.email=p.email and not a.ambiguous
  where not exists (
    select from private.paypal_events e where e.email=d.payer_email and d.received in (
      date_trunc('second',e.initiated at time zone 'America/Los_Angeles'),
      date_trunc('second',e.initiated at time zone 'America/New_York')))
    and not (p.email like '%@example.test' and exists (
      select from pg_trigger where tgrelid='private.paypal_events'::regclass
        and tgname='mask_new_paypal' and not tgisinternal))
)
select * from credits;
