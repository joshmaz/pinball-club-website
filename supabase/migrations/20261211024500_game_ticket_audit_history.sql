begin;

-- Record the saved field changes and a curated ticket snapshot in the same transaction.
-- The historical snapshot comes from before an update/delete or after an insert.
create function private.snh_audit_club_issue(
  p_id uuid, p_before jsonb, p_after jsonb, p_actor uuid, p_metadata jsonb default '{}'::jsonb
) returns void
language plpgsql
set search_path = ''
as $$
declare
  v_fields constant text[] := array['title', 'body', 'status', 'game_id',
    'public_summary', 'submission_origin', 'submitted_at'];
  v_snapshot jsonb;
  v_old jsonb;
  v_new jsonb;
  v_game_title text;
  v_action text := case when p_before is null then 'insert'
    when p_after is null then 'delete' else 'update' end;
begin
  if v_action = 'update' then
    select jsonb_object_agg(field, p_before->field), jsonb_object_agg(field, p_after->field)
      into v_old, v_new
    from unnest(v_fields) as fields(field)
    where (p_before->field) is distinct from (p_after->field);

    if v_old is null and not (p_metadata ? 'withheld_fields') then return; end if;
  end if;

  select jsonb_object_agg(key, value) into v_snapshot
  from jsonb_each(coalesce(p_before, p_after))
  where key = any(v_fields);

  select g.title into v_game_title
  from public.games g where g.id = (v_snapshot->>'game_id')::uuid;

  if v_game_title is not null then
    v_snapshot := v_snapshot || jsonb_build_object('game_title', v_game_title);
  end if;

  insert into public.audit_log(module, action, actor_user_id, entity_type, entity_id, old_data, new_data, metadata)
  values ('games', v_action, p_actor, 'club_issue', p_id::text,
    coalesce(v_old, '{}'::jsonb), coalesce(v_new, '{}'::jsonb),
    p_metadata || jsonb_build_object('audit_format', 'field_changes_v1',
      'record_label', v_snapshot->>'title', 'record_snapshot', v_snapshot));
end;
$$;
revoke all on function private.snh_audit_club_issue(uuid, jsonb, jsonb, uuid, jsonb)
  from public, anon, authenticated;

