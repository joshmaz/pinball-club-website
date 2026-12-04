create function public.snh_rotation_current_lineup()
returns table (
  id uuid, game_id uuid, title text, label text, location text, arrived_on date,
  owner_name text, lender_name text, loan_terms text, return_follow_up boolean,
  loan_history jsonb
)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.snh_game_rotation_can_read() then
    raise exception 'Rotation workspace access is required' using errcode = '42501';
  end if;

  return query
  select p.id, g.id, g.title, c.label, p.location, p.arrived_on,
    nullif(btrim(owner.display_name), ''), nullif(btrim(lender.display_name), ''), loan.terms,
    coalesce(loan.return_follow_up and loan.closed_at is null, false),
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'lender_name', nullif(btrim(party.display_name), ''),
        'started_on', prior.started_on,
        'returned_on', prior.returned_on,
        'closed', prior.closed_at is not null
      ) order by prior.created_at desc, prior.id)
      from private.game_loans prior
      join public.owner_parties party on party.id = prior.lender_party_id
      where prior.cabinet_id = c.id
    ), '[]'::jsonb)
  from private.game_cabinet_placements p
  join private.game_cabinets c on c.id = p.cabinet_id
  join public.games g on g.id = c.game_id
  left join public.owner_parties owner on owner.id = c.owner_party_id
  left join private.game_loans loan on loan.id = p.loan_id
  left join public.owner_parties lender on lender.id = loan.lender_party_id
  where p.departure_confirmed_at is null
  order by g.title, c.label, p.id;
end;
$$;

revoke all on function public.snh_rotation_current_lineup() from public, anon, authenticated;
grant execute on function public.snh_rotation_current_lineup() to authenticated;
