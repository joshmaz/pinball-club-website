begin;

create or replace function public.snh_pinballmap_begin(p_actor uuid default null, p_location integer default 8908)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_run uuid; v_old uuid;
begin
 perform pg_advisory_xact_lock(hashtextextended('pinballmap-ingest',0));
 if exists(select 1 from public.operations_job_runs where job='pinballmap_ingest'
   and (status='running' and started_at>now()-interval '10 minutes' or started_at>now()-interval '30 seconds')) then
   return null;
 end if;
 for v_old in select id from public.operations_job_runs where job='pinballmap_ingest' and status='running'
 loop perform public.snh_pinballmap_finish(v_old,'Completion was not recorded within ten minutes. Check Jobs before retrying.'); end loop;
 insert into public.operations_job_runs(job,result) values('pinballmap_ingest',
   jsonb_build_object('actor_user_id',p_actor,'trigger',case when p_actor is null then 'scheduled' else 'manual' end,
     'location_id',p_location,'change_count',0,'changes','[]'::jsonb,'counts','{}'::jsonb)) returning id into v_run;
 insert into public.integration_status(provider,resource_type,last_attempt_at)
 values('pinballmap','ingest',now()) on conflict(provider,resource_type) do update set last_attempt_at=excluded.last_attempt_at;
 return v_run;
end; $$;

