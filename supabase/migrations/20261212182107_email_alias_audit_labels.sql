begin;

create or replace function public.snh_save_alias(p_address text, p_member uuid, p_destination text, p_label text,
  p_enabled boolean, p_confirm boolean, p_revision uuid, p_actor uuid, p_webmaster boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
declare old private.snh_email_aliases; updated private.snh_email_aliases; changed boolean; audit_event text; old_name text; updated_name text;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_address,0));
  select * into old from private.snh_email_aliases where address=p_address for update;
  if old.revision is distinct from p_revision then return false; end if;
  if (old.destination is not null or p_destination is not null or p_confirm) and not p_webmaster then
    return false;
  end if;
  if nullif(p_destination,'') is not null and not private.snh_forward_destination_valid(p_destination) then return false; end if;
  if p_destination is null and p_member is not null and not exists (
    select 1 from private.snh_alias_members() where id=p_member
  ) and (p_enabled or old.member_id is distinct from p_member) then return false; end if;
  if p_destination is null and p_member is null and (p_enabled or old.address is null) then return false; end if;
  if p_destination is not null and p_member is not null then return false; end if;

  if p_destination = '' then
    if old.destination is null then return false; end if;
    p_destination := old.destination;
  end if;
  changed := old.destination is distinct from p_destination or old.member_id is distinct from p_member;
  if p_confirm and (changed or old.tested_at is null or old.revision is distinct from p_revision) then return false; end if;
  if p_destination is not null and (changed or (old.confirmed_at is null and not p_confirm)) then
    p_enabled := false;
  end if;

  insert into private.snh_email_aliases(address,member_id,destination,label,enabled,tested_at,confirmed_at)
  values(p_address,p_member,p_destination,p_label,p_enabled,
    case when not changed then old.tested_at end,
    case when p_confirm then now() when not changed then old.confirmed_at end)
  on conflict(address) do update set member_id=excluded.member_id,destination=excluded.destination,
    label=excluded.label,enabled=excluded.enabled,tested_at=excluded.tested_at,confirmed_at=excluded.confirmed_at,
    revision=case when changed or old.enabled is distinct from excluded.enabled then gen_random_uuid() else old.revision end,
    configured_at=case when changed or old.enabled is distinct from excluded.enabled then now() else old.configured_at end
  returning * into updated;

  select nullif(btrim(m.display_name),'') into old_name from public.members m where m.id=old.member_id;
  select nullif(btrim(m.display_name),'') into updated_name from public.members m where m.id=updated.member_id;
  audit_event := case
    when old.address is null then 'assigned'
    when changed and updated.member_id is null and updated.destination is null then 'unassigned'
    when changed and old.member_id is null and old.destination is null then 'assigned'
    when changed then 'reassigned'
    when old.enabled is distinct from updated.enabled then case when updated.enabled then 'enabled' else 'disabled' end
    else 'saved' end;

  insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,old_data,new_data,metadata)
  values('operations','alias_saved',p_actor,'email_alias',p_address,
    case when old.address is not null then jsonb_build_object('enabled',old.enabled,'member_id',old.member_id,
      'external',old.destination is not null,'confirmed',old.confirmed_at is not null) else '{}'::jsonb end,
    jsonb_build_object('enabled',updated.enabled,'member_id',updated.member_id,
      'external',updated.destination is not null,'destination_changed',changed,'confirmed',updated.confirmed_at is not null),
    jsonb_build_object('alias_event',audit_event,'alias_destination_labels',
      jsonb_build_object('before',old_name,'after',updated_name)));
  return true;
end;
$$;

