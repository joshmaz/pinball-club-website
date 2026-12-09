begin;

create table private.feature_flags (
  key text primary key check (key ~ '^[a-z][a-z0-9_]{0,79}$'),
  name text not null check (length(btrim(name)) > 0),
  description text not null check (length(btrim(description)) > 0),
  category text not null check (category in ('release', 'operational')),
  default_enabled boolean not null check (category <> 'release' or not default_enabled),
  enabled boolean not null,
  owner text not null check (length(btrim(owner)) > 0),
  created_at timestamptz not null default now(),
  review_on date not null check (isfinite(review_on)),
  tracking_reference text,
  browser_visible boolean not null default false,
  retired_at timestamptz,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null
);

alter table private.feature_flags enable row level security;
revoke all on table private.feature_flags from public, anon, authenticated, service_role;

-- NULL distinguishes an absent, retired or invisible key from a disabled flag.
-- Trusted database callers use the same lookup with the default visibility.
create function private.snh_feature_flag_value(p_key text, p_browser_only boolean default false)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select enabled
  from private.feature_flags
  where key = p_key and retired_at is null
    and (not p_browser_only or browser_visible);
$$;

create function private.snh_browser_feature_flag(p_key text)
returns boolean
language sql stable security definer set search_path = ''
begin atomic
  select private.snh_feature_flag_value(p_key, true);
end;

create function private.snh_list_feature_flags()
returns setof private.feature_flags
language plpgsql stable security definer set search_path = ''
as $$
begin
  if auth.uid() is null or not public.snh_member_has_effective_role('club_admin') then
    raise exception 'Website Administrator required' using errcode = '42501';
  end if;

  return query select * from private.feature_flags order by key;
end;
$$;

create function private.snh_set_feature_flag(
  p_key text, p_enabled boolean, p_expected_updated_at timestamptz, p_reason text
)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_reason text := regexp_replace(p_reason, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  v_flag private.feature_flags;
  v_previous boolean;
  v_changed_at timestamptz;
begin
  if v_actor is null or not public.snh_member_has_effective_role('club_admin') then
    raise exception 'Website Administrator required' using errcode = '42501';
  end if;

  if p_enabled is null or p_expected_updated_at is null
    or v_reason is null or length(v_reason) not between 1 and 500 then
    raise exception 'Supply a value, last modification time, and reason (1 to 500 characters)'
      using errcode = '22023';
  end if;

  select * into v_flag from private.feature_flags
    where key = p_key and retired_at is null for update;
  if not found then
    raise exception 'Active feature flag not found' using errcode = 'P0002';
  end if;

  if v_flag.updated_at is distinct from p_expected_updated_at then
    raise exception 'Feature flag changed. Refresh before trying again.' using errcode = 'P0001';
  end if;
  if v_flag.enabled = p_enabled then
    return to_jsonb(v_flag);
  end if;

  v_previous := v_flag.enabled;
  v_changed_at := greatest(clock_timestamp(), v_flag.updated_at + interval '1 microsecond');
  update private.feature_flags
    set enabled = p_enabled, updated_by = v_actor, updated_at = v_changed_at
    where key = p_key returning * into v_flag;

  insert into public.audit_log (
    created_at, module, action, actor_user_id, entity_type, entity_id, old_data, new_data, metadata
  ) values (
    v_changed_at, 'operations', 'update', v_actor, 'feature_flag', p_key,
    jsonb_build_object('enabled', v_previous), jsonb_build_object('enabled', p_enabled),
    jsonb_build_object('reason', v_reason)
  );

  return to_jsonb(v_flag);
end;
$$;

-- The Data API exposes narrow invoker wrappers. The SQL bodies bind private
-- function references at creation, so clients need no private schema access.
create function public.snh_browser_feature_flag(p_key text)
returns boolean language sql stable set search_path = ''
begin atomic
  select private.snh_browser_feature_flag(p_key);
end;

create function public.snh_server_feature_flag(p_key text)
returns boolean language sql stable set search_path = ''
begin atomic
  select private.snh_feature_flag_value(p_key);
end;

create function public.snh_list_feature_flags()
returns jsonb language sql stable set search_path = ''
begin atomic
  select coalesce(jsonb_agg(to_jsonb(flag) order by flag.key), '[]'::jsonb)
  from private.snh_list_feature_flags() as flag;
end;

create function public.snh_set_feature_flag(
  p_key text, p_enabled boolean, p_expected_updated_at timestamptz, p_reason text
)
returns jsonb language sql set search_path = ''
begin atomic
  select private.snh_set_feature_flag(p_key, p_enabled, p_expected_updated_at, p_reason);
end;

revoke all on function private.snh_feature_flag_value(text, boolean), private.snh_browser_feature_flag(text),
  private.snh_list_feature_flags(), private.snh_set_feature_flag(text, boolean, timestamptz, text),
  public.snh_browser_feature_flag(text), public.snh_server_feature_flag(text),
  public.snh_list_feature_flags(), public.snh_set_feature_flag(text, boolean, timestamptz, text)
  from public, anon, authenticated, service_role;

grant execute on function private.snh_browser_feature_flag(text), public.snh_browser_feature_flag(text)
  to anon, authenticated;
grant execute on function private.snh_feature_flag_value(text, boolean), public.snh_server_feature_flag(text)
  to service_role;
grant execute on function private.snh_list_feature_flags(), public.snh_list_feature_flags(),
  private.snh_set_feature_flag(text, boolean, timestamptz, text),
  public.snh_set_feature_flag(text, boolean, timestamptz, text)
  to authenticated;

commit;
