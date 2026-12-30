-- Keep enabled reserved for deliverable aliases, including in the legacy inbound worker.
alter table private.snh_email_aliases add column pending_verification boolean not null default false,
  add constraint external_verification_pending check
    (not pending_verification or (destination is not null and not enabled and confirmed_at is null));
drop function public.snh_alias_test(text,uuid,uuid,boolean);

-- Keep the service RPC signature compatible during deployment. Reject manual confirmations.


create or replace function public.snh_save_alias(p_address text, p_member uuid, p_destination text, p_label text,
  p_enabled boolean, p_confirm boolean, p_revision uuid, p_actor uuid, p_webmaster boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
declare old private.snh_email_aliases; updated private.snh_email_aliases; changed boolean; pending boolean; audit_event text; old_name text; updated_name text;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_address,0));
  select * into old from private.snh_email_aliases where address=p_address for update;
  if old.revision is distinct from p_revision then return false; end if;
  if (old.destination is not null or p_destination is not null) and not p_webmaster or p_confirm then
    return false;
  end if;
  if nullif(p_destination,'') is not null and not private.snh_forward_destination_valid(p_destination) then return false; end if;
  if p_destination is null and p_member is not null and not exists (
    select 1 from private.snh_alias_members() where id=p_member
  ) and (p_enabled or old.member_id is distinct from p_member) then return false; end if;
  if p_destination is null and p_member is null and (p_enabled or old.address is null) then return false; end if;
  if p_destination is not null and p_member is not null then return false; end if;

  if p_destination = '' then
    if old.destination is null then return false; end if;
    p_destination := old.destination;
  end if;
  changed := old.destination is distinct from p_destination or old.member_id is distinct from p_member;
  pending := p_enabled and p_destination is not null and (changed or old.confirmed_at is null);
  insert into private.snh_email_aliases(address,member_id,destination,label,enabled,pending_verification,tested_at,confirmed_at)
  values(p_address,p_member,p_destination,p_label,p_enabled and not pending,pending,
    case when not changed then old.tested_at end,
    case when not changed then old.confirmed_at end)
  on conflict(address) do update set member_id=excluded.member_id,destination=excluded.destination,
    label=excluded.label,enabled=excluded.enabled,pending_verification=excluded.pending_verification,tested_at=excluded.tested_at,confirmed_at=excluded.confirmed_at,
    revision=case when changed or (old.enabled or old.pending_verification) is distinct from p_enabled then gen_random_uuid() else old.revision end,
    configured_at=case when changed or (old.enabled or old.pending_verification) is distinct from p_enabled then now() else old.configured_at end
  returning * into updated;

  select nullif(btrim(m.display_name),'') into old_name from public.members m where m.id=old.member_id;
  select nullif(btrim(m.display_name),'') into updated_name from public.members m where m.id=updated.member_id;
  audit_event := case
    when old.address is null then 'assigned'
    when changed and updated.member_id is null and updated.destination is null then 'unassigned'
    when changed and old.member_id is null and old.destination is null then 'assigned'
    when changed then 'reassigned'
    when (old.enabled or old.pending_verification) is distinct from p_enabled then case when p_enabled then 'enabled' else 'disabled' end
    else 'saved' end;

  insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,old_data,new_data,metadata)
  values('operations','alias_saved',p_actor,'email_alias',p_address,
    case when old.address is not null then jsonb_build_object('enabled',old.enabled,'pending',old.pending_verification,'member_id',old.member_id,
      'external',old.destination is not null,'confirmed',old.confirmed_at is not null) else '{}'::jsonb end,
    jsonb_build_object('enabled',updated.enabled,'pending',updated.pending_verification,'member_id',updated.member_id,
      'external',updated.destination is not null,'destination_changed',changed,'confirmed',updated.confirmed_at is not null),
    jsonb_build_object('alias_event',audit_event,'alias_destination_labels',
      jsonb_build_object('before',old_name,'after',updated_name)));
  return true;
end;
$$;

