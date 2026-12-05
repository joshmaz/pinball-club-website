begin;

create function private.snh_forward_destination_valid(p_email text)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(length(p_email) <= 254 and split_part(p_email, '@', 1) !~ '(^[.]|[.]$|[.][.])'
    and p_email ~* '^[a-z0-9.!#$%&''*+/=?^_`{|}~-]{1,64}@[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
    and p_email !~* '(@|[.])(snhpinballclub[.]com|resend[.]app)$', false);
$$;

create table private.snh_email_aliases (
  address text primary key check (
    address ~ '^[a-z0-9][a-z0-9._-]{0,63}@snhpinballclub[.]com$'
    and address not in ('info@snhpinballclub.com','support@snhpinballclub.com','webmaster@snhpinballclub.com')
  ),
  member_id uuid references public.members(id) on delete set null,
  destination text check (destination is null or private.snh_forward_destination_valid(destination)),
  label text check (label is null or (length(label) between 1 and 80 and label !~ '@|[[:cntrl:]]')),
  enabled boolean not null default false,
  revision uuid not null default gen_random_uuid(),
  configured_at timestamptz not null default now(),
  tested_at timestamptz,
  confirmed_at timestamptz,
  check (destination is null or (member_id is null and label is not null)),
  check (not enabled or destination is null or confirmed_at is not null)
);

create function private.snh_alias_members()
returns table (id uuid, name text, email text)
language sql stable set search_path = '' as $$
  -- Verified accounts without active Full access are Basic members.
  select m.id, coalesce(
    case when strpos(m.display_name,'@') = 0 then nullif(btrim(m.display_name),'') end,
    case when strpos(concat_ws(' ',m.first_name,m.last_name),'@') = 0
      then nullif(btrim(concat_ws(' ',m.first_name,m.last_name)),'') end,
    'Club member'), btrim(u.email)
  from public.members m join auth.users u on u.id = m.user_id
  where u.email_confirmed_at is not null and u.deleted_at is null and not u.is_anonymous
    and (u.banned_until is null or u.banned_until <= now())
    and private.snh_forward_destination_valid(btrim(u.email));
$$;

create function public.snh_alias_directory(p_edit boolean, p_webmaster boolean)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'editable', p_edit, 'webmaster', p_webmaster,
    'shared', (select jsonb_agg(address order by address) from private.snh_inbox_alert_routes),
    'aliases', coalesce((
      select jsonb_agg(jsonb_build_object('address',a.address,'name',coalesce(a.label,m.name,'Former or ineligible member'))
        || case when p_edit then jsonb_build_object('enabled',a.enabled,'member_id',a.member_id,
          'external',a.destination is not null,'tested',a.tested_at is not null,'confirmed',a.confirmed_at is not null,
          'revision',a.revision)
          else '{}'::jsonb end order by a.address)
      from private.snh_email_aliases a left join private.snh_alias_members() m on m.id=a.member_id
      where p_edit or (a.enabled and (m.id is not null or a.confirmed_at is not null))
    ),'[]'::jsonb),
    'members', case when p_edit then (
      select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name) order by lower(name),id),'[]'::jsonb)
      from private.snh_alias_members()
    ) else '[]'::jsonb end
  );
$$;

create function public.snh_has_my_email_alias()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select from private.snh_email_aliases a
      join public.members m on m.id=a.member_id
      join private.snh_alias_members() eligible on eligible.id=m.id
    where a.enabled and m.user_id=auth.uid()
  );
$$;
revoke all on function public.snh_has_my_email_alias() from public,anon,authenticated;
grant execute on function public.snh_has_my_email_alias() to authenticated;

create function public.snh_save_alias(p_address text, p_member uuid, p_destination text, p_label text,
  p_enabled boolean, p_confirm boolean, p_revision uuid, p_actor uuid, p_webmaster boolean)
