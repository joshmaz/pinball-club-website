-- Production-only supplement to the shared public_snapshot_change_queue migration.
-- Only the local Edge service role can acquire the lease or write receipts.
create table private.snapshot_publisher_wakeup (
  singleton boolean primary key default true check (singleton),
  last_wake_at timestamptz not null default '-infinity'
);
alter table private.snapshot_publisher_wakeup enable row level security;
revoke all on private.snapshot_publisher_wakeup from public, anon, authenticated, service_role;
insert into private.snapshot_publisher_wakeup default values;

alter table private.snapshot_publisher_wakeup
  add column lease_id uuid,
  add column lease_until timestamptz;

create function private.control_production_snapshot_lease(
  p_lease_id uuid, p_release boolean
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if current_setting('role', true) is distinct from 'service_role' then
    raise sqlstate 'PT403' using message = 'Snapshot publisher service role required';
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

revoke all on function private.control_production_snapshot_lease(uuid, boolean)
  from public, anon, authenticated, service_role;
grant execute on function private.control_production_snapshot_lease(uuid, boolean) to service_role;

create function public.snh_production_snapshot_lease(
  p_lease_id uuid, p_release boolean default null
)
returns boolean
language sql
security invoker
set search_path = ''
begin atomic
  select private.control_production_snapshot_lease(p_lease_id, p_release);
end;

revoke all on function public.snh_production_snapshot_lease(uuid, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.snh_production_snapshot_lease(uuid, boolean) to service_role;

create table private.snapshot_publish_receipts (
  id uuid primary key default gen_random_uuid(),
  dataset text not null check (dataset in ('games', 'events')),
  origin text not null check (origin in ('queued edit', 'reconciliation')),
  changes jsonb not null check (jsonb_typeof(changes) = 'array'),
  revisions uuid[] not null default '{}',
  started_at timestamptz not null default clock_timestamp(),
  published_at timestamptz,
  s3_version text,
  unique (dataset, s3_version)
);
alter table private.snapshot_publish_receipts enable row level security;
revoke all on private.snapshot_publish_receipts from public, anon, authenticated, service_role;
create index snapshot_publish_receipts_latest on private.snapshot_publish_receipts (published_at desc) where published_at is not null;

create function private.write_snapshot_publish_receipt(
  p_lease_id uuid, p_dataset text, p_origin text, p_changes jsonb, p_revisions uuid[],
  p_id uuid, p_version text, p_published_at timestamptz
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  receipt_id uuid;
begin
  if current_setting('role', true) is distinct from 'service_role' then
    raise sqlstate 'PT403' using message = 'Snapshot publisher service role required';
  end if;
  if not exists (
    select 1 from private.snapshot_publisher_wakeup
    where singleton and lease_id = p_lease_id and lease_until > clock_timestamp()
  ) then
    raise sqlstate 'PT409' using message = 'The snapshot publisher lease has expired';
  end if;

  if p_id is not null then
    if nullif(p_version, '') is null or p_published_at is null then
      raise sqlstate 'PT400' using message = 'A confirmed S3 version and time are required';
    end if;
    if exists (select 1 from private.snapshot_publish_receipts
      where id = p_id and dataset = p_dataset and s3_version = p_version) then
      return p_id;
    end if;
    update private.snapshot_publish_receipts
    set s3_version = p_version, published_at = p_published_at
    where id = p_id and dataset = p_dataset and s3_version is null
    returning id into receipt_id;
    if not found then raise sqlstate 'PT409' using message = 'Unknown snapshot receipt or conflicting S3 version'; end if;
    return receipt_id;
  end if;

  -- Both writers recover the receipt on the current S3 object before beginning another write.
  delete from private.snapshot_publish_receipts where dataset = p_dataset and s3_version is null;
  insert into private.snapshot_publish_receipts (dataset, origin, changes, revisions)
  values (p_dataset, p_origin, p_changes, coalesce(p_revisions, '{}')) returning id into receipt_id;
  return receipt_id;
end
$$;

revoke all on function private.write_snapshot_publish_receipt(uuid,text,text,jsonb,uuid[],uuid,text,timestamptz) from public, anon, authenticated, service_role;
grant execute on function private.write_snapshot_publish_receipt(uuid,text,text,jsonb,uuid[],uuid,text,timestamptz) to service_role;

create function public.snh_write_snapshot_publish_receipt(
  p_lease_id uuid, p_dataset text, p_origin text default null, p_changes jsonb default null,
  p_revisions uuid[] default null, p_id uuid default null, p_version text default null,
  p_published_at timestamptz default null
) returns uuid language sql security invoker set search_path = ''
begin atomic
  select private.write_snapshot_publish_receipt(p_lease_id,p_dataset,p_origin,p_changes,p_revisions,p_id,p_version,p_published_at);
end;

revoke all on function public.snh_write_snapshot_publish_receipt(uuid,text,text,jsonb,uuid[],uuid,text,timestamptz) from public, anon, authenticated, service_role;
grant execute on function public.snh_write_snapshot_publish_receipt(uuid,text,text,jsonb,uuid[],uuid,text,timestamptz) to service_role;

create function private.list_snapshot_publish_receipts()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.snh_member_has_effective_role('club_admin') then
    raise sqlstate '42501' using message = 'Website Administrator required';
  end if;
  return (select coalesce(jsonb_agg(to_jsonb(receipt) order by published_at desc, id desc), '[]'::jsonb)
    from (select id,dataset,origin,changes,revisions,published_at,s3_version from private.snapshot_publish_receipts
      where published_at is not null order by published_at desc,id desc limit 20) receipt);
end
$$;
revoke all on function private.list_snapshot_publish_receipts() from public, anon, authenticated, service_role;
grant execute on function private.list_snapshot_publish_receipts() to authenticated;

create function public.snh_list_snapshot_publish_receipts()
returns jsonb language sql stable security invoker set search_path = ''
begin atomic select private.list_snapshot_publish_receipts(); end;
revoke all on function public.snh_list_snapshot_publish_receipts() from public, anon, authenticated, service_role;
grant execute on function public.snh_list_snapshot_publish_receipts() to authenticated;

-- The production wake-up is inert until its own secret is configured in Vault.
create function private.wake_production_snapshot_publisher()
returns void language plpgsql security definer set search_path = '' as $$
declare
  wake_secret text;
begin
  select decrypted_secret into wake_secret
    from vault.decrypted_secrets where name = 'snh_production_snapshot_wake_secret';
  if wake_secret is null or not exists (select 1 from public.public_snapshot_changes) then return; end if;

  update private.snapshot_publisher_wakeup set last_wake_at = clock_timestamp()
    where singleton and last_wake_at < clock_timestamp() - interval '15 seconds';
  if not found then return; end if;

  perform net.http_post(
    url := 'https://dawypferbucqanrkcdkj.supabase.co/functions/v1/production-snapshot-publisher',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-snapshot-wake-secret', wake_secret),
    body := '{}'::jsonb, timeout_milliseconds := 60000
  );
exception when others then
  raise warning 'Could not wake production snapshot publisher (SQLSTATE %)', sqlstate;
end
$$;

create function private.wake_production_snapshot_publisher_on_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform private.wake_production_snapshot_publisher();
  return null;
end
$$;

revoke all on function private.wake_production_snapshot_publisher() from public, anon, authenticated, service_role;
revoke all on function private.wake_production_snapshot_publisher_on_change() from public, anon, authenticated, service_role;

create trigger wake_production_snapshot_publisher_on_change
after insert or update on public.public_snapshot_changes
for each statement execute function private.wake_production_snapshot_publisher_on_change();
