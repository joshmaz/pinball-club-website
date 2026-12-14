begin;

create index audit_log_import_run_history_idx
  on public.audit_log ((metadata->>'run_id'), created_at desc, id desc)
  where metadata->>'job' in ('pinballmap_ingest', 'pintips_import');

create function public.snh_import_run_audit_history(
  p_run_id uuid,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null
) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.snh_require_operations_admin();
  if p_run_id is null or (p_before_created_at is null) <> (p_before_id is null) then
    raise exception 'invalid import run audit request' using errcode = '22023';
  end if;

  return (
    select coalesce(jsonb_agg(to_jsonb(page) order by page.created_at desc, page.id desc), '[]'::jsonb)
    from (
      select al.id, al.created_at, al.module, al.action, al.entity_type, al.entity_id,
             al.old_data, al.new_data, al.metadata, al.actor_user_id,
             coalesce(nullif(m.display_name, ''), nullif(m.email, ''), al.actor_user_id::text, 'System') as actor_label
      from public.audit_log al
      left join public.members m on m.user_id = al.actor_user_id
      where al.metadata->>'run_id' = p_run_id::text
        and al.metadata->>'job' in ('pinballmap_ingest', 'pintips_import')
        and (p_before_created_at is null or (al.created_at, al.id) < (p_before_created_at, p_before_id))
      order by al.created_at desc, al.id desc
      limit 50
    ) page
  );
end;
$$;

revoke all on function public.snh_import_run_audit_history(uuid, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.snh_import_run_audit_history(uuid, timestamptz, uuid) to authenticated;

commit;
