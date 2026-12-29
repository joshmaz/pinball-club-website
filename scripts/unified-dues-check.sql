-- Run only on staging. Read-only checks.
begin read only;
do $$
declare reviewer uuid; result jsonb;
begin
  if not exists (select from pg_trigger where tgrelid='private.paypal_events'::regclass and tgname='mask_new_paypal')
    then raise exception 'Masked staging required'; end if;
  if has_table_privilege('authenticated','private.dues_coverage','select')
    then raise exception 'Private view exposed'; end if;
  begin
    perform public.snh_dues_history();
    raise exception 'Expected admin guard';
  exception when insufficient_privilege then null;
  end;
  if to_regclass('private.dues_receipts') is not null
    or exists(select from pg_proc where pronamespace='public'::regnamespace and proname='snh_reconcile_dues')
    then raise exception 'Legacy intake remains'; end if;
  select m.user_id into strict reviewer from public.members m where m.user_id is not null
    and private.snh_member_has_effective_role(m.id,'membership_admin') limit 1;
  perform set_config('request.jwt.claim.sub',reviewer::text,true);
  result:=public.snh_dues_history();
  if jsonb_array_length(result->'credits') is distinct from (select count(*) from private.dues_coverage) or result->>'masked'<>'true'
    then raise exception 'Missing review data'; end if;
end $$;
rollback;
