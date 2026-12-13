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
  p_id uuid, p_version text, p_published_at timestamptz, p_token text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  receipt_id uuid;
begin
  if current_setting('role', true) is distinct from 'service_role' and (
    p_token is null or length(p_token) <> 64 or not exists (
      select 1 from private.public_snapshot_queue_credential
      where token_hash = sha256(convert_to(p_token, 'UTF8'))
    )
  ) then
    raise sqlstate 'PT403' using message = 'Invalid snapshot queue credential';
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

  if current_setting('role', true) is distinct from 'service_role' and p_origin is distinct from 'reconciliation' then
    raise sqlstate 'PT403' using message = 'This credential can only create reconciliation receipts';
  end if;
  -- Both writers recover the receipt on the current S3 object before beginning another write.
  delete from private.snapshot_publish_receipts where dataset = p_dataset and s3_version is null;
  insert into private.snapshot_publish_receipts (dataset, origin, changes, revisions)
  values (p_dataset, p_origin, p_changes, coalesce(p_revisions, '{}')) returning id into receipt_id;
  return receipt_id;
end
$$;

revoke all on function private.write_snapshot_publish_receipt(uuid,text,text,jsonb,uuid[],uuid,text,timestamptz,text) from public, anon, authenticated, service_role;
grant execute on function private.write_snapshot_publish_receipt(uuid,text,text,jsonb,uuid[],uuid,text,timestamptz,text) to anon, service_role;

create function public.snh_write_snapshot_publish_receipt(
  p_lease_id uuid, p_dataset text, p_origin text default null, p_changes jsonb default null,
  p_revisions uuid[] default null, p_id uuid default null, p_version text default null,
  p_published_at timestamptz default null, p_token text default null
) returns uuid language sql security invoker set search_path = ''
begin atomic
  select private.write_snapshot_publish_receipt(p_lease_id,p_dataset,p_origin,p_changes,p_revisions,p_id,p_version,p_published_at,p_token);
end;

revoke all on function public.snh_write_snapshot_publish_receipt(uuid,text,text,jsonb,uuid[],uuid,text,timestamptz,text) from public, anon, authenticated, service_role;
grant execute on function public.snh_write_snapshot_publish_receipt(uuid,text,text,jsonb,uuid[],uuid,text,timestamptz,text) to anon, service_role;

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
