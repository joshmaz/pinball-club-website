create function public.snh_record_cabinet_departure(p_placement uuid, p_observed_on date)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_placement private.game_cabinet_placements;
  v_plan uuid;
begin
  perform private.snh_require_game_coordinator();
  select * into strict v_placement from private.game_cabinet_placements where id = p_placement for update;
  if v_placement.departure_confirmed_at is not null then
    if v_placement.departed_on is not distinct from p_observed_on then return p_placement; end if;
    raise exception 'Departure already recorded with a different date';
  end if;
  select id into v_plan from private.game_rotation_plans where outgoing_cabinet_id = v_placement.cabinet_id
    and canceled_at is null and departure_placement_id is null;
  if v_plan is null then
    v_plan := public.snh_save_rotation_plan(null,null,v_placement.cabinet_id,null,null,null);
  end if;
  return public.snh_confirm_rotation_move(v_plan,'departure',p_observed_on,null,v_placement.cabinet_id,p_placement);
end;
$$;
revoke all on function public.snh_record_cabinet_departure(uuid,date) from public, anon, authenticated;
grant execute on function public.snh_record_cabinet_departure(uuid,date) to authenticated;
