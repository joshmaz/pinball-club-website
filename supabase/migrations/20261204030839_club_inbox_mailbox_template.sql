begin;

create function private.snh_inbox_routed_mailboxes(p_recipients text[], p_received_at timestamptz)
returns table (member_id uuid, email text, mailbox text)
language sql stable security definer set search_path = '' as $$
  select candidate.member_id, candidate.email, initcap(split_part(route.address, '@', 1))
  from private.snh_inbox_alert_routes route
  join private.snh_inbox_alert_members() candidate using (member_id)
  where route.configured_at <= p_received_at
    and exists (
      select 1 from unnest(p_recipients) as recipient(address)
      where route.address = lower(btrim(coalesce(
        substring(recipient.address from '<([^<>]+)>[[:space:]]*$'), recipient.address
      )))
    );
$$;

create or replace function private.snh_inbox_recipients(p_recipients text[], p_received_at timestamptz)
returns table (member_id uuid, email text)
language sql stable security definer set search_path = '' as $$
  select distinct route.member_id, route.email
  from private.snh_inbox_routed_mailboxes(p_recipients, p_received_at) route;
$$;

create or replace function private.snh_queue_inbox_alert()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.notification_outbox
    (event_key, kind, recipient_member_id, recipient_email, subject, body, template_variables)
  select 'inbound_email:' || new.id::text || ':' || recipient.member_id::text,
    'inbound_email', recipient.member_id, recipient.email,
    'New message in Club Inbox',
    'Mailbox: ' || recipient.mailboxes || chr(10) || chr(10) ||
    'A new message is ready for review in Club Inbox.' || chr(10) || chr(10) ||
    'https://www.snhpinballclub.com/members.html?panel=inbox',
    jsonb_build_object('MAILBOX_NAMES', recipient.mailboxes)
  from (
    select route.member_id, route.email, string_agg(route.mailbox, ', ' order by route.mailbox) as mailboxes
    from private.snh_inbox_routed_mailboxes(new.recipients, new.received_at) route
    group by route.member_id, route.email
  ) recipient
  on conflict (event_key) do nothing;
  return new;
end;
$$;

revoke all on function private.snh_inbox_routed_mailboxes(text[], timestamptz)
  from public, anon, authenticated, service_role;

commit;