create or replace function private.snh_pinballmap_catalog_core(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text;
  v_loc int;
  v_addr text;
  u jsonb;
  c jsonb;
  v_gid uuid;
  v_slug text;
  v_st jsonb;
  v_stint_id uuid;
  v_loc_eff int;
  v_st_addr text;
  v_image_count integer := 0;
begin
  v_role := coalesce((select auth.jwt())->>'role', '');
  if v_role is distinct from 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;

  v_loc := (p_payload->>'location_id')::int;
  v_addr := nullif(trim(p_payload->>'location_address'), '');
  if v_loc is null or v_addr is null or v_addr = '' then
    raise exception 'location_id and location_address required' using errcode = '22023';
  end if;

  for u in select * from jsonb_array_elements(coalesce(p_payload->'updates', '[]'::jsonb))
  loop
    v_slug := nullif(trim(u->>'slug'), '');
    if v_slug is null then
      continue;
    end if;

    select id into v_gid from public.games where slug = v_slug and deleted_at is null limit 1;
    if v_gid is null then
      select id into v_gid from public.games
      where lower(title) = lower(trim(u->>'title')) and deleted_at is null
      limit 1;
    end if;
    if v_gid is null then
      continue;
    end if;

    update public.games
    set
      map_at_club = coalesce((u->>'mapAtClub')::boolean, map_at_club),
      manufacturer = case
        when nullif(trim(manufacturer), '') is null
          then coalesce(nullif(trim(u->>'manufacturer'), ''), manufacturer)
        else manufacturer
      end,
      release_date = case
        when release_date is null and nullif(trim(u->>'releaseDate'), '') is not null
          then (u->>'releaseDate')::date
        else release_date
      end,
      ipdb_url = case
        when nullif(trim(ipdb_url), '') is null
          then coalesce(nullif(trim(u->>'ipdbUrl'), ''), ipdb_url)
        else ipdb_url
      end,
      opdb_id = case
        when nullif(trim(opdb_id), '') is null
          then coalesce(nullif(trim(u->>'opdbId'), ''), opdb_id)
        else opdb_id
      end,
      opdb_matched_via = case
        when nullif(trim(opdb_id), '') is null and nullif(trim(opdb_matched_via), '') is null
          then coalesce(nullif(trim(u->>'opdbMatchedVia'), ''), opdb_matched_via)
        else opdb_matched_via
      end,
      opdb_canonical_name = case
        when nullif(trim(opdb_id), '') is null and nullif(trim(opdb_canonical_name), '') is null
          then coalesce(nullif(trim(u->>'opdbCanonicalName'), ''), opdb_canonical_name)
        else opdb_canonical_name
      end
    where id = v_gid;

    v_st := u->'stint';
    if v_st is not null and jsonb_typeof(v_st) = 'object' then
      v_loc_eff := coalesce((v_st->>'pinballMapLocationId')::int, v_loc);
      v_st_addr := coalesce(nullif(trim(v_st->>'address'), ''), v_addr);

      select s.id into v_stint_id
      from public.game_location_stints s
      where s.game_id = v_gid
        and s.pinball_map_location_id = v_loc_eff
        and (
          (
            nullif(trim(v_st->>'joinedClubDate'), '') is not null
            and s.joined_club_date = (v_st->>'joinedClubDate')::date
          )
          or (
            nullif(trim(v_st->>'joinedClubDate'), '') is null
            and lower(trim(s.address)) = lower(trim(v_st_addr))
          )
        )
      order by s.joined_club_date desc nulls last, s.created_at desc
      limit 1;

      if v_stint_id is not null then
        update public.game_location_stints
        set
          address = v_st_addr,
          pinball_map_location_id = v_loc_eff,
          pinball_map_machine_id = case when v_st ? 'pinballMapMachineId' then (v_st->>'pinballMapMachineId')::int else pinball_map_machine_id end,
          joined_club_date = case when v_st ? 'joinedClubDate' and nullif(trim(v_st->>'joinedClubDate'), '') is not null
            then (v_st->>'joinedClubDate')::date else joined_club_date end,
          left_club_date = case
            when v_st ? 'leftClubDate' and nullif(trim(v_st->>'leftClubDate'), '') is null then null
            when v_st ? 'leftClubDate' then (v_st->>'leftClubDate')::date
            else left_club_date
          end
        where id = v_stint_id;
      else
        insert into public.game_location_stints (
          game_id, address, pinball_map_location_id, pinball_map_machine_id,
          joined_club_date, left_club_date, date_unknown
        )
        values (
          v_gid,
          v_st_addr,
          v_loc_eff,
          (v_st->>'pinballMapMachineId')::int,
          case when nullif(trim(v_st->>'joinedClubDate'), '') is null then null else (v_st->>'joinedClubDate')::date end,
          case when nullif(trim(v_st->>'leftClubDate'), '') is null then null else (v_st->>'leftClubDate')::date end,
          false
        )
        on conflict (game_id, pinball_map_location_id, joined_club_date)
          where pinball_map_location_id is not null and joined_club_date is not null
        do update set
          address = excluded.address,
          pinball_map_machine_id = coalesce(excluded.pinball_map_machine_id, public.game_location_stints.pinball_map_machine_id),
          left_club_date = excluded.left_club_date,
          date_unknown = excluded.date_unknown;
      end if;
    end if;
  end loop;

  for c in select * from jsonb_array_elements(coalesce(p_payload->'creates', '[]'::jsonb))
  loop
    v_slug := nullif(trim(c->>'slug'), '');
    if v_slug is null then
      v_slug := lower(regexp_replace(nullif(trim(c->>'title'), ''), '[^a-zA-Z0-9]+', '-', 'g'));
      v_slug := trim(both '-' from v_slug);
    end if;
    if v_slug is null or v_slug = '' then
      continue;
    end if;

    insert into public.games (
      slug, title, details, image_filename, release_date, manufacture_date,
      manufacturer, manufacturer_full_name, machine_type, display_type, player_count,
      pinside_url, ipdb_url, kineticist_url, opdb_id, opdb_matched_via, opdb_canonical_name,
      map_at_club
    )
    values (
      v_slug,
      nullif(trim(c->>'title'), ''),
      nullif(trim(c->>'details'), ''),
      nullif(trim(c->>'imageFilename'), ''),
      case when nullif(trim(c->>'releaseDate'), '') is null then null else (c->>'releaseDate')::date end,
      case when nullif(trim(c->>'manufactureDate'), '') is null then null else (c->>'manufactureDate')::date end,
      nullif(trim(c->>'manufacturer'), ''),
      nullif(trim(c->>'manufacturerFullName'), ''),
      nullif(trim(c->>'type'), ''),
      nullif(trim(c->>'display'), ''),
      (c->>'playerCount')::smallint,
      nullif(trim(c->>'pinsideUrl'), ''),
      nullif(trim(c->>'ipdbUrl'), ''),
      nullif(trim(c->>'kineticistUrl'), ''),
      nullif(trim(c->>'opdbId'), ''),
      nullif(trim(c->>'opdbMatchedVia'), ''),
      nullif(trim(c->>'opdbCanonicalName'), ''),
      coalesce((c->>'mapAtClub')::boolean, false)
    )
    on conflict (slug) do nothing
    returning id into v_gid;

    if v_gid is not null then
      v_image_count := v_image_count + private.snh_pinballmap_new_game_images(
        v_gid, nullif(trim(c->>'opdbId'), ''), c->'opdbImages');
    else
      select id into v_gid from public.games where slug = v_slug and deleted_at is null limit 1;
    end if;

    if v_gid is not null and c ? 'locationStints' then
      for v_st in select * from jsonb_array_elements(c->'locationStints')
      loop
        insert into public.game_location_stints (
          game_id, address, pinball_map_location_id, pinball_map_machine_id,
          joined_club_date, left_club_date, date_unknown
        )
        values (
          v_gid,
          coalesce(nullif(trim(v_st->>'address'), ''), v_addr),
          coalesce((v_st->>'pinballMapLocationId')::int, v_loc),
          (v_st->>'pinballMapMachineId')::int,
          case when nullif(trim(v_st->>'joinedClubDate'), '') is null then null else (v_st->>'joinedClubDate')::date end,
          case when nullif(trim(v_st->>'leftClubDate'), '') is null then null else (v_st->>'leftClubDate')::date end,
          coalesce((v_st->>'dateUnknown')::boolean, false)
        )
        on conflict (game_id, pinball_map_location_id, joined_club_date)
          where pinball_map_location_id is not null and joined_club_date is not null
        do update set
          address = excluded.address,
          pinball_map_machine_id = coalesce(excluded.pinball_map_machine_id, public.game_location_stints.pinball_map_machine_id),
          left_club_date = excluded.left_club_date,
          date_unknown = excluded.date_unknown;
      end loop;
    end if;
  end loop;

  return jsonb_build_object('ok', true, 'newGameImages', v_image_count);
end;
$$;

create or replace function private.snh_pinballmap_new_game_images(p_game_id uuid, p_opdb_id text, p_images jsonb)
returns integer language plpgsql set search_path = '' as $$
declare v_row jsonb; v_count integer := 0; v_primary uuid;
begin
 if nullif(btrim(p_opdb_id),'') is null or jsonb_typeof(p_images) is distinct from 'array' then return 0; end if;
 for v_row in select value from jsonb_array_elements(p_images) loop
   if nullif(btrim(v_row->>'sourceKey'),'') is null
      or coalesce(v_row->>'imageUrl','') !~ '^https://'
      or coalesce(v_row->>'sourceUrl','') !~ '^https://' then continue; end if;
   insert into public.game_images(game_id,source_type,source_key,location_type,location_value,
     image_type,alt_text,source_url,attribution_text,attribution_url,license_name,license_url,usage_status,metadata)
   values(p_game_id,'opdb',btrim(v_row->>'sourceKey'),'remote_url',v_row->>'imageUrl',
     nullif(btrim(v_row->>'imageType'),''),nullif(btrim(v_row->>'altText'),''),v_row->>'sourceUrl',
     'Open Pinball Database (OPDB)',v_row->>'sourceUrl',nullif(btrim(v_row->>'licenseName'),''),
     nullif(btrim(v_row->>'licenseUrl'),''),'approved',coalesce(v_row->'metadata','{}'::jsonb)
       ||jsonb_build_object('opdbId',p_opdb_id,'autoApprovedVia','pinballmap_new_game'))
   on conflict(game_id,source_type,source_key) do nothing;
   if found then v_count := v_count+1; end if;
 end loop;
 -- Normalize an explicitly supplied legacy default; the public catalog prefers
 -- normalized approved rows over its legacy filename fallback.
 if v_count>0 then
   insert into public.game_images(game_id,source_type,source_key,location_type,location_value,
     usage_status,is_primary,metadata)
   select g.id,'club','legacy:'||btrim(g.image_filename),'local_asset',btrim(g.image_filename),
     'approved',true,jsonb_build_object('migratedFrom','games.image_filename')
   from public.games g where g.id=p_game_id and nullif(btrim(g.image_filename),'') is not null
     and not exists(select 1 from public.game_images i where i.game_id=p_game_id and i.is_primary)
   on conflict(game_id,source_type,source_key) do nothing;
 end if;
 -- Prefer closeup, then playfield, backglass, and other images regardless of OPDB primary.
 -- An explicitly supplied legacy/default photo always retains priority.
 if not exists(select 1 from public.games where id=p_game_id and nullif(btrim(image_filename),'') is not null)
    and not exists(select 1 from public.game_images where game_id=p_game_id and is_primary)
    and not exists(select 1 from public.game_images where game_id=p_game_id and source_type='club' and usage_status='approved') then
   select id into v_primary from public.game_images
   where game_id=p_game_id and source_type='opdb' and usage_status='approved'
   order by case lower(trim(image_type)) when 'closeup' then 0 when 'playfield' then 1 when 'backglass' then 2 else 3 end,
     case when metadata->'opdbPrimary'='true'::jsonb then 0 else 1 end, source_key,id limit 1;
   if v_primary is not null then update public.game_images set is_primary=true where id=v_primary; end if;
 end if;
 return v_count;
end; $$;

create or replace function private.snh_game_images_import_opdb(
  p_opdb_id text,
  p_images jsonb,
  p_audit boolean
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text;
  v_game_id uuid;
  v_row jsonb;
  v_count integer := 0;
  v_game_count integer;
  v_source_key text;
  v_changed integer;
  v_image_url text;
  v_source_url text;
begin
  v_role := coalesce((select auth.jwt())->>'role', '');
  if v_role is distinct from 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;

  for v_game_id in
    select g.id
    from public.games g
    where g.opdb_id = nullif(trim(p_opdb_id), '') and g.deleted_at is null
  loop
    v_game_count := 0;
    for v_row in select * from jsonb_array_elements(coalesce(p_images, '[]'::jsonb))
    loop
      v_source_key := nullif(trim(v_row->>'sourceKey'), '');
      v_image_url := nullif(trim(v_row->>'imageUrl'), '');
      v_source_url := nullif(trim(v_row->>'sourceUrl'), '');
      if v_source_key is null or v_image_url !~ '^https://' or v_source_url !~ '^https://' then
        continue;
      end if;

      insert into public.game_images (
        game_id, source_type, source_key, location_type, location_value,
        image_type, alt_text, source_url, attribution_text, attribution_url,
        license_name, license_url, usage_status, metadata
      ) values (
        v_game_id,
        'opdb',
        v_source_key,
        'remote_url',
        v_image_url,
        nullif(trim(v_row->>'imageType'), ''),
        nullif(trim(v_row->>'altText'), ''),
        v_source_url,
        'Open Pinball Database (OPDB)',
        v_source_url,
        nullif(trim(v_row->>'licenseName'), ''),
        nullif(trim(v_row->>'licenseUrl'), ''),
        'reference_only',
        coalesce(v_row->'metadata', '{}'::jsonb) || jsonb_build_object('opdbId', trim(p_opdb_id))
      )
      on conflict (game_id, source_type, source_key) do update
      set
        location_value = excluded.location_value,
        image_type = excluded.image_type,
        alt_text = excluded.alt_text,
        source_url = excluded.source_url,
        attribution_text = excluded.attribution_text,
        attribution_url = excluded.attribution_url,
        license_name = excluded.license_name,
        license_url = excluded.license_url,
        metadata = public.game_images.metadata || excluded.metadata
      where (game_images.location_value, game_images.image_type, game_images.alt_text,
        game_images.source_url, game_images.attribution_text, game_images.attribution_url,
        game_images.license_name, game_images.license_url, game_images.metadata)
      is distinct from (excluded.location_value, excluded.image_type, excluded.alt_text,
        excluded.source_url, excluded.attribution_text, excluded.attribution_url,
        excluded.license_name, excluded.license_url, game_images.metadata || excluded.metadata);
      get diagnostics v_changed = row_count;

      v_count := v_count + 1;
      v_game_count := v_game_count + v_changed;
    end loop;

    if p_audit and v_game_count > 0 then
      perform private.snh_audit_game(
        'import',
        'game_images_opdb',
        v_game_id::text,
        '{}'::jsonb,
        jsonb_build_object('opdbId', trim(p_opdb_id), 'imageCount', v_game_count),
        jsonb_build_object('usageStatus', 'reference_only')
      );
    end if;
  end loop;

  return v_count;
end;
$$;

create or replace function private.snh_pinballmap_apply(p_run uuid,p_kind text,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_before jsonb; v_result jsonb; v_after jsonb; v_actor uuid;
begin
 if p_run is not null then
   select nullif(result->>'actor_user_id','')::uuid into v_actor from public.operations_job_runs where id=p_run and job='pinballmap_ingest' and status='running' for update;
   if not found then raise exception 'Import run is no longer running'; end if;
 else
   v_actor:=nullif(p_payload->>'manual_actor_user_id','')::uuid;
 end if;
 -- The catalog snapshot spans multiple tables. Serialize their writers for
 -- this short transaction so concurrent edits cannot appear in its audit diff.
 if p_kind='catalog' then
   lock table public.games, public.game_location_stints, public.game_images in share row exclusive mode;
 elsif p_kind='conditions' then
   lock table public.club_issues, public.club_issue_import_keys in share row exclusive mode;
 elsif p_kind='images' then
   lock table public.games in share mode;
   lock table public.game_images in share row exclusive mode;
 end if;
 v_before:=private.snh_pinballmap_snapshot(p_kind,p_payload);
 if p_kind='catalog' then v_result:=private.snh_pinballmap_catalog_core(p_payload);
 elsif p_kind='conditions' then v_result:=private.snh_pinballmap_conditions_core(p_payload);
 elsif p_kind='images' then v_result:=to_jsonb(private.snh_game_images_import_opdb(p_payload->>'opdb_id',p_payload->'images',false));
 else raise exception 'Invalid import stage'; end if;
 v_after:=private.snh_pinballmap_snapshot(p_kind,p_payload);
 if p_run is not null then
   perform private.snh_pinballmap_record_changes(p_run,v_before,v_after);
 end if;
 insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,old_data,new_data,metadata)
 select 'games',
   case when before_row.key is null then 'insert' when after_row.key is null then 'delete' else 'update' end,
   v_actor, case split_part(coalesce(after_row.key,before_row.key),':',1)
     when 'games' then 'game' when 'locations' then 'game_location_stint'
     when 'conditions' then 'club_issue' when 'images' then 'game_image' end,
   split_part(coalesce(after_row.key,before_row.key),':',2),
   case when before_row.key is not null then jsonb_build_object('title',before_row.value->>'title',
     'map_at_club',before_row.value->'data'->'map_at_club','left_club_date',before_row.value->'data'->'left_club_date') end,
   case when after_row.key is not null then jsonb_build_object('title',after_row.value->>'title',
     'map_at_club',after_row.value->'data'->'map_at_club','left_club_date',after_row.value->'data'->'left_club_date') end,
   jsonb_build_object('job','pinballmap_ingest','run_id',p_run,
     'trigger',case when v_actor is null then 'scheduled' else 'manual' end,
     'game_id',coalesce(after_row.value,before_row.value)->>'game_id',
     'changed_fields',(select coalesce(jsonb_agg(field order by field),'[]')
       from jsonb_object_keys(coalesce(before_row.value->'data','{}')||coalesce(after_row.value->'data','{}')) field
       where (before_row.value->'data'->field) is distinct from (after_row.value->'data'->field)))
 from jsonb_each(v_before) before_row full join jsonb_each(v_after) after_row using (key)
 where before_row.value->'data' is distinct from after_row.value->'data';
 return v_result;
end; $$;

create or replace function public.snh_pintips_begin(p_actor uuid default null) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_run uuid;
begin
 perform pg_advisory_xact_lock(hashtextextended('pintips-import',0));
 if exists(select 1 from public.operations_job_runs where job='pintips_import'
   and (status='running' and started_at>now()-interval '5 minutes'
     or started_at>now()-interval '30 seconds')) then return null; end if;
 update public.operations_job_runs set status='failed',finished_at=now(),
   error='Refresh worker did not finish within five minutes. Retry and check Edge Function logs.'
 where job='pintips_import' and status='running';
 insert into public.operations_job_runs(job,result) values('pintips_import',
   jsonb_build_object('actor_user_id',p_actor,'trigger',case when p_actor is null then 'scheduled' else 'manual' end)) returning id into v_run;
 insert into public.integration_status(provider,resource_type,last_attempt_at)
 values('pintips','export',now()) on conflict(provider,resource_type)
 do update set last_attempt_at=excluded.last_attempt_at;
 return v_run;
end; $$;

create or replace function public.snh_pintips_finish(p_run uuid,p_tips jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_started timestamptz; v_actor uuid; v_result jsonb; v_added integer; v_changed integer; v_removed integer;
begin
 perform pg_advisory_xact_lock(hashtextextended('pintips-import',0));
 select started_at,nullif(result->>'actor_user_id','')::uuid into v_started,v_actor from public.operations_job_runs
 where id=p_run and job='pintips_import' and status='running' and started_at>now()-interval '5 minutes' for update;
 if not found then raise exception 'Refresh lease expired; retry'; end if;
 if jsonb_typeof(p_tips) is distinct from 'array' or jsonb_array_length(p_tips) not between 1 and 100000 then
   raise exception 'Invalid PinTips snapshot'; end if;
 -- A constrained staging table also rejects invalid rows or duplicate IDs at the DB boundary.
 create temporary table pintips_stage (like public.pintips including all) on commit drop;
 insert into pintips_stage select * from jsonb_populate_recordset(null::public.pintips,p_tips);
 select count(*) into v_added from pintips_stage s where not exists(select 1 from public.pintips t where t.tip_id=s.tip_id);
 select count(*) into v_changed from pintips_stage s join public.pintips t using(tip_id) where to_jsonb(s)<>to_jsonb(t);
 select count(*) into v_removed from public.pintips t where not exists(select 1 from pintips_stage s where s.tip_id=t.tip_id);
 insert into public.pintips select * from pintips_stage
 on conflict(tip_id) do update set opdb_group=excluded.opdb_group,category=excluded.category,
 text=excluded.text,vote_total=excluded.vote_total,source_created_at=excluded.source_created_at,source_updated_at=excluded.source_updated_at;
 delete from public.pintips t where not exists(select 1 from pintips_stage s where s.tip_id=t.tip_id);
 select jsonb_build_object('tips',jsonb_array_length(p_tips),'added',v_added,'changed',v_changed,'removed',v_removed,
   'matched_games',count(*) filter(where exists(select 1 from public.pintips t where t.opdb_group=private.snh_opdb_group(g.opdb_id))),
   'missing_opdb_games',count(*) filter(where g.opdb_id is null or btrim(g.opdb_id)=''),
   'invalid_opdb_games',count(*) filter(where nullif(btrim(g.opdb_id),'') is not null and private.snh_opdb_group(g.opdb_id) is null),
   'games_without_tips',count(*) filter(where private.snh_opdb_group(g.opdb_id) is not null and not exists(select 1 from public.pintips t where t.opdb_group=private.snh_opdb_group(g.opdb_id))),
   'unmatched_tip_groups',(select count(distinct t.opdb_group) from public.pintips t where not exists(
      select 1 from public.games g2 where g2.deleted_at is null and private.snh_opdb_group(g2.opdb_id)=t.opdb_group)))
 into v_result from public.games g where g.deleted_at is null;
 update public.operations_job_runs set status='succeeded',finished_at=now(),result=result||v_result where id=p_run;
 update public.integration_status set last_success_at=now(),last_error=null,
 latency_ms=greatest(0,(extract(epoch from (clock_timestamp()-v_started))*1000)::integer)
 where provider='pintips' and resource_type='export';
 if v_added+v_changed+v_removed>0 then
   insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,new_data,metadata)
   values('games','import',v_actor,'pintips_import',p_run::text,
     jsonb_build_object('added',v_added,'changed',v_changed,'removed',v_removed),
     jsonb_build_object('job','pintips_import','run_id',p_run,
       'trigger',case when v_actor is null then 'scheduled' else 'manual' end));
 end if;
 return v_result;
end; $$;

create or replace function private.snh_capture_membership_snapshot() returns void
language plpgsql security definer set search_path = '' as $$
declare v_run uuid; v_day date := (now() at time zone 'America/New_York')::date;
  v_existing boolean; v_result jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('membership-snapshot:'||v_day::text,0));
  insert into public.operations_job_runs(job,result)
  values('membership_snapshot','{"trigger":"scheduled"}') returning id into v_run;
  begin
    select exists(select 1 from private.membership_daily_snapshots where snapshot_date=v_day) into v_existing;
    perform private.snh_capture_membership_snapshot_core();
    select to_jsonb(s)||jsonb_build_object('already_captured',v_existing) into strict v_result
      from private.membership_daily_snapshots s where snapshot_date=v_day;
    update public.operations_job_runs set status='succeeded',finished_at=clock_timestamp(),result=result||v_result where id=v_run;
    if not v_existing then
      insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,new_data,metadata)
      values('members','snapshot',null,'membership_snapshot',v_day::text,v_result,
        jsonb_build_object('trigger','scheduled','job','membership_snapshot','run_id',v_run));
    end if;
  exception when others then
    -- Capture and audit writes roll back together; the failed run remains visible.
    update public.operations_job_runs set status='failed',finished_at=clock_timestamp(),
      result=result||jsonb_build_object('snapshot_date',v_day),error='Membership snapshot failed. No new snapshot was retained.' where id=v_run;
  end;
