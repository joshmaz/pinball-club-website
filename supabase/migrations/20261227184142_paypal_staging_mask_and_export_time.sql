-- Keep the staging shadow ledger pseudonymous, including repeated imports.
create function private.mask_paypal_stage_event() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  salt text;
begin
  select decrypted_secret into strict salt from vault.decrypted_secrets
    where name='snh_paypal_staging_mask';
  new.account := encode(extensions.hmac(new.account,salt,'sha256'),'hex');
  new.txn := encode(extensions.hmac(new.txn,salt,'sha256'),'hex');
  new.ref := encode(extensions.hmac(new.ref,salt,'sha256'),'hex');
  new.payer_id := encode(extensions.hmac(new.payer_id,salt,'sha256'),'hex');
  new.email := encode(extensions.hmac(new.email,salt,'sha256'),'hex') || '@example.invalid';
  return new;
end $$;
revoke all on function private.mask_paypal_stage_event() from public,anon,authenticated,service_role;

do $$
begin
  if exists (select from vault.decrypted_secrets where name='snh_pinballmap_ingest_supabase_url'
    and decrypted_secret='https://eptbdrwmcwogxcjleudv.supabase.co') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32),'hex'),'snh_paypal_staging_mask');
    create trigger mask_existing_paypal before update on private.paypal_events
      for each row execute function private.mask_paypal_stage_event();
    update private.paypal_events set email=email where true;
    drop trigger mask_existing_paypal on private.paypal_events;
    create trigger mask_new_paypal before insert on private.paypal_events
      for each row execute function private.mask_paypal_stage_event();
  end if;
end $$;

-- Historical exports used Pacific wall time. These are comparison candidates only.
create or replace view private.paypal_comparison with (security_invoker=true) as
select e.event_id, e.initiated, e.code, e.status, e.gross, e.currency,
  exists (select 1 from private.dues_receipts d where d.payer_email=e.email
    and d.received in (date_trunc('second',e.initiated at time zone 'America/New_York'),
                       date_trunc('second',e.initiated at time zone 'America/Los_Angeles'))) as manual_match
from private.paypal_events e;
