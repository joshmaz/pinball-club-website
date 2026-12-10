begin;

create or replace function private.snh_queue_inbox_alert()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.notification_outbox
    (event_key, kind, recipient_member_id, recipient_email, subject, body, template_variables)
  select 'inbound_email:' || new.id::text || ':' || recipient.member_id::text,
    'inbound_email', recipient.member_id, recipient.email,
    'Club ' || recipient.mailboxes || ': ' ||
    coalesce(nullif(left(btrim(regexp_replace(coalesce(new.subject, ''),
      '[[:space:][:cntrl:]]+', ' ', 'g')), 120), ''), 'New message (no subject)'),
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

commit;
