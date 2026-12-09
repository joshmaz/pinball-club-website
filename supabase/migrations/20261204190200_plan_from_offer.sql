alter table private.game_cabinets alter column game_id drop not null,
  add column provisional_title text,
  add constraint cabinet_title_known check (game_id is not null or nullif(btrim(provisional_title),'') is not null);

create or replace function public.snh_rotation_workspace()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.snh_game_rotation_can_read() then
    raise exception 'Game Rotation access is required' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'cabinets', coalesce((
      select jsonb_agg(jsonb_build_object('id', c.id, 'game_id', c.game_id, 'label', c.label, 'title', coalesce(g.title,c.provisional_title))
                       order by coalesce(g.title,c.provisional_title), c.label, c.id)
      from private.game_cabinets c left join public.games g on g.id = c.game_id
    ), '[]'::jsonb),
    'plans', coalesce((
      select jsonb_agg(to_jsonb(p) order by p.canceled_at nulls first, p.created_at desc, p.id)
      from private.game_rotation_plans p
    ), '[]'::jsonb)
  );
end;
$$;

create or replace function public.snh_cabinet_placement_history()
returns table(id uuid, cabinet_id uuid, title text, label text, location text,
  arrived_on date, departed_on date, departure_confirmed_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.snh_game_rotation_can_read()
    and not (public.snh_account_exists() and public.snh_member_has_effective_role('games_admin')) then
    raise exception 'Placement history access is required' using errcode = '42501';
  end if;
  return query
  select p.id, p.cabinet_id, coalesce(g.title,c.provisional_title), c.label, p.location, p.arrived_on, p.departed_on, p.departure_confirmed_at
  from private.game_cabinet_placements p
  join private.game_cabinets c on c.id = p.cabinet_id
  left join public.games g on g.id = c.game_id
  order by p.departure_confirmed_at nulls first, p.arrival_confirmed_at desc, p.id;
end;
$$;

create or replace function public.snh_rotation_current_lineup()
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
  select p.id, g.id, coalesce(g.title,c.provisional_title), c.label, p.location, p.arrived_on,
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
  left join public.games g on g.id = c.game_id
  left join public.owner_parties owner on owner.id = c.owner_party_id
  left join private.game_loans loan on loan.id = p.loan_id
  left join public.owner_parties lender on lender.id = loan.lender_party_id
  where p.departure_confirmed_at is null
  order by coalesce(g.title,c.provisional_title), c.label, p.id;
end;
$$;

create function public.snh_plan_offer(p_offer uuid,p_outgoing uuid,p_cabinet uuid,p_label text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare o private.game_offers; c uuid; p uuid;
begin
  perform private.snh_require_game_coordinator();
  select * into strict o from private.game_offers where id=p_offer and closed_at is null for update;
  c := o.cabinet_id;
  if c is null then
    if p_cabinet is not null then
      select id into strict c from private.game_cabinets where id=p_cabinet and (o.game_id is null or game_id=o.game_id);
    else
      if char_length(btrim(p_label)) not between 1 and 120 or p_label is null then raise exception 'Enter a cabinet label'; end if;
      if o.game_id is not null then
        perform 1 from public.games where id=o.game_id for update;
        if exists(select 1 from private.game_cabinets where game_id=o.game_id and lower(btrim(label))=lower(btrim(p_label)))
          then raise exception 'Choose the existing cabinet or use a distinct label'; end if;
      end if;
      insert into private.game_cabinets(game_id,provisional_title,label)
        values(o.game_id,o.title,btrim(p_label)) returning id into c;
    end if;
  end if;
  update private.game_offers set cabinet_id=c where id=o.id and cabinet_id is null;
  select id into p from private.game_rotation_plans where incoming_cabinet_id=c and canceled_at is null and arrival_placement_id is null;
  if p is not null then
    if (select outgoing_cabinet_id from private.game_rotation_plans where id=p) is distinct from p_outgoing then raise exception 'Edit the existing move for this cabinet'; end if;
    return p;
  end if;
  if exists(select 1 from private.game_cabinet_placements where cabinet_id=c and departure_confirmed_at is null) then raise exception 'Cabinet is already placed'; end if;
  return public.snh_save_rotation_plan(null,c,p_outgoing,null,null,null);
end; $$;

create function public.snh_link_rotation_catalog(p_cabinet uuid,p_game uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.snh_require_game_coordinator();
  perform 1 from public.games where id=p_game and deleted_at is null for update;
  if not found then raise exception 'Catalog game unavailable'; end if;
  update private.game_cabinets set game_id=p_game where id=p_cabinet and (game_id is null or game_id=p_game);
  if not found then raise exception 'Cabinet already linked to another title'; end if;
end; $$;
revoke all on function public.snh_plan_offer(uuid,uuid,uuid,text),public.snh_link_rotation_catalog(uuid,uuid) from public,anon;
grant execute on function public.snh_plan_offer(uuid,uuid,uuid,text),public.snh_link_rotation_catalog(uuid,uuid) to authenticated;

create or replace function public.snh_rotation_game_offers()
returns setof jsonb language sql stable security definer set search_path = '' as $$
  select to_jsonb(o) || jsonb_build_object('interest_count',(select count(*) from private.game_offer_interest i where i.offer_id=o.id))
  from private.game_offers o where private.snh_game_rotation_can_read() order by o.created_at desc,o.id;
$$;
