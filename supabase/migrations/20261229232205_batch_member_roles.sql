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
    'member_role_granted', 'member_roles_changed',
    'member_role_revoked',
    'full_access_activated',
    'full_access_deactivated',
    'inbound_email',
    'email_forward_failure', 'dues_digest', 'dues_import_alert'
  ));

-- Preserve existing audit fields and correlate role changes within one save.
create or replace function private.snh_audit_member_admin_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_before jsonb := '{}'::jsonb;
  v_after jsonb := '{}'::jsonb;
  v_old jsonb := '{}'::jsonb;
  v_new jsonb := '{}'::jsonb;
  v_key text;
  v_member_id uuid;
  v_entity_id uuid;
  v_entity_type text;
  v_action text;
begin
  if tg_table_name = 'member_roles' then
    v_entity_type := 'member_role';
    if tg_op <> 'INSERT' then
      v_before := jsonb_build_object('member_id', old.member_id, 'role_slug', old.role_slug);
    end if;
    if tg_op <> 'DELETE' then
      v_after := jsonb_build_object('member_id', new.member_id, 'role_slug', new.role_slug);
    end if;
  elsif tg_table_name = 'memberships' then
    v_entity_type := 'membership';
    if tg_op <> 'INSERT' then
      v_before := jsonb_build_object('member_id', old.member_id, 'status', old.status,
        'tier', old.tier, 'end_date', old.end_date);
    end if;
    if tg_op <> 'DELETE' then
      v_after := jsonb_build_object('member_id', new.member_id, 'status', new.status,
        'tier', new.tier, 'end_date', new.end_date);
    end if;
  else
    raise exception 'unexpected audit table: %', tg_table_name;
  end if;

  if tg_op = 'UPDATE' then
    for v_key in select jsonb_object_keys(v_before) loop
      if v_before->v_key is distinct from v_after->v_key then
        v_old := v_old || jsonb_build_object(v_key, v_before->v_key);
        v_new := v_new || jsonb_build_object(v_key, v_after->v_key);
      end if;
    end loop;
    if v_old = '{}'::jsonb then
      return null;
    end if;
    v_action := 'update';
  elsif tg_op = 'INSERT' then
    v_new := v_after;
    v_action := case when tg_table_name = 'member_roles' then 'grant' else 'create' end;
  else
    v_old := v_before;
    v_action := case when tg_table_name = 'member_roles' then 'revoke' else 'delete' end;
  end if;

  if tg_op = 'DELETE' then
    v_member_id := old.member_id;
    v_entity_id := old.id;
  else
    v_member_id := new.member_id;
    v_entity_id := new.id;
  end if;

  insert into public.audit_log (
    module, action, actor_user_id, entity_type, entity_id,
    old_data, new_data, metadata
  ) values (
    'members', v_action, auth.uid(), v_entity_type, v_entity_id::text,
    v_old, v_new,
    jsonb_build_object('member_id', v_member_id, 'auth_role', auth.role()) ||
      case when tg_table_name = 'member_roles' and nullif(current_setting('snh.role_save', true), '') is not null
        then jsonb_build_object('role_save_id', current_setting('snh.role_save'))
        else '{}'::jsonb end
  );

  return null;
end;
$$;

revoke all on function private.snh_audit_member_admin_change() from public;

create or replace function private.snh_notify_member_role_change()
returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- Capture only real row changes. Other writes retain their individual notices.
  if nullif(current_setting('snh.role_save', true), '') is not null then
    if tg_op = 'INSERT' then
      perform set_config('snh.role_added', current_setting('snh.role_added') || new.role_slug || ',', true);
      return new;
    elsif tg_op = 'DELETE' then
      perform set_config('snh.role_removed', current_setting('snh.role_removed') || old.role_slug || ',', true);
      return old;
    end if;
  end if;
  if tg_op = 'INSERT' then
    perform private.snh_enqueue_member_role_change(new.member_id, new.role_slug, 'granted', new.id);
    return new;
  elsif tg_op = 'DELETE' then
    perform private.snh_enqueue_member_role_change(old.member_id, old.role_slug, 'revoked', old.id);
    return old;
  end if;

  if old.member_id is distinct from new.member_id or old.role_slug is distinct from new.role_slug then
    perform private.snh_enqueue_member_role_change(old.member_id, old.role_slug, 'revoked', old.id);
    perform private.snh_enqueue_member_role_change(new.member_id, new.role_slug, 'granted', new.id);
  end if;
  return new;
end;
$$;
revoke all on function private.snh_notify_member_role_change() from public, anon, authenticated;

create or replace function public.snh_save_member_roles(
  p_member_id uuid, p_add text[], p_remove text[]
) returns void language plpgsql security definer set search_path = '' as $$
declare
  save_id text := gen_random_uuid()::text;
  slug text;
  recipient text;
  summary text := 'Your SNH Pinball Club website roles have changed.';
  changes text;
  direction text;
begin
  if auth.uid() is null or not coalesce(public.snh_member_can_manage_roles(), false) then
    raise exception 'not authorized' using errcode = '42501';
  end if;
  if p_add is null or p_remove is null or p_add && p_remove or exists (
    select 1 from unnest(p_add || p_remove) r
    where r is null or r <> lower(btrim(r))
  ) then
    raise exception 'Invalid role changes' using errcode = '22023';
  end if;

  select btrim(email) into strict recipient from public.members where id = p_member_id for update;
  perform set_config('snh.role_save', save_id, true);
  perform set_config('snh.role_added', '', true);
  perform set_config('snh.role_removed', '', true);
  -- Reuse the same delegation, verification and administrator safeguards.
  foreach slug in array p_add loop
    perform public.snh_grant_member_role(p_member_id, slug);
  end loop;
  foreach slug in array p_remove loop
    perform public.snh_revoke_member_role(p_member_id, slug);
  end loop;
  perform set_config('snh.role_save', '', true);

  foreach direction in array array['added','removed'] loop
    changes := rtrim(current_setting('snh.role_' || direction), ',');
    if changes <> '' then
      summary := summary || E'\n\n' || initcap(direction) || ': ' ||
        (select string_agg(case when r = 'club_admin' then 'Website Administrator'
          else initcap(replace(r, '_', ' ')) end, ', ' order by r)
         from unnest(string_to_array(changes, ',')) r);
    end if;
  end loop;
  if current_setting('snh.role_added') = '' and current_setting('snh.role_removed') = '' then return; end if;
  if recipient is null or recipient !~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
    raise exception 'A valid member email is required to send role changes.';
  end if;
  insert into public.notification_outbox
    (event_key, kind, recipient_member_id, recipient_email, subject, body, template_variables)
  values ('member_roles_changed:' || save_id, 'member_roles_changed', p_member_id, recipient,
    'Your SNH Pinball Club website roles changed',
    summary || E'\n\nOther roles may still provide access to the same tools.\nQuestions? Contact webmaster@snhpinballclub.com.', '{}');
end;
$$;
revoke all on function public.snh_save_member_roles(uuid,text[],text[]) from public, anon;
grant execute on function public.snh_save_member_roles(uuid,text[],text[]) to authenticated;
