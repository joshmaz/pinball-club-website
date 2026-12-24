-- Only the editor picklist receives account emails. Keep public labels and audit names unchanged.
create or replace function public.snh_alias_directory(p_edit boolean, p_webmaster boolean)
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
      select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name || ' — ' || email) order by lower(name),lower(email),id),'[]'::jsonb)
      from private.snh_alias_members()
    ) else '[]'::jsonb end
  );
$$;
