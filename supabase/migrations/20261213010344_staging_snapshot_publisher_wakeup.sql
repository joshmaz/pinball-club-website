-- This grant is for the built-in service role inside Supabase Edge Functions.
-- GitHub reconciliation continues to use the separate queue-only RPC token.
grant select, delete on public.public_snapshot_changes to service_role;

create table private.snapshot_publisher_wakeup (
  singleton boolean primary key default true check (singleton),
  last_wake_at timestamptz not null default '-infinity'
);
alter table private.snapshot_publisher_wakeup enable row level security;
revoke all on private.snapshot_publisher_wakeup from public, anon, authenticated, service_role;
insert into private.snapshot_publisher_wakeup default values;

create function private.wake_staging_snapshot_publisher()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  wake_secret text;
begin
  select decrypted_secret into wake_secret
    from vault.decrypted_secrets where name = 'snh_staging_snapshot_wake_secret';
  if wake_secret is null or not exists (select 1 from public.public_snapshot_changes) then
    return;
  end if;

  update private.snapshot_publisher_wakeup
    set last_wake_at = clock_timestamp()
    where singleton and last_wake_at < clock_timestamp() - interval '15 seconds';
  if not found then return; end if;

  perform net.http_post(
    url := 'https://eptbdrwmcwogxcjleudv.supabase.co/functions/v1/staging-snapshot-publisher',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-snapshot-wake-secret', wake_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
exception when others then
  -- Publishing is retried by cron. A wake-up failure must not fail the original edit.
  raise warning 'Could not wake staging snapshot publisher (SQLSTATE %)', sqlstate;
end
$$;

create function private.wake_staging_snapshot_publisher_on_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.wake_staging_snapshot_publisher();
  return null;
end
$$;

revoke all on function private.wake_staging_snapshot_publisher() from public, anon, authenticated, service_role;
revoke all on function private.wake_staging_snapshot_publisher_on_change() from public, anon, authenticated, service_role;

create trigger wake_staging_snapshot_publisher_on_change
after insert or update on public.public_snapshot_changes
for each statement execute function private.wake_staging_snapshot_publisher_on_change();
