begin;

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
 if p_kind = 'catalog' then
   -- Group only rows changed in this transaction. Later image imports remain separate.
   with changes as (
     select coalesce(a.value,b.value)->>'game_id' as game_id,
       split_part(coalesce(a.key,b.key),':',1) as kind,
       split_part(coalesce(a.key,b.key),':',2) as record_id,
       b.value->'data' as before_data, a.value->'data' as after_data
     from jsonb_each(v_before) b full join jsonb_each(v_after) a using (key)
     where b.value->'data' is distinct from a.value->'data'
   ), grouped as (
     select game_id,
       (jsonb_agg(before_data) filter (where kind='games'))->0 as game_before,
       (jsonb_agg(after_data) filter (where kind='games'))->0 as game_after,
       bool_or(before_data is null) filter (where kind='games') as game_created,
       coalesce(jsonb_agg(jsonb_build_object('id',record_id,
         'before', (select jsonb_object_agg(key,value) from jsonb_each(before_data)
                    where key in ('address','joined_club_date','left_club_date','date_unknown')),
         'after', (select jsonb_object_agg(key,value) from jsonb_each(after_data)
                   where key in ('address','joined_club_date','left_club_date','date_unknown')))
         order by record_id) filter (where kind='locations'),'[]'::jsonb) as stints,
       coalesce(jsonb_agg(jsonb_build_object('id',record_id,
         'before', (select jsonb_object_agg(key,value) from jsonb_each(before_data)
                    where key in ('image_type','is_primary','source_type','source_url','usage_status')),
         'after', (select jsonb_object_agg(key,value) from jsonb_each(after_data)
                   where key in ('image_type','is_primary','source_type','source_url','usage_status')))
         order by record_id) filter (where kind='images'),'[]'::jsonb) as images,
       max(after_data->>'left_club_date') filter (where kind='locations'
         and before_data is not null and before_data->>'left_club_date' is null) as departure_date
     from changes group by game_id
   ), events as (
     select gr.*, g.title, g.map_at_club,
       case
         when game_created then 'added'
         when game_before->>'map_at_club' = 'true' and game_after->>'map_at_club' = 'false' then 'departed'
         when game_after->>'map_at_club' = 'true' and game_before->>'map_at_club' is distinct from 'true' then 'arrived'
         when jsonb_array_length(stints)>0 then 'location_corrected'
         else 'catalog_updated'
       end as event
     from grouped gr join public.games g on g.id=gr.game_id::uuid
   )
   insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,old_data,new_data,metadata)
   select 'games',case when game_created then 'insert' else 'update' end,v_actor,'game',game_id,
     coalesce((select jsonb_object_agg(key,value) from jsonb_each(nullif(game_before,'null'::jsonb))
       where key in ('title','map_at_club','manufacturer','release_date','machine_type','opdb_id','opdb_canonical_name','opdb_matched_via','ipdb_url','image_filename')),'{}'::jsonb),
     coalesce((select jsonb_object_agg(key,value) from jsonb_each(nullif(game_after,'null'::jsonb))
       where key in ('title','map_at_club','manufacturer','release_date','machine_type','opdb_id','opdb_canonical_name','opdb_matched_via','ipdb_url','image_filename')),'{}'::jsonb),
     jsonb_build_object('job','pinballmap_ingest','run_id',p_run,'game_id',game_id,
       'trigger',case when v_actor is null then 'scheduled' else 'manual' end,
       'record_label',title,'catalog_event',event,'map_at_club',map_at_club,
       'departure_date',case when event='departed' then departure_date end,
       'stints',stints,'images',images)
   from events;
   return v_result;
 end if;
 insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,old_data,new_data,metadata)
 select 'games',
   case when before_row.key is null then 'insert' when after_row.key is null then 'delete' else 'update' end,
   v_actor, 'game_image',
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
