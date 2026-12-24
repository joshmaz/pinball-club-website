-- Render at enqueue for previews and again inside the first atomic claim.
-- A retry must retain the same payload for the provider idempotency key.
create function private.snh_prepare_signup_notice()
returns trigger language plpgsql set search_path = '' as $$
declare
  account_id uuid := split_part(new.event_key, ':', 2)::uuid;
  account_email text;
  account_name text;
begin
  if tg_op = 'INSERT' then
    new.available_at := greatest(new.available_at, now() + interval '10 minutes');
  elsif old.attempts <> 0 or new.attempts <> 1 or new.status <> 'sending' then
    return new;
  end if;

  select btrim(m.email), coalesce(
    nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''),
    nullif(btrim(m.display_name), ''))
  into account_email, account_name
  from public.members m where m.id = account_id;
  if nullif(account_email, '') is null then
    return new;
  end if;
  -- The hosted template has a fixed Name field. Use the dispatcher's
  -- plain-text path when there is no name to show.
  if account_name ~ '@' or account_name !~ '[^[:space:]]' then
    account_name := null;
  end if;
  new.template_variables := case when account_name is not null then
    jsonb_build_object('NEW_USER_NAME', account_name, 'NEW_USER_EMAIL', account_email) end;
  new.body := E'A new website account was created for the SNH Pinball Club.\n\n' ||
    E'You received this notice because your website role includes membership-management access.\n\n' ||
    coalesce('Name: ' || account_name || E'\n', '') ||
    'Email: ' || account_email || E'\n\n' ||
    'No action is needed. This notice does not confirm or change paid membership status.';
  return new;
end;
$$;
revoke all on function private.snh_prepare_signup_notice() from public, anon, authenticated;

create trigger snh_prepare_signup_notice
before insert or update of attempts on public.notification_outbox
for each row when (new.kind = 'member_signup' and new.event_key like 'member_signup:%')
execute function private.snh_prepare_signup_notice();
