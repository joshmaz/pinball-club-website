-- Run only on masked staging. All synthetic data rolls back.
begin;
do $$
declare
  row_id bigint;
  reviewer uuid;
  data jsonb;
begin
  insert into private.paypal_events(account,txn,code,status,initiated,updated,gross,currency,email,payer_name)
  values ('fixture','fixture','T0000','S',now(),now(),1,'USD','demo@example.org','Test Example')
  returning event_id into row_id;
  if exists(select from private.paypal_events where event_id=row_id and payer_name is not null) then
    raise exception 'Staging retained the name'; end if;
  -- Simulate production display with a synthetic fixture inside this rollback only.
  update private.paypal_events set payer_name='Test Example' where event_id=row_id;
  select m.user_id into strict reviewer from public.members m where m.user_id is not null
    and private.snh_member_has_effective_role(m.id,'membership_admin') limit 1;
  perform set_config('request.jwt.claim.sub',reviewer::text,true);
  data:=public.snh_paypal_review();
  if not exists(select from jsonb_array_elements(data) r where (r->>'anchor')::bigint=row_id
      and r->>'payer_name'='Test Example') then raise exception 'Name missing from admin review'; end if;
end $$;
rollback;
