import { execFile } from 'node:child_process';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import publicData from '../assets/js/public-data.js';
import { fetchSnapshot } from './snapshots.mjs';

const aws = promisify(execFile);
const datasets = ['games', 'events'];
const bucket = 'snhpc-staging-snapshots-049145893448-us-east-1';
const stagingOrigin = 'https://eptbdrwmcwogxcjleudv.supabase.co';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function s3(command, dataset, options) {
  const { stdout } = await aws('aws', [
    's3api', command, '--bucket', bucket, '--key', `snapshots/${dataset}.json`,
    '--region', 'us-east-1', '--expected-bucket-owner', '049145893448',
    '--no-cli-pager', '--output', 'json', ...options,
  ], { timeout: 60000 });
  return JSON.parse(stdout);
}

async function readPublished(dataset, file) {
  let etag;
  try {
    ({ ETag: etag } = await s3('get-object', dataset, [file]));
  } catch (error) {
    if (/\(NoSuchKey\).*GetObject/.test(error.stderr ?? '')) return { problem: 'missing snapshot' };
    throw error;
  }
  const body = await readFile(file, 'utf8');
  try {
    const payload = JSON.parse(body);
    const { data } = publicData.validateSnapshot(dataset, payload, { requireMetadata: true });
    return { etag, data };
  } catch {
    return { etag, problem: 'invalid snapshot' };
  }
}

async function writePublished(dataset, file, published, records) {
  const payload = publicData.createSnapshot(dataset, records);
  await writeFile(file, `${JSON.stringify(payload, null, 2)}\n`);
  return s3('put-object', dataset, [
    '--body', file, '--content-type', 'application/json',
    '--cache-control', 'public, max-age=0, s-maxage=30',
    '--checksum-algorithm', 'SHA256',
    ...(published.etag ? ['--if-match', published.etag] : ['--if-none-match', '*']),
  ]);
}

async function queueRequest(dataset, method, parameters) {
  const key = process.env.STAGING_SNAPSHOT_QUEUE_KEY?.trim();
  if (!key) throw new Error('STAGING_SNAPSHOT_QUEUE_KEY is required for the staging queue.');
  const url = new URL('/rest/v1/public_snapshot_changes', stagingOrigin);
  url.search = new URLSearchParams({ dataset: `eq.${dataset}`, ...parameters }).toString();
  const response = await fetch(url, {
    method,
    headers: { apikey: key, ...(key.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${key}` }) },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Staging ${dataset} queue ${method} failed (HTTP ${response.status}).`);
  if (method === 'DELETE') return;
  const entries = await response.json();
  if (!Array.isArray(entries) || entries.some(entry => !uuid.test(entry?.record_id) || !uuid.test(entry?.revision))) {
    throw new Error(`Invalid staging ${dataset} queue response.`);
  }
  return entries;
}

const readQueue = (dataset, limit) => queueRequest(dataset, 'GET', {
  select: 'record_id,revision', order: 'queued_at.asc,record_id.asc', limit: String(limit),
});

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

async function report(message) {
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `- ${message}\n`);
  }
}

async function publishQueued(dataset, file) {
  const entries = await readQueue(dataset, 50);
  if (!entries.length) return report(`${dataset}: no pending changes.`);
  const published = await readPublished(dataset, file);
  if (!published.data) throw new Error(`${dataset}: ${published.problem}; reconcile before processing the queue.`);

  const ids = entries.map(entry => entry.record_id);
  const changed = (await fetchSnapshot(dataset, { recordIds: ids }))[dataset];
  const records = mergeChangedRecords(dataset, published.data, ids, changed);
  const drift = countDrift(published.data, records);
  if (Object.values(drift).some(Boolean)) {
    const result = await writePublished(dataset, file, published, records);
    await report(`${dataset}: published ${changed.length} current records for ${ids.length} queued IDs (S3 version ${result.VersionId}).`);
  } else {
    await report(`${dataset}: no public changes for ${ids.length} queued IDs.`);
  }
  // A concurrent edit replaces the revision, so acknowledging this batch leaves it pending.
  await queueRequest(dataset, 'DELETE', { revision: `in.(${entries.map(entry => entry.revision).join(',')})` });
}

async function reconcile(dataset, file) {
  const pending = await readQueue(dataset, 1);
  const published = await readPublished(dataset, file);
  if (published.data && pending.length) return report(`${dataset}: reconciliation deferred while changes are pending.`);
  const current = (await fetchSnapshot(dataset))[dataset];
  if (published.data && (await readQueue(dataset, 1)).length) {
    return report(`${dataset}: reconciliation deferred because edits arrived during the comparison.`);
  }

  const drift = countDrift(published.data ?? [], current);
  if (published.data && !Object.values(drift).some(Boolean)) return report(`${dataset}: no drift.`);

  await report(`${dataset}: drift detected before repair (${drift.added} missing, ${drift.changed} changed, ${drift.removed} extra${published.problem ? `; ${published.problem}` : ''}).`);
  const result = await writePublished(dataset, file, published, current);
  await report(`${dataset}: drift repaired (S3 version ${result.VersionId}).`);
}

async function publish(mode) {
  if (!['incremental', 'reconcile'].includes(mode)) throw new Error('Expected incremental or reconcile mode.');
  const source = new URL(process.env.SUPABASE_URL?.trim());
  if (source.href !== `${stagingOrigin}/`) throw new Error('The staging publisher requires the staging Supabase project URL.');
  const directory = await mkdtemp(join(tmpdir(), 'public-snapshots-'));
  try {
    const results = await Promise.allSettled(datasets.map(dataset => {
      const file = join(directory, `${dataset}.json`);
      return mode === 'incremental' ? publishQueued(dataset, file) : reconcile(dataset, file);
    }));
    for (const result of results) {
      if (result.status === 'rejected') {
        console.error(result.reason.message);
        process.exitCode = 1;
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await publish(process.argv[2]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
