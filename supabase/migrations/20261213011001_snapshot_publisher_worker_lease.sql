alter table private.snapshot_publisher_wakeup
  add column lease_id uuid,
  add column lease_until timestamptz;

create function private.control_staging_snapshot_lease(
  p_lease_id uuid, p_release boolean, p_token text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if current_setting('role', true) is distinct from 'service_role' and (
    p_token is null or length(p_token) <> 64 or not exists (
      select 1 from private.public_snapshot_queue_credential
      where token_hash = sha256(convert_to(p_token, 'UTF8'))
    )
  ) then
    raise sqlstate 'PT403' using message = 'Invalid snapshot queue credential';
  end if;

  if p_lease_id is null or p_release is null then
    raise sqlstate 'PT400' using message = 'Invalid snapshot publisher lease request';
  end if;

  if p_release then
    update private.snapshot_publisher_wakeup set lease_id = null, lease_until = null
      where singleton and lease_id = p_lease_id;
  else
    -- Both publisher entry points have execution limits shorter than this lease.
    update private.snapshot_publisher_wakeup
      set lease_id = p_lease_id, lease_until = clock_timestamp() + interval '10 minutes'
      where singleton and (lease_until is null or lease_until <= clock_timestamp());
  end if;
  return found;
end
$$;

revoke all on function private.control_staging_snapshot_lease(uuid, boolean, text)
  from public, anon, authenticated, service_role;
grant execute on function private.control_staging_snapshot_lease(uuid, boolean, text) to anon, service_role;

create function public.snh_staging_snapshot_lease(
  p_lease_id uuid, p_release boolean, p_token text default null
)
returns boolean
language sql
security invoker
set search_path = ''
begin atomic
  select private.control_staging_snapshot_lease(p_lease_id, p_release, p_token);
end;

revoke all on function public.snh_staging_snapshot_lease(uuid, boolean, text)
  from public, anon, authenticated, service_role;
grant execute on function public.snh_staging_snapshot_lease(uuid, boolean, text) to anon, service_role;