end; $$;

create or replace function public.cleanup_external_api_search_cache() returns bigint
language plpgsql security definer set search_path = '' as $$
declare removed bigint; run_id uuid;
begin
 insert into public.operations_job_runs(job) values('cache_cleanup') returning id into run_id;
 begin
   delete from public.external_api_cache where resource_type='search' and expires_at<now()-interval '7 days';
   get diagnostics removed=row_count;
   update public.operations_job_runs set status='succeeded',finished_at=now(),result=jsonb_build_object('removed',removed) where id=run_id;
 exception when others then
   update public.operations_job_runs set status='failed',finished_at=now(),
     result='{"removed":0}',error='Cache cleanup failed; no entries were removed. Check database logs.' where id=run_id;
   return -1;
 end;
 return removed;
end; $$;

create or replace function public.snh_claim_publishing_discord() returns jsonb language plpgsql security definer set search_path='' as $$
declare v public.publishing_discord;
begin
 -- A crashed worker may have posted. Require reconciliation after its lease ends.
 with expired as (
   update public.publishing_discord set status='uncertain',last_error='Delivery interrupted. Check Discord before reconciling.'
   where status='sending' and leased_at<now()-interval '5 minutes' returning lease_id
 )
 update public.operations_job_runs set status='failed',finished_at=clock_timestamp(),
   error='Discord delivery lease expired. Check Publishing before retrying.'
 where job='publishing_discord' and status='running' and id in (select lease_id from expired);
 select * into v from public.publishing_discord where status='pending'
 and (snapshot is null or (snapshot->>'starts_at')::timestamptz<=now())
 order by updated_at,entry_id for update skip locked limit 1;
 if not found then return null; end if;
 if v.message_id is null and (v.snapshot is null or (v.snapshot->>'ends_at')::timestamptz<=now()) then
  update public.publishing_discord set status=case when v.snapshot is null then 'not_shared' else 'skipped' end where entry_id=v.entry_id;
  return jsonb_build_object('skip',true);
 end if;
 update public.publishing_discord set status='sending',lease_id=gen_random_uuid(),leased_at=now(),attempts=attempts+1
 where entry_id=v.entry_id returning * into v;
 insert into public.operations_job_runs(id,job,result)
 values(v.lease_id,'publishing_discord',jsonb_build_object('attempt',v.attempts));
 return to_jsonb(v);
