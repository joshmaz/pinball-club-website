-- Persist the delivery key before sending. Retain no destination address in the ledger.
create table private.snh_alias_notices (
  id uuid primary key default gen_random_uuid(),
  revision uuid not null,
  destination_hash bytea not null,
  kind text not null check(kind in ('intro','active')),
  created_at timestamptz not null default now(),
  provider_id uuid,
  accepted_at timestamptz,
  unique(revision,destination_hash,kind)
);
alter table private.snh_alias_notices enable row level security;
revoke all on private.snh_alias_notices from public,anon,authenticated,service_role;

create function public.snh_routing_notice(p_owner uuid, p_address text, p_revision uuid,
  p_destination text, p_kind text, p_provider uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  fingerprint bytea := sha256(convert_to(p_destination,'UTF8'));
  notice private.snh_alias_notices;
begin
  if not exists(select from private.snh_routing_lock where owner=p_owner and expires>clock_timestamp())
    or not exists(select from private.snh_email_aliases a
      left join private.snh_alias_members() m on m.id=a.member_id
      where a.address=p_address and a.enabled and a.revision=p_revision
      and lower(case when a.member_id is not null then m.email
                     when a.confirmed_at is not null then a.destination end)=p_destination)
    then raise exception 'Routing configuration changed'; end if;

  insert into private.snh_alias_notices(revision,destination_hash,kind)
    values(p_revision,fingerprint,p_kind) on conflict do nothing;
  if p_provider is not null then
    update private.snh_alias_notices set provider_id=p_provider,accepted_at=now()
      where revision=p_revision and destination_hash=fingerprint and kind=p_kind and provider_id is null;
  end if;
  select * into strict notice from private.snh_alias_notices
    where revision=p_revision and destination_hash=fingerprint and kind=p_kind;
  return jsonb_build_object('id',notice.id,'accepted',notice.provider_id is not null);
end;
$$;
revoke all on function public.snh_routing_notice(uuid,text,uuid,text,text,uuid) from public,anon,authenticated;
grant execute on function public.snh_routing_notice(uuid,text,uuid,text,text,uuid) to service_role;