-- Only the editor picklist receives account emails. Keep public labels and audit names unchanged.
create or replace function public.snh_alias_directory(p_edit boolean, p_webmaster boolean)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'editable', p_edit, 'webmaster', p_webmaster,
    'shared', (select jsonb_agg(address order by address) from private.snh_inbox_alert_routes),
    'aliases', coalesce((
      select jsonb_agg(jsonb_build_object('address',a.address,'name',coalesce(a.label,m.name,'Former or ineligible member'))
        || case when p_edit then jsonb_build_object('enabled',a.enabled or a.pending_verification,'member_id',a.member_id,
          'external',a.destination is not null,'tested',a.tested_at is not null,'confirmed',a.confirmed_at is not null,
          'revision',a.revision)
          else '{}'::jsonb end order by a.address)
      from private.snh_email_aliases a left join private.snh_alias_members() m on m.id=a.member_id
      where p_edit or (a.enabled and (m.id is not null or a.confirmed_at is not null))
    ),'[]'::jsonb),
    'members', case when p_edit then (
      select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name || ' — ' || email) order by lower(name),lower(email),id),'[]'::jsonb)
      from private.snh_alias_members()
    ) else '[]'::jsonb end
  );
$$;

create or replace function public.snh_routing_snapshot(p_owner uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  if p_owner is not null then
    update private.snh_routing_lock set owner=p_owner, expires=now()+interval '90 seconds'
      where owner is null or expires < now();
    if not found then return null; end if;
  end if;
  return (
    with desired as (
      select a.address, (a.enabled or a.pending_verification) as enabled, false as shared, a.revision,
        case when a.enabled or a.pending_verification then lower(case when a.member_id is not null then m.email
          else a.destination end) end as destination
      from private.snh_email_aliases a left join private.snh_alias_members() m on m.id=a.member_id
      union all
      select r.address,true,true,null::uuid,d.receiving_address
      from private.snh_inbox_alert_routes r left join private.snh_inbox_destinations d using(address)
    )
    select jsonb_agg(to_jsonb(d)||jsonb_build_object('rule',s.rule_id,'status',s.status,'checked',s.checked_at)
      order by d.address) from desired d left join private.snh_routing_state s using(address)
  );
end;
$$;

create or replace function public.snh_routing_finish(p_owner uuid, p_results jsonb)
returns boolean language plpgsql security definer set search_path='' as $$
begin
  update private.snh_routing_lock set owner=null,expires=null
    where owner=p_owner and expires>now();
  if not found then return false; end if;
  -- A late provider response must never activate a changed or disabled destination.
  update private.snh_email_aliases a set pending_verification=false, enabled=true, confirmed_at=now()
    from jsonb_to_recordset(p_results) as x(address text,revision uuid,status text,rule text)
    where a.pending_verification and a.address=x.address and a.revision=x.revision
      and x.rule is not null and x.status in ('active','notice_retry');
  -- Write provider status after the alias trigger queues the activation.
  insert into private.snh_routing_state(address,rule_id,status)
    select address,rule,status from jsonb_to_recordset(p_results) as x(address text,rule text,status text)
  on conflict(address) do update set rule_id=excluded.rule_id,status=excluded.status,checked_at=now();
  return true;
end;
$$;

create or replace function public.snh_routing_notice(p_owner uuid, p_address text, p_revision uuid,
  p_destination text, p_kind text, p_provider uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  fingerprint bytea := sha256(convert_to(p_destination,'UTF8'));
  notice private.snh_alias_notices;
begin
  if not exists(select from private.snh_routing_lock where owner=p_owner and expires>clock_timestamp())
    or not exists(select from private.snh_email_aliases a
      left join private.snh_alias_members() m on m.id=a.member_id
      where a.address=p_address and (a.enabled or a.pending_verification) and a.revision=p_revision
      and lower(case when a.member_id is not null then m.email
                     else a.destination end)=p_destination)
    then raise exception 'Routing configuration changed'; end if;

  insert into private.snh_alias_notices(revision,destination_hash,kind)
    values(p_revision,fingerprint,p_kind) on conflict do nothing;
  if p_provider is not null then
    update private.snh_alias_notices set provider_id=p_provider,accepted_at=now()
      where revision=p_revision and destination_hash=fingerprint and kind=p_kind and provider_id is null;
  end if;
  select * into strict notice from private.snh_alias_notices
    where revision=p_revision and destination_hash=fingerprint and kind=p_kind;
  return jsonb_build_object('id',notice.id,'accepted',notice.provider_id is not null);
end;
$$;
