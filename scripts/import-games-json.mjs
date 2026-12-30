/**
 * One-shot import of a supplied Games export into Supabase via RPC snh_games_import_from_json.
 *
 * Requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (never use in browser).
 *
 *   node --env-file=.env scripts/import-games-json.mjs path/to/games.json
 */
import { readFileSync } from 'fs';
const url = process.env.SUPABASE_URL?.trim();
const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

if (!url || !key) {
  console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (see .env.example).');
  process.exit(1);
}

const gamesPath = process.argv[2];
if (!gamesPath) throw new Error('Supply the Games JSON path.');
const raw = readFileSync(gamesPath, 'utf8');
const body = JSON.parse(raw);
if (!body || !Array.isArray(body.games)) {
  console.error('Expected { games: [...] } in', gamesPath);
  process.exit(1);
}

const rpcUrl = `${url.replace(/\/$/, '')}/rest/v1/rpc/snh_games_import_from_json`;
const res = await fetch(rpcUrl, {
  method: 'POST',
  headers: {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    Prefer: 'return=representation',
  },
  body: JSON.stringify({ p_json: body }),
});

const text = await res.text();
if (!res.ok) {
  console.error('Import failed', res.status, text);
  process.exit(1);
}

console.log('Import OK:', text);
