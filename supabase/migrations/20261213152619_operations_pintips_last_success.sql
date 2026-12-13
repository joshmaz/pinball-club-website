begin;

create function public.snh_operations_pintips_last_success() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.snh_require_operations_admin();
  return (
    select jsonb_build_object('id', run.id, 'finished_at', run.finished_at, 'result', run.result)
    from public.operations_job_runs run
    where run.job = 'pintips_import' and run.status = 'succeeded'
    order by run.started_at desc, run.id desc
    limit 1
  );
end;
$$;

revoke all on function public.snh_operations_pintips_last_success() from public, anon, authenticated;
grant execute on function public.snh_operations_pintips_last_success() to authenticated;

commit;
