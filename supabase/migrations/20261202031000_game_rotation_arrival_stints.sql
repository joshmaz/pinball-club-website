create function public.snh_rotation_arrival_stints(p_cabinet uuid)
returns table (id uuid, address text, joined_club_date date)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.snh_require_game_coordinator();

  return query
  select s.id, s.address, case when not s.date_unknown then s.joined_club_date end
  from private.game_cabinets c
  join public.game_location_stints s on s.game_id = c.game_id
  where c.id = p_cabinet and s.left_club_date is null and btrim(s.address) <> ''
  order by s.joined_club_date desc nulls last, s.address, s.id;
end;
$$;

revoke all on function public.snh_rotation_arrival_stints(uuid) from public, anon, authenticated;
grant execute on function public.snh_rotation_arrival_stints(uuid) to authenticated;
