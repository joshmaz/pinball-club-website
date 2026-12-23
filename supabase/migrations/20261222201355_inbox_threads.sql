begin;

insert into private.feature_flags
  (key,name,description,category,default_enabled,enabled,owner,review_on,tracking_reference)
values ('inbox_threads','Club Inbox threads','Show shared conversations and unread counts. Staging uses samples only.',
  'release',false,false,'Website',current_date+30,'#358') on conflict(key) do nothing;

create table private.snh_inbox_sync (
  address text primary key check (address in ('info@snhpinballclub.com','support@snhpinballclub.com','webmaster@snhpinballclub.com')),
  unread integer check (unread >= 0),
  synced_at timestamptz,
  attempted_at timestamptz not null,
  failed boolean not null
);
create table private.snh_inbox_threads (
  address text not null,
  thread_id uuid not null,
  folder text not null check (folder in ('inbox','archive','spam','trash','sent')),
  messages jsonb not null,
  checked_at timestamptz not null,
  primary key (address,thread_id)
);
create table private.snh_inbox_sends (
  thread_id uuid not null,
  email_id uuid not null,
  primary key(thread_id,email_id)
);

alter table private.snh_inbox_sync enable row level security;
alter table private.snh_inbox_threads enable row level security;
alter table private.snh_inbox_sends enable row level security;
revoke all on private.snh_inbox_sync,private.snh_inbox_threads,private.snh_inbox_sends from public,anon,authenticated,service_role;

-- A signed dashboard send is supporting evidence, never sufficient by itself.
create function public.snh_inbox_send(p_thread uuid,p_email uuid)
returns void language sql security definer set search_path='' as $$
  insert into private.snh_inbox_sends values(p_thread,p_email) on conflict do nothing;
$$;

-- Publish only complete mailbox scans. Targeted webhook refreshes never refresh
-- the mailbox count. A slow older request cannot overwrite a newer snapshot.
create function public.snh_sync_inbox(p_address text,p_started timestamptz,
  p_threads jsonb,p_unread integer default null,p_failed boolean default false)
returns void language plpgsql security definer set search_path='' as $$
declare t jsonb; m jsonb; previous jsonb;
begin
  if p_address is null or p_address not in ('info@snhpinballclub.com','support@snhpinballclub.com','webmaster@snhpinballclub.com')
    then raise exception 'Unknown mailbox'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_address,358));
  if not p_failed then
    for t in select value from jsonb_array_elements(p_threads) loop
      select messages into previous from private.snh_inbox_threads
        where address=p_address and thread_id=(t->>'id')::uuid;
      -- Reject incomplete histories instead of dropping a known inbound or reply.
      if exists (select from jsonb_array_elements(previous) old
        where not (t->'messages' @> jsonb_build_array(jsonb_build_object('id',old->>'id'))))
        then raise exception 'Incomplete thread'; end if;
      for m in select value from jsonb_array_elements(t->'messages') loop
        -- Silent import only for pre-webhook history or isolated staging fixtures.
        -- Never win a race against normal routing, classification or alias forwarding.
        if m->>'direction'='inbound' and ((m->>'at')::timestamptz < '2026-11-29 20:17:10+00'
            or m->>'fixture'='true') then
          insert into public.snh_inbound_email(resend_id,sender,recipients,subject,received_at,classification)
            values((m->>'id')::uuid,m->>'sender',array[p_address],m->>'subject',(m->>'at')::timestamptz,'message')
            on conflict (resend_id) do nothing;
        end if;
      end loop;
      insert into private.snh_inbox_threads as current_thread
        values(p_address,(t->>'id')::uuid,t->>'folder',t->'messages',p_started)
        on conflict(address,thread_id) do update set folder=excluded.folder,
          messages=excluded.messages,checked_at=excluded.checked_at
        where current_thread.checked_at < excluded.checked_at;
    end loop;
  end if;
  if p_failed or p_unread is not null then
    insert into private.snh_inbox_sync as s values(p_address,p_unread,
      case when not p_failed then p_started end,p_started,p_failed)
    on conflict(address) do update set
      unread=coalesce(excluded.unread,s.unread),synced_at=coalesce(excluded.synced_at,s.synced_at),
      attempted_at=p_started,failed=p_failed where s.attempted_at<=p_started;
  end if;
