import * as browserContract from '../../../assets/js/public-data.js';

export const publicData = browserContract.default ?? globalThis.SNHPublicData;

const queries = {
  games: { table: 'games_catalog_v1', select: 'game', order: 'slug.asc' },
  events: {
    table: 'events', select: 'id,title,description,location,starts_at,external_url,source,all_day,time_known,external_links,ends_at,lifecycle_status,previous_schedule,reschedule_note',
    order: 'starts_at.asc.nullslast,id.asc', or: '(published.eq.true,published.is.null)',
  },
};

export function publicCredentials(env) {
  const url = env.SUPABASE_URL?.trim();
  const key = env.SUPABASE_ANON_KEY?.trim();
  if (!url || !key) throw new Error('Set SUPABASE_URL and SUPABASE_ANON_KEY to refresh public snapshots.');
  // Never let a mistakenly assigned elevated key bypass public RLS during export.
  if (key.startsWith('sb_secret_')) throw new Error('Snapshot exports require a public key.');
  if (!key.startsWith('sb_publishable_')) {
    let claims;
    try { claims = JSON.parse(atob(key.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch { /* reject below */ }
    if (claims?.role !== 'anon') throw new Error('Snapshot exports require an anon or publishable key.');
  }
  const parsed = new URL(url);
  if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('Invalid Supabase URL.');
  return { url: url.replace(/\/+$/, ''), key };
}

async function fetchRows(dataset, query, { url, key }, fetchImpl) {
  const rows = [];
  for (let offset = 0; ; ) {
    const params = new URLSearchParams({ select: query.select, order: query.order, limit: '500', offset: String(offset) });
    if (query.or) params.set('or', query.or);
    for (const [column, filter] of Object.entries(query.filters ?? {})) params.set(column, filter);
    const response = await fetchImpl(`${url}/rest/v1/${query.table}?${params}`, {
      headers: { apikey: key, ...(key.startsWith('sb_publishable_') ? {} : { Authorization: `Bearer ${key}` }), Prefer: 'count=exact' },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`${dataset} export failed (${response.status}). Existing snapshots were not replaced.`);
    const page = await response.json();
    if (!Array.isArray(page)) throw new Error(`Invalid ${dataset} export response.`);
    const totalText = response.headers.get('content-range')?.split('/')[1];
    if (!/^\d+$/.test(totalText || '')) throw new Error(`Missing ${dataset} row count; refusing a potentially incomplete snapshot.`);
    const total = Number(totalText);
    rows.push(...page);
    offset += page.length;
    if (offset === total) break;
    if (!page.length || offset > total) throw new Error(`Inconsistent ${dataset} pagination; retry the refresh.`);
  }
  return rows;
}

export async function fetchSnapshot(dataset, { env, fetchImpl = fetch, generatedAt, recordIds } = {}) {
  const query = queries[dataset];
  if (!query) throw new Error('Unknown dataset.');
  const credentials = publicCredentials(env);
  if (recordIds?.length === 0) return publicData.createSnapshot(dataset, [], generatedAt);
  let filters;
  let expectedIds;
  if (recordIds) {
    const byId = `in.(${recordIds.join(',')})`;
    filters = { id: byId };
    if (dataset === 'games') {
      // The public catalog view exposes the indexed slug as a column and the ID inside its JSON.
      const games = await fetchRows(dataset, {
        table: 'games', select: 'id,slug', order: 'id.asc', filters: { id: byId, deleted_at: 'is.null' },
      }, credentials, fetchImpl);
      if (!games.length) return publicData.createSnapshot(dataset, [], generatedAt);
      expectedIds = new Set(games.map(game => game.id));
      filters = { slug: `in.(${games.map(game => JSON.stringify(game.slug)).join(',')})` };
    }
  }
  const rows = await fetchRows(dataset, { ...query, filters }, credentials, fetchImpl);
  const data = dataset === 'games' ? rows.map((row) => row.game) : rows.map(publicData.eventFromRow);
  if (expectedIds && (data.length !== expectedIds.size || data.some(game => !expectedIds.has(game?.id)))) {
    throw new Error('Games changed during export; the queued changes will be retried.');
  }
  return publicData.createSnapshot(dataset, data, generatedAt);
}
