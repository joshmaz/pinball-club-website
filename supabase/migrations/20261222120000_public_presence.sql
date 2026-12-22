begin;

insert into private.feature_flags
  (key,name,description,category,default_enabled,enabled,owner,review_on)
values ('public_presence','Public Presence','Executive listing inventory and manual reviews (#367)',
        'release',false,false,'Website',current_date + 30)
on conflict (key) do nothing;

create table private.club_profile (
  singleton boolean primary key default true check (singleton),
  details jsonb not null default '{}',
  revision bigint not null default 0
);
insert into private.club_profile default values;

create table private.public_listings (
  id uuid primary key default gen_random_uuid(),
  source text not null check (length(source) between 1 and 120),
  url text not null check (url ~ '^https?://[a-zA-Z0-9.-]+(:[0-9]+)?([/?#][^[:space:]]*)?$' and length(url)<=2048),
  owner_name text not null check (length(owner_name) between 1 and 120),
  control text not null check (control in ('Club-managed','Shared','Third-party')),
  instructions text not null check (length(instructions) between 1 and 1000),
  notes text not null default '' check (length(notes)<=1000),
  observed jsonb not null default '{}',
  verified_on date,
  reviewer text,
  needs_review boolean not null default true,
  unable boolean not null default false
);
revoke all on private.club_profile, private.public_listings from public, anon, authenticated;

create function private.presence_editor() returns boolean
language sql stable set search_path = '' as $$
  select public.snh_member_has_effective_role('club_admin') is true or exists (
    select from public.members where id = private.snh_club_documents_editor() and club_designation = 'board'
  );
$$;
revoke all on function private.presence_editor() from public, anon, authenticated;

create function public.snh_public_presence() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.snh_account_exists() is not true or
     private.snh_feature_flag_value('public_presence') is not true then return null; end if;
  return (select jsonb_build_object(
    'editable',private.presence_editor(),'profile',details,'revision',revision,
    'today',(now() at time zone 'America/New_York')::date,
    'listings',coalesce((select jsonb_agg(to_jsonb(l) || jsonb_build_object(
      'due',(verified_on + interval '6 months')::date) order by needs_review desc, verified_on nulls first, source)
      from private.public_listings l),'[]'::jsonb))
    from private.club_profile);
end;
$$;

create function public.snh_change_presence(action text, revision_seen bigint, payload jsonb, listing uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  fields text[] := array['name','description','website','email','phone','address','hours'];
  previous jsonb;
  actor text;
begin
  if public.snh_account_exists() is not true or private.presence_editor() is not true or
     private.snh_feature_flag_value('public_presence') is not true then
    raise insufficient_privilege;
  end if;
  -- Serialize infrequent edits so a stale capture cannot clear a new review request.
  update private.club_profile set revision = revision + 1 where revision = revision_seen returning details into previous;
  if not found then raise exception 'Inventory changed. Reload before saving.'; end if;
  if jsonb_typeof(payload) is distinct from 'object' then raise exception 'Invalid data'; end if;

  if action in ('profile','review') then
    if action = 'review' then fields := fields || array['extras']; end if;
    -- Missing means unknown, JSON null means deliberately blank, N/A means inapplicable.
    if exists (select from jsonb_each(payload) where not (key = any(fields))
      or jsonb_typeof(value) not in ('string','null')
      or length(btrim(value #>> '{}')) = 0 or length(value::text)>4002
      or (action='profile' and value = '"N/A"'::jsonb))
    then raise exception 'Invalid profile fields'; end if;
  end if;

  if action = 'profile' then
    update private.club_profile set details = payload;
    update private.public_listings l set needs_review = true where exists (
      select from unnest(fields) f where previous->f is distinct from payload->f
        and l.observed->f is distinct from '"N/A"'::jsonb);
    return;
  elsif action = 'add' then
    insert into private.public_listings(source,url,owner_name,control,instructions,notes)
    values (btrim(payload->>'source'),btrim(payload->>'url'),btrim(payload->>'owner_name'),
      payload->>'control',btrim(payload->>'instructions'),coalesce(payload->>'notes',''));
  elsif action = 'edit' then
    update private.public_listings set source=btrim(payload->>'source'),url=btrim(payload->>'url'),
      owner_name=btrim(payload->>'owner_name'),control=payload->>'control',
      instructions=btrim(payload->>'instructions'),notes=coalesce(payload->>'notes',''),
      needs_review=needs_review or url<>btrim(payload->>'url') or source<>btrim(payload->>'source')
      where id=listing;
  elsif action = 'remove' then
    delete from private.public_listings where id=listing;
  elsif action = 'unable' then
    update private.public_listings set unable=true, needs_review=true where id=listing;
  elsif action = 'review' then
    if not exists (select from jsonb_each_text(payload) where key <> 'extras' and value <> 'N/A')
      then raise exception 'Enter a public value you observed.'; end if;
    if exists (
      select from private.public_listings l, lateral jsonb_each(l.observed) o
      where l.id = listing and previous ? o.key and o.value <> '"N/A"'::jsonb
        and o.value <> previous->o.key and not (payload ? o.key)
    ) then
      raise exception 'Recheck differing fields or use Unable to verify.';
    end if;
    select nullif(btrim(display_name),'') into actor from public.members where user_id=auth.uid();
    update private.public_listings set observed=payload, verified_on=(now() at time zone 'America/New_York')::date,
      reviewer=coalesce(actor,auth.uid()::text), needs_review=false, unable=false where id=listing;
  else raise exception 'Unknown action';
  end if;
  if not found then raise exception 'Listing unavailable'; end if;
end;
$$;
revoke all on function public.snh_public_presence(), public.snh_change_presence(text,bigint,jsonb,uuid) from public,anon;
grant execute on function public.snh_public_presence(), public.snh_change_presence(text,bigint,jsonb,uuid) to authenticated;
commit;
