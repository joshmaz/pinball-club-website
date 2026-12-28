create or replace function public.snh_paypal_review(p_anchor bigint default null,p_revision text default null,
  p_kind text default null,p_split jsonb default '[]',p_reason text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null or public.snh_member_has_effective_role('membership_admin') is not true then
    raise exception 'Membership administrator required' using errcode='42501';
  end if;
  if p_anchor is not null then
    perform private.decide_paypal(p_anchor,p_revision,p_kind,p_split,p_reason,auth.uid());
  end if;
  return (select coalesce(jsonb_agg((to_jsonb(s)-'sig'-'email') || jsonb_build_object(
    'manual_event_ids',(select coalesce(jsonb_agg(c.event_id),'[]')
      from private.paypal_comparison c where c.event_id=any(s.event_ids) and c.manual_match),
    'payer',case when s.email like '%@example.invalid' then 'Masked payer '||left(s.email,8) else s.email end,
    'history',(select coalesce(jsonb_agg(jsonb_build_object('kind',h.kind,'at',h.decided,
      'start',h.coverage_start,'months',h.months_paid,'rate',h.monthly_rate,'reason',h.reason,'actor',h.actor,'split',h.split) order by h.id desc),'[]')
      from private.paypal_decisions h where h.anchor=s.anchor))
    order by s.last_at desc),'[]') from private.paypal_series s);
end $$;
