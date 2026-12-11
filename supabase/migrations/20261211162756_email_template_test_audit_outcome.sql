begin;

-- Keep the legacy request RPC available while the new Edge Function rolls out.
create function public.snh_begin_email_template_test(p_alias text, p_name text, p_ai_sample_used boolean)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform private.snh_require_operations_admin();
  if p_alias is null or p_alias !~ '^[a-z0-9][a-z0-9_-]{2,100}$'
     or p_name is null or length(btrim(p_name)) not between 1 and 100
     or p_ai_sample_used is null then
    raise exception 'Invalid email template test request' using errcode='22023';
  end if;
  insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,new_data,metadata)
  values('operations','template_test_requested',auth.uid(),'email_template',p_alias,
    jsonb_build_object('ai_sample_used',p_ai_sample_used,'recipient','configured_test_inbox'),
    jsonb_build_object('record_label',btrim(p_name),'outcome','requested'))
  returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.snh_begin_email_template_test(text,text,boolean) from public,anon,authenticated;
grant execute on function public.snh_begin_email_template_test(text,text,boolean) to authenticated;

create function public.snh_finish_email_template_test(p_id uuid, p_outcome text, p_provider_id text)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  if p_id is null or p_outcome is null or p_outcome not in ('submitted','rejected','unknown')
     or (p_provider_id is not null and (p_outcome <> 'submitted' or p_provider_id !~ '^[a-zA-Z0-9_-]{1,100}$')) then
    raise exception 'Invalid email template test result' using errcode='22023';
  end if;
  update public.audit_log
  set metadata = metadata || jsonb_strip_nulls(jsonb_build_object(
    'outcome',p_outcome,'provider_id',p_provider_id,'finished_at',clock_timestamp()))
  where id=p_id and module='operations' and entity_type='email_template'
    and action='template_test_requested' and metadata->>'outcome'='requested';
  return found;
end;
$$;
revoke all on function public.snh_finish_email_template_test(uuid,text,text) from public,anon,authenticated;
grant execute on function public.snh_finish_email_template_test(uuid,text,text) to service_role;

commit;
