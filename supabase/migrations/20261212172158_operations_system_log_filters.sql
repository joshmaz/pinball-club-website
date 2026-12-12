begin;

create function public.snh_operations_system_log_page(
 p_source text default null, p_excluded text[] default '{}',
 p_before_started_at timestamptz default null, p_before_id uuid default null
) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_log jsonb; v_sources jsonb; v_has_more boolean;
begin
 perform private.snh_require_operations_admin();
 if (p_before_started_at is null) <> (p_before_id is null) then
   raise exception 'Both pagination cursor values are required' using errcode='22023';
 end if;

 select coalesce(jsonb_agg(job order by job),'[]'::jsonb) into v_sources
 from (
   select distinct job from public.operations_job_runs
   where coalesce(case when job='email_forward' then (result->>'received_at')::timestamptz end,started_at)
     >=now()-interval '30 days'
 ) sources;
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
     and (p_source is not null or status='failed'
       or array_position(p_excluded,job) is null)
     and (p_before_started_at is null or (event_time.started_at,id)<(p_before_started_at,p_before_id))
   order by event_time.started_at desc,id desc limit 21
 ) recent;
 v_has_more := jsonb_array_length(v_log)>20;
 if v_has_more then v_log := v_log-20; end if;
 return jsonb_build_object('rows',v_log,'sources',v_sources,'has_more',v_has_more);
end; $$;

revoke all on function public.snh_operations_system_log_page(text,text[],timestamptz,uuid)
 from public,anon,authenticated;
grant execute on function public.snh_operations_system_log_page(text,text[],timestamptz,uuid)
 to authenticated;

commit;
