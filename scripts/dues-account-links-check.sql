-- Masked staging only. All fixtures, links and signup side effects roll back.
begin;
do $$
declare
  uid uuid:=gen_random_uuid();
  mid uuid;
  addr text;
  family text;
  before_count integer;
begin
  if not exists(select from pg_trigger where tgrelid='private.paypal_events'::regclass and tgname='mask_new_paypal')
    then raise exception 'Masked staging required'; end if;
  if has_function_privilege('authenticated','private.link_verified_dues_payers()','execute')
    or has_table_privilege('anon','private.dues_link_candidates','select')
    then raise exception 'Unexpected permissions'; end if;
  select count(*) into before_count from private.dues_coverage;
  select c.email into strict addr from private.dues_coverage c
    where c.email like '%@example.invalid' and c.kind='dues'
      and not exists(select from private.dues_payers p where p.email=c.email)
    limit 1;
  select email into strict family from private.dues_coverage where kind='family' and email like '%@example.invalid' limit 1;
  insert into auth.users(id,email,raw_user_meta_data) values(uid,addr,'{}');
  select id into strict mid from public.members where user_id=uid;
  if exists(select from private.dues_link_candidates where email=addr) then raise exception 'Unverified match'; end if;
  update auth.users set email_confirmed_at=now() where id=uid;
  insert into auth.users(id,email,email_confirmed_at,raw_user_meta_data) values(gen_random_uuid(),family,now(),'{}');
  if exists(select from private.dues_link_candidates where email=family) then raise exception 'Family match'; end if;
  insert into private.dues_review(payer_email,note) values(addr,'Review fixture');
  if exists(select from private.dues_link_candidates where email=addr) then raise exception 'Ignored hold'; end if;
  delete from private.dues_review where payer_email=addr;
  if not exists(select from private.dues_link_candidates where email=addr and member_id=mid) then raise exception 'Missing candidate'; end if;
  perform private.link_verified_dues_payers();
  if not exists(select from private.dues_coverage where email=addr and member_id=mid)
    or private.link_verified_dues_payers()<>0 or (select count(*) from private.dues_coverage)<>before_count
    then raise exception 'Incorrect or repeated link'; end if;
end $$;
rollback;
