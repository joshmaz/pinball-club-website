import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcilePublishedSnapshot } from '../supabase/functions/_shared/public-snapshot-changes.mjs';

const old = [{ id: 'event', title: 'Old event title' }];
const current = [{ id: 'event', title: 'Published event title' }];

test('daily snapshot comparison reports drift before writing the replacement receipt', async () => {
  const steps = [];
  const result = await reconcilePublishedSnapshot('events', {
    readQueue: async () => [],
    readPublished: async () => ({ data: old, etag: 'initial' }),
    exportAll: async () => current,
    reportDrift: async (_, counts) => {
      steps.push('report');
      assert.deepEqual(counts, { added: 0, changed: 1, removed: 0 });
    },
    writeRepair: async (dataset, published, rows, changes) => {
      steps.push('write');
      assert.equal(dataset, 'events');
      assert.equal(published.etag, 'initial');
      assert.deepEqual(rows, current);
      assert.deepEqual(changes, [{ id: 'event', title: current[0].title, kind: 'changed' }]);
      return { VersionId: 'new-version', receiptId: 'receipt-id' };
    },
  });
  assert.deepEqual(steps, ['report', 'write']);
  assert.equal(result.version, 'new-version');
  assert.equal(result.receiptId, 'receipt-id');
});

test('pending edits defer reconciliation without a full export', async () => {
  assert.deepEqual(await reconcilePublishedSnapshot('events', {
    readQueue: async () => [{ record_id: 'event' }],
    readPublished: async () => ({ data: old }),
    exportAll: async () => assert.fail('pending work must not trigger a full export'),
  }), { outcome: 'deferred' });
});

test('a matching production snapshot does not create a receipt or rewrite the object', async () => {
  assert.deepEqual(await reconcilePublishedSnapshot('events', {
    readQueue: async () => [],
    readPublished: async () => ({ data: current }),
    exportAll: async () => current,
    reportDrift: async () => assert.fail('identical snapshots must not report drift'),
    writeRepair: async () => assert.fail('identical snapshots must not write'),
  }), { outcome: 'no drift' });
});
