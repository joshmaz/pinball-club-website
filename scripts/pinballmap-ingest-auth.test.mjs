import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import { createHash, timingSafeEqual } from 'node:crypto';

// Match the existing Edge harnesses: transpile locally, then inject runtime imports.
const authSource = await readFile(new URL('../supabase/functions/pinballmap-ingest/auth.ts', import.meta.url), 'utf8');
const authCode = ts.transpileModule(authSource.replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, ''), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
}).outputText;
const { authorizeIngest, ingestMethodResponse, SCHEDULER_HEADER } = new Function(
  'createHash', 'timingSafeEqual',
  authCode + '\nreturn { authorizeIngest, ingestMethodResponse, SCHEDULER_HEADER };',
)(createHash, timingSafeEqual);

// Fixed test fixture, not a deployment credential.
const secret = 'test-only-scheduler-credential';
const request = (headers = {}, method = 'POST') => new Request('https://example.test/ingest', {
  method, headers,
  ...(method === 'POST' ? { body: JSON.stringify({ manual_actor_user_id: 'forged-actor' }) } : {}),
});

async function authorize(headers, options = {}) {
  const calls = [];
  const result = await authorizeIngest(request(headers), {
    schedulerSecret: options.secret === undefined ? secret : options.secret,
    getUser: async token => {
      calls.push(['user', token]);
      if (options.authError) throw new Error('private upstream details');
      return token === 'valid-user-jwt' ? 'verified-user' : null;
    },
    hasGamesAccess: async id => {
      calls.push(['roles', id]);
      if (options.roleError) throw new Error('private database details');
      return options.allowed ?? false;
    },
  });
  return { result, calls };
}

test('scheduler header contract', () => {
  assert.equal(SCHEDULER_HEADER, 'x-pinballmap-scheduler-secret');
});

test('missing, malformed, public-key and matching-header credentials cannot bypass authentication', async () => {
  for (const headers of [
    {}, { apikey: 'public-anon-key' }, { Authorization: 'Bearer ' },
    { Authorization: 'Basic valid-user-jwt' }, { Authorization: 'Bearer invalid-token' },
    { Authorization: 'Bearer expired-user-jwt' },
    ...['public-anon-key', 'sb_publishable_public', 'arbitrary'].map(value => ({ Authorization: `Bearer ${value}`, apikey: value })),
  ]) {
    const { result } = await authorize(headers);
    assert.equal(result.ok, false);
    assert.equal(result.status, 401);
  }
});

test('manual authorization requires exactly true from the backend dependency', async () => {
  const { result, calls } = await authorize({ Authorization: 'Bearer valid-user-jwt' }, { allowed: true, secret: '' });
  assert.deepEqual(result, { ok: true, manualActorUserId: 'verified-user' });
  assert.deepEqual(calls, [['user', 'valid-user-jwt'], ['roles', 'verified-user']]);
  for (const allowed of [false, null, 'true', 1, [], {}]) {
    assert.equal((await authorize({ Authorization: 'Bearer valid-user-jwt' }, { allowed })).result.status, 403);
  }
});

test('scheduler mode wins and never consults user authentication, even with a user bearer', async () => {
  for (const bearer of [undefined, 'Bearer valid-user-jwt', 'Bearer invalid-token']) {
    const headers = { [SCHEDULER_HEADER]: secret, ...(bearer ? { Authorization: bearer } : {}) };
    assert.deepEqual(await authorize(headers), { result: { ok: true, manualActorUserId: null }, calls: [] });
  }
  for (const supplied of ['', 'wrong', 'public-anon-key', 'sb_publishable_public']) {
    const { result, calls } = await authorize({ [SCHEDULER_HEADER]: supplied, Authorization: 'Bearer valid-user-jwt' }, { allowed: true });
    assert.equal(result.status, 401);
    assert.deepEqual(calls, []);
  }
  for (const configured of ['', '   ']) {
    const { result, calls } = await authorize({ [SCHEDULER_HEADER]: secret, Authorization: 'Bearer valid-user-jwt' }, { secret: configured, allowed: true });
    assert.equal(result.status, 503);
    assert.deepEqual(calls, []);
  }
  assert.equal((await authorizeIngest(request({ [SCHEDULER_HEADER]: secret }), {
    schedulerSecret: undefined,
    getUser: async () => { throw new Error('must not call'); },
    hasGamesAccess: async () => { throw new Error('must not call'); },
  })).status, 503);
});

test('authentication and role lookup errors fail closed without leaking details', async () => {
  for (const options of [{ authError: true }, { roleError: true }]) {
    const { result } = await authorize({ Authorization: 'Bearer valid-user-jwt' }, options);
    assert.equal(result.status, 503);
    assert.doesNotMatch(result.error, /private/);
  }
});

