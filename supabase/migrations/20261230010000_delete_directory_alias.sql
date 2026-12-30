-- Called only by the admin-authorized operations function after rule removal/readback.
create function public.snh_routing_delete_alias(p_owner uuid, p_address text, p_revision uuid,
  p_rule text, p_actor uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare previous private.snh_email_aliases; previous_name text;
begin
  if p_actor is null or not exists (
    select from private.snh_routing_lock where owner=p_owner and expires>clock_timestamp() for update
  ) then return false; end if;
  if exists(select from private.snh_inbox_alert_routes where address=p_address)
    or (select rule_id from private.snh_routing_state where address=p_address) is distinct from p_rule
    then return false; end if;

  delete from private.snh_email_aliases where address=p_address and revision=p_revision
    returning * into previous;
  if not found then return false; end if;
  delete from private.snh_routing_state where address=p_address;

  select nullif(btrim(display_name),'') into previous_name from public.members where id=previous.member_id;
  insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,old_data,new_data,metadata)
    values('operations','alias_saved',p_actor,'email_alias',p_address,
      jsonb_build_object('member_id',previous.member_id,'external',previous.destination is not null,
        'enabled',previous.enabled,'pending',previous.pending_verification),
      '{}'::jsonb,jsonb_build_object('alias_event','deleted',
        'alias_destination_labels',jsonb_build_object('before',previous_name)));
  update private.snh_routing_lock set owner=null,expires=null where owner=p_owner;
  return true;
end;
$$;
revoke all on function public.snh_routing_delete_alias(uuid,text,uuid,text,uuid) from public,anon,authenticated;
grant execute on function public.snh_routing_delete_alias(uuid,text,uuid,text,uuid) to service_role;
