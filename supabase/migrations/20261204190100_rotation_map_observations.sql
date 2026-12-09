-- Record changes made by the catalog import. Existing catalog history stays title-level.
create table private.rotation_map_observations (
  stint_id uuid not null references public.game_location_stints on delete cascade,
  direction text not null check (direction in ('arrival','departure')),
  reported_on date,
  resolved boolean not null default false,
  placement_id uuid references private.game_cabinet_placements,
  primary key(stint_id,direction)
);
alter table private.rotation_map_observations enable row level security;
revoke all on private.rotation_map_observations from public, anon, authenticated;

create function private.snh_capture_rotation_observation() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_direction text; v_verified uuid;
begin
  if current_setting('snh.rotation_map_import',true) is distinct from 'on' then return new; end if;
  if tg_op = 'UPDATE' and new.left_club_date is not distinct from old.left_club_date then return new; end if;
  v_direction := case when new.left_club_date is null then 'arrival' else 'departure' end;
  -- A verified arrival binds this exact stint to one placement. A matching
  -- departure that the club already recorded needs no second confirmation.
  if v_direction='departure' then
    select p.id into v_verified from private.rotation_map_observations a
      join private.game_cabinet_placements p on p.id=a.placement_id
      join private.game_cabinets c on c.id=p.cabinet_id
      where a.stint_id=new.id and a.direction='arrival' and a.resolved
        and c.game_id=new.game_id and lower(btrim(p.location))=lower(btrim(new.address))
        and p.departure_confirmed_at is not null and p.departed_on=new.left_club_date;
  end if;
  insert into private.rotation_map_observations(stint_id,direction,resolved,placement_id,reported_on)
  values(new.id,v_direction,v_verified is not null,v_verified,case when v_direction='departure' then new.left_club_date
    when not new.date_unknown then new.joined_club_date end)
  on conflict(stint_id,direction) do nothing;
  return new;
end; $$;
create trigger rotation_import_observation after insert or update on public.game_location_stints
for each row execute function private.snh_capture_rotation_observation();

create or replace function public.snh_pinballmap_upsert_from_activity(p_payload jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  previous_flag text := current_setting('snh.rotation_map_import', true);
  result jsonb;
begin
  perform set_config('snh.rotation_map_import','on',true);
  result := private.snh_pinballmap_apply(nullif(p_payload->>'run_id','')::uuid,'catalog',p_payload);
  perform set_config('snh.rotation_map_import',coalesce(previous_flag,''),true);
  return result;
end; $$;

create function public.snh_rotation_map_queue() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.snh_game_rotation_can_read() then raise insufficient_privilege; end if;
  return (select coalesce(jsonb_agg(to_jsonb(q) order by q.reported_on nulls last,q.title),'[]') from (
    select o.stint_id,o.direction,o.reported_on,s.game_id,g.title,s.address,
      (select coalesce(jsonb_agg(jsonb_build_object('id',c.id,'label',c.label) order by c.label),'[]')
       from private.game_cabinets c where c.game_id=g.id) cabinets
    from private.rotation_map_observations o join public.game_location_stints s on s.id=o.stint_id
    join public.games g on g.id=s.game_id where not o.resolved
  ) q);
end; $$;

create function public.snh_resolve_rotation_observation(p_stint uuid,p_direction text,p_cabinet uuid,
  p_placement uuid,p_label text,p_date date,p_ignore boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_obs private.rotation_map_observations;
  v_stint public.game_location_stints;
  v_placement private.game_cabinet_placements;
  v_id uuid;
begin
  perform private.snh_require_game_coordinator();
  select * into strict v_obs from private.rotation_map_observations
    where stint_id=p_stint and direction=p_direction for update;
  if v_obs.resolved then return; end if;
  select * into strict v_stint from public.game_location_stints where id=p_stint;
  if not p_ignore then
    if p_cabinet is not null and not exists(select 1 from private.game_cabinets where id=p_cabinet and game_id=v_stint.game_id)
      then raise exception 'Choose a cabinet for this title'; end if;
    if p_placement is not null then
      select * into strict v_placement from private.game_cabinet_placements where id=p_placement and cabinet_id=p_cabinet;
      if lower(btrim(v_placement.location)) <> lower(btrim(v_stint.address)) then raise exception 'Choose a placement at the reported location'; end if;
      v_id := v_placement.id;
      if p_direction='departure' and v_placement.departure_confirmed_at is null then
        perform public.snh_record_cabinet_departure(v_id,p_date);
      end if;
    elsif p_direction='arrival' then
      v_id := public.snh_record_existing_cabinet(p_cabinet,case when p_cabinet is null then v_stint.game_id end,p_label,v_stint.address,p_date);
    else raise exception 'Choose the placement that ended'; end if;
  end if;
  update private.rotation_map_observations set resolved=true,placement_id=v_id where stint_id=p_stint and direction=p_direction;
end; $$;
revoke all on function public.snh_rotation_map_queue(), public.snh_resolve_rotation_observation(uuid,text,uuid,uuid,text,date,boolean) from public,anon;
grant execute on function public.snh_rotation_map_queue(), public.snh_resolve_rotation_observation(uuid,text,uuid,uuid,text,date,boolean) to authenticated;
