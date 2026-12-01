-- Skip equal game writes and record the values that actually changed.

create or replace function public.snh_games_upsert(
  p_game_id uuid,
  p_fields jsonb
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old jsonb;
  v_new record;
  v_title text;
  v_slug text;
begin
  if not coalesce(public.snh_member_has_games_access(), false) then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  select to_jsonb(g.*) into v_old from public.games g where g.id = p_game_id for update;
  if v_old is null then
    raise exception 'game not found' using errcode = 'P0002';
  end if;

  v_title := nullif(trim(p_fields->>'title'), '');
  if v_title is not null and v_title is distinct from (v_old->>'title') then
    v_slug := nullif(trim(p_fields->>'slug'), '');
    if v_slug is null then
      v_slug := lower(regexp_replace(v_title, '[^a-zA-Z0-9]+', '-', 'g'));
      v_slug := trim(both '-' from v_slug);
    end if;
    if v_slug is null or v_slug = '' then
      raise exception 'invalid slug' using errcode = '22023';
    end if;
  end if;

  select
    coalesce(v_title, title) as title,
    coalesce(v_slug, slug) as slug,
    coalesce(nullif(trim(p_fields->>'details'), ''), details) as details,
    case when p_fields ? 'imageFilename' then nullif(trim(p_fields->>'imageFilename'), '') else image_filename end as image_filename,
    case when p_fields ? 'releaseDate' then (p_fields->>'releaseDate')::date else release_date end as release_date,
    case when p_fields ? 'manufactureDate' then (p_fields->>'manufactureDate')::date else manufacture_date end as manufacture_date,
    case when p_fields ? 'manufacturer' then nullif(trim(p_fields->>'manufacturer'), '') else manufacturer end as manufacturer,
    case when p_fields ? 'manufacturerFullName' then nullif(trim(p_fields->>'manufacturerFullName'), '') else manufacturer_full_name end as manufacturer_full_name,
    case when p_fields ? 'type' then nullif(trim(p_fields->>'type'), '') else machine_type end as machine_type,
    case when p_fields ? 'display' then nullif(trim(p_fields->>'display'), '') else display_type end as display_type,
    case when p_fields ? 'playerCount' then (p_fields->>'playerCount')::smallint else player_count end as player_count,
    case when p_fields ? 'pinsideUrl' then nullif(trim(p_fields->>'pinsideUrl'), '') else pinside_url end as pinside_url,
    case when p_fields ? 'ipdbUrl' then nullif(trim(p_fields->>'ipdbUrl'), '') else ipdb_url end as ipdb_url,
    case when p_fields ? 'kineticistUrl' then nullif(trim(p_fields->>'kineticistUrl'), '') else kineticist_url end as kineticist_url,
    case when p_fields ? 'opdbId' then nullif(trim(p_fields->>'opdbId'), '') else opdb_id end as opdb_id,
    case when p_fields ? 'opdbMatchedVia' then nullif(trim(p_fields->>'opdbMatchedVia'), '') else opdb_matched_via end as opdb_matched_via,
    case when p_fields ? 'opdbCanonicalName' then nullif(trim(p_fields->>'opdbCanonicalName'), '') else opdb_canonical_name end as opdb_canonical_name
  into v_new
  from public.games
  where id = p_game_id;

  if v_old @> to_jsonb(v_new) then
    return;
  end if;

  update public.games
  set
    title = v_new.title,
    slug = v_new.slug,
    details = v_new.details,
    image_filename = v_new.image_filename,
    release_date = v_new.release_date,
    manufacture_date = v_new.manufacture_date,
    manufacturer = v_new.manufacturer,
    manufacturer_full_name = v_new.manufacturer_full_name,
    machine_type = v_new.machine_type,
    display_type = v_new.display_type,
    player_count = v_new.player_count,
    pinside_url = v_new.pinside_url,
    ipdb_url = v_new.ipdb_url,
    kineticist_url = v_new.kineticist_url,
    opdb_id = v_new.opdb_id,
    opdb_matched_via = v_new.opdb_matched_via,
    opdb_canonical_name = v_new.opdb_canonical_name
  where id = p_game_id;

  perform private.snh_audit_game(
    'update',
    'game',
    p_game_id::text,
    v_old,
    (select to_jsonb(g.*) from public.games g where g.id = p_game_id),
    '{}'::jsonb
  );
end;
$$;

create or replace function public.snh_games_set_manual_at_club(
  p_game_id uuid,
  p_override boolean,
  p_note text default null
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old jsonb;
begin
  if not coalesce(public.snh_member_has_games_access(), false) then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  select to_jsonb(g.*) into v_old from public.games g where g.id = p_game_id for update;
  if v_old is null then
    raise exception 'game not found' using errcode = 'P0002';
  end if;

  if (v_old->>'manual_at_club_override')::boolean is not distinct from p_override
     and v_old->>'manual_at_club_note' is not distinct from nullif(trim(p_note), '') then
    return;
  end if;

  update public.games
  set
    manual_at_club_override = p_override,
    manual_at_club_note = nullif(trim(p_note), '')
  where id = p_game_id;

  perform private.snh_audit_game(
    'update',
    'game',
    p_game_id::text,
    jsonb_build_object('manual_at_club_override', v_old->'manual_at_club_override', 'manual_at_club_note', v_old->'manual_at_club_note'),
    jsonb_build_object('manual_at_club_override', to_jsonb(p_override), 'manual_at_club_note', to_jsonb(nullif(trim(p_note), ''))),
    '{}'::jsonb
  );
end;
$$;

create or replace function public.snh_games_clear_manual_at_club(p_game_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.snh_games_set_manual_at_club(p_game_id, null, null);
end;
$$;

create or replace function public.snh_games_set_party_link (
  p_game_id uuid,
  p_party_id uuid,
  p_party_relationship_public text,
  p_hide_owner_public boolean
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_old jsonb;
  v_rel text;
begin
  if not coalesce(public.snh_member_has_games_access (), false) then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  perform private.snh_require_game_editable(p_game_id);

  select to_jsonb(g.*)
    into v_old
  from public.games g
  where g.id = p_game_id for update;

  if v_old is null then
    raise exception 'game not found' using errcode = 'P0002';
  end if;

  if p_party_id is not null and not exists (select 1 from public.owner_parties p where p.id = p_party_id) then
    raise exception 'party not found' using errcode = 'P0002';
  end if;

  v_rel := nullif(trim(p_party_relationship_public), '');

  if (v_old->>'party_id')::uuid is not distinct from p_party_id
     and v_old->>'party_relationship_public' is not distinct from v_rel
     and (p_hide_owner_public is null or (v_old->>'hide_owner_public')::boolean = p_hide_owner_public) then
    return;
  end if;

  update public.games g
  set
    party_id = p_party_id,
    party_relationship_public = v_rel,
    hide_owner_public = coalesce(p_hide_owner_public, hide_owner_public)
  where g.id = p_game_id;

  perform private.snh_audit_game(
    'update',
    'game_party_link',
    p_game_id::text,
    jsonb_build_object(
      'partyId', v_old->>'party_id',
      'partyRelationshipPublic', v_old->>'party_relationship_public',
      'hideOwnerPublic', v_old->'hide_owner_public'
    ),
    jsonb_build_object(
      'partyId', p_party_id,
      'partyRelationshipPublic', v_rel,
      'hideOwnerPublic', coalesce(p_hide_owner_public, (v_old->>'hide_owner_public')::boolean)
    ),
    '{}'::jsonb
  );
end;
$$;

create or replace function public.snh_games_set_sale_listing(p_game_id uuid, p_listing jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_price int;
  v_notes text;
  v_listed timestamptz;
  v_sold timestamptz;
  v_old public.game_sale_listings%rowtype;
  v_new public.game_sale_listings%rowtype;
begin
  if not coalesce(public.snh_member_has_games_access(), false) then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  v_status := lower(nullif(trim(p_listing->>'status'), ''));
  if v_status is null then
    raise exception 'status required' using errcode = '22023';
  end if;

  v_price := (p_listing->>'asking_price_cents')::int;
  v_notes := nullif(trim(p_listing->>'notes'), '');
  v_listed := (p_listing->>'listed_at')::timestamptz;
  v_sold := (p_listing->>'sold_at')::timestamptz;

  -- Serialize listing creation and updates for the same game.
  perform 1 from public.games where id = p_game_id for update;

  select * into v_old
  from public.game_sale_listings
  where game_id = p_game_id
  order by created_at desc, id desc
  limit 1;

  if not (p_listing ? 'listed_at') then v_listed := v_old.listed_at; end if;
  if not (p_listing ? 'sold_at') then v_sold := v_old.sold_at; end if;

  if v_old.id is not null then
    if row(v_status, v_price, v_notes, v_listed, v_sold) is not distinct from
       row(v_old.status, v_old.asking_price_cents, v_old.notes, v_old.listed_at, v_old.sold_at) then
      return;
    end if;

    update public.game_sale_listings
    set
      status = v_status,
      asking_price_cents = v_price,
      notes = v_notes,
      listed_at = v_listed,
      sold_at = v_sold
    where id = v_old.id
    returning * into v_new;
  else
    insert into public.game_sale_listings (
      game_id, status, asking_price_cents, notes, listed_at, sold_at
    ) values (
      p_game_id, v_status, v_price, v_notes, v_listed, v_sold
    ) returning * into v_new;
  end if;

  perform private.snh_audit_game(
    case when v_old.id is null then 'create' else 'update' end,
    'game_sale_listing',
    p_game_id::text,
    case when v_old.id is null then '{}'::jsonb else
      to_jsonb(v_old) - array['id', 'game_id', 'created_at', 'updated_at'] end,
    to_jsonb(v_new) - array['id', 'game_id', 'created_at', 'updated_at'],
    '{}'::jsonb
  );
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
