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

export function describeSnapshotChanges(published, current) {
  const before = new Map(published.map(record => [record.id, record]));
  const after = new Map(current.map(record => [record.id, record]));
  const change = (record, kind) => ({ id: record.id, title: record.title || record.name, kind });
  return [
    ...current.filter(record => !before.has(record.id)).map(record => change(record, 'added')),
    ...current.filter(record => before.has(record.id) && !isDeepStrictEqual(before.get(record.id), record))
      .map(record => change(record, 'changed')),
    ...published.filter(record => !after.has(record.id)).map(record => change(record, 'removed')),
  ];
}

export function countDrift(published, current) {
  const counts = { added: 0, changed: 0, removed: 0 };
  for (const { kind } of describeSnapshotChanges(published, current)) counts[kind]++;
  return counts;
}

export async function publishQueuedChanges(dataset, { readQueue, readPublished, exportRecords, writePublished, acknowledge }) {
  const entries = await readQueue(dataset, 50);
  if (!entries.length) return { outcome: 'idle' };
  const published = await readPublished(dataset);
  if (!published.data) throw new Error(`${dataset}: ${published.problem}; reconcile before processing the queue.`);
  const ids = entries.map(entry => entry.record_id);
  const changed = await exportRecords(dataset, ids);
  const records = mergeChangedRecords(dataset, published.data, ids, changed);
  const changes = describeSnapshotChanges(published.data, records);
  const revisions = entries.map(entry => entry.revision);
  const write = changes.length
    ? await writePublished(dataset, published, records, changes, revisions)
    : null;
  // An edit that arrives during this run has a new revision and remains queued.
  await acknowledge(dataset, revisions);
  return { outcome: write ? 'published' : 'unchanged', queued: ids.length, exported: changed.length, version: write?.VersionId };
}

export async function reconcilePublishedSnapshot(dataset, { readQueue, readPublished, exportAll, writeRepair, reportDrift }) {
  const queuedBefore = await readQueue(dataset, 1);
  const published = await readPublished(dataset);
  if (published.data && queuedBefore.length) return { outcome: 'deferred' };

  const current = await exportAll(dataset);
  if (published.data && (await readQueue(dataset, 1)).length) return { outcome: 'deferred' };

  const changes = describeSnapshotChanges(published.data ?? [], current);
  if (published.data && !changes.length) return { outcome: 'no drift' };
  const counts = { added: 0, changed: 0, removed: 0 };
  for (const { kind } of changes) counts[kind]++;
  await reportDrift(dataset, counts, published.problem);
  const { VersionId, receiptId } = await writeRepair(dataset, published, current, changes);
  return { outcome: 'repaired', counts, version: VersionId, receiptId };
}
