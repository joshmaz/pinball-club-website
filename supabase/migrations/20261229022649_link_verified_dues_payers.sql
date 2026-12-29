-- Staging masks the historical ledger and does not install the raw 2026 table.
do $$
begin
  if to_regclass('private.dues_history_2026') is null then
    create view private.dues_payment_identities with (security_invoker=true) as
      select email,payer_id from private.paypal_events;
  else
    create view private.dues_payment_identities with (security_invoker=true) as
      select email,payer_id from private.paypal_events
      union all select payer_email,payer_id from private.dues_history_2026;
  end if;
end $$;

-- Only a confirmed sign-in address can authorize an automatic match.
-- Other profile addresses can veto one, never establish it.
create view private.dues_link_candidates with (security_invoker=true) as
with accounts as (
  select m.id,lower(trim(u.email)) email,lower(trim(m.email)) profile,
         lower(trim(c.email)) contact,u.email_confirmed_at is not null
           and u.deleted_at is null and (u.banned_until is null or u.banned_until<=now()) verified
    from public.members m join auth.users u on u.id=m.user_id
    left join private.dues_payment_contacts c on c.user_id=m.user_id
), individual as (
  select email,max(received) last_received
    from private.dues_coverage
   where email is not null and email=lower(trim(email))
   group by email
  having bool_and(kind in ('dues','special') and member_id is null)
), unique_payers as (
  select lower(trim(email)) email from private.dues_payment_identities
   group by lower(trim(email))
  having count(distinct payer_id)=1 and bool_and(nullif(trim(payer_id),'') is not null)
)
select d.email,a.id member_id,d.last_received
  from individual d join unique_payers i using(email)
  join accounts a on a.email=d.email and a.verified
 where not exists(select from accounts x where x.id<>a.id and d.email in (x.email,x.profile,x.contact))
   and not exists(select from private.dues_review h where lower(trim(h.payer_email))=d.email)
   and not exists(select from private.dues_payers p where lower(trim(p.email))=d.email or p.member_id=a.id);

revoke all on private.dues_payment_identities,private.dues_link_candidates from public,anon,authenticated,service_role;

create function private.link_verified_dues_payers() returns integer
language plpgsql set search_path='' as $$
declare added integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(73618021);
  insert into private.dues_payers(email,member_id,last_received)
    select email,member_id,last_received from private.dues_link_candidates
    order by email limit (select greatest(0,2000-count(*)) from private.dues_payers)
    on conflict(email) do nothing;
  get diagnostics added=row_count;
  return added;
end $$;
revoke all on function private.link_verified_dues_payers() from public,anon,authenticated,service_role;

-- Recheck after imports and sign-ups, before the :35 notice planner.
select cron.schedule('snh-dues-account-links','25 * * * *','select private.link_verified_dues_payers();');
