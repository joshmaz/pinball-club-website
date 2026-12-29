begin read only;
select cutoff,array_agg(array[payers,covered,linked,unlinked] order by version desc) counts from dues_trial_2026.monthly group by cutoff order by cutoff;
select count(*) as differences from dues_trial_2026.differences;
select kind,count(*) from dues_trial_2026.payment group by kind;
rollback;
