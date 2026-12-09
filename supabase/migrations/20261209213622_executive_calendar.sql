begin;

insert into private.feature_flags
  (key, name, description, category, default_enabled, enabled, owner, review_on)
values
  ('executive_calendar', 'Executive Calendar', 'Shows the shared Google Calendar to Board and Staff on the Executive page.',
   'release', false, false, 'Website', current_date + 30)
on conflict (key) do nothing;

create function public.snh_executive_calendar() returns text
language sql stable security definer set search_path = '' as $$
  select case
    when public.snh_account_exists()
      and private.snh_club_documents_editor() is not null
      and private.snh_feature_flag_value('executive_calendar') is true
    then 'ee2dfc42fe94bd74dc6172aadd32257b0873ac804dda53b37950ecf7f7a25bf2@group.calendar.google.com'
  end;
$$;

revoke all on function public.snh_executive_calendar() from public, anon;
grant execute on function public.snh_executive_calendar() to authenticated;

commit;
