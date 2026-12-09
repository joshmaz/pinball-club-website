create function public.snh_record_existing_cabinet(
  p_cabinet uuid, p_game uuid, p_label text, p_location text, p_arrived_on date
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_cabinet uuid := p_cabinet;
  v_placement private.game_cabinet_placements;
  v_plan uuid;
begin
  perform private.snh_require_game_coordinator();
  if (p_cabinet is null) = (p_game is null)
    or p_location is null or char_length(btrim(p_location)) not between 1 and 160 then
    raise exception 'Choose one cabinet and enter its location' using errcode = '22023';
  end if;

  if v_cabinet is null then
    v_cabinet := public.snh_register_game_cabinet(p_game, p_label);
  end if;

  select * into v_placement from private.game_cabinet_placements
  where cabinet_id = v_cabinet and departure_confirmed_at is null;
  if found then
    if v_placement.location = btrim(p_location) and v_placement.arrived_on is not distinct from p_arrived_on then
      return v_placement.id;
    end if;
    raise exception 'This cabinet already has a confirmed placement' using errcode = '23505';
  end if;

  select id into v_plan from private.game_rotation_plans
  where incoming_cabinet_id = v_cabinet and canceled_at is null and arrival_placement_id is null;
  if v_plan is null then
    v_plan := public.snh_save_rotation_plan(null, v_cabinet, null, null, null, null);
  end if;
  return public.snh_confirm_rotation_move(v_plan, 'arrival', p_arrived_on, p_location, v_cabinet, null);
end;
$$;

revoke all on function public.snh_record_existing_cabinet(uuid, uuid, text, text, date) from public, anon, authenticated;
grant execute on function public.snh_record_existing_cabinet(uuid, uuid, text, text, date) to authenticated;
