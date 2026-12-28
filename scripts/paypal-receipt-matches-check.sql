begin;
do $$ declare reviewer uuid; e private.paypal_events; begin
  if not exists(select from pg_trigger where tgname='mask_new_paypal' and tgrelid='private.paypal_events'::regclass)
    then raise exception 'Masked staging required'; end if;
  select m.user_id into strict reviewer from public.members m where m.user_id is not null
    and private.snh_member_has_effective_role(m.id,'membership_admin') limit 1;
  perform set_config('request.jwt.claim.sub',reviewer::text,true);
  select * into strict e from private.paypal_events where email is not null and code='T0002' limit 1;
  insert into private.dues_payers(email,roster_name) values(e.email,'Fixture') on conflict do nothing;
  insert into private.dues_receipts(payer_email,received) values(e.email,date_trunc('second',e.initiated at time zone 'America/Los_Angeles')) on conflict do nothing;
  if not exists(select from jsonb_array_elements(public.snh_paypal_review()) r
    where r->'manual_event_ids' @> jsonb_build_array(e.event_id) and r->'event_ids' @> jsonb_build_array(e.event_id))
    then raise exception 'Missing manual overlap'; end if;
end $$;
rollback;
