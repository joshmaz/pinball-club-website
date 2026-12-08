CREATE OR REPLACE FUNCTION private.snh_pinballmap_apply(p_run uuid, p_kind text, p_payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_before jsonb; v_result jsonb; v_after jsonb; v_actor uuid;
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
 insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,old_data,new_data,metadata)
 select 'games',
   case when before_row.key is null then 'insert' when after_row.key is null then 'delete' else 'update' end,
   v_actor, case split_part(coalesce(after_row.key,before_row.key),':',1)
     when 'games' then 'game' when 'locations' then 'game_location_stint'
     when 'conditions' then 'club_issue' when 'images' then 'game_image' end,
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
