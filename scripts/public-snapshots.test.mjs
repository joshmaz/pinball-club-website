import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import data from '../assets/js/public-data.js';
import { fetchSnapshot, refreshSnapshots, checkSnapshots, publicCredentials } from './snapshots.mjs';
import { countDrift, mergeChangedRecords, publishQueuedChanges } from '../supabase/functions/_shared/public-snapshot-changes.mjs';

const id = '6c76d069-3d02-443f-8c33-3f0da3946609';
const eventRow = { id, title: 'League', starts_at: '2026-09-21T00:30:00Z', external_url: 'https://example.com/league' };
const env = { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_ANON_KEY: 'sb_publishable_test' };
const response = (payload) => ({ ok: true, json: async () => payload });

test('source preference drives published and database reads with symmetric fallback', async () => {
  const record = data.eventFromRow(eventRow);
  const snapshot = data.createSnapshot('events', [record]);
  const unavailable = () => { throw new Error('database unavailable'); };
  for (const scenario of [
    { mode: 'database-first', live: async () => [], source: 'supabase', paths: ['/snapshots/read-source.json'] },
    { mode: 'database-first', live: unavailable, source: 'published', paths: ['/snapshots/read-source.json', '/snapshots/events.json'] },
    { mode: 'json-first', live: () => assert.fail('expected published only'), source: 'published', paths: ['/snapshots/read-source.json', '/snapshots/events.json'] },
    { mode: 'json-first', live: async () => [record], broken: true, source: 'supabase', paths: ['/snapshots/read-source.json', '/snapshots/events.json'] },
    { mode: 'invalid', live: async () => [], source: 'supabase', paths: ['/snapshots/read-source.json'] },
  ]) {
    const paths = [];
    const result = await data.load('events', {
      live: scenario.live,
      fetchImpl: async (path) => {
        paths.push(path);
        if (path.endsWith('/read-source.json')) return response({ schemaVersion: 1, mode: scenario.mode, revision: id });
        return response(path.startsWith('/snapshots/') && scenario.broken ? { events: [] } : snapshot);
      },
    });
    assert.equal(result.source, scenario.source);
    assert.deepEqual(paths, scenario.paths);
  }
});

test('incremental exports query only affected event IDs and game slugs using public data filters', async () => {
  const game = { id, slug: 'league-game', title: 'League Game' };
  const queries = [];
  const fetchImpl = async (url) => {
    const request = new URL(url);
    queries.push(request);
    const rows = {
      '/rest/v1/events': [eventRow],
      '/rest/v1/games': [{ id, slug: game.slug }],
      '/rest/v1/games_catalog_v1': [{ game }],
    }[request.pathname];
    return new Response(JSON.stringify(rows), { headers: { 'Content-Range': '0-0/1' } });
  };
  assert.equal((await fetchSnapshot('events', { env, fetchImpl, recordIds: [id] })).events[0].id, id);
  assert.deepEqual((await fetchSnapshot('games', { env, fetchImpl, recordIds: [id] })).games, [game]);
  assert.equal(queries[0].searchParams.get('id'), `in.(${id})`);
  assert.equal(queries[0].searchParams.get('or'), '(published.eq.true,published.is.null)');
  assert.equal(queries[1].searchParams.get('id'), `in.(${id})`);
  assert.equal(queries[1].searchParams.get('deleted_at'), 'is.null');
  assert.equal(queries[2].searchParams.get('slug'), 'in.("league-game")');
});

test('queued edits replace or remove only affected IDs and daily drift ignores array order', () => {
  const original = [{ id: 'a', title: 'Before' }, { id: 'b', title: 'Remove' }, { id: 'c', title: 'Keep' }];
  const changed = [{ id: 'a', title: 'After' }, { id: 'd', title: 'Add' }];
  const published = mergeChangedRecords('events', original, ['a', 'b', 'd'], changed);
  assert.deepEqual(published.map(record => record.id), ['a', 'c', 'd']);
  assert.deepEqual(countDrift(original, published), { added: 1, changed: 1, removed: 1 });
  assert.deepEqual(countDrift(published, [...published].reverse()), { added: 0, changed: 0, removed: 0 });
  assert.throws(() => mergeChangedRecords('events', original, ['a'], changed), /unqueued record/);
});