end;
$$;

-- Both existing Club Inbox roles have access to all three shared addresses.
-- Limit the service response to display fields, never provider IDs or bodies.
create function public.snh_inbox_page(p_attention boolean,p_unassigned boolean,p_before bigint,p_key text default '')
returns jsonb language sql stable security definer set search_path='' as $$
with boxes as (
  select b.address,s.unread,s.synced_at, coalesce(s.failed or s.synced_at < now()-interval '12 minutes',true) stale
  from (values ('info@snhpinballclub.com'),('support@snhpinballclub.com'),('webmaster@snhpinballclub.com')) b(address)
  left join private.snh_inbox_sync s using(address)
), events as (
  select t.address,t.thread_id,t.folder,t.checked_at,(m->>'at')::timestamptz at_time,
    m->>'direction' direction,(m->>'id')::uuid email_id,
    (m->>'candidate'='true' and s.email_id is not null) replied
  from private.snh_inbox_threads t cross join lateral jsonb_array_elements(t.messages) m
  left join private.snh_inbox_sends s on s.thread_id=t.thread_id and s.email_id=(m->>'id')::uuid
), linked as (
  select e.*,a.id,a.subject,a.sender,a.received_at,a.classification,a.reviewed_at
  from events e left join public.snh_inbound_email a on e.direction='inbound'
    and e.email_id=a.resend_id and e.address=any(a.recipients)
), groups as (
  select address,thread_id,folder,checked_at,max(id) id,
    max(at_time) filter(where direction='inbound') last_in,
    max(at_time) filter(where replied) last_reply,
    max(reviewed_at) reviewed,
    bool_or(direction='inbound' and id is null) missing,
    jsonb_agg(jsonb_build_object('id',id,'sender',sender,'subject',subject,'received_at',at_time,
      'direction',direction,'replied',coalesce(replied,false),'classification',classification)
      order by at_time,email_id) history
  from linked group by address,thread_id,folder,checked_at having max(id) is not null
), items as (
  select g.id,g.address sort_key, false unassigned,
    g.folder not in ('archive','spam','trash') and g.last_in>=coalesce(g.last_reply,'-infinity')
      and g.last_in>coalesce(g.reviewed,'-infinity') attention,
    jsonb_build_object('id',g.id,'address',g.address,'folder',g.folder,'history',g.history,
      'stale',g.missing or b.stale or g.checked_at<b.synced_at,
      'replied',g.last_reply>g.last_in,'reviewed',g.reviewed>=g.last_in) item
  from groups g join boxes b using(address)
  union all
  select a.id,''::text,private.snh_inbox_is_unassigned(a.recipients),
    a.reviewed_at is null and a.forwarded_at is null and a.classification in ('pending','message','reply','unknown'),
    jsonb_build_object('id',a.id,'sender',a.sender,'recipients',a.recipients,'subject',a.subject,
      'received_at',a.received_at,'classification',a.classification,'reviewed_at',a.reviewed_at,'forwarded_at',a.forwarded_at)
  from public.snh_inbound_email a where not exists(select from linked l where l.id=a.id)
), page as (
  select * from items where (not p_unassigned or unassigned) and (not p_attention or attention)
    and (p_before is null or (id,sort_key)<(p_before,p_key)) order by id desc,sort_key desc limit 51
)
select jsonb_build_object('mailboxes',(select jsonb_agg(to_jsonb(b) order by address) from boxes b),
  'attention',(select count(*) from items where attention),
  'rows',coalesce((select jsonb_agg(item || jsonb_build_object('attention',attention) order by id desc,sort_key desc) from page),'[]'))
$$;

revoke all on function public.snh_inbox_send(uuid,uuid),public.snh_sync_inbox(text,timestamptz,jsonb,integer,boolean),
  public.snh_inbox_page(boolean,boolean,bigint,text) from public,anon,authenticated;
grant execute on function public.snh_inbox_send(uuid,uuid),public.snh_sync_inbox(text,timestamptz,jsonb,integer,boolean),
  public.snh_inbox_page(boolean,boolean,bigint,text) to service_role;
commit;