create or replace function public.snh_club_issues_upsert (p_id uuid, p_fields jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_title text;
  v_before public.club_issues;
  v_after public.club_issues;
  v_gid uuid;
  v_status text;
  v_public_summary text;
begin
  if not public.snh_account_exists() then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  if p_fields ? 'publicSummary' and not coalesce(public.snh_member_has_any_assigned_role(), false) then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  v_public_summary := nullif(trim(p_fields->>'publicSummary'), '');
  if length(v_public_summary) > 280 then
    raise exception 'public summary must be at most 280 characters' using errcode = '22023';
  end if;

  v_title := nullif(trim(p_fields->>'title'), '');
  if v_title is null then
    raise exception 'title required' using errcode = '22023';
  end if;

  v_gid := case
    when p_fields ? 'gameId' and nullif(trim(p_fields->>'gameId'), '') is not null
      then (p_fields->>'gameId')::uuid
    else null
  end;

  if p_id is null then
    if v_gid is not null then
      perform private.snh_require_game_editable (v_gid);
    end if;

    v_status := coalesce(nullif(lower(trim(p_fields->>'status')), ''), 'open');
    if v_status not in ('open', 'in_progress', 'resolved') then
      raise exception 'invalid status' using errcode = '22023';
    end if;

    if not coalesce(public.snh_member_has_any_assigned_role (), false) then
      v_status := 'open';
    end if;

    insert into public.club_issues (
      game_id,
      title,
      body,
      status,
      created_by,
      submission_origin,
      submitted_at,
      public_summary
    )
    values (
      v_gid,
      v_title,
      nullif(trim(p_fields->>'body'), ''),
      v_status,
      auth.uid(),
      'member_portal',
      now(),
      v_public_summary
    ) returning * into v_after;

    perform private.snh_audit_club_issue(v_after.id, null, to_jsonb(v_after), auth.uid());
  else
    if not coalesce(public.snh_member_has_any_assigned_role (), false) then
      raise exception 'not authorized' using errcode = '42501';
    end if;

    select i.*
      into v_before
    from public.club_issues i
    where i.id = p_id
    for update;

    if not found then
      raise exception 'issue not found' using errcode = 'P0002';
    end if;

    if v_gid is not null then
      perform private.snh_require_game_editable (v_gid);
    end if;

    update public.club_issues i
    set
      game_id = case when p_fields ? 'gameId' then v_gid else i.game_id end,
      title = v_title,
      public_summary = case when p_fields ? 'publicSummary' then v_public_summary else i.public_summary end,
      body = case
        when p_fields ? 'body' then nullif(trim(p_fields->>'body'), '')
        else i.body
      end,
      status = case
        when p_fields ? 'status' then coalesce(nullif(lower(trim(p_fields->>'status')), ''), i.status)
        else i.status
      end
    where i.id = p_id
    returning i.* into v_after;

    perform private.snh_audit_club_issue(p_id, to_jsonb(v_before), to_jsonb(v_after), auth.uid());
  end if;
end;
$$;

CREATE OR REPLACE FUNCTION private.snh_pinballmap_apply(p_run uuid, p_kind text, p_payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_before jsonb; v_result jsonb; v_after jsonb; v_actor uuid; v_issue record;
begin
 if p_run is not null then
   select nullif(result->>'actor_user_id','')::uuid into v_actor from public.operations_job_runs where id=p_run and job='pinballmap_ingest' and status='running' for update;
   if not found then raise exception 'Import run is no longer running'; end if;
 else
   v_actor:=nullif(p_payload->>'manual_actor_user_id','')::uuid;
 end if;
 -- The catalog snapshot spans multiple tables. Serialize their writers for
 -- this short transaction so concurrent edits cannot appear in its audit diff.
 if p_kind='catalog' then
   lock table public.games, public.game_location_stints, public.game_images in share row exclusive mode;
 elsif p_kind='conditions' then
   lock table public.club_issues, public.club_issue_import_keys in share row exclusive mode;
 elsif p_kind='images' then
   lock table public.games in share mode;
   lock table public.game_images in share row exclusive mode;
 end if;
 v_before:=private.snh_pinballmap_snapshot(p_kind,p_payload);
 if p_kind='catalog' then v_result:=private.snh_pinballmap_catalog_core(p_payload);
 elsif p_kind='conditions' then v_result:=private.snh_pinballmap_conditions_core(p_payload);
 elsif p_kind='images' then v_result:=to_jsonb(private.snh_game_images_import_opdb(p_payload->>'opdb_id',p_payload->'images',false));
 else raise exception 'Invalid import stage'; end if;
 v_after:=private.snh_pinballmap_snapshot(p_kind,p_payload);
 if p_run is not null then
   perform private.snh_pinballmap_record_changes(p_run,v_before,v_after);
 end if;
 if p_kind = 'conditions' then
   for v_issue in
     select split_part(coalesce(a.key, b.key), ':', 2)::uuid as id,
       b.value->'data' as before_data, a.value->'data' as after_data
     from jsonb_each(v_before) b full join jsonb_each(v_after) a using (key)
     where b.value->'data' is distinct from a.value->'data'
   loop
     -- Keep imported comment text out of automatic audit entries.
     perform private.snh_audit_club_issue(v_issue.id, v_issue.before_data - 'body',
       v_issue.after_data - 'body', v_actor,
       jsonb_build_object('job', 'pinballmap_ingest', 'run_id', p_run,
         'game_id', coalesce(v_issue.after_data, v_issue.before_data)->>'game_id',
         'trigger', case when v_actor is null then 'scheduled' else 'manual' end) ||
       case when v_issue.before_data is not null and v_issue.after_data is not null
              and v_issue.before_data->'body' is distinct from v_issue.after_data->'body'
         then jsonb_build_object('withheld_fields', jsonb_build_array('body'))
         else '{}'::jsonb end);
   end loop;
   return v_result;
 end if;
 insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,old_data,new_data,metadata)
 select 'games',
   case when before_row.key is null then 'insert' when after_row.key is null then 'delete' else 'update' end,
   v_actor, case split_part(coalesce(after_row.key,before_row.key),':',1)
     when 'games' then 'game' when 'locations' then 'game_location_stint'
     when 'images' then 'game_image' end,
   split_part(coalesce(after_row.key,before_row.key),':',2),
   case when before_row.key is not null then jsonb_build_object('title',before_row.value->>'title',
     'map_at_club',before_row.value->'data'->'map_at_club','left_club_date',before_row.value->'data'->'left_club_date') else '{}'::jsonb end,
   case when after_row.key is not null then jsonb_build_object('title',after_row.value->>'title',
     'map_at_club',after_row.value->'data'->'map_at_club','left_club_date',after_row.value->'data'->'left_club_date') else '{}'::jsonb end,
   jsonb_build_object('job','pinballmap_ingest','run_id',p_run,
     'trigger',case when v_actor is null then 'scheduled' else 'manual' end,
     'game_id',coalesce(after_row.value,before_row.value)->>'game_id',
     'changed_fields',(select coalesce(jsonb_agg(field order by field),'[]')
       from jsonb_object_keys(coalesce(before_row.value->'data','{}')||coalesce(after_row.value->'data','{}')) field
       where (before_row.value->'data'->field) is distinct from (after_row.value->'data'->field)))
 from jsonb_each(v_before) before_row full join jsonb_each(v_after) after_row using (key)
 where before_row.value->'data' is distinct from after_row.value->'data';
 return v_result;
end; $function$;

commit;
