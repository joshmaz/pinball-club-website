-- Only the service role can resolve destinations or record provider state.
create table private.snh_routing_state (
  address text primary key,
  rule_id text unique,
  status text not null,
  checked_at timestamptz not null default now()
);
create table private.snh_routing_lock (
  singleton boolean primary key default true check (singleton),
  owner uuid, expires timestamptz
);
insert into private.snh_routing_lock default values;
revoke all on private.snh_routing_state, private.snh_routing_lock from public, anon, authenticated, service_role;

create function public.snh_routing_snapshot(p_owner uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  if p_owner is not null then
    update private.snh_routing_lock set owner=p_owner, expires=now()+interval '90 seconds'
      where owner is null or expires < now();
    if not found then return null; end if;
  end if;
  return (
    with desired as (
      select a.address, a.enabled, false as shared, a.revision,
        case when a.enabled then lower(case when a.member_id is not null then m.email
          when a.confirmed_at is not null then a.destination end) end as destination
      from private.snh_email_aliases a left join private.snh_alias_members() m on m.id=a.member_id
      union all
      select r.address,true,true,null::uuid,d.receiving_address
      from private.snh_inbox_alert_routes r left join private.snh_inbox_destinations d using(address)
    )
    select jsonb_agg(to_jsonb(d)||jsonb_build_object('rule',s.rule_id,'status',s.status,'checked',s.checked_at)
      order by d.address) from desired d left join private.snh_routing_state s using(address)
  );
end;
$$;

create function public.snh_routing_finish(p_owner uuid, p_results jsonb)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  update private.snh_routing_lock set owner=null,expires=null
    where owner=p_owner and expires>now();
  if not found then return false; end if;
  insert into private.snh_routing_state(address,rule_id,status)
    select address,rule,status from jsonb_to_recordset(p_results) as x(address text,rule text,status text)
  on conflict(address) do update set rule_id=excluded.rule_id,status=excluded.status,checked_at=now();
  return true;
end;
$$;
revoke all on function public.snh_routing_snapshot(uuid), public.snh_routing_finish(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.snh_routing_snapshot(uuid), public.snh_routing_finish(uuid,jsonb) to service_role;

-- Do not accept an edit while another sync is applying a previous revision.
create function private.snh_alias_changed() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  perform 1 from private.snh_routing_lock where singleton for update;
  if exists(select from private.snh_routing_lock where owner is not null and expires>now()) then
    raise exception 'Routing sync in progress. Retry shortly.';
  end if;
  insert into private.snh_routing_state(address,status) values(new.address,'queued')
  on conflict(address) do update set status=case when snh_routing_state.rule_id is not null
    then 'revocation' else 'queued' end;
  return new;
end;
$$;
revoke all on function private.snh_alias_changed() from public,anon,authenticated;
create trigger snh_alias_changed after insert or update of enabled,member_id,destination
  on private.snh_email_aliases for each row execute function private.snh_alias_changed();
