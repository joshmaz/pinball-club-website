import { isDeepStrictEqual } from 'node:util';

export function mergeChangedRecords(dataset, published, recordIds, changed) {
  const affected = new Set(recordIds);
  if (changed.some(record => !affected.has(record.id))) throw new Error('Export returned an unqueued record.');
  return [...published.filter(record => !affected.has(record.id)), ...changed].sort((left, right) => {
    if (dataset === 'games') return left.slug.localeCompare(right.slug) || left.id.localeCompare(right.id);
    const start = record => record.starts_at ? Date.parse(record.starts_at) : Infinity;
    return (start(left) - start(right)) || left.id.localeCompare(right.id);
  });
}

export function countDrift(published, current) {
  const before = new Map(published.map(record => [record.id, record]));
  const after = new Map(current.map(record => [record.id, record]));
  return {
    added: current.filter(record => !before.has(record.id)).length,
    changed: current.filter(record => before.has(record.id) && !isDeepStrictEqual(before.get(record.id), record)).length,
    removed: published.filter(record => !after.has(record.id)).length,
  };
}

export async function publishQueuedChanges(dataset, { readQueue, readPublished, exportRecords, writePublished, acknowledge }) {
  const entries = await readQueue(dataset, 50);
  if (!entries.length) return { outcome: 'idle' };
  const published = await readPublished(dataset);
  if (!published.data) throw new Error(`${dataset}: ${published.problem}; reconcile before processing the queue.`);
  const ids = entries.map(entry => entry.record_id);
  const changed = await exportRecords(dataset, ids);
  const records = mergeChangedRecords(dataset, published.data, ids, changed);
  const drift = countDrift(published.data, records);
  const write = Object.values(drift).some(Boolean)
    ? await writePublished(dataset, published, records)
    : null;
  // An edit that arrives during this run has a new revision and remains queued.
  await acknowledge(dataset, entries.map(entry => entry.revision));
  return { outcome: write ? 'published' : 'unchanged', queued: ids.length, exported: changed.length, version: write?.VersionId };
}
