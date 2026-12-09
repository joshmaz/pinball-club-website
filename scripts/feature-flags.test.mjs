import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isFeatureEnabled as browserFlag } from '../assets/js/feature-flags.mjs';
import { isFeatureEnabled as serverFlag, readFeatureFlag } from '../supabase/functions/_shared/feature-flags.mjs';

for (const [name, evaluate] of [['browser', browserFlag], ['server', serverFlag]]) {
  test(`${name} evaluates a known flag and handles missing, malformed, and failed lookups`, async () => {
    for (const [result, expected] of [
      [{ data: true }, true],
      [{ data: false }, false],
      [{ data: null }, false],
      [{ data: 'true' }, false],
      [{ data: true, error: { message: 'Unavailable' } }, false],
    ]) {
      const client = {
        async rpc(rpc, params) {
          assert.equal(rpc, `snh_${name}_feature_flag`);
          assert.deepEqual(params, { p_key: 'test_flag' });
          return result;
        },
      };
      assert.equal(await evaluate(client, 'test_flag'), expected);
    }
    assert.equal(await evaluate({ rpc: async () => { throw new Error('offline'); } }, 'test_flag'), false);
  });
}

test('a server consumer can explicitly opt in to availability on lookup failure only', async () => {
  const options = { onUnavailable: true };
  assert.equal(await serverFlag({ rpc: async () => ({ error: {} }) }, 'test_flag', options), true);
  assert.equal(await serverFlag({ rpc: async () => { throw new Error('offline'); } }, 'test_flag', options), true);
  assert.equal(await serverFlag({ rpc: async () => ({ data: null }) }, 'test_flag', options), false);
  assert.equal(await serverFlag({ rpc: async () => ({ data: false }) }, 'test_flag', options), false);
});

test('a scheduled consumer can distinguish disabled, missing, and unavailable', async () => {
  assert.equal(await readFeatureFlag({ rpc: async () => ({ data: false }) }, 'test_flag'), false);
  assert.equal(await readFeatureFlag({ rpc: async () => ({ data: null }) }, 'test_flag'), null);
  await assert.rejects(readFeatureFlag({ rpc: async () => ({ error: {} }) }, 'test_flag'), /lookup unavailable/);
});
