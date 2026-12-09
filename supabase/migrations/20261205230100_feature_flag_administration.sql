begin;

-- Add an actor display label to the existing administrator-only list.
create function private.snh_feature_flag_admin_list()
returns jsonb language sql stable security definer set search_path = ''
begin atomic
  select coalesce(jsonb_agg(
    to_jsonb(flag) || jsonb_build_object('updated_by_label',
      coalesce(nullif(m.display_name, ''), nullif(m.email, ''), flag.updated_by::text))
    order by flag.key), '[]'::jsonb)
  from private.snh_list_feature_flags() flag
  left join public.members m on m.user_id = flag.updated_by;
end;

create or replace function public.snh_list_feature_flags()
returns jsonb language sql stable set search_path = ''
begin atomic
  select private.snh_feature_flag_admin_list();
end;

create function private.snh_review_feature_flag(
  p_key text, p_review_on date, p_expected_updated_at timestamptz, p_reason text
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_reason text := regexp_replace(p_reason, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  v_flag private.feature_flags;
  v_previous date;
  v_changed_at timestamptz;
begin
  if v_actor is null or not public.snh_member_has_effective_role('club_admin') then
    raise exception 'Website Administrator required' using errcode = '42501';
  end if;
  if p_review_on is null or not isfinite(p_review_on)
    or p_review_on <= (now() at time zone 'America/New_York')::date
    or p_expected_updated_at is null or v_reason is null or length(v_reason) not between 1 and 500 then
    raise exception 'Supply a future review date, last modification time, and reason (1 to 500 characters)'
      using errcode = '22023';
  end if;

  select * into v_flag from private.feature_flags where key = p_key and retired_at is null for update;
  if not found then
    raise exception 'Active feature flag not found' using errcode = 'P0002';
  end if;
  if v_flag.updated_at is distinct from p_expected_updated_at then
    raise exception 'Feature flag changed. Refresh before trying again.' using errcode = 'P0001';
  end if;

  v_previous := v_flag.review_on;
  v_changed_at := greatest(clock_timestamp(), v_flag.updated_at + interval '1 microsecond');
  update private.feature_flags set review_on = p_review_on, updated_at = v_changed_at, updated_by = v_actor
    where key = p_key returning * into v_flag;

  insert into public.audit_log (
    created_at, module, action, actor_user_id, entity_type, entity_id, old_data, new_data, metadata
  ) values (
    v_changed_at, 'operations', 'review', v_actor, 'feature_flag', p_key,
    jsonb_build_object('review_on', v_previous), jsonb_build_object('review_on', p_review_on),
    jsonb_build_object('reason', v_reason)
  );
  return to_jsonb(v_flag);
end;
$$;

create function public.snh_review_feature_flag(
  p_key text, p_review_on date, p_expected_updated_at timestamptz, p_reason text
)
returns jsonb language sql set search_path = ''
begin atomic
  select private.snh_review_feature_flag(p_key, p_review_on, p_expected_updated_at, p_reason);
end;

-- Return the same row shape and keyset pagination as Operations Audit.
-- Filter at the database so older changes for a flag are not hidden by page limits.
create function private.snh_feature_flag_audit_history(
  p_key text, p_before_created_at timestamptz, p_before_id uuid
)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  v_rows jsonb;
begin
  if auth.uid() is null or not public.snh_member_has_effective_role('club_admin') then
    raise exception 'Website Administrator required' using errcode = '42501';
  end if;
  if p_key is null or p_key !~ '^[a-z][a-z0-9_]{0,79}$'
    or (p_before_created_at is null) <> (p_before_id is null) then
    raise exception 'Invalid feature flag history request' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(to_jsonb(page) order by page.created_at desc, page.id desc), '[]'::jsonb)
  into v_rows
  from (
    select al.id, al.created_at, al.module, al.action, al.entity_type, al.entity_id,
      al.old_data, al.new_data, al.metadata, al.actor_user_id,
      coalesce(nullif(m.display_name, ''), nullif(m.email, ''), al.actor_user_id::text, 'System') as actor_label,
      coalesce(flag.name, p_key) as record_label
    from public.audit_log al
    left join public.members m on m.user_id = al.actor_user_id
    left join private.feature_flags flag on flag.key = al.entity_id
    where al.module = 'operations' and al.entity_type = 'feature_flag' and al.entity_id = p_key
      and (p_before_created_at is null or (al.created_at, al.id) < (p_before_created_at, p_before_id))
    order by al.created_at desc, al.id desc
    limit 50
  ) page;
  return v_rows;
end;
$$;

create function public.snh_feature_flag_audit_history(
  p_key text, p_before_created_at timestamptz default null, p_before_id uuid default null
)
returns jsonb language sql stable set search_path = ''
begin atomic
  select private.snh_feature_flag_audit_history(p_key, p_before_created_at, p_before_id);
end;

revoke all on function private.snh_feature_flag_admin_list(),
  private.snh_review_feature_flag(text, date, timestamptz, text),
  public.snh_review_feature_flag(text, date, timestamptz, text),
  private.snh_feature_flag_audit_history(text, timestamptz, uuid),
  public.snh_feature_flag_audit_history(text, timestamptz, uuid)
  from public, anon, authenticated, service_role;

grant execute on function private.snh_feature_flag_admin_list(),
  private.snh_review_feature_flag(text, date, timestamptz, text),
  public.snh_review_feature_flag(text, date, timestamptz, text),
  private.snh_feature_flag_audit_history(text, timestamptz, uuid),
  public.snh_feature_flag_audit_history(text, timestamptz, uuid)
  to authenticated;

commit;
