do $$
begin
  if not exists(select from baseline) or not exists(select from payment)
    or (select count(member) from contact)<>(select count(distinct member) from baseline)
    or (select count(*) from allocation)<>(select count(*) from baseline)
    or exists(select cutoff from monthly group by cutoff
        having count(*)<>2 or count(distinct (payers,covered,linked,unlinked))<>1)
    or exists(select from differences)
    or exists(select from payment p where dues<>coalesce((select sum(cents) from allocation a where a.tx=p.tx),0))
  then raise exception 'Trial parity check failed'; end if;
end $$;
