begin;

insert into private.feature_flags
  (key, name, description, category, default_enabled, enabled, owner, review_on, browser_visible)
values ('website_roadmap', 'Website Roadmap', 'Controls access to the Members roadmap and review queue.',
  'release', false, false, 'Website', (now() at time zone 'America/New_York')::date + 30, true)
on conflict (key) do nothing;

create table private.website_roadmap_features (
  id uuid primary key default gen_random_uuid(),
  author_id uuid references public.members(id) on delete set null,
  title text not null check (length(title) between 1 and 120),
  description text not null check (length(description) between 1 and 1200),
  status text not null check (status in ('draft', 'submitted', 'approved', 'in_development',
    'ready_to_release', 'released', 'archived', 'declined', 'duplicate', 'merged')),
  survivor_id uuid references private.website_roadmap_features(id),
  released_at timestamptz,
  updated_at timestamptz not null default clock_timestamp(),
  check ((status in ('duplicate', 'merged')) = (survivor_id is not null)),
  check (survivor_id is distinct from id),
  check ((status = 'released') = (released_at is not null)),
  check (status <> 'draft' or author_id is null)
);

create index website_roadmap_features_author_idx on private.website_roadmap_features(author_id);
create index website_roadmap_features_survivor_idx on private.website_roadmap_features(survivor_id);

create table private.website_roadmap_votes (
  feature_id uuid not null references private.website_roadmap_features(id) on delete cascade,
  member_id uuid not null references public.members(id) on delete cascade,
  primary key (feature_id, member_id)
);

create index website_roadmap_votes_member_idx on private.website_roadmap_votes(member_id);

alter table private.website_roadmap_features enable row level security;
alter table private.website_roadmap_votes enable row level security;
revoke all on private.website_roadmap_features, private.website_roadmap_votes
  from public, anon, authenticated, service_role;

create function private.snh_roadmap_member()
returns uuid language plpgsql stable set search_path = ''
as $$
declare
  v_member uuid;
begin
  if private.snh_feature_flag_value('website_roadmap') is not true then
    raise exception 'Website Roadmap is unavailable.' using errcode = '42501';
  end if;
  select id into v_member from public.members where user_id = auth.uid();
  if v_member is null or not public.snh_account_exists() then
    raise exception 'A member account is required.' using errcode = '42501';
  end if;
  return v_member;
end;
$$;

create function private.snh_roadmap_is_votable(p_status text)
returns boolean language sql immutable set search_path = ''
begin atomic
  select p_status in ('approved', 'in_development', 'ready_to_release');
end;

create function private.snh_roadmap_list()
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  v_member uuid := private.snh_roadmap_member();
  v_curator boolean := public.snh_member_has_effective_role('club_admin');
begin
  return (
    with features as (
      select f.*, private.snh_roadmap_is_votable(f.status) as votable
      from private.website_roadmap_features f
    ), visible as (
      select f.id, f.title, f.description, f.status, f.released_at, f.votable,
        (select count(*) from private.website_roadmap_votes v where v.feature_id = f.id) as votes,
        exists (select 1 from private.website_roadmap_votes v
          where v.feature_id = f.id and v.member_id = v_member) as voted
      from features f
      where f.votable or f.status = 'released'
    ), suggestions as (
      select f.id, f.title, f.description, f.status, dst.id as survivor_id, dst.title as survivor_title,
        f.updated_at
      from features f
      left join features dst on dst.id = f.survivor_id
        and (dst.votable or dst.status = 'released' or dst.author_id = v_member or v_curator)
      where f.author_id = v_member
    )
    select jsonb_build_object(
      'ideas', coalesce((select jsonb_agg(to_jsonb(v) order by v.released_at desc nulls last, v.title, v.id)
        from visible v), '[]'::jsonb),
      'suggestions', coalesce((select jsonb_agg(to_jsonb(s) order by s.updated_at desc, s.id)
        from suggestions s), '[]'::jsonb),
      'review', case when v_curator then coalesce((
        select jsonb_agg(jsonb_build_object('id', f.id, 'title', f.title, 'description', f.description,
          'status', f.status, 'survivor_id', f.survivor_id, 'updated_at', f.updated_at)
          order by case f.status when 'submitted' then 0 when 'draft' then 1 else 2 end,
          f.updated_at desc, f.id)
        from features f), '[]'::jsonb) end
    )
  );
