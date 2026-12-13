create table private.public_snapshot_queue_credential (
  singleton boolean primary key default true check (singleton),
  token_hash bytea not null check (octet_length(token_hash) = 32)
);

alter table private.public_snapshot_queue_credential enable row level security;
revoke all on private.public_snapshot_queue_credential from public, anon, authenticated, service_role;
revoke select, delete on public.public_snapshot_changes from service_role;

create function private.access_public_snapshot_queue(
  p_token text, p_dataset text, p_limit integer, p_revisions uuid[]
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_token is null or length(p_token) <> 64 or not exists (
    select 1 from private.public_snapshot_queue_credential
    where token_hash = sha256(convert_to(p_token, 'UTF8'))
  ) then
    raise sqlstate 'PT403' using message = 'Invalid snapshot queue credential';
  end if;

  if p_dataset is null or p_dataset not in ('games', 'events') then
    raise sqlstate 'PT400' using message = 'Invalid snapshot queue dataset';
  end if;

  if p_revisions is not null then
    if cardinality(p_revisions) not between 1 and 50 then
      raise sqlstate 'PT400' using message = 'Invalid snapshot queue acknowledgment size';
    end if;
    delete from public.public_snapshot_changes
      where dataset = p_dataset and revision = any (p_revisions);
    return '[]'::jsonb;
  end if;

  if p_limit is null or p_limit not between 1 and 50 then
    raise sqlstate 'PT400' using message = 'Invalid snapshot queue read size';
  end if;

  return (
    select coalesce(jsonb_agg(jsonb_build_object('record_id', record_id, 'revision', revision)
      order by queued_at, record_id), '[]'::jsonb)
    from (
      select record_id, revision, queued_at
      from public.public_snapshot_changes
      where dataset = p_dataset
      order by queued_at, record_id
      limit p_limit
    ) pending
  );
end
$$;

revoke all on function private.access_public_snapshot_queue(text, text, integer, uuid[])
  from public, anon, authenticated, service_role;
grant execute on function private.access_public_snapshot_queue(text, text, integer, uuid[]) to anon;

-- The SQL-standard body resolves the private function at definition time.
-- The exposed wrapper runs as the caller and grants no private schema access.
create function public.snh_public_snapshot_queue(
  p_token text, p_dataset text, p_limit integer default null, p_revisions uuid[] default null
)
returns jsonb
language sql
security invoker
set search_path = ''
begin atomic
  select private.access_public_snapshot_queue(p_token, p_dataset, p_limit, p_revisions);
end;

revoke all on function public.snh_public_snapshot_queue(text, text, integer, uuid[])
  from public, anon, authenticated, service_role;
grant execute on function public.snh_public_snapshot_queue(text, text, integer, uuid[]) to anon;
