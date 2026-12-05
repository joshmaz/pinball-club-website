begin;

alter table public.snh_inbound_email
  add column forwarded_at timestamptz,
  add column rescue_state jsonb;

create function private.snh_inbox_is_unassigned(p_recipients text[])
returns boolean language sql stable set search_path = '' as $$
  select cardinality(p_recipients)>0 and not exists (
    select 1 from unnest(p_recipients) recipient
    cross join lateral (select lower(btrim(coalesce(
      substring(recipient from '<([^<>]+)>[[:space:]]*$'),recipient))) address) normalized
    where exists (select from private.snh_inbox_alert_routes s where s.address=normalized.address)
      or exists (select from private.snh_email_aliases a
        where a.address=regexp_replace(normalized.address,'[+][^@]*@','@'))
  );
$$;

create function public.snh_unassigned_inbox(p_before bigint default null,p_id bigint default null)
returns setof public.snh_inbound_email language sql stable security definer set search_path = '' as $$
  select mail.* from public.snh_inbound_email mail
  where (p_before is null or mail.id<p_before) and (p_id is null or mail.id=p_id)
    and private.snh_inbox_is_unassigned(mail.recipients)
  order by mail.id desc limit 51;
$$;

create function public.snh_claim_inbox_rescue(p_id bigint,p_actor uuid,p_destination text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare mail public.snh_inbound_email; lease uuid := gen_random_uuid();
  stamp timestamptz := clock_timestamp(); target text;
begin
  if not private.snh_forward_destination_valid(p_destination) then
    return jsonb_build_object('outcome','invalid_destination');
  end if;
  target := encode(sha256(convert_to(p_destination,'UTF8')),'hex');
  select * into mail from public.snh_inbound_email
    where id=p_id and private.snh_inbox_is_unassigned(recipients) for update;
  if not found then return jsonb_build_object('outcome','unavailable'); end if;
  if mail.forwarded_at is not null then return jsonb_build_object('outcome','already_forwarded'); end if;
  if mail.rescue_state is not null then
    if (mail.rescue_state->>'first_at')::timestamptz <= stamp-interval '23 hours' then
      return jsonb_build_object('outcome','closed');
    end if;
    if mail.rescue_state->>'target' <> target then return jsonb_build_object('outcome','destination_changed'); end if;
    if (mail.rescue_state->>'locked_until')::timestamptz > stamp then
      return jsonb_build_object('outcome','in_progress');
    end if;
    if mail.rescue_state->>'outcome' not in ('retrying','started') then
      return jsonb_build_object('outcome','closed');
    end if;
  end if;
  update public.snh_inbound_email set rescue_state=jsonb_build_object(
    'target',target,'lease',lease,'actor',p_actor,'outcome','started',
    'first_at',coalesce((mail.rescue_state->>'first_at')::timestamptz,stamp),
    'locked_until',stamp+interval '2 minutes') where id=p_id;
  insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,new_data)
  values('operations','inbox_rescue_started',p_actor,'inbound_email',p_id::text,jsonb_build_object('outcome','started'));
  return jsonb_build_object('outcome','claimed','lease',lease,'resend_id',mail.resend_id);
end;
$$;

create function public.snh_finish_inbox_rescue(p_id bigint,p_lease uuid,p_outcome text,p_provider text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare actor uuid;
begin
  if p_outcome is null or p_outcome not in ('accepted','fixture','retrying','configuration','ineligible',
    'loop_blocked','bounce_received','route_changed','original_unavailable','provider_rejected')
    or (p_outcome='accepted' and nullif(p_provider,'') is null) then
    return false;
  end if;
  update public.snh_inbound_email
    set rescue_state=(rescue_state-'lease'-'locked_until') ||
      jsonb_strip_nulls(jsonb_build_object('outcome',p_outcome,'provider_id',p_provider)),
      forwarded_at=case when p_outcome in ('accepted','fixture') then now() end
  where id=p_id and rescue_state->>'lease'=p_lease::text and forwarded_at is null
  returning (rescue_state->>'actor')::uuid into actor;
  if not found then return false; end if;
  insert into public.audit_log(module,action,actor_user_id,entity_type,entity_id,new_data)
  values('operations','inbox_rescue_finished',actor,'inbound_email',p_id::text,jsonb_build_object('outcome',p_outcome));
  return true;
end;
$$;

revoke all on function private.snh_inbox_is_unassigned(text[]) from public,anon,authenticated,service_role;
revoke all on function public.snh_unassigned_inbox(bigint,bigint), public.snh_claim_inbox_rescue(bigint,uuid,text),
  public.snh_finish_inbox_rescue(bigint,uuid,text,text) from public,anon,authenticated;
grant execute on function public.snh_unassigned_inbox(bigint,bigint), public.snh_claim_inbox_rescue(bigint,uuid,text),
  public.snh_finish_inbox_rescue(bigint,uuid,text,text) to service_role;

commit;