returns boolean language plpgsql security definer set search_path = '' as $$
declare old private.snh_email_aliases; updated private.snh_email_aliases; changed boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_address,0));
  select * into old from private.snh_email_aliases where address=p_address for update;
  if old.revision is distinct from p_revision then return false; end if;
  if (old.destination is not null or p_destination is not null or p_confirm) and not p_webmaster then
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
  if p_confirm and (changed or old.tested_at is null or old.revision is distinct from p_revision) then return false; end if;
  if p_destination is not null and (changed or (old.confirmed_at is null and not p_confirm)) then
    p_enabled := false;
  end if;

  insert into private.snh_email_aliases(address,member_id,destination,label,enabled,tested_at,confirmed_at)
  values(p_address,p_member,p_destination,p_label,p_enabled,
    case when not changed then old.tested_at end,
    case when p_confirm then now() when not changed then old.confirmed_at end)
  on conflict(address) do update set member_id=excluded.member_id,destination=excluded.destination,
    label=excluded.label,enabled=excluded.enabled,tested_at=excluded.tested_at,confirmed_at=excluded.confirmed_at,
    revision=case when changed or old.enabled is distinct from excluded.enabled then gen_random_uuid() else old.revision end,
    configured_at=case when changed or old.enabled is distinct from excluded.enabled then now() else old.configured_at end
  returning * into updated;

  insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,new_data)
  values('operations','alias_saved',p_actor,'email_alias',p_address,
    jsonb_build_object('enabled',updated.enabled,'member_id',updated.member_id,
      'external',updated.destination is not null,'destination_changed',changed,'confirmed',updated.confirmed_at is not null));
  return true;
end;
$$;

create function public.snh_alias_test(p_address text, p_revision uuid, p_actor uuid, p_accepted boolean)
returns text language plpgsql security definer set search_path = '' as $$
declare route private.snh_email_aliases;
begin
  select * into route from private.snh_email_aliases where address=p_address and revision=p_revision
    and not enabled and destination is not null for update;
  if not found then return null; end if;
  if p_accepted and route.tested_at is null then
    update private.snh_email_aliases set tested_at=now() where address=p_address;
    insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id)
    values('operations','alias_test_accepted',p_actor,'email_alias',p_address);
  end if;
  return route.destination;
end;
$$;

create unique index operations_email_forward_identity
  on public.operations_job_runs ((result->>'inbound_id'),(result->>'alias'))
  where job='email_forward';

create unique index operations_email_unassigned_identity
  on public.operations_job_runs ((result->>'inbound_id')) where job='email_unassigned';

create index operations_email_forward_provider
  on public.operations_job_runs ((result->>'provider_id'))
  where job='email_forward' and status='succeeded';

alter table public.snh_inbound_email add column unassigned boolean not null default false;
update public.snh_inbound_email mail set unassigned=true
where not exists (
  select from unnest(mail.recipients) recipient
  join private.snh_inbox_alert_routes shared on shared.address =
    lower(btrim(coalesce(substring(recipient from '<([^<>]+)>[[:space:]]*$'),recipient)))
);

