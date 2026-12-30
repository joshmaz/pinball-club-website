#!/usr/bin/env node
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { publicData, fetchSnapshot as fetchPublicSnapshot } from '../supabase/functions/_shared/public-snapshot-export.mjs';
export { publicCredentials } from '../supabase/functions/_shared/public-snapshot-export.mjs';

function snapshotDirectory() {
  if (!process.env.SNAPSHOT_DIR) throw new Error('Set SNAPSHOT_DIR to an external working directory.');
  return path.resolve(process.env.SNAPSHOT_DIR);
}

export function fetchSnapshot(dataset, options = {}) {
  return fetchPublicSnapshot(dataset, { env: process.env, ...options });
}

export async function refreshSnapshots(datasets = ['games', 'events'], options = {}) {
  const dataDir = options.dataDir || snapshotDirectory();
  const generatedAt = new Date().toISOString();
  // Fetch and validate every dataset before replacing any local export.
  const payloads = await Promise.all(datasets.map((dataset) => fetchSnapshot(dataset, { ...options, generatedAt })));
  await mkdir(dataDir, { recursive: true });
  for (let i = 0; i < datasets.length; i++) {
    const target = path.join(dataDir, `${datasets[i]}.json`);
    const temporary = `${target}.tmp`;
    await writeFile(temporary, `${JSON.stringify(payloads[i], null, 2)}\n`);
    await rename(temporary, target);
    console.log(`Refreshed ${datasets[i]}: ${payloads[i]._meta.recordCount} public records.`);
  }
}

export async function checkSnapshots({ dataDir = snapshotDirectory(), maxAgeDays, now = Date.now() } = {}) {
  for (const dataset of ['games', 'events']) {
    const payload = JSON.parse(await readFile(path.join(dataDir, `${dataset}.json`), 'utf8'));
    const checked = publicData.validateSnapshot(dataset, payload, { requireMetadata: true, now });
    console.log(`${dataset}: ${checked.data.length} records, age ${checked.ageDays.toFixed(1)} days.`);
    if (maxAgeDays !== undefined && checked.ageDays > maxAgeDays) throw new Error(`${dataset} snapshot exceeds ${maxAgeDays} days.`);
    if (checked.stale) console.warn(`Warning: ${dataset} snapshot is older than ${publicData.MAX_AGE_DAYS} days. Run the refresh command.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [command, ageOption] = process.argv.slice(2);
    if (command === 'refresh' && !ageOption) await refreshSnapshots();
    else if (command === 'check') {
      const maxAgeDays = ageOption === undefined ? undefined : Number(ageOption.replace(/^--max-age-days=/, ''));
      if (ageOption && (!ageOption.startsWith('--max-age-days=') || !Number.isFinite(maxAgeDays) || maxAgeDays < 0)) throw new Error('Invalid max age.');
      await checkSnapshots({ maxAgeDays });
    } else throw new Error('Usage: node scripts/snapshots.mjs refresh|check [--max-age-days=7]');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