end;
$$;

create function private.snh_roadmap_submit(p_title text, p_description text)
returns uuid language plpgsql security definer set search_path = ''
as $$
declare
  v_member uuid := private.snh_roadmap_member();
  v_id uuid;
begin
  insert into private.website_roadmap_features (author_id, title, description, status)
  values (v_member, regexp_replace(p_title, '^[[:space:]]+|[[:space:]]+$', '', 'g'),
    regexp_replace(p_description, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 'submitted')
  returning id into v_id;
  return v_id;
end;
$$;

create function private.snh_roadmap_vote(p_id uuid, p_voted boolean)
returns void language plpgsql security definer set search_path = ''
as $$
declare
  v_member uuid := private.snh_roadmap_member();
  v_status text;
begin
  select status into v_status from private.website_roadmap_features where id = p_id for update;
  if private.snh_roadmap_is_votable(v_status) is not true or p_voted is null then
    raise exception 'Voting is unavailable for this idea.' using errcode = '22023';
  end if;
  if p_voted then
    insert into private.website_roadmap_votes (feature_id, member_id)
    values (p_id, v_member) on conflict (feature_id, member_id) do nothing;
  else
    delete from private.website_roadmap_votes where feature_id = p_id and member_id = v_member;
  end if;
end;
$$;

create function private.snh_roadmap_curate(
  p_id uuid, p_expected_updated_at timestamptz, p_title text, p_description text,
  p_status text, p_survivor_id uuid, p_confirm_release boolean
)
returns uuid language plpgsql security definer set search_path = ''
as $$
declare
  v_before private.website_roadmap_features;
  v_after private.website_roadmap_features;
  v_destination private.website_roadmap_features;
  v_redirected integer := 0;
  v_title text := regexp_replace(p_title, '^[[:space:]]+|[[:space:]]+$', '', 'g');
  v_description text := regexp_replace(p_description, '^[[:space:]]+|[[:space:]]+$', '', 'g');
begin
  perform private.snh_roadmap_member();
  if not public.snh_member_has_effective_role('club_admin') then
    raise exception 'Website Administrator required.' using errcode = '42501';
  end if;

  if p_id is null then
    if p_status is distinct from 'draft' or p_survivor_id is not null then
      raise exception 'New backlog ideas start as drafts.' using errcode = '22023';
    end if;
    insert into private.website_roadmap_features (title, description, status)
    values (v_title, v_description, 'draft') returning * into v_after;
  else
    -- Serialize curation. Row locks also coordinate status changes with votes.
    lock table private.website_roadmap_features in share row exclusive mode;
    select * into v_before from private.website_roadmap_features where id = p_id for update;
    if not found then
      raise exception 'Roadmap idea not found.' using errcode = 'P0002';
    end if;
    if v_before.updated_at is distinct from p_expected_updated_at then
      raise exception 'This idea changed. Reopen it before saving.' using errcode = 'P0001';
    end if;
    if v_before.survivor_id is not null then
      raise exception 'Linked ideas are closed.' using errcode = '22023';
    end if;
    if p_status in ('draft', 'submitted') and p_status <> v_before.status then
      raise exception 'Draft and Submitted are initial statuses.' using errcode = '22023';
    end if;
    if p_status = 'released' and v_before.status <> 'released'
      and (not private.snh_roadmap_is_votable(v_before.status) or p_confirm_release is not true) then
      raise exception 'Approve the idea and confirm that it is available to members before releasing.'
        using errcode = '22023';
    end if;

    if p_status in ('duplicate', 'merged') then
      select * into v_destination from private.website_roadmap_features where id = p_survivor_id for update;
      if not found or p_survivor_id = p_id or v_destination.survivor_id is not null then
        raise exception 'Choose a different surviving idea.' using errcode = '22023';
      end if;
      if p_status = 'duplicate'
        and exists (select 1 from private.website_roadmap_votes where feature_id = p_id) then
        raise exception 'Merge this idea to preserve its votes.' using errcode = '22023';
      end if;
      if p_status = 'merged'
        and exists (select 1 from private.website_roadmap_votes where feature_id = p_id)
        and not (private.snh_roadmap_is_votable(v_destination.status) or v_destination.status = 'released') then
        raise exception 'Choose a published destination when merging votes.' using errcode = '22023';
      end if;
      if p_status = 'merged' then
        insert into private.website_roadmap_votes (feature_id, member_id)
        select p_survivor_id, member_id from private.website_roadmap_votes where feature_id = p_id
        on conflict (feature_id, member_id) do nothing;
        delete from private.website_roadmap_votes where feature_id = p_id;
      end if;
      update private.website_roadmap_features set survivor_id = p_survivor_id, updated_at = clock_timestamp()
      where survivor_id = p_id;
      get diagnostics v_redirected = row_count;
    end if;

    update private.website_roadmap_features
    set title = v_title, description = v_description, status = p_status, survivor_id = p_survivor_id,
      released_at = case when p_status = 'released' then coalesce(v_before.released_at, clock_timestamp()) end,
      updated_at = greatest(clock_timestamp(), v_before.updated_at + interval '1 microsecond')
    where id = p_id returning * into v_after;
  end if;

  insert into public.audit_log (created_at, module, action, actor_user_id, entity_type, entity_id,
    old_data, new_data, metadata)
  values (v_after.updated_at, 'operations',
    case when p_id is null then 'create' when v_before.status = v_after.status then 'edit' else v_after.status end,
    auth.uid(), 'website_roadmap_feature', v_after.id::text,
    case when p_id is not null then jsonb_build_object('status', v_before.status) else '{}'::jsonb end,
    jsonb_build_object('status', v_after.status, 'survivor_id', v_after.survivor_id),
    jsonb_build_object('redirected_links', v_redirected));
  return v_after.id;
end;
$$;

create function public.snh_roadmap_list()
returns jsonb language sql stable set search_path = ''
begin atomic
  select private.snh_roadmap_list();
end;

create function public.snh_roadmap_submit(p_title text, p_description text)
returns uuid language sql set search_path = ''
begin atomic
  select private.snh_roadmap_submit(p_title, p_description);
end;

create function public.snh_roadmap_vote(p_id uuid, p_voted boolean)
returns void language sql set search_path = ''
begin atomic
  select private.snh_roadmap_vote(p_id, p_voted);
end;

create function public.snh_roadmap_curate(
  p_id uuid, p_expected_updated_at timestamptz, p_title text, p_description text,
  p_status text, p_survivor_id uuid, p_confirm_release boolean
)
returns uuid language sql set search_path = ''
begin atomic
  select private.snh_roadmap_curate(p_id, p_expected_updated_at, p_title, p_description,
    p_status, p_survivor_id, p_confirm_release);
end;

revoke all on function private.snh_roadmap_member(), private.snh_roadmap_is_votable(text),
  private.snh_roadmap_list(), public.snh_roadmap_list(),
  private.snh_roadmap_submit(text, text), public.snh_roadmap_submit(text, text),
  private.snh_roadmap_vote(uuid, boolean), public.snh_roadmap_vote(uuid, boolean),
  private.snh_roadmap_curate(uuid, timestamptz, text, text, text, uuid, boolean),
  public.snh_roadmap_curate(uuid, timestamptz, text, text, text, uuid, boolean)
  from public, anon, authenticated, service_role;

grant execute on function private.snh_roadmap_list(), public.snh_roadmap_list(),
  private.snh_roadmap_submit(text, text), public.snh_roadmap_submit(text, text),
  private.snh_roadmap_vote(uuid, boolean), public.snh_roadmap_vote(uuid, boolean),
  private.snh_roadmap_curate(uuid, timestamptz, text, text, text, uuid, boolean),
  public.snh_roadmap_curate(uuid, timestamptz, text, text, text, uuid, boolean)
  to authenticated;

insert into private.website_roadmap_features (title, description, status) values
  ('Weekly website email digest', 'Let members opt in to a weekly email summarizing useful website updates.', 'draft'),
  ('Dues reconciliation digest', 'Give membership volunteers one summary of dues records that need review.', 'draft'),
  ('Automate Games and Events snapshot refreshes', 'Extend the existing public snapshots with scheduled refreshes and a reviewable update when the data changes.', 'draft'),
  ('Batch website role editing', 'Let authorized volunteers save several role changes together and send one consolidated notice to each affected member.', 'draft');

commit;
