import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

test('roadmap enforces access, keeps suggestions private, and merges votes and links', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const migration = name => readFile(new URL(`../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');
  const [admin, alice, bob, nonmember] = [1, 2, 3, 4].map(n => `00000000-0000-0000-0000-00000000000${n}`);
  const connectAs = (actor, role = 'authenticated') => db.exec(
    `reset role; set role ${role}; set request.jwt.claim.sub = '${actor}';`
  );
  const call = async (name, ...args) => {
    const params = args.map((_, i) => '$' + (i + 1)).join(', ');
    return (await db.query(`select public.snh_roadmap_${name}(${params}) as result`, args)).rows[0].result;
  };
  const list = () => call('list');
  const submit = title => call('submit', title, 'Test description');
  const curate = (row, status, destination = null, confirm = false) => call('curate',
    row?.id ?? null, row?.updated_at ?? null, row?.title ?? 'New backlog draft',
    row?.description ?? 'Test description', status, destination, confirm
  );
  const review = async id => (await list()).review.find(row => row.id === id);
  const enable = enabled => db.exec(`
    reset role;
    update private.feature_flags set enabled = ${enabled} where key = 'website_roadmap';
  `);

  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    insert into auth.users values ('${admin}'), ('${alice}'), ('${bob}'), ('${nonmember}');
    create table public.members (id uuid primary key, user_id uuid references auth.users(id));
    insert into public.members select id, id from auth.users where id <> '${nonmember}';
    create table public.member_roles (member_id uuid, role_slug text);
    insert into public.member_roles values ('${admin}', 'club_admin'), ('${bob}', 'membership_admin');
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  `);
  const catalog = await migration('20260501103000_games_catalog');
  await db.exec(catalog.slice(0, catalog.indexOf('-- games, game_location_stints')));
  const accounts = await migration('20261014180000_account_deletion');
  const accountHelper = accounts.indexOf('create function public.snh_account_exists()');
  await db.exec(accounts.slice(accountHelper, accounts.indexOf('$$;', accountHelper) + 3));
  await db.exec(await migration('20260928235800_notification_enqueue_authorization'));
  await db.exec('alter default privileges in schema private grant all on tables to anon, authenticated, service_role');
  await db.exec(await migration('20261205230000_feature_flag_foundation'));
  await db.exec(await migration('20261209013233_website_roadmap'));

  const forbidden = { code: '42501' };
  await connectAs(admin);
  await assert.rejects(list(), forbidden);
  await assert.rejects(submit('Flag off'), forbidden);
  await assert.rejects(curate(null, 'draft'), forbidden);
  await assert.rejects(call('vote', admin, true), forbidden);

  await enable(true);
  for (const [actor, role] of [['', 'anon'], [nonmember, 'authenticated'], ['', 'service_role']]) {
    await connectAs(actor, role);
    await assert.rejects(list(), forbidden);
    await assert.rejects(submit('No membership'), forbidden);
  }

  await connectAs(admin);
  const seeds = await list();
  assert.equal(seeds.review.length, 4);
  assert.ok(seeds.review.every(idea => idea.status === 'draft'));
  assert.deepEqual(seeds.ideas, []);
  const draft = await curate(null, 'draft');
  await assert.rejects(curate(await review(draft), 'released', null, true), { code: '22023' });

  await connectAs(alice);
  const original = await submit('Original');
  const duplicate = await submit('Duplicate');
  const survivor = await submit('Survivor');
  assert.deepEqual((await list()).ideas, []);
  assert.equal((await list()).review, null);
  assert.equal((await list()).suggestions.length, 3);
  await assert.rejects(call('vote', original, true), { code: '22023' });
  await assert.rejects(db.query('select * from private.website_roadmap_votes'), forbidden);
  await assert.rejects(db.query('select * from private.website_roadmap_features'), forbidden);

  await connectAs(bob);
  assert.deepEqual(await list(), { ideas: [], suggestions: [], review: null });
  await assert.rejects(curate(null, 'draft'), forbidden);

  await connectAs(admin);
  await assert.rejects(curate(await review(duplicate), 'duplicate', duplicate), { code: '22023' });
  await curate(await review(duplicate), 'duplicate', original);
  await assert.rejects(curate(await review(survivor), 'duplicate', duplicate), { code: '22023' });
  await connectAs(alice);
  const ownDuplicate = async () => (await list()).suggestions.find(idea => idea.id === duplicate);
  assert.equal((await ownDuplicate()).survivor_id, original);

  await connectAs(bob);
  const hiddenDestination = await submit('Private target');
  await connectAs(alice);
  const hiddenLink = await submit('Private duplicate');
  await connectAs(admin);
  await curate(await review(hiddenLink), 'duplicate', hiddenDestination);
  await curate(await review(original), 'approved');
  await curate(await review(survivor), 'approved');
  await connectAs(alice);
  const hiddenSuggestion = async () => (await list()).suggestions.find(idea => idea.id === hiddenLink);
  assert.equal((await hiddenSuggestion()).survivor_id, null);
  assert.equal((await hiddenSuggestion()).survivor_title, null);
  assert.ok(!(await list()).ideas.some(idea => idea.id === hiddenDestination));
  await call('vote', original, true);
  await call('vote', original, true);
  await call('vote', survivor, true);
  const idea = async id => (await list()).ideas.find(row => row.id === id);
  assert.equal((await idea(original)).votes, 1);
  assert.equal((await idea(original)).voted, true);
  assert.ok(!Object.hasOwn(await idea(original), 'author_id'));
  assert.ok(!Object.hasOwn(await idea(original), 'member_id'));
  await call('vote', original, false);
  assert.equal((await idea(original)).votes, 0);
  await call('vote', original, true);
  await connectAs(bob);
  assert.equal((await idea(original)).voted, false);
  await call('vote', original, true);

  await connectAs(admin);
  const beforeMerge = await review(original);
  await assert.rejects(curate(beforeMerge, 'duplicate', survivor), { code: '22023' });
  await db.exec("reset role; alter table public.audit_log add constraint reject_merge check (action <> 'merged')");
  await connectAs(admin);
  await assert.rejects(curate(beforeMerge, 'merged', survivor), { code: '23514' });
  assert.equal((await idea(original)).votes, 2);
  assert.equal((await idea(survivor)).votes, 1);
  await db.exec('reset role; alter table public.audit_log drop constraint reject_merge');
  await connectAs(admin);
  await curate(beforeMerge, 'merged', survivor);
  await assert.rejects(curate(beforeMerge, 'archived'), { code: 'P0001' });
  await curate(await review(hiddenDestination), 'approved');

  await connectAs(alice);
  assert.equal((await hiddenSuggestion()).survivor_id, hiddenDestination);
  assert.equal((await ownDuplicate()).survivor_id, survivor);
  assert.equal((await idea(survivor)).votes, 2);
  assert.equal(await idea(original), undefined);
  await assert.rejects(call('vote', original, true), { code: '22023' });
  await call('vote', survivor, false);
  assert.equal((await idea(survivor)).votes, 1);

  await connectAs(admin);
  await assert.rejects(curate(await review(survivor), 'released'), { code: '22023' });
  await curate(await review(survivor), 'released', null, true);
  await enable(false);
  await connectAs(alice);
  await assert.rejects(list(), forbidden);
  await enable(true);
  await connectAs(alice);
  const released = await idea(survivor);
  assert.equal(released.status, 'released');
  assert.ok(released.released_at);
  assert.equal(released.votes, 1);
  assert.equal(released.votable, false);
  await assert.rejects(call('vote', survivor, true), { code: '22023' });
});
