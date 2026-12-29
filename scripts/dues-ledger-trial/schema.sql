-- One frozen rehearsal. Run only in masked staging, outside the migration chain.
-- The loader wraps schema creation, data and validation in one transaction.
do $$
begin
  if not exists(select from pg_trigger where tgrelid='private.paypal_events'::regclass
    and tgname='mask_new_paypal' and not tgisinternal)
  then raise exception 'Masked staging only'; end if;
end $$;
create schema dues_trial_2026;
revoke all on schema dues_trial_2026 from public,anon,authenticated,service_role;
set local search_path=dues_trial_2026,pg_catalog;
create table contact(
  address int primary key, member int, review_enabled boolean not null, coverage_through date
);
create table payment(
  tx int primary key, payer int not null, address int not null, agreement int, code text not null,
  received date not null, gross int not null check(gross>0), dues int not null check(dues between 0 and gross),
  kind text not null check(kind in ('dues','special','family','gift','other','outside')),
  extra_kind text, decision int, monthly_rate int,
  check((dues>0)=(kind in ('dues','special','family')))
);
create table allocation(
  tx int references payment, person int not null, starts date not null, months int not null check(months>0),
  cents int not null check(cents>0), monitored boolean not null, primary key(tx,person)
);
create table baseline(
  payer int not null, old_person int not null, person int not null, member int, received date not null,
  starts date not null, months int not null, monitored boolean not null
);
create view coverage with (security_invoker=true) as
  select p.payer,a.person,case when p.kind<>'family' then c.member end member,
    p.received,a.starts,a.months,a.monitored
  from payment p join allocation a using(tx) left join contact c using(address);
create view differences with (security_invoker=true) as
  with old as (select person,member,received,starts,months,monitored from baseline),
       new as (select person,member,received,starts,months,monitored from coverage)
  select 'missing' direction,* from (table old except all table new) m
  union all select 'additional',* from (table new except all table old) a;
create view monthly with (security_invoker=true) as
  with dates as (
    select least((d+interval '1 month')::date-1,date '2026-12-28') cutoff
    from generate_series(timestamp '2026-01-01',timestamp '2026-12-01',interval '1 month') d
  ), combined as (
    select 'before' version,payer,old_person person,member,starts,months from baseline
    union all select 'after',payer,person,member,starts,months from coverage
  )
  select cutoff,version,count(distinct payer) payers,
    count(distinct coalesce(-member,person)) covered,count(distinct member) linked,
    count(distinct person) filter(where member is null) unlinked
  from dates join combined on starts<=cutoff and starts+make_interval(months=>months)>cutoff
  group by cutoff,version;
revoke all on all tables in schema dues_trial_2026 from public,anon,authenticated,service_role;
alter table dues_trial_2026.baseline add column sample_id bigint generated always as identity primary key;
