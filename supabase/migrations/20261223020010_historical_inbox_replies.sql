begin;

create or replace function public.snh_inbox_conversations(p_attention boolean,p_unassigned boolean,p_before bigint,p_key text default '')
returns jsonb language sql stable security definer set search_path='' as $$
with boxes as (
  select b.address,s.unread,s.synced_at, coalesce(s.failed or s.synced_at < now()-interval '12 minutes',true) stale
  from (values ('info@snhpinballclub.com'),('support@snhpinballclub.com'),('webmaster@snhpinballclub.com')) b(address)
  left join private.snh_inbox_sync s using(address)
), events as (
  select t.address,t.thread_id,t.folder,t.checked_at,
    m->>'subject' sent_subject,m->'recipients' sent_to,
    private.snh_inbox_reference(t.address,t.thread_id,m->>'id') preview_ref,(m->>'at')::timestamptz at_time,
    m->>'direction' direction,(m->>'id')::uuid email_id,
    -- Before the first live sync we had no signed send events. Only infer a
    -- direct reply immediately following a human message, never a later send.
    (m->>'direction'='outbound' and m->>'candidate'='true' and (
      s.email_id is not null or (
        (m->>'at')::timestamptz < timestamptz '2026-12-23 01:36:21+00'
        and jsonb_array_length(m->'recipients')=1
        and m->>'subject' !~* '(^|[[:space:]])(fwd?:|auto(matic)?[- ]?reply|out of office)'
        and prev.classification in ('message','reply')
        and prev.received_at < (m->>'at')::timestamptz
      )
    )) replied
  from private.snh_inbox_threads t cross join lateral jsonb_array_elements(t.messages) with ordinality as msg(m,pos)
  left join public.snh_inbound_email prev on pos>1
    and prev.resend_id=(t.messages->(pos::int-2)->>'id')::uuid and t.address=any(prev.recipients)
    and t.messages->(pos::int-2)->>'direction'='inbound'
  left join private.snh_inbox_sends s on s.thread_id=t.thread_id and s.email_id=(m->>'id')::uuid
), linked as (
  select e.*,a.id,a.subject,a.sender,a.received_at,a.classification,a.reviewed_at
  from events e left join public.snh_inbound_email a on e.direction='inbound'
    and e.email_id=a.resend_id and e.address=any(a.recipients)
), groups as (
  select address,thread_id,folder,checked_at,max(id) id,
    floor(extract(epoch from max(at_time))*1000)::bigint sort_time,
    max(at_time) filter(where direction='inbound') last_in,
    max(at_time) filter(where replied) last_reply,
    max(reviewed_at) reviewed,
    bool_or(direction='inbound' and id is null) missing,
    jsonb_agg(jsonb_build_object('id',id,'sender',case when direction='outbound' then address else sender end,
      'subject',coalesce(subject,sent_subject),'received_at',at_time,
      'recipients',case when direction='outbound' then sent_to else to_jsonb(array[address]) end,
      'previewRef',case when direction='outbound' then preview_ref end,
      'direction',direction,'replied',coalesce(replied,false),'classification',classification)
      order by at_time,email_id) history
  from linked group by address,thread_id,folder,checked_at having max(id) is not null or bool_and(direction='outbound')
), items as (
  select g.sort_time,private.snh_inbox_reference(g.address,g.thread_id,'thread') sort_key, false unassigned,
    g.last_in is not null and g.folder not in ('archive','spam','trash') and g.last_in>=coalesce(g.last_reply,'-infinity')
      and g.last_in>coalesce(g.reviewed,'-infinity') attention,
    jsonb_build_object('id',g.id,'address',g.address,'folder',g.folder,'history',g.history,
      'stale',g.missing or b.stale or g.checked_at<b.synced_at,
      'replied',g.last_reply>g.last_in,'reviewed',g.reviewed>=g.last_in) item
  from groups g join boxes b using(address)
  union all
  select floor(extract(epoch from a.received_at)*1000)::bigint,'mail-'||a.id,private.snh_inbox_is_unassigned(a.recipients),
    a.reviewed_at is null and a.forwarded_at is null and a.classification in ('pending','message','reply','unknown'),
    jsonb_build_object('id',a.id,'sender',a.sender,'recipients',a.recipients,'subject',a.subject,
      'received_at',a.received_at,'classification',a.classification,'reviewed_at',a.reviewed_at,'forwarded_at',a.forwarded_at)
  from public.snh_inbound_email a where not exists(select from linked l where l.id=a.id)
), page as (
  select * from items where (not p_unassigned or unassigned) and (not p_attention or attention)
    and (p_before is null or (sort_time,sort_key)<(p_before,p_key)) order by sort_time desc,sort_key desc limit 51
)
select jsonb_build_object('mailboxes',(select jsonb_agg(to_jsonb(b) order by address) from boxes b),
  'attention',(select count(*) from items where attention),
  'rows',coalesce((select jsonb_agg(item || jsonb_build_object('attention',attention,'cursorTime',sort_time,'cursorKey',sort_key) order by sort_time desc,sort_key desc) from page),'[]'))
$$;

commit;
