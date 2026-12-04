begin;

alter table public.member_roles
  drop constraint member_roles_canonical_role,
  add constraint member_roles_canonical_role check (role_slug in (
    'club_admin', 'membership_editor', 'membership_admin',
    'events_editor', 'events_admin', 'photos_editor', 'photos_admin',
    'games_editor', 'games_admin', 'publishing_editor', 'publishing_admin', 'game_coordinator', 'inbox_member'
  ));

create or replace function public.snh_is_assignable_member_role(p_role_slug text)
returns boolean language sql stable set search_path = public as $$
  select coalesce(btrim(lower(p_role_slug)), '') = any (array[
    'club_admin', 'membership_editor', 'membership_admin',
    'events_editor', 'events_admin', 'photos_editor', 'photos_admin',
    'games_editor', 'games_admin', 'publishing_editor', 'publishing_admin', 'game_coordinator', 'inbox_member'
  ]::text[]);
$$;
revoke all on function public.snh_is_assignable_member_role(text) from public;
grant execute on function public.snh_is_assignable_member_role(text) to authenticated;

-- The public caller-scoped helper delegates to this existing private predicate.
-- Update that one hierarchy so Auth, notifications, and volunteer statistics
-- recognize the new assignments consistently.
create or replace function private.snh_member_has_effective_role(p_member_id uuid, p_required_role text)
returns boolean language sql stable security definer set search_path = '' as $$
  with recursive role_catalog(role_slug, inherited_by) as (
    values
      ('club_admin'::text, null::text),
      ('membership_admin', 'club_admin'),
      ('membership_editor', 'membership_admin'),
      ('events_admin', 'club_admin'),
      ('events_editor', 'events_admin'),
      ('photos_admin', 'club_admin'),
      ('photos_editor', 'photos_admin'),
      ('games_admin', 'club_admin'),
      ('games_editor', 'games_admin'),
      ('publishing_admin', 'club_admin'),
      ('publishing_editor', 'publishing_admin'),
      ('game_coordinator', 'club_admin'),
      ('inbox_member', 'club_admin')
  ), effective_roles(role_slug) as (
    select catalog.role_slug
    from public.members m
    join public.member_roles assignment on assignment.member_id=m.id
    join role_catalog catalog on catalog.role_slug=assignment.role_slug
    where m.id=p_member_id
    union
    select catalog.role_slug from effective_roles superior
    join role_catalog catalog on catalog.inherited_by=superior.role_slug
  )
  select exists (
    select 1 from effective_roles effective
    where effective.role_slug=p_required_role or p_required_role='website_volunteer'
  );
$$;
revoke all on function private.snh_member_has_effective_role(uuid,text)
  from public,anon,authenticated,service_role;

-- Role delegation is separate from ordinary membership upkeep.
-- Both existing grant/revoke RPCs call this target-specific helper.
create or replace function public.snh_member_can_assign_role(p_role_slug text)
returns boolean language sql stable security definer set search_path = public as $$
  select public.snh_is_assignable_member_role(p_role_slug)
    and exists (
      select 1 from public.member_roles mr
      join public.members m on m.id = mr.member_id
      where m.user_id = auth.uid()
        and (
          mr.role_slug = 'club_admin'
          or (
            mr.role_slug = 'membership_admin'
            and btrim(lower(p_role_slug)) not in ('club_admin', 'membership_admin', 'inbox_member')
          )
        )
    );
$$;
revoke all on function public.snh_member_can_assign_role(text) from public;
grant execute on function public.snh_member_can_assign_role(text) to authenticated;

alter table public.notification_outbox
  drop constraint if exists notification_outbox_kind_check;
alter table public.notification_outbox
  add constraint notification_outbox_kind_check
  check (kind in (
    'member_signup',
    'pinballmap_failure',
    'pinballmap_game_changes',
    'club_note_created',
    'member_confirmation_reminder',
    'member_welcome',
    'member_role_granted',
    'member_role_revoked',
    'full_access_activated',
    'full_access_deactivated',
    'inbound_email'
  ));

create table private.snh_inbox_alert_routes (
  address text primary key check (address in (
    'info@snhpinballclub.com', 'support@snhpinballclub.com', 'webmaster@snhpinballclub.com'
  )),
  member_id uuid references public.members(id) on delete set null,
  configured_at timestamptz not null default now()
);

