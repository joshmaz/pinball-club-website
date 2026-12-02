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

  -- Older editors submit a blank draft as part of unrelated saves.
  if v_status = 'draft' and v_price is null and v_notes is null
     and v_listed is null and v_sold is null then
    return;
  end if;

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
