begin;
-- Run inside a transaction and roll back. Synthetic identifiers only.
do $$
declare
  r private.paypal_series;
  actor uuid := gen_random_uuid();
  saved bigint;
  test_split jsonb := '[{"roster":"Alpha","amount":"30"},{"roster":"Beta","amount":"30"},{"roster":"Gamma","amount":"30"}]';
begin
  if has_function_privilege('anon','public.snh_paypal_review(bigint,text,text,jsonb,text)','execute')
    or has_table_privilege('authenticated','private.paypal_decisions','select')
    or has_function_privilege('authenticated','private.decide_paypal(bigint,text,text,jsonb,text,uuid)','execute')
    then raise exception 'Unexpected access'; end if;
  begin
    perform public.snh_paypal_review();
    raise exception 'Missing user accepted';
  exception when insufficient_privilege then null;
  end;
  insert into private.paypal_events(account,txn,code,status,initiated,updated,gross,currency,ref,ref_kind,payer_id)
  select 'fixture',k,c,'S',dt::timestamptz,now(),a,'USD',ref,case when c='T0002' then 'RP' else 'TXN' end,'same'
  from (values ('a','T0002','2020-01-10',10.80,'gift'),('b','T0002','2020-01-10',40,'regular'),
    ('c','T0011','2020-01-11',90,'c'),('d','T0011','2020-02-11',90,'d')) x(k,c,dt,a,ref);
  select * into strict r from private.paypal_series where first_at='2020-01-10' and gross=10.80;
  perform private.decide_paypal(r.anchor,r.revision,'gift','[]','Gift',actor);
  begin
    perform private.decide_paypal(r.anchor,r.revision,'special','[]','Old form',actor);
    raise exception 'Stale review accepted';
  exception when raise_exception then if sqlerrm not like 'Payment changed%' then raise; end if; end;
  insert into private.paypal_events(account,txn,code,status,initiated,updated,gross,currency,ref,ref_kind,payer_id)
  select 'fixture',k,'T0002','S',dt::timestamptz,now(),a,'USD','gift','RP','same'
  from (values ('e','2020-02-10',10.80),('f','2020-03-10',11),('g','2020-05-10',11)) x(k,dt,a);
  if not exists(select from private.paypal_series where anchor=r.anchor and classification='gift' and n=2)
    or (select count(*) from private.paypal_series where first_at between '2020-01-10' and '2020-05-11'
      and classification='review' and code='T0002')<>2 then raise exception 'Renewal or isolation failed'; end if;
  select * into strict r from private.paypal_series where first_at='2020-01-10' and gross=40 and classification='dues';
  perform private.decide_paypal(r.anchor,r.revision,'reopen','[]','Recheck',actor);
  if not exists(select from private.paypal_series where anchor=r.anchor and classification='review')
    then raise exception 'Automatic rate overrode reopening'; end if;
  insert into private.paypal_events(account,txn,code,status,initiated,updated,gross,currency,ref,ref_kind,payer_id,memo)
  values ('fixture','memo','T0002','S','2019-01-10',now(),40,'USD','memo','RP','other','Donation'),
    ('fixture','period','T0011','S','2019-12-10',now(),135,'USD','period','TXN','period','Membership');
  if not exists(select from private.paypal_series where first_at='2019-01-10' and classification='review'
    and notes->0->>'text'='Donation') then raise exception 'Memo not preserved'; end if;
  select * into strict r from private.paypal_series where first_at='2019-12-10' and gross=135;
  begin
    perform private.paypal_period(r.anchor,r.revision,'2019-11-01',40,null,actor);
    raise exception 'Partial month accepted';
  exception when raise_exception then if sqlerrm not like 'The payment must%' then raise; end if; end;
  perform private.paypal_period(r.anchor,r.revision,'2019-11-01',45,null,actor);
  if not exists(select from private.paypal_series where anchor=r.anchor and months_paid=3
      and monthly_rate=45 and coverage_start+make_interval(months=>months_paid)='2020-02-01')
    then raise exception 'Prepaid month calculation failed'; end if;
  select * into strict r from private.paypal_series where first_at='2020-01-11' and gross=90;
  begin
    perform private.decide_paypal(r.anchor,r.revision,'family',test_split-2,'Bad total',actor);
    raise exception 'Bad total accepted';
  exception when raise_exception then if sqlerrm not like 'Shares must%' then raise; end if; end;
  perform private.decide_paypal(r.anchor,r.revision,'family',test_split,'Household',actor);
  select * into strict r from private.paypal_series where first_at='2020-01-11' and classification='family' and n=2;
  perform private.decide_paypal(r.anchor,r.revision,'reopen','[]','Changed household',actor);
  if not exists(select from private.paypal_series where anchor=r.anchor and classification='review')
    or (select count(*) from private.paypal_decisions where anchor=r.anchor)<>2 then raise exception 'Reversal failed'; end if;
end $$;
rollback;