insert into private.snh_inbox_alert_routes (address) values
  ('info@snhpinballclub.com'), ('support@snhpinballclub.com'), ('webmaster@snhpinballclub.com');

create function private.snh_inbox_alert_members()
returns table (member_id uuid, name text, email text)
language sql stable security definer set search_path = '' as $$
  select m.id,
    coalesce(nullif(btrim(concat_ws(' ', m.first_name, m.last_name)), ''),
      nullif(btrim(m.display_name), ''), btrim(u.email)),
    btrim(u.email)
  from public.members m join auth.users u on u.id = m.user_id
  where private.snh_member_has_effective_role(m.id, 'inbox_member')
    and u.email_confirmed_at is not null and u.deleted_at is null and not u.is_anonymous
    and (u.banned_until is null or u.banned_until <= now())
    and btrim(u.email) ~* '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
    and lower(btrim(u.email)) not in (select address from private.snh_inbox_alert_routes);
$$;

create function public.snh_inbox_alert_settings(p_editable boolean)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'routes', (select jsonb_agg(jsonb_build_object(
      'address', route.address, 'member_id', route.member_id, 'name', candidate.name
    ) order by route.address)
    from private.snh_inbox_alert_routes route
    left join private.snh_inbox_alert_members() candidate using (member_id)),
    'candidates', case when p_editable then coalesce((
      select jsonb_agg(to_jsonb(candidate) order by lower(candidate.name), candidate.member_id)
      from private.snh_inbox_alert_members() candidate
    ), '[]'::jsonb) else '[]'::jsonb end,
    'editable', p_editable
  );
$$;

create function public.snh_set_inbox_alert_recipient(p_address text, p_member_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from private.snh_inbox_alert_routes where address = p_address)
    or (p_member_id is not null and not exists (
      select 1 from private.snh_inbox_alert_members() where member_id = p_member_id
    ))
  then return false;
  end if;
  update private.snh_inbox_alert_routes
    set member_id = p_member_id, configured_at = clock_timestamp()
    where address = p_address and member_id is distinct from p_member_id;
  return true;
end;
$$;

create function private.snh_inbox_recipients(p_recipients text[], p_received_at timestamptz)
returns table (member_id uuid, email text)
language sql stable security definer set search_path = '' as $$
  select distinct candidate.member_id, candidate.email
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

create function private.snh_queue_inbox_alert()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.notification_outbox
    (event_key, kind, recipient_member_id, recipient_email, subject, body)
  select 'inbound_email:' || new.id::text || ':' || recipient.member_id::text,
    'inbound_email', recipient.member_id, recipient.email,
    'New mail in Club Inbox',
    'A new message is ready for review in Club Inbox.' || chr(10) || chr(10) ||
    'https://www.snhpinballclub.com/members.html?panel=inbox'
  from private.snh_inbox_recipients(new.recipients, new.received_at) recipient
  on conflict (event_key) do nothing;
  return new;
end;
$$;

create trigger snh_queue_inbox_alert
after update of classification on public.snh_inbound_email
for each row when (
  old.classification = 'pending' and new.classification in ('message', 'reply')
  and new.reviewed_at is null
)
execute function private.snh_queue_inbox_alert();

create function public.snh_inbox_alert_still_needed(p_job_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.notification_outbox job
    join public.snh_inbound_email mail
      on mail.id = case when job.kind = 'inbound_email'
        then split_part(job.event_key, ':', 2)::bigint end
    cross join lateral private.snh_inbox_recipients(mail.recipients, mail.received_at) recipient
    where job.id = p_job_id and job.kind = 'inbound_email'
      and mail.reviewed_at is null
      and recipient.member_id = job.recipient_member_id
      and recipient.email = job.recipient_email
  );
$$;

revoke all on function private.snh_inbox_alert_members(),
  private.snh_inbox_recipients(text[], timestamptz), private.snh_queue_inbox_alert()
  from public, anon, authenticated, service_role;
revoke all on function public.snh_inbox_alert_settings(boolean),
  public.snh_set_inbox_alert_recipient(text, uuid), public.snh_inbox_alert_still_needed(uuid)
  from public, anon, authenticated;
grant execute on function public.snh_inbox_alert_settings(boolean),
  public.snh_set_inbox_alert_recipient(text, uuid), public.snh_inbox_alert_still_needed(uuid)
  to service_role;

commit;
