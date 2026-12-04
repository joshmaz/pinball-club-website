begin;

-- Apply the source filter before choosing the latest 20 runs.
create function public.snh_operations_system_log(p_source text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_log jsonb;
begin
 perform private.snh_require_operations_admin();
 select coalesce(jsonb_agg(to_jsonb(recent) order by started_at desc,id desc),'[]') into v_log
 from (
   select id,job,started_at,finished_at,status,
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
     end change_count
   from public.operations_job_runs where started_at>=now()-interval '30 days'
     and (p_source is null or job=p_source)
   order by started_at desc,id desc limit 20
 ) recent;
 return v_log;
end; $$;
revoke all on function public.snh_operations_system_log(text) from public,anon,authenticated;
grant execute on function public.snh_operations_system_log(text) to authenticated;

-- Preserve the existing unfiltered RPC for callers on earlier frontend builds.
create or replace function public.snh_operations_system_log() returns jsonb
language sql stable security invoker set search_path = '' as $$
 select public.snh_operations_system_log(null::text);
$$;

commit;