create or replace function public.snh_audit_history_for_admin(
  p_module text default null,
  p_limit integer default 50,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null,
  p_show_automated boolean default false
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_rows jsonb;
begin
  if not exists (
    select 1
    from public.members m
    join public.member_roles mr on mr.member_id = m.id
    where m.user_id = auth.uid() and mr.role_slug = 'club_admin'
  ) then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  if p_limit is null or p_limit < 1 or p_limit > 100
     or p_show_automated is null
     or (p_before_created_at is null) <> (p_before_id is null)
     or length(coalesce(p_module, '')) > 80 then
    raise exception 'invalid audit history request' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(
    to_jsonb(page) || jsonb_build_object('record_label', coalesce(
      case page.entity_type
        when 'event' then (select e.title from public.events e where e.id::text = page.entity_id)
        when 'game' then (select g.title from public.games g where g.id::text = page.entity_id)
        when 'game_sale_listing' then (select g.title from public.games g where g.id::text = page.entity_id)
        when 'game_party_link' then (select g.title from public.games g where g.id::text = page.entity_id)
        when 'game_images_opdb' then (select g.title from public.games g where g.id::text = page.entity_id)
        when 'game_image' then (
          select g.title from public.games g
          where g.id::text = coalesce(
            (select gi.game_id::text from public.game_images gi where gi.id::text = page.entity_id),
            page.new_data->>'game_id', page.new_data->>'gameId',
            page.old_data->>'game_id', page.metadata->>'gameId'
          )
        )
        when 'photo_album' then (select a.title from public.photo_albums a where a.id::text = page.entity_id)
        when 'photo_asset' then (
          select coalesce(nullif(a.caption, ''), nullif(a.original_filename, ''), album.title)
          from public.photo_assets a
          left join public.photo_albums album on album.id = a.album_id
          where a.id::text = page.entity_id
        )
        when 'member_profile' then (
          select coalesce(nullif(m.display_name, ''), nullif(m.email, ''))
          from public.members m where m.id::text = page.entity_id
        )
        when 'member_role' then (
          select coalesce(nullif(m.display_name, ''), nullif(m.email, ''))
          from public.members m
          where m.id::text = coalesce(page.new_data->>'member_id', page.old_data->>'member_id')
        )
        when 'membership' then (
          select coalesce(nullif(m.display_name, ''), nullif(m.email, ''))
          from public.members m
          where m.id::text = coalesce(page.new_data->>'member_id', page.old_data->>'member_id')
        )
        when 'pinballmap_ingest' then 'Pinball Map sync'
        when 'membership_snapshot' then 'Membership snapshot'
        else null
      end,
      nullif(page.new_data->>'title', ''), nullif(page.old_data->>'title', ''),
      nullif(page.new_data->>'caption', ''), nullif(page.old_data->>'caption', ''),
      nullif(page.new_data->>'original_filename', ''), nullif(page.old_data->>'original_filename', '')
    )) || case when page.entity_type = 'game_party_link' then jsonb_build_object(
      'owner_labels', jsonb_build_object(
        'before', (select nullif(p.display_name, '') from public.owner_parties p
                   where p.id::text = page.old_data->>'partyId'),
        'after', (select nullif(p.display_name, '') from public.owner_parties p
                  where p.id::text = page.new_data->>'partyId')
      )
    ) when page.entity_type = 'email_alias' and page.action = 'alias_saved'
      and not (coalesce(page.metadata,'{}'::jsonb) ? 'alias_event')
      and page.new_data->>'member_id' is not null then jsonb_build_object(
        'current_destination_label', (select nullif(btrim(m.display_name),'') from public.members m
                                      where m.id::text = page.new_data->>'member_id')
    ) else '{}'::jsonb end order by page.created_at desc, page.id desc), '[]'::jsonb)
  into v_rows
  from (
    select al.id, al.created_at, al.module, al.action,
           al.entity_type, al.entity_id, al.old_data, al.new_data, al.metadata,
           al.actor_user_id,
           coalesce(nullif(m.display_name, ''), nullif(m.email, ''),
                    al.actor_user_id::text, 'System') as actor_label
    from public.audit_log al
    left join public.members m on m.user_id = al.actor_user_id
    where (p_module is null or al.module = p_module)
      and (p_show_automated or not (
        coalesce(al.metadata @> '{"automated":true}'::jsonb,false)
        or (al.module = 'games' and al.action = 'import' and al.entity_type = 'pinballmap_ingest'
        and al.new_data @> '{"updates_count": 0, "creates_count": 0}'::jsonb)
      ))
      and (p_before_created_at is null
           or (al.created_at, al.id) < (p_before_created_at, p_before_id))
    order by al.created_at desc, al.id desc
    limit p_limit
  ) page;

  return v_rows;
end;
$$;

commit;