test('Edge publisher skips idle work and acknowledges a changed revision only after writing', async () => {
  assert.deepEqual(await publishQueuedChanges('events', { readQueue: async () => [] }), { outcome: 'idle' });
  const calls = [];
  const worker = {
    readQueue: async () => [{ record_id: id, revision: 'revision-1' }],
    readPublished: async () => ({ data: [data.eventFromRow(eventRow)] }),
    exportRecords: async (_dataset, ids) => {
      assert.deepEqual(ids, [id]);
      return [];
    },
    writePublished: async (_dataset, _published, rows) => {
      assert.deepEqual(rows, []);
      calls.push('write');
      return { VersionId: 'new-version' };
    },
    acknowledge: async (_dataset, revisions) => {
      assert.deepEqual(revisions, ['revision-1']);
      calls.push('ack');
    },
  };
  assert.deepEqual(await publishQueuedChanges('events', worker),
    { outcome: 'published', queued: 1, exported: 0, version: 'new-version' });
  assert.deepEqual(calls, ['write', 'ack']);
  calls.length = 0;
  const unchanged = await publishQueuedChanges('events', {
    ...worker,
    exportRecords: async () => [data.eventFromRow(eventRow)],
    writePublished: async () => assert.fail('unchanged data must not create a publication receipt'),
  });
  assert.equal(unchanged.outcome, 'unchanged');
  assert.deepEqual(calls, ['ack']);
  await assert.rejects(publishQueuedChanges('events', {
    ...worker,
    writePublished: async () => { throw new Error('S3 rejected write'); },
    acknowledge: async () => assert.fail('failed upload must remain queued'),
  }), /S3 rejected write/);
});

test('event snapshot preserves edit UUIDs and maps the current schema only', () => {
  const event = data.eventFromRow({ ...eventRow, unpublished_private_field: 'never export' });
  assert.equal(event.id, id);
  assert.equal(event.date, '2026-09-21');
  assert.equal(event.url, eventRow.external_url);
  assert.equal(event.unpublished_private_field, undefined);
  assert.equal(data.eventFromRow({ ...eventRow, starts_at: null }).date, 'TBD');
  assert.throws(() => data.eventFromRow({ ...eventRow, starts_at: 'invalid' }));
});

test('successful empty database response never resurrects old events', async () => {
  const result = await data.load('events', {
    live: async () => [], fetchImpl: async path => { assert.equal(path, '/snapshots/read-source.json'); return response({}); },
  });
  assert.deepEqual(result.data, []);
  assert.equal(result.source, 'supabase');
});

test('network and malformed database failures use a validated, dated snapshot', async () => {
  const payload = data.createSnapshot('events', [data.eventFromRow(eventRow)]);
  for (const live of [async () => { throw new Error('offline'); }, async () => null]) {
    const result = await data.load('events', { live, fetchImpl: async () => response(payload) });
    assert.equal(result.source, 'published');
    assert.equal(result.data[0].id, id);
    assert.match(data.sourceLabel(result), /saved \d{4}-\d{2}-\d{2}/);
  }
});

test('both lists stop after two failures and recover through either source on retry', async () => {
  for (const dataset of ['games', 'events']) {
    for (const mode of ['json-first', 'database-first']) {
      const calls = [];
      let healthy = '';
      const load = () => data.load(dataset, {
        live: async () => {
          calls.push('database');
          if (healthy !== 'database') throw new Error('timeout');
          return [];
        },
        fetchImpl: async (url, {signal}) => {
          assert.ok(signal);
          if (url === '/snapshots/read-source.json') return response({schemaVersion:1, mode, revision:id});
          calls.push(url);
          if (healthy === 'published') return response(data.createSnapshot(dataset, []));
          return healthy === 'database' ? response({}) : {ok:false, status:404};
        },
      });
      const paths = ['/snapshots/' + dataset + '.json', 'database'];
      if (mode === 'database-first') paths.reverse();
      for (let i = 0; i < 2; i++) {
        await assert.rejects(load());
        assert.deepEqual(calls.splice(0), paths);
      }
      healthy = 'database';
      assert.equal((await load()).source, 'supabase');
      healthy = 'published';
      assert.equal((await load()).source, 'published');
    }
  }
});

