import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import publicData from '../assets/js/public-data.js';
import { fetchSnapshot, publicCredentials } from './snapshots.mjs';
import { countDrift } from '../supabase/functions/_shared/public-snapshot-changes.mjs';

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

async function queueRequest(rpc, parameters) {
  const token = process.env.STAGING_SNAPSHOT_QUEUE_KEY?.trim();
  if (!/^[0-9a-f]{64}$/.test(token ?? '')) {
    throw new Error('A queue-only STAGING_SNAPSHOT_QUEUE_KEY is required.');
  }
  const { key } = publicCredentials(process.env);
  const response = await fetch(`${stagingOrigin}/rest/v1/rpc/${rpc}`, {
    method: 'POST',
    headers: {
      apikey: key, 'Content-Type': 'application/json',
      ...(key.startsWith('sb_publishable_') ? {} : { Authorization: `Bearer ${key}` }),
    },
    body: JSON.stringify({ p_token: token, ...parameters }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Staging snapshot RPC ${rpc} failed (HTTP ${response.status}).`);
  return response.json();
}

async function readQueue(dataset, limit) {
  const entries = await queueRequest('snh_public_snapshot_queue', { p_dataset: dataset, p_limit: limit });
  if (!Array.isArray(entries) || entries.some(entry => !uuid.test(entry?.record_id) || !uuid.test(entry?.revision))) {
    throw new Error(`Invalid staging ${dataset} queue response.`);
  }
  return entries;
}

const lease = (id, release) => queueRequest('snh_staging_snapshot_lease', { p_lease_id: id, p_release: release });

async function report(message) {
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `- ${message}\n`);
  }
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

async function publish() {
  const source = new URL(process.env.SUPABASE_URL?.trim());
  if (source.href !== `${stagingOrigin}/`) throw new Error('The staging publisher requires the staging Supabase project URL.');
  const directory = await mkdtemp(join(tmpdir(), 'public-snapshots-'));
  const leaseId = randomUUID();
  let acquired = false;
  try {
    acquired = await lease(leaseId, false) === true;
    if (!acquired) throw new Error('Reconciliation deferred because the staging publisher is busy. Rerun after it finishes.');
    const results = await Promise.allSettled(datasets.map(dataset => {
      const file = join(directory, `${dataset}.json`);
      return reconcile(dataset, file);
    }));
    for (const result of results) {
      if (result.status === 'rejected') {
        console.error(result.reason.message);
        process.exitCode = 1;
      }
    }
  } finally {
    try {
      if (acquired && await lease(leaseId, true) !== true) throw new Error('Could not release the staging reconciliation lease.');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await publish();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