end $$;

create or replace function public.snh_finish_publishing_discord(p_id uuid,p_lease uuid,p_revision integer,p_status text,
 p_message_id text default null,p_channel_id text default null,p_error text default null)
returns boolean language plpgsql security definer set search_path='' as $$
declare v public.publishing_discord;
begin
 if p_status not in ('shared','failed','uncertain') or p_status is null then raise exception 'Invalid delivery status'; end if;
 select * into v from public.publishing_discord where entry_id=p_id and lease_id=p_lease and status='sending' for update;
 if not found then return false; end if;
 if p_status='shared' and (coalesce(p_message_id,v.message_id) is null or coalesce(p_channel_id,v.channel_id) is null) then raise exception 'Message identity required'; end if;
 update public.publishing_discord set status=case when p_status='shared' and revision<>p_revision then 'pending' else p_status end,
 message_id=coalesce(p_message_id,message_id),channel_id=coalesce(p_channel_id,channel_id),last_error=left(p_error,240),lease_id=null,leased_at=null,updated_at=now()
 where entry_id=p_id;
 update public.operations_job_runs set
   status=case when p_status='shared' then 'succeeded' else 'failed' end,
   finished_at=clock_timestamp(),
   error=case p_status when 'failed' then 'Discord delivery failed.'
     when 'uncertain' then 'Discord delivery could not be confirmed.' end
 where id=p_lease and job='publishing_discord' and status='running';
 if p_status='shared' then
   insert into public.audit_log(module,action,entity_type,entity_id,new_data,metadata)
   values('publishing','discord_shared','announcement',p_id::text,
     jsonb_build_object('message_id',coalesce(p_message_id,v.message_id),'revision',p_revision),
     jsonb_build_object('job','publishing_discord','run_id',p_lease));
 end if;
 return true;
