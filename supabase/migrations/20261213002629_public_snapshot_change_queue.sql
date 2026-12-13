create table public.public_snapshot_changes (
  dataset text not null check (dataset in ('games', 'events')),
  record_id uuid not null,
  revision uuid not null default gen_random_uuid(),
  queued_at timestamptz not null default clock_timestamp(),
  primary key (dataset, record_id)
);

alter table public.public_snapshot_changes enable row level security;
revoke all on public.public_snapshot_changes from public, anon, authenticated, service_role;
grant select, delete on public.public_snapshot_changes to service_role;

create index public_snapshot_changes_pending_idx
  on public.public_snapshot_changes (dataset, queued_at, record_id);

create function private.queue_public_snapshot_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  old_id uuid;
  new_id uuid;
begin
  if tg_op = 'UPDATE' and to_jsonb(old) = to_jsonb(new) then
    return null;
  end if;
  if tg_op <> 'INSERT' then
    old_id := (to_jsonb(old) ->> tg_argv[1])::uuid;
  end if;
  if tg_op <> 'DELETE' then
    new_id := (to_jsonb(new) ->> tg_argv[1])::uuid;
  end if;

  insert into public.public_snapshot_changes (dataset, record_id)
  select tg_argv[0], id
  from (select distinct id from unnest(array[old_id, new_id]) as ids(id) where id is not null) pending
  order by id
  on conflict (dataset, record_id) do update
    set revision = gen_random_uuid(), queued_at = clock_timestamp();
  return null;
end
$$;

revoke all on function private.queue_public_snapshot_change() from public, anon, authenticated, service_role;

create trigger events_queue_public_snapshot
after insert or update or delete on public.events
for each row execute function private.queue_public_snapshot_change('events', 'id');

create trigger games_queue_public_snapshot
after insert or update or delete on public.games
for each row execute function private.queue_public_snapshot_change('games', 'id');

create trigger game_images_queue_public_snapshot
after insert or update or delete on public.game_images
for each row execute function private.queue_public_snapshot_change('games', 'game_id');

create trigger game_location_stints_queue_public_snapshot
after insert or update or delete on public.game_location_stints
for each row execute function private.queue_public_snapshot_change('games', 'game_id');
