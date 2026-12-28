-- Run only on staging. All sample rows are rolled back.
begin;
do $$
declare addr text; eid bigint; reviewer uuid; result jsonb;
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
  insert into private.paypal_events(account,txn,code,status,initiated,updated,gross,currency,ref,ref_kind,payer_id,email)
    values ('fixture','dues','T0002','S','2019-06-10 16:00+00',now(),40,'USD','test','RP','abc','qa@example.org')
    returning event_id,email into eid,addr;
  insert into private.paypal_events(account,txn,code,status,initiated,updated,gross,currency,payer_id,email)
    select 'fixture',t,t,'S','2019-06-10 16:00+00',now(),40,'USD','abc','qa@example.org'
    from unnest(array['T0013','T0000']) t;
  insert into private.dues_payers(email,roster_name) values (addr,'Fixture');
  insert into private.dues_receipts(payer_email,received)
    values (addr,'2019-06-10 09:00'),(addr,'2019-06-10 12:00'),(addr,'2019-05-10 12:00');
  if (select count(*) from private.dues_coverage where email=addr)<>2
    or not exists(select from private.dues_coverage where event_id=eid and kind='dues')
    or not exists(select from private.dues_coverage where email=addr and received='2019-05-10')
    or exists(select from private.dues_coverage where email like '%@example.test')
    then raise exception 'Overlap or classification failed'; end if;
  select m.user_id into strict reviewer from public.members m where m.user_id is not null
    and private.snh_member_has_effective_role(m.id,'membership_admin') limit 1;
  perform set_config('request.jwt.claim.sub',reviewer::text,true);
  result:=public.snh_dues_history();
  if jsonb_array_length(result->'credits') is null or result->>'masked'<>'true'
    then raise exception 'Missing review data'; end if;
end $$;
rollback;
