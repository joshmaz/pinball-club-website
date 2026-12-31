-- Monitor persisted sync outcomes only. No provider access or delivery side effects.
alter table private.snh_routing_state add column problem_since timestamptz;

create function private.snh_track_route_problem() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.status in ('active','disabled','pending','notice_retry','queued') then
    new.problem_since := null;
  elsif tg_op = 'INSERT' then
    new.problem_since := now();
  else
    new.problem_since := coalesce(old.problem_since, now());
  end if;
  return new;
end;
$$;
revoke all on function private.snh_track_route_problem() from public, anon, authenticated;
create trigger track_route_problem before insert or update of status on private.snh_routing_state
  for each row execute function private.snh_track_route_problem();

create function private.snh_route_health() returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform private.snh_require_operations_admin();
  -- Only current directory entries count. A null owner acquires no sync lease.
  return (
    select jsonb_build_object(
      'stale', count(*) filter (where s.checked_at is null or s.checked_at < now() - interval '30 minutes'),
      'problems', count(*) filter (where s.problem_since <= now() - interval '20 minutes'
        and s.checked_at > s.problem_since),
      'total', count(*)
    )
    from jsonb_to_recordset(public.snh_routing_snapshot(null)) as expected(address text)
    left join private.snh_routing_state s using (address)
  );
end;
$$;
revoke all on function private.snh_route_health() from public, anon, authenticated, service_role;
grant execute on function private.snh_route_health() to authenticated;

create function public.snh_route_health() returns jsonb
language sql security invoker set search_path = ''
begin atomic select private.snh_route_health(); end;
revoke all on function public.snh_route_health() from public, anon, authenticated, service_role;
grant execute on function public.snh_route_health() to authenticated;