end $$;


-- Keep the existing service-role entry point for standalone OPDB imports.
create or replace function public.snh_game_images_import_opdb(p_opdb_id text,p_images jsonb)
returns integer language sql security definer set search_path = '' as $$
 select private.snh_game_images_import_opdb(p_opdb_id,p_images,true);
$$;
revoke all on function private.snh_game_images_import_opdb(text,jsonb,boolean)
  from public,anon,authenticated,service_role;

-- Games editors only receive a timestamp and aggregate catalog information.
create or replace function public.snh_pinballmap_ingest_status()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_run public.operations_job_runs;
begin
 if not public.snh_member_has_games_access() then
   raise exception 'Games catalog access required' using errcode='42501';
 end if;
 select * into v_run from public.operations_job_runs
 where job='pinballmap_ingest' and status='succeeded'
 order by started_at desc,id desc limit 1;
 return jsonb_build_object('last_ingest_at',v_run.finished_at,'location_id',v_run.result->'location_id',
   'ingest_summary',jsonb_strip_nulls(jsonb_build_object('change_count',v_run.result->'change_count')));
end; $$;
comment on function public.snh_pinballmap_ingest_status() is
  'Returns a minimal status summary of the latest successful Pinball Map run for games editors.';

-- Project the existing ledger into a small, safe feed. Raw result/error text can
-- contain integration details and stays out of this Overview response.
create function public.snh_operations_system_log() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_log jsonb;
begin
 perform private.snh_require_operations_admin();
 select coalesce(jsonb_agg(to_jsonb(recent) order by started_at desc,id desc),'[]') into v_log
 from (
   select id,job,started_at,finished_at,status,
     case when status='failed' then 'error'
          when nullif(result->>'warning','') is not null then 'warning'
          else 'info' end severity,
     case when result->>'trigger' in ('scheduled','manual') then result->>'trigger' end trigger,
     case when status='succeeded' then
       case job
         when 'pinballmap_ingest' then result->'change_count'
         when 'pintips_import' then to_jsonb(coalesce((result->>'added')::integer,0)
           +coalesce((result->>'changed')::integer,0)+coalesce((result->>'removed')::integer,0))
         when 'cache_cleanup' then result->'removed'
         when 'membership_snapshot' then to_jsonb(case when result->'already_captured'='true' then 0 else 1 end)
       end
     end change_count
   from public.operations_job_runs where started_at>=now()-interval '30 days'
   order by started_at desc,id desc limit 20
 ) recent;
 return v_log;
end; $$;
revoke all on function public.snh_operations_system_log() from public,anon,authenticated;
grant execute on function public.snh_operations_system_log() to authenticated;

create index operations_job_runs_retention_idx on public.operations_job_runs(started_at,id);

-- Update the existing named cron job in place. The migration itself leaves
-- history untouched. Job run IDs in audit metadata remain after runs expire.
create function private.snh_enforce_log_retention() returns void
language sql set search_path = '' as $$
 delete from public.audit_log
 where id in (select id from public.audit_log
   where created_at<now()-interval '12 months' order by created_at,id limit 5000);
 delete from public.operations_job_runs where started_at<now()-interval '30 days';
$$;
revoke all on function private.snh_enforce_log_retention() from public,anon,authenticated,service_role;

select cron.schedule('snh-audit-retention-daily','15 3 * * *','select private.snh_enforce_log_retention();');

commit;
