-- Configure each verified Resend destination separately, outside source control.
create table private.snh_inbox_destinations (
  address text primary key references private.snh_inbox_alert_routes(address),
  receiving_address text unique not null
    check (receiving_address ~ '^[a-z0-9._%-]+@([a-z0-9-]+[.])+resend[.]app$')
);
revoke all on private.snh_inbox_destinations from public, anon, authenticated, service_role;

create or replace function public.snh_route_inbound_email(p_id uuid,p_message_id text,p_sender text,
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
  with parsed as (
    select distinct lower(btrim(coalesce(substring(r from '<([^<>]+)>[[:space:]]*$'),r))) address
    from unnest(p_recipients) r
  ), normalized as (
    -- A forward may include both addresses across To, Cc and Bcc.
    select distinct coalesce(d.address,p.address) address
    from parsed p
    left join private.snh_inbox_destinations d on d.receiving_address=p.address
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
      jsonb_build_object('inbound_id',p_id,'alias',alias,'revision',revision,'subject',left(p_subject,998),'received_at',p_received,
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
    insert into public.snh_inbound_email(resend_id,internet_message_id,sender,recipients,subject,received_at)
    values(p_id,p_message_id,p_sender,coalesce(shared,unknown),p_subject,p_received)
    on conflict(resend_id) do nothing;
  end if;
end;
$$;
