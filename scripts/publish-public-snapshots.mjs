import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fetchSnapshot } from './snapshots.mjs';

const aws = promisify(execFile);
const datasets = ['games', 'events'];
const bucket = 'snhpc-staging-snapshots-049145893448-us-east-1';

async function s3(command, key, options = []) {
  const { stdout } = await aws('aws', [
    's3api', command, '--bucket', bucket, '--key', key,
    '--region', 'us-east-1', '--expected-bucket-owner', '049145893448',
    '--no-cli-pager', '--output', 'json', ...options,
  ], { timeout: 60000 });
  return JSON.parse(stdout);
}

async function snapshotHash(key) {
  try {
    const result = await s3('head-object', key);
    return result.Metadata?.['content-sha256'];
  } catch (error) {
    if (/\(404\).*HeadObject/.test(error.stderr ?? '')) return undefined;
    throw error;
  }
}

async function publish() {
  const source = new URL(process.env.SUPABASE_URL?.trim());
  if (source.origin !== 'https://eptbdrwmcwogxcjleudv.supabase.co' ||
      source.pathname !== '/' || source.search || source.hash || source.username || source.password) {
    throw new Error('The staging publisher requires the staging Supabase project URL.');
  }
  const generatedAt = new Date().toISOString();
  const snapshots = await Promise.all(datasets.map(dataset =>
    fetchSnapshot(dataset, { generatedAt })));
  const directory = await mkdtemp(join(tmpdir(), 'public-snapshots-'));
  const summary = [];
  try {
    for (const [index, dataset] of datasets.entries()) {
      const snapshot = snapshots[index];
      const key = `snapshots/${dataset}.json`;
      const hash = createHash('sha256').update(JSON.stringify({
        schemaVersion: snapshot._meta.schemaVersion,
        source: snapshot._meta.source,
        records: snapshot[dataset],
      })).digest('hex');

      if (hash === await snapshotHash(key)) {
        summary.push(`- ${dataset}: unchanged (${snapshot._meta.recordCount} records)`);
        continue;
      }

      const file = join(directory, `${dataset}.json`);
      await writeFile(file, `${JSON.stringify(snapshot, null, 2)}\n`);
      const result = await s3('put-object', key, [
        '--body', file, '--content-type', 'application/json',
        '--cache-control', 'public, max-age=0, s-maxage=30',
        '--metadata', `content-sha256=${hash}`,
        '--checksum-algorithm', 'SHA256',
      ]);
      summary.push(`- ${dataset}: published ${snapshot._meta.recordCount} records at ${generatedAt} (S3 version ${result.VersionId})`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
    console.log(summary.join('\n'));
    if (process.env.GITHUB_STEP_SUMMARY && summary.length) {
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Staging public snapshots\n\n${summary.join('\n')}\n`);
    }
  }
}

try {
  await publish();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
