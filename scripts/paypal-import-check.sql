-- Run in a transaction on staging. No HTTP requests or persistent changes.
begin;
do $$
declare
  token uuid := gen_random_uuid();
  row_data jsonb := jsonb_build_object('account','fixture','id','test','event','T0002',
    'status','S','initiated',now(),'updated',now(),'gross',jsonb_build_object('value','40','currency_code','USD'));
  original bigint;
begin
  if has_function_privilege('authenticated','public.snh_paypal_claim(uuid)','execute')
    or has_function_privilege('anon','public.snh_paypal_status()','execute')
    or has_table_privilege('authenticated','private.paypal_events','select')
    or has_function_privilege('anon','private.queue_paypal_sync(boolean)','execute')
    then raise exception 'Unexpected access'; end if;
  select count(*) into original from private.paypal_events;
  for i in 1..3 loop
    token := gen_random_uuid();
    update private.paypal_jobs set job_id=token,claimed=false,started=now(),window_end=now();
    if public.snh_paypal_claim(token) is null then raise exception 'Claim failed'; end if;
    if public.snh_paypal_claim(token) is not null then raise exception 'Replay'; end if;
    if i<3 then
      perform public.snh_paypal_finish(token,jsonb_build_array(row_data),null);
    else
      begin
        perform public.snh_paypal_finish(token,jsonb_build_array(row_data||'{"id":"partial"}',row_data-'gross'),null);
        raise exception 'Invalid batch accepted';
      exception when raise_exception then
        if sqlerrm <> 'Conflicting payment identity' then raise; end if;
      end;
      perform public.snh_paypal_finish(token,null,'publish');
    end if;
  end loop;
  if (select count(*) from private.paypal_events)<>original+1
    or not exists(select from private.paypal_jobs where covered=now() and failure='publish' and batch_count=1)
    then raise exception 'Lost checkpoint or partial writes'; end if;
end $$;
rollback;
