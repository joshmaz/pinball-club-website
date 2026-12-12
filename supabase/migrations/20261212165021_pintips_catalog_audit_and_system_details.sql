begin;

create or replace function public.snh_pintips_finish(p_run uuid,p_tips jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_started timestamptz; v_actor uuid; v_result jsonb; v_added integer; v_changed integer; v_removed integer;
 v_timestamp_only integer; v_unchanged integer; v_game_changes jsonb; v_catalog_changes jsonb; v_catalog_counts jsonb;
begin
 perform pg_advisory_xact_lock(hashtextextended('pintips-import',0));
 select started_at,nullif(result->>'actor_user_id','')::uuid into v_started,v_actor from public.operations_job_runs
 where id=p_run and job='pintips_import' and status='running' and started_at>now()-interval '5 minutes' for update;
 if not found then raise exception 'Refresh lease expired; retry'; end if;
 if jsonb_typeof(p_tips) is distinct from 'array' or jsonb_array_length(p_tips) not between 1 and 100000 then
   raise exception 'Invalid PinTips snapshot'; end if;
 -- A constrained staging table also rejects invalid rows or duplicate IDs at the DB boundary.
 create temporary table pintips_stage (like public.pintips including all) on commit drop;
 insert into pintips_stage select * from jsonb_populate_recordset(null::public.pintips,p_tips);
 -- Classify the stored and staged versions once, before replacing the snapshot.
 with tip_changes as (
   select t.opdb_group as old_group, s.opdb_group as new_group,
     case
       when t.tip_id is null then 'added'
       when s.tip_id is null then 'removed'
       when t.opdb_group <> s.opdb_group then 'moved'
       when (t.category,t.text) is distinct from (s.category,s.text) then 'edited'
       when t.vote_total <> s.vote_total then 'vote_only'
       when (t.source_created_at,t.source_updated_at) is distinct from
            (s.source_created_at,s.source_updated_at) then 'timestamp_only'
       else 'unchanged'
     end as kind
   from public.pintips t full join pintips_stage s using (tip_id)
 ), group_events as (
   select new_group as opdb_group, case when kind = 'moved' then 'added' else kind end as kind
   from tip_changes where kind in ('added','moved','edited','vote_only')
   union all
   select old_group, 'removed'
   from tip_changes where kind in ('removed','moved')
 ), group_totals as (
   select opdb_group,
     count(*) filter (where kind = 'added') as added,
     count(*) filter (where kind = 'edited') as edited,
     count(*) filter (where kind = 'vote_only') as vote_only,
     count(*) filter (where kind = 'removed') as removed
   from group_events group by opdb_group
 ), reference_snapshot as (
   select id from public.opdb_reference_snapshots where status='succeeded'
   order by fetched_at desc,id desc limit 1
 ), group_games as (
   select gt.opdb_group, jsonb_agg(jsonb_build_object('id',g.id,'title',g.title)
     order by g.title,g.id) as games
   from group_totals gt join public.games g
     on private.snh_opdb_group(g.opdb_id)=gt.opdb_group
   where g.deleted_at is null
   group by gt.opdb_group
 )
 select count(*) filter (where kind = 'added'),
        count(*) filter (where kind in ('edited','moved','vote_only')),
        count(*) filter (where kind = 'removed'),
        count(*) filter (where kind = 'timestamp_only'),
        count(*) filter (where kind = 'unchanged'),
        (select coalesce(jsonb_agg(to_jsonb(gt) ||
           jsonb_build_object('games',coalesce(gg.games,'[]'::jsonb),'opdb_name',r.name)
         order by gt.opdb_group),'[]'::jsonb)
         from group_totals gt left join group_games gg using (opdb_group)
         left join reference_snapshot snap on true
         left join public.opdb_reference_entries r on r.snapshot_id=snap.id and r.opdb_id=gt.opdb_group)
 into v_added,v_changed,v_removed,v_timestamp_only,v_unchanged,v_game_changes
 from tip_changes;
 insert into public.pintips as t select * from pintips_stage
 on conflict(tip_id) do update set opdb_group=excluded.opdb_group,category=excluded.category,
 text=excluded.text,vote_total=excluded.vote_total,source_created_at=excluded.source_created_at,source_updated_at=excluded.source_updated_at
 where (t.opdb_group,t.category,t.text,t.vote_total,t.source_created_at,t.source_updated_at) is distinct from
   (excluded.opdb_group,excluded.category,excluded.text,excluded.vote_total,excluded.source_created_at,excluded.source_updated_at);
 delete from public.pintips t where not exists(select 1 from pintips_stage s where s.tip_id=t.tip_id);
 select jsonb_build_object('tips',jsonb_array_length(p_tips),'added',v_added,'changed',v_changed,'removed',v_removed,
   'timestamp_only',v_timestamp_only,'unchanged',v_unchanged,
   'matched_games',count(*) filter(where exists(select 1 from public.pintips t where t.opdb_group=private.snh_opdb_group(g.opdb_id))),
   'missing_opdb_games',count(*) filter(where g.opdb_id is null or btrim(g.opdb_id)=''),
   'invalid_opdb_games',count(*) filter(where nullif(btrim(g.opdb_id),'') is not null and private.snh_opdb_group(g.opdb_id) is null),
   'games_without_tips',count(*) filter(where private.snh_opdb_group(g.opdb_id) is not null and not exists(select 1 from public.pintips t where t.opdb_group=private.snh_opdb_group(g.opdb_id))),
   'unmatched_tip_groups',(select count(distinct t.opdb_group) from public.pintips t where not exists(
      select 1 from public.games g2 where g2.deleted_at is null and private.snh_opdb_group(g2.opdb_id)=t.opdb_group)))
 into v_result from public.games g where g.deleted_at is null;
 update public.operations_job_runs set status='succeeded',finished_at=now(),result=result||v_result||jsonb_build_object('pintips_game_changes',v_game_changes) where id=p_run;
 update public.integration_status set last_success_at=now(),last_error=null,
 latency_ms=greatest(0,(extract(epoch from (clock_timestamp()-v_started))*1000)::integer)
 where provider='pintips' and resource_type='export';
 select jsonb_agg(g order by g->>'opdb_group'), jsonb_build_object(
   'added',sum((g->>'added')::integer),
   'changed',sum((g->>'edited')::integer+(g->>'vote_only')::integer),
   'removed',sum((g->>'removed')::integer),'vote_only',sum((g->>'vote_only')::integer))
 into v_catalog_changes,v_catalog_counts
 from jsonb_array_elements(v_game_changes) g where jsonb_array_length(g->'games')>0;
 if v_catalog_changes is not null then
   insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,new_data,metadata)
   values('games','import',v_actor,'pintips_import',p_run::text,
     v_catalog_counts,
     jsonb_build_object('job','pintips_import','run_id',p_run,
       'game_changes',v_catalog_changes,
       'trigger',case when v_actor is null then 'scheduled' else 'manual' end));
 end if;
 return v_result;
