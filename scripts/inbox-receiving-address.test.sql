-- Run in a transaction on a migrated database. No mail or configuration persists.
begin;
insert into private.snh_inbox_destinations(address,receiving_address)
values ('webmaster@snhpinballclub.com','pilot@sample.resend.app')
on conflict(address) do update set receiving_address=excluded.receiving_address;
do $test$
declare k uuid; recipients text[]; n integer;
begin
  for recipients in
    select * from (values
      (array['pilot@sample.resend.app']),
      (array['Test <pilot@sample.resend.app>', 'pilot@sample.resend.app']),
      (array['PILOT@sample.resend.app','webmaster@snhpinballclub.com'])
    ) cases(addresses)
  loop
    k := gen_random_uuid();
    perform public.snh_route_inbound_email(k,null,'test@example.org',recipients,'Routing check',now());
    if not exists(select from public.snh_inbound_email where resend_id=k and snh_inbound_email.recipients=array['webmaster@snhpinballclub.com']) then raise exception 'Bad mapping'; end if;
    update public.snh_inbound_email set classification='message' where resend_id=k;
    select count(*) into n from public.notification_outbox o join public.snh_inbound_email e
      on o.event_key like 'inbound_email:'||e.id::text||':%' where e.resend_id=k;
    if n <> (select count(*) from private.snh_inbox_routed_mailboxes(array['webmaster@snhpinballclub.com'],now())) then raise exception 'Unexpected alerts %',n; end if;
  end loop;
end;
$test$;
rollback;