// Execute the real entrypoint with local dependencies: no network or Deno server.
async function handlerFixture({ allowed = false, schedulerSecret = secret, roleError = false, failure = null } = {}) {
  let handler;
  const effects = [];
  const source = await readFile(new URL('../supabase/functions/pinballmap-ingest/index.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source.replace(/^import[\s\S]*?from\s+"[^"]+";\s*/gm, ''), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const db = {
    auth: { getUser: async token => ({ data: { user: token === 'valid-user-jwt' ? { id: 'verified-user' } : null }, error: null }) },
    from: table => {
      effects.push(['read', table]);
      return { select: async () => ({ data: [], error: null }) };
    },
    rpc: async (name, args) => {
      effects.push(['rpc', name, args]);
      return { data: name === 'snh_pinballmap_begin' ? (failure==='busy' ? null : 'test-run') : { ok: true },
        error: failure==='conditions' && name==='snh_pinballmap_import_conditions' || failure==='finish' && name==='snh_pinballmap_finish' ? {message:'private details'} : null };
    },
  };
  const env = { SUPABASE_URL: 'https://example.test', SUPABASE_ANON_KEY: 'test-anon-key', SUPABASE_SERVICE_ROLE_KEY: 'test-service-key', PINBALLMAP_API_TOKEN: 'test-provider-key', PINBALLMAP_INGEST_SCHEDULER_SECRET: schedulerSecret };
  vm.runInNewContext(code, {
    Deno: { serve: callback => { handler = callback; }, env: { get: name => env[name] } },
    Response, URL, AbortSignal, authorizeIngest, ingestMethodResponse,
    createClient: (_url, key, opts) => {
      if (key === 'test-anon-key') {
        assert.ok(opts.global.headers.Authorization.startsWith('Bearer '));
        return {
          auth: db.auth,
          rpc: async name => {
            assert.equal(name, 'snh_member_has_games_access');
            return { data: allowed, error: roleError ? {} : null };
          },
        };
      }
      effects.push(['service-client']);
      return db;
    },
    fetch: async () => { effects.push(['fetch']); if(failure==='fetch') throw new Error('private details'); return { ok: true, json: async () => ({ pagy:{page:1,pages:1,count:failure==='partial'?2:1}, user_submissions:[{id:1,location_id:8908}], machines: [] }) }; },
    buildPinballRpcPayload: () => ({ location_id: 8908, updates: failure==='images' ? [{opdbId:'Gtest'}] : [], creates: [] }),
    buildPinballConditionPayload: () => ({ rows: failure==='conditions' ? [{}] : [] }),
    importOpdbImages: async () => { effects.push(['opdb']); if(failure==='images') throw new Error('private details'); },
  });
  return { handler, effects };
}

test('real handler rejects unauthorized requests before all ingestion side effects', async () => {
  for (const [headers, options, status] of [
    [{}, {}, 401],
    [{ Authorization: 'Bearer public-anon-key', apikey: 'public-anon-key' }, {}, 401],
    [{ Authorization: 'Bearer valid-user-jwt' }, {}, 403],
    [{ Authorization: 'Bearer valid-user-jwt' }, { roleError: true }, 503],
    [{ [SCHEDULER_HEADER]: 'wrong', Authorization: 'Bearer valid-user-jwt' }, { allowed: true }, 401],
    [{ [SCHEDULER_HEADER]: secret }, { schedulerSecret: '' }, 503],
  ]) {
    const { handler, effects } = await handlerFixture(options);
    assert.equal((await handler(request(headers))).status, status);
    assert.deepEqual(effects, []);
  }
});

test('tracked worker records failures, warnings and unknown completion without retrying work',async()=>{
 for(const [failure,status] of [['fetch',500],['conditions',500],['images',200],['finish',503],['busy',409]]) {
   const {handler,effects}=await handlerFixture({allowed:true,failure});
   const response=await handler(request({Authorization:'Bearer valid-user-jwt'}));
   assert.equal(response.status,status,failure);
   const finish=effects.find(e=>e[1]==='snh_pinballmap_finish');
   if(failure==='busy') {assert.ok(!finish);assert.ok(!effects.some(e=>e[0]==='fetch'));continue;}
   assert.equal(finish[2].p_run,'test-run');
   if(failure==='images') {assert.equal(finish[2].p_error,null);assert.match(finish[2].p_warning,/image refresh failed/);}
   if(failure==='fetch' || failure==='conditions') assert.match(finish[2].p_error,/failed/);
   assert.doesNotMatch(JSON.stringify(finish[2]),/private details/);
   if(failure==='finish') assert.match((await response.json()).error,/Completion could not be recorded/);
 }
});

test('real handler preserves verified manual versus System attribution and ignores forged body actor', async () => {
  for (const scheduled of [false, true]) {
    const { handler, effects } = await handlerFixture({ allowed: true });
    const response = await handler(request(scheduled ? { [SCHEDULER_HEADER]: secret } : { Authorization: 'Bearer valid-user-jwt' }));
    assert.equal(response.status, 200);
    const payload = effects.find(effect => effect[1] === 'snh_pinballmap_upsert_from_activity')[2].p_payload;
    assert.equal(payload.manual_actor_user_id, scheduled ? undefined : 'verified-user');
    assert.equal(Object.hasOwn(payload, 'manual_actor_user_id'), !scheduled);
  }
});

test('real handler preflight and unsupported methods have no ingestion effects', async () => {
  for (const method of ['OPTIONS', 'GET', 'PUT', 'DELETE', 'HEAD']) {
    const { handler, effects } = await handlerFixture();
    const response = await handler(request({}, method));
    assert.equal(response.status, method === 'OPTIONS' ? 200 : 405);
    assert.deepEqual(effects, []);
    if (method === 'OPTIONS') assert.equal(response.headers.get('Access-Control-Allow-Methods'), 'POST, OPTIONS');
  }
});

test('partial activity fails before the catalog or notifications are imported',async()=>{
 const {handler,effects}=await handlerFixture({allowed:true,failure:'partial'});
 const response=await handler(request({Authorization:'Bearer valid-user-jwt'}));
 assert.equal(response.status,500);
 assert.deepEqual(effects.filter(e=>e[0]==='rpc').map(e=>e[1]),['snh_pinballmap_begin','snh_pinballmap_finish']);
 assert.equal(effects.some(e=>e[0]==='read'),false);
});
