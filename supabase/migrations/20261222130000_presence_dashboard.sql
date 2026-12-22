begin;
-- Keep the first migration intact on deployed projects. Retire manual writes
-- without deleting any private data captured before the switch.
drop function public.snh_change_presence(text,bigint,jsonb,uuid);
drop function private.presence_editor();
update private.feature_flags
set description='Read-only club profiles and map links on Executive (#367)'
where key='public_presence';

create or replace function public.snh_public_presence() returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when public.snh_account_exists() is true
    and private.snh_feature_flag_value('public_presence') is true
    then '{"available":true}'::jsonb end;
$$;
revoke all on function public.snh_public_presence() from public,anon;
grant execute on function public.snh_public_presence() to authenticated;
commit;