create function public.snh_route_inbound_email(p_id uuid,p_message_id text,p_sender text,
  p_recipients text[],p_subject text,p_received timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare shared text[]; unknown text[]; has_alias boolean;
begin
  -- Keep routing and Inbox creation atomic for concurrent webhook deliveries.
  perform pg_advisory_xact_lock(hashtextextended(p_id::text,0));
  if exists (select from public.snh_inbound_email where resend_id=p_id)
    or exists (select from public.operations_job_runs where job='email_forward' and result->>'inbound_id'=p_id::text)
    or exists (select from public.operations_job_runs where job='email_unassigned' and result->>'inbound_id'=p_id::text)
  then return; end if;
  with normalized as (
    select distinct lower(btrim(coalesce(substring(r from '<([^<>]+)>[[:space:]]*$'),r))) address
    from unnest(p_recipients) r
  ), routed as (
    select n.address,s.address is not null is_shared,a.address alias,a.revision,a.enabled,a.configured_at
    from normalized n
    left join private.snh_inbox_alert_routes s using(address)
    left join private.snh_email_aliases a on a.address = regexp_replace(n.address,'[+][^@]*@','@')
  ), queued as (
    insert into public.operations_job_runs(job,started_at,status,finished_at,result)
    select distinct 'email_forward',p_received,
      case when enabled and p_received >= configured_at and p_received > now()-interval '23 hours' then 'running' else 'failed' end,
      case when not enabled or p_received < configured_at or p_received <= now()-interval '23 hours' then now() end,
      jsonb_build_object('inbound_id',p_id,'alias',alias,'revision',revision,'subject',left(p_subject,998),
        'outcome',case when not enabled then 'disabled' when p_received < configured_at then 'before_configuration'
          when p_received <= now()-interval '23 hours'
          then 'expired' else 'queued' end,'attempts',0)
    from routed where alias is not null
    on conflict do nothing returning id
  )
  select array_agg(address) filter(where is_shared),
    array_agg(address) filter(where not is_shared and alias is null),bool_or(alias is not null)
  into shared,unknown,has_alias from routed;

  if unknown is not null then
    insert into public.operations_job_runs(job,started_at,status,finished_at,result)
    select 'email_unassigned',p_received,'succeeded',now(),
      jsonb_build_object('alias',array_to_string(unknown,', '),'subject',left(p_subject,998),'outcome','unassigned','inbound_id',p_id)
    on conflict do nothing;
  end if;
  if shared is not null or (unknown is not null and not has_alias) then
    insert into public.snh_inbound_email(resend_id,internet_message_id,sender,recipients,subject,received_at,unassigned)
    values(p_id,p_message_id,p_sender,coalesce(shared,unknown),p_subject,p_received,shared is null)
    on conflict(resend_id) do nothing;
  end if;
end;
$$;

create function public.snh_claim_email_forward()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare run public.operations_job_runs; route private.snh_email_aliases; destination text; attempt integer;
begin
  select * into run from public.operations_job_runs
  where job='email_forward' and status='running'
    and coalesce((result->>'available_at')::timestamptz,'-infinity') <= now()
  order by started_at,id limit 1 for update skip locked;
  if not found then return null; end if;

  select * into route from private.snh_email_aliases where address=run.result->>'alias';
  destination := coalesce(route.destination,(select email from private.snh_alias_members() where id=route.member_id));
  attempt := (run.result->>'attempts')::integer + 1;
  update public.operations_job_runs set result=result || jsonb_build_object('attempts',attempt,
    'available_at',now()+interval '5 minutes') where id=run.id;
  return jsonb_build_object('id',run.id,'inbound_id',run.result->>'inbound_id','attempt',attempt,
    'destination',destination,'outcome',
    case when not coalesce(route.enabled,false) or route.revision::text is distinct from run.result->>'revision' then 'route_changed'
      when attempt > 5 or run.started_at <= now()-interval '23 hours' then 'exhausted'
      when destination is null then 'ineligible'
      when run.result ? 'target_hash' and run.result->>'target_hash' <> md5(destination) then 'route_changed'
    end);
end;
$$;

create function public.snh_prepare_email_forward(p_id uuid,p_attempt integer,p_destination text)
returns text language plpgsql security definer set search_path = '' as $$
begin
  update public.operations_job_runs run set result=run.result || jsonb_build_object('target_hash',md5(p_destination))
  from private.snh_email_aliases a
  where run.id=p_id and run.job='email_forward' and run.status='running'
    and run.result->>'attempts'=p_attempt::text and a.address=run.result->>'alias'
    and a.enabled and a.revision::text=run.result->>'revision'
    and coalesce(a.destination,(select email from private.snh_alias_members() where id=a.member_id))=p_destination
    and (not (run.result ? 'target_hash') or run.result->>'target_hash'=md5(p_destination));
  if found then return 'ready'; end if;
  if exists (
    select from public.operations_job_runs run
    join private.snh_email_aliases a on a.address=run.result->>'alias'
    where run.id=p_id and run.status='running' and run.result->>'attempts'=p_attempt::text
      and a.enabled and a.revision::text=run.result->>'revision' and a.destination is null
      and not exists (select from private.snh_alias_members() where id=a.member_id)
  ) then return 'ineligible'; end if;
  return 'route_changed';
end;
$$;

alter table public.notification_outbox drop constraint notification_outbox_kind_check;
alter table public.notification_outbox
  add constraint notification_outbox_kind_check
  check (kind in (
    'member_signup',
    'pinballmap_failure',
    'pinballmap_game_changes',
    'club_note_created',
    'member_confirmation_reminder',
    'member_welcome',
    'member_role_granted',
    'member_role_revoked',
    'full_access_activated',
    'full_access_deactivated',
    'inbound_email',
    'email_forward_failure'
  ));

create function private.snh_queue_forward_failure(p_run public.operations_job_runs,p_webmaster uuid)
returns void language sql security definer set search_path = '' as $$
  insert into public.notification_outbox(event_key,kind,recipient_member_id,recipient_email,subject,body)
  select 'email_forward_failure:'||(p_run).id,'email_forward_failure',m.id,eligible.email,
    'Club email forward needs attention',
    'Alias: '||((p_run).result->>'alias')||chr(10)||
    'https://www.snhpinballclub.com/members.html?panel=operations&section=overview&forward='||(p_run).id
  from public.members m join private.snh_alias_members() eligible on eligible.id=m.id
  where m.user_id=p_webmaster and private.snh_member_has_effective_role(m.id,'club_admin')
  on conflict(event_key) do nothing;
$$;
revoke all on function private.snh_queue_forward_failure(public.operations_job_runs,uuid)
  from public,anon,authenticated,service_role;

create function public.snh_finish_email_forward(p_id uuid,p_attempt integer,p_outcome text,p_provider text,p_webmaster uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare run public.operations_job_runs;
begin
  update public.operations_job_runs
  set status=case when p_outcome in ('accepted','fixture') then 'succeeded'
    when p_outcome='retrying' then 'running' else 'failed' end,
    finished_at=case when p_outcome <> 'retrying' then now() end,
    result=result || jsonb_strip_nulls(jsonb_build_object('outcome',p_outcome,'provider_id',p_provider))
  where id=p_id and job='email_forward' and status='running' and result->>'attempts'=p_attempt::text
  returning * into run;
  if found and p_outcome in ('exhausted','ineligible','provider_rejected','original_unavailable','configuration') then
    perform private.snh_queue_forward_failure(run,p_webmaster);
  end if;
end;
$$;

create function public.snh_record_forward_bounce(p_provider text,p_webmaster uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare run public.operations_job_runs;
begin
  update public.operations_job_runs set result=result||jsonb_build_object('bounced_at',now())
  where job='email_forward' and status='succeeded' and result->>'provider_id'=p_provider
    and not (result ? 'bounced_at') returning * into run;
  if found then
    perform private.snh_queue_forward_failure(run,p_webmaster);
    return true;
  end if;
  return exists (select 1 from public.operations_job_runs
    where job='email_forward' and status='succeeded' and result->>'provider_id'=p_provider);
end;
$$;

create function public.snh_operations_forward_usage()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare summary jsonb;
begin
  perform private.snh_require_operations_admin();
  with activity as (
    select result->>'alias' address,
      count(distinct result->>'provider_id') filter(where result->>'outcome'='accepted'
        and finished_at>=now()-interval '30 days') accepted,
      count(*) filter(where result ? 'bounced_at') bounces,
      count(*) filter(where result->>'outcome' in
        ('exhausted','ineligible','provider_rejected','original_unavailable','configuration')) failures
    from public.operations_job_runs where job='email_forward' and coalesce(finished_at,started_at)>=now()-interval '30 days'
    group by 1
  )
  select coalesce(jsonb_agg(jsonb_build_object('address',a.address,'enabled',a.enabled,
    'accepted',coalesce(activity.accepted,0),'bounces',coalesce(activity.bounces,0),
    'failures',coalesce(activity.failures,0)) order by a.address),'[]'::jsonb) into summary
  from private.snh_email_aliases a left join activity using(address)
  where a.enabled or activity.address is not null;
  return jsonb_build_object('aliases',summary,
    'notifications_24h',(public.snh_notification_live_status()->>'sent_last_24h')::integer,
    'forwards_24h',(select count(distinct result->>'provider_id') from public.operations_job_runs
      where job='email_forward' and result->>'outcome'='accepted' and finished_at>=now()-interval '24 hours'));
end;
$$;

create function public.snh_operations_email_event(p_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.snh_require_operations_admin();
  return (select jsonb_build_object('id',id,'job',job,'started_at',started_at,'status',status,
    'alias',result->>'alias','subject',result->>'subject','outcome',result->>'outcome',
    'bounced_at',result->>'bounced_at')
    from public.operations_job_runs where id=p_id and job in ('email_forward','email_unassigned')
      and started_at>=now()-interval '30 days');
end;
$$;

create or replace function public.snh_operations_system_log(p_source text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_log jsonb;
begin
 perform private.snh_require_operations_admin();
 select coalesce(jsonb_agg(to_jsonb(recent) order by started_at desc,id desc),'[]') into v_log
 from (
   select id,job,started_at,finished_at,status,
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
     end change_count
   from public.operations_job_runs where started_at>=now()-interval '30 days'
     and (p_source is null or job=p_source)
   order by started_at desc,id desc limit 20
 ) recent;
 return v_log;
end; $$;

revoke all on function private.snh_forward_destination_valid(text),private.snh_alias_members()
  from public,anon,authenticated,service_role;
revoke all on function public.snh_alias_directory(boolean,boolean),
  public.snh_save_alias(text,uuid,text,text,boolean,boolean,uuid,uuid,boolean),
  public.snh_alias_test(text,uuid,uuid,boolean),public.snh_route_inbound_email(uuid,text,text,text[],text,timestamptz),
  public.snh_claim_email_forward(),public.snh_prepare_email_forward(uuid,integer,text),
  public.snh_finish_email_forward(uuid,integer,text,text,uuid),public.snh_record_forward_bounce(text,uuid)
  from public,anon,authenticated;
grant execute on function public.snh_alias_directory(boolean,boolean),
  public.snh_save_alias(text,uuid,text,text,boolean,boolean,uuid,uuid,boolean),
  public.snh_alias_test(text,uuid,uuid,boolean),public.snh_route_inbound_email(uuid,text,text,text[],text,timestamptz),
  public.snh_claim_email_forward(),public.snh_prepare_email_forward(uuid,integer,text),
  public.snh_finish_email_forward(uuid,integer,text,text,uuid),public.snh_record_forward_bounce(text,uuid)
  to service_role;
revoke all on function public.snh_operations_forward_usage(),public.snh_operations_email_event(uuid)
  from public,anon,authenticated;
grant execute on function public.snh_operations_forward_usage(),public.snh_operations_email_event(uuid) to authenticated;

-- A delayed acceptance needs a full rolling usage window. Expire its
-- subject independently at the existing 30-day system log boundary.
create or replace function private.snh_enforce_log_retention() returns void
language sql set search_path = '' as $$
  delete from public.audit_log
    where id in (select id from public.audit_log
      where created_at<now()-interval '12 months' order by created_at,id limit 5000);
  update public.operations_job_runs set result=result-'subject'
    where job='email_forward' and started_at<now()-interval '30 days'
      and finished_at>=now()-interval '30 days' and result ? 'subject';
  delete from public.operations_job_runs where started_at<now()-interval '30 days'
    and not (job='email_forward' and coalesce(finished_at,'-infinity')>=now()-interval '30 days');
$$;

commit;
