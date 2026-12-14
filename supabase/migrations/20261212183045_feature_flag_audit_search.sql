begin;

create function private.snh_feature_flag_audit_history(
  p_key text, p_before_created_at timestamptz, p_before_id uuid, p_exact boolean
)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  v_rows jsonb;
begin
  if auth.uid() is null or not public.snh_member_has_effective_role('club_admin') then
    raise exception 'Website Administrator required' using errcode = '42501';
  end if;
  if p_key is null or length(btrim(p_key)) not between 1 and 80
    or (p_exact and p_key !~ '^[a-z][a-z0-9_]{0,79}$')
    or p_exact is null
    or (p_before_created_at is null) <> (p_before_id is null) then
    raise exception 'Invalid feature flag history request' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(to_jsonb(page) order by page.created_at desc, page.id desc), '[]'::jsonb)
  into v_rows
  from (
    select al.id, al.created_at, al.module, al.action, al.entity_type, al.entity_id,
      al.old_data, al.new_data, al.metadata, al.actor_user_id,
      coalesce(nullif(m.display_name, ''), nullif(m.email, ''), al.actor_user_id::text, 'System') as actor_label,
      coalesce(flag.name, al.entity_id) as record_label
    from public.audit_log al
    left join public.members m on m.user_id = al.actor_user_id
    left join private.feature_flags flag on flag.key = al.entity_id
    where al.module = 'operations' and al.entity_type = 'feature_flag' and (
        (p_exact and al.entity_id = p_key) or
        (not p_exact and (strpos(lower(al.entity_id),lower(btrim(p_key))) > 0
          or strpos(lower(flag.name),lower(btrim(p_key))) > 0)))
      and (p_before_created_at is null or (al.created_at, al.id) < (p_before_created_at, p_before_id))
    order by al.created_at desc, al.id desc
    limit 50
  ) page;
  return v_rows;
end;
$$;

create or replace function private.snh_feature_flag_audit_history(
  p_key text, p_before_created_at timestamptz, p_before_id uuid
) returns jsonb language sql stable security definer set search_path = ''
begin atomic
  select private.snh_feature_flag_audit_history(p_key, p_before_created_at, p_before_id, true);
end;

create function public.snh_feature_flag_audit_search(
  p_query text, p_before_created_at timestamptz default null, p_before_id uuid default null
) returns jsonb language sql stable set search_path = ''
begin atomic
  select private.snh_feature_flag_audit_history(p_query, p_before_created_at, p_before_id, false);
end;

revoke all on function private.snh_feature_flag_audit_history(text,timestamptz,uuid,boolean),
  public.snh_feature_flag_audit_search(text,timestamptz,uuid) from public,anon,authenticated;
grant execute on function private.snh_feature_flag_audit_history(text,timestamptz,uuid,boolean),
  public.snh_feature_flag_audit_search(text,timestamptz,uuid) to authenticated;

commit;
