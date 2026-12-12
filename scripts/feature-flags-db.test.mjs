import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const admin = '00000000-0000-0000-0000-000000000001';
const membershipAdmin = '00000000-0000-0000-0000-000000000002';
const registration = `
  insert into private.feature_flags
    (key, name, description, category, default_enabled, enabled, owner, review_on, browser_visible, retired_at)
  select key, key, 'Test fixture', category, initial_value, initial_value, 'Website', date '2000-01-01',
    browser_visible, retired_at
  from (values
    ('release_fixture', 'release', false, true, null::timestamptz),
    ('server_fixture', 'operational', true, false, null),
    ('retired_fixture', 'operational', true, true, now())
  ) as definitions(key, category, initial_value, browser_visible, retired_at)
  on conflict (key) do nothing;
`;

test('feature flag SQL evaluation, access, registration and atomic audit', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const migration = name => readFile(new URL(`../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');
  const value = async (expression, params) => (await db.query(`select ${expression} as result`, params)).rows[0].result;
  const session = (role, actor = '') => db.exec(`reset role; set role ${role}; set request.jwt.claim.sub = '${actor}';`);

  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    insert into auth.users values ('${admin}'), ('${membershipAdmin}');
    create table public.members (id uuid primary key, user_id uuid, email text,
      first_name text, last_name text, display_name text);
    create table public.member_roles (member_id uuid, role_slug text);
    insert into public.members (id, user_id) select id, id from auth.users;
    insert into public.member_roles values ('${admin}', 'club_admin'), ('${membershipAdmin}', 'membership_admin');

    -- Simulate both PostgreSQL's PUBLIC privileges and legacy Supabase API defaults.
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  `);
  const catalog = await migration('20260501103000_games_catalog');
  await db.exec(catalog.slice(0, catalog.indexOf('-- games, game_location_stints')));
  await db.exec(await migration('20260928235800_notification_enqueue_authorization'));
  await db.exec('alter default privileges in schema private grant all on tables to anon, authenticated, service_role');
  await db.exec(await migration('20261205230000_feature_flag_foundation'));
  await assert.rejects(value('public.snh_list_feature_flags()'), { code: '42501' });
  for (const role of ['anon', 'authenticated', 'service_role']) {
    assert.equal(await value("has_table_privilege($1, 'private.feature_flags', 'SELECT,INSERT,UPDATE,DELETE')", [role]), false);
  }
  assert.equal(await value('(select count(*)::integer from private.feature_flags)'), 0);
  await db.exec(registration);

  await session('anon');
  assert.equal(await value("snh_browser_feature_flag('release_fixture')"), false);
  for (const key of ['server_fixture', 'missing_fixture', 'retired_fixture']) {
    assert.equal(await value('snh_browser_feature_flag($1)', [key]), null);
  }
  await assert.rejects(value("snh_server_feature_flag('server_fixture')"), { code: '42501' });
  await assert.rejects(value('snh_list_feature_flags()'), { code: '42501' });

  await assert.rejects(value("snh_set_feature_flag('release_fixture', true, now(), 'Anonymous')"), { code: '42501' });

  for (const actor of ['', membershipAdmin]) {
    await session('authenticated', actor);
    await assert.rejects(value('snh_list_feature_flags()'), { code: '42501' });
    await assert.rejects(value("snh_set_feature_flag('release_fixture', true, now(), 'Invalid actor')"), { code: '42501' });
    await assert.rejects(value("snh_server_feature_flag('server_fixture')"), { code: '42501' });
  }

  await session('service_role');
  assert.equal(await value("snh_server_feature_flag('server_fixture')"), true);
  assert.equal(await value("snh_server_feature_flag('release_fixture')"), false);
  assert.equal(await value("snh_server_feature_flag('retired_fixture')"), null);
  await assert.rejects(value("snh_set_feature_flag('release_fixture', true, now(), 'Unauthorized worker')"), { code: '42501' });

  await session('authenticated', admin);
  await assert.rejects(db.query('select * from private.feature_flags'), { code: '42501' });
  const flags = await value('snh_list_feature_flags()');
  assert.equal(flags.length, 3);
  const previous = flags.find(flag => flag.key === 'release_fixture');
  assert.equal(previous.owner, 'Website');
  assert.equal(previous.review_on, '2000-01-01');

  const setFlag = (enabled, timestamp, reason, key = previous.key) =>
    value('snh_set_feature_flag($1, $2, $3, $4)', [key, enabled, timestamp, reason]);
  await assert.rejects(setFlag(true, previous.updated_at, '\t\n'), { code: '22023' });
  await assert.rejects(setFlag(true, previous.updated_at, 'Unknown', 'unknown_fixture'), { code: 'P0002' });
  await assert.rejects(setFlag(true, previous.updated_at, 'Retired', 'retired_fixture'), { code: 'P0002' });

  const enabled = await setFlag(true, previous.updated_at, '  Approved for release  ');
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.updated_by, admin);
  assert.notEqual(enabled.updated_at, previous.updated_at);
  assert.equal(await value("snh_browser_feature_flag('release_fixture')"), true);
  await assert.rejects(setFlag(false, previous.updated_at, 'Stale edit'), { code: 'P0001' });
  assert.deepEqual(await setFlag(true, enabled.updated_at, 'Already enabled'), enabled);

  await db.exec('reset role');
  await db.exec(registration);
  assert.equal(await value("private.snh_feature_flag_value('release_fixture')"), true);
  assert.equal(await value("private.snh_feature_flag_value('absent_fixture')"), null);

  const { rows: audits } = await db.query(`
    select module, entity_type, entity_id, actor_user_id, created_at::text, old_data, new_data, metadata
    from audit_log
  `);
  assert.equal(audits.length, 1);
  const [audit] = audits;
  assert.equal(audit.actor_user_id, admin);
  assert.equal(audit.entity_id, previous.key);
  assert.equal(audit.entity_type, 'feature_flag');
  assert.equal(audit.module, 'operations');
  assert.deepEqual(audit.old_data, { enabled: false });
  assert.deepEqual(audit.new_data, { enabled: true });
  assert.deepEqual(audit.metadata, { reason: 'Approved for release' });
  assert.equal(await value('$1::timestamptz = $2::timestamptz', [audit.created_at, enabled.updated_at]), true);

  await db.exec("alter table audit_log add constraint reject_change check (new_data <> '{\"enabled\": false}')");
  await session('authenticated', admin);
  await assert.rejects(setFlag(false, enabled.updated_at, 'Exercise rollback'), /reject_change/);
  assert.equal(await value("snh_browser_feature_flag('release_fixture')"), true);
  assert.deepEqual((await value('snh_list_feature_flags()')).find(flag => flag.key === previous.key), enabled);
  await t.test('review and flag Audit extend the administrator surface without changing runtime', async () => {
    await db.exec('reset role');
    await db.exec(await migration('20261205230100_feature_flag_administration'));
    await db.exec(await migration('20261212183045_feature_flag_audit_search'));
    await db.query("update public.members set display_name = 'Fixture Administrator' where user_id = $1", [admin]);
    const nextDate = await value("((now() at time zone 'America/New_York')::date + 90)::text");
    const reviewFlag = (date, timestamp, reason, key = previous.key) =>
      value('snh_review_feature_flag($1, $2, $3, $4)', [key, date, timestamp, reason]);

    for (const [role, actor] of [['anon', ''], ['authenticated', membershipAdmin], ['service_role', '']]) {
      await session(role, actor);
      await assert.rejects(value('snh_list_feature_flags()'), { code: '42501' });
      await assert.rejects(reviewFlag(nextDate, enabled.updated_at, 'Unauthorized review'), { code: '42501' });
      await assert.rejects(value("snh_feature_flag_audit_history('release_fixture')"), { code: '42501' });
      await assert.rejects(value("snh_feature_flag_audit_search('fixture')"), { code: '42501' });
    }
    await session('authenticated', admin);
    await assert.rejects(reviewFlag('2000-01-01', enabled.updated_at, 'Invalid date'), { code: '22023' });
    await assert.rejects(reviewFlag(nextDate, enabled.updated_at, '   '), { code: '22023' });
    await assert.rejects(reviewFlag(nextDate, enabled.updated_at, 'Retired', 'retired_fixture'), { code: 'P0002' });
    const reviewed = await reviewFlag(nextDate, enabled.updated_at, '  Complete the pilot first  ');
    assert.equal(reviewed.review_on, nextDate);
    assert.equal(reviewed.enabled, true);
    assert.equal(reviewed.default_enabled, false);
    assert.equal(reviewed.updated_by, admin);
    assert.notEqual(reviewed.updated_at, enabled.updated_at);
    await assert.rejects(setFlag(false, enabled.updated_at, 'Stale after review'), { code: 'P0001' });
    await assert.rejects(reviewFlag(nextDate, enabled.updated_at, 'Stale review'), { code: 'P0001' });
    assert.equal((await value('snh_list_feature_flags()'))[0].updated_by_label, 'Fixture Administrator');

    const history = await value("snh_feature_flag_audit_history('release_fixture')");
    assert.deepEqual(history.map(entry => entry.action), ['review', 'update']);
    assert.deepEqual(await value("snh_feature_flag_audit_history('fixture')"), []);
    assert.deepEqual(await value("snh_feature_flag_audit_search('LEASE_FIX')"), history);
    assert.deepEqual(await value("snh_feature_flag_audit_search('%')"), []);
    assert.deepEqual(await value('snh_feature_flag_audit_search($1, $2, $3)',
      ['fixture', history[0].created_at, history[0].id]), [history[1]]);
    assert.equal(history[0].actor_label, 'Fixture Administrator');
    assert.equal(history[0].metadata.reason, 'Complete the pilot first');
    assert.deepEqual(history[0].old_data, { review_on: '2000-01-01' });
    assert.deepEqual(history[0].new_data, { review_on: nextDate });
    assert.deepEqual(await value("snh_feature_flag_audit_history('server_fixture')"), []);
    assert.deepEqual(await value('snh_feature_flag_audit_history($1, $2, $3)',
      ['release_fixture', history[0].created_at, history[0].id]), [history[1]]);

    await db.exec("reset role; alter table audit_log add constraint reject_review check (metadata->>'reason' <> 'Fail review')");
    await session('authenticated', admin);
    await assert.rejects(reviewFlag(nextDate, reviewed.updated_at, 'Fail review'), /reject_review/);
    const current = (await value('snh_list_feature_flags()'))[0];
    assert.equal(current.updated_at, reviewed.updated_at);
    assert.deepEqual(await value("snh_feature_flag_audit_history('release_fixture')"), history);
  });

});