end; $$;

-- Restore the service-only grant on hosted databases with older default privileges.
revoke execute on function public.snh_pintips_finish(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.snh_pintips_finish(uuid,jsonb) to service_role;

create or replace function public.snh_operations_system_log(p_source text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_log jsonb;
begin
 perform private.snh_require_operations_admin();
 select coalesce(jsonb_agg(to_jsonb(recent) order by started_at desc,id desc),'[]') into v_log
 from (
   select id,job,event_time.started_at,finished_at,status,
     case when job in ('email_forward','email_unassigned') then result->>'alias' end alias,
     case when job in ('email_forward','email_unassigned') then result->>'subject' end subject,
     case when job in ('email_forward','email_unassigned') then result->>'outcome' end outcome,
     case when job='email_forward' then result->>'bounced_at' end bounced_at,
     case when status='failed' then 'error'
          when nullif(result->>'warning','') is not null then 'warning'
          else 'info' end severity,
     case when result->>'trigger' in ('scheduled','manual') then result->>'trigger' end trigger,
     case when status='succeeded' then
       case job
         when 'pinballmap_ingest' then result->'change_count'
         when 'pintips_import' then to_jsonb(coalesce((result->>'added')::integer,0)
           +coalesce((result->>'changed')::integer,0)+coalesce((result->>'removed')::integer,0))
         when 'cache_cleanup' then result->'removed'
         when 'membership_snapshot' then to_jsonb(case when result->'already_captured'='true' then 0 else 1 end)
       end
     end change_count,
     case when job='pintips_import' and status='succeeded' and result ? 'unchanged' then
       jsonb_build_object('added',result->'added','changed',result->'changed','removed',result->'removed',
         'timestamp_only',result->'timestamp_only','unchanged',result->'unchanged')
     end pintips_counts,
     case when job='pintips_import' and status='succeeded'
       then result->'pintips_game_changes' end pintips_game_changes
   from public.operations_job_runs run
   cross join lateral (select coalesce(
     case when job='email_forward' then (result->>'received_at')::timestamptz end,run.started_at
   ) started_at) event_time
   where event_time.started_at>=now()-interval '30 days'
     and (p_source is null or job=p_source)
   order by event_time.started_at desc,id desc limit 20
 ) recent;
 return v_log;
end; $$;

commit;