test('legacy arrays remain readable while versioned snapshots enforce IDs, metadata and dates', () => {
  assert.equal(data.validateSnapshot('events', [{ name: 'Legacy', date: '2026-04-18' }]).data.length, 1);
  const snapshot = data.createSnapshot('events', [data.eventFromRow(eventRow)]);
  for (const broken of [
    { ...snapshot, _meta: { ...snapshot._meta, schemaVersion: 2 } },
    { ...snapshot, _meta: { ...snapshot._meta, recordCount: 9 } },
    { ...snapshot, events: [{ ...snapshot.events[0], id: '' }] },
    { ...snapshot, events: [{ ...snapshot.events[0], date: '2026-02-30' }] },
  ]) assert.throws(() => data.validateSnapshot('events', broken));
  assert.throws(() => data.createSnapshot('events', [snapshot.events[0], snapshot.events[0]]), /Duplicate/);
});

test('both browser and exporter pagination respect server caps smaller than requested pages', async () => {
  const offsets = [];
  const rows = await data.readPages(() => ({
    range: async (start) => {
      offsets.push(start);
      return { data: [start], count: 3 };
    },
  }));
  assert.deepEqual(rows, [0, 1, 2]);
  assert.deepEqual(offsets, [0, 1, 2]);
  let calls = 0;
  const snapshot = await fetchSnapshot('events', {
    env, fetchImpl: async (url, options) => {
      const query = new URL(url).searchParams;
      assert.equal(query.get('or'), '(published.eq.true,published.is.null)');
      assert.equal(query.get('select'), 'id,title,description,location,starts_at,external_url,source,all_day,time_known,external_links,ends_at,lifecycle_status,previous_schedule,reschedule_note');
      assert.equal(query.get('offset'), String(calls));
      assert.equal(options.headers.apikey, env.SUPABASE_ANON_KEY);
      assert.equal(options.headers.Authorization, undefined);
      const row = { ...eventRow, id: `6c76d069-3d02-443f-8c33-3f0da394660${calls++}` };
      return { ...response([row]), headers: new Headers({ 'content-range': `${calls - 1}-${calls - 1}/2` }) };
    },
  });
  assert.equal(snapshot.events.length, 2);
  assert.equal(calls, 2);
});

test('exports reject elevated keys and do not use a service key when a public key exists', () => {
  assert.deepEqual(publicCredentials({ ...env, SUPABASE_SERVICE_ROLE_KEY: 'private' }), { url: env.SUPABASE_URL, key: env.SUPABASE_ANON_KEY });
  assert.throws(() => publicCredentials({ SUPABASE_URL: env.SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: 'private' }));
  assert.throws(() => publicCredentials({ ...env, SUPABASE_ANON_KEY: 'sb_secret_private' }));
  const elevatedJwt = 'x.' + Buffer.from(JSON.stringify({ role: 'service_role' })).toString('base64url') + '.x';
  assert.throws(() => publicCredentials({ ...env, SUPABASE_ANON_KEY: elevatedJwt }));
});

test('failed refresh leaves both previous snapshots intact; check enforces optional age threshold', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'pinball-snapshots-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const generatedAt = new Date(Date.now() - 10 * 86400000).toISOString();
  const games = data.createSnapshot('games', [{ id, title: 'Game' }], generatedAt);
  const events = data.createSnapshot('events', [data.eventFromRow(eventRow)], generatedAt);
  await writeFile(path.join(dataDir, 'games.json'), JSON.stringify(games));
  await writeFile(path.join(dataDir, 'events.json'), JSON.stringify(events));
  await assert.rejects(refreshSnapshots(['games', 'events'], {
    env, dataDir, fetchImpl: async (url) => url.includes('/events?')
      ? { ok: false, status: 500 }
      : { ...response([{ game: { id, title: 'Changed' } }]), headers: new Headers({ 'content-range': '0-0/1' }) },
  }), /export failed/);
  assert.deepEqual(JSON.parse(await readFile(path.join(dataDir, 'games.json'))), games);
  assert.deepEqual(JSON.parse(await readFile(path.join(dataDir, 'events.json'))), events);
  await checkSnapshots({ dataDir });
  await assert.rejects(checkSnapshots({ dataDir, maxAgeDays: 7 }), /exceeds 7 days/);
});

test('public pages load the shared reader before consumers', async () => {
  for (const [page, script] of [['games.html', 'games.js'], ['events.html', 'events.js'], ['index.html', 'home-gallery.js']]) {
    const html = await readFile(new URL(`../${page}`, import.meta.url), 'utf8');
    assert.ok(html.indexOf('src="assets/js/public-data.js"') >= 0);
    assert.ok(html.indexOf('src="assets/js/public-data.js"') < html.indexOf(`src="assets/js/${script}"`));
  }
});
