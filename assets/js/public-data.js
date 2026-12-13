/* Shared public snapshot contract and read-only loaders. Also used by Node exporters. */
(function (root) {
  const MAX_AGE_DAYS = 7;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const SOURCES = { games: 'games_catalog_v1', events: 'events' };

  function validateSnapshot(dataset, payload, options = {}) {
    if (!SOURCES[dataset]) throw new Error('Unknown snapshot dataset.');
    const data = dataset === 'events' && Array.isArray(payload) ? payload : payload && payload[dataset];
    if (!Array.isArray(data)) throw new Error(`Invalid ${dataset} snapshot: expected an array.`);
    const metadata = payload && payload._meta || null;
    if (options.requireMetadata && !metadata) throw new Error(`${dataset} snapshot has no freshness metadata.`);
    if (metadata) {
      if (metadata.schemaVersion !== 1 || metadata.dataset !== dataset ||
          metadata.source !== SOURCES[dataset] || metadata.recordCount !== data.length ||
          typeof metadata.generatedAt !== 'string' || !Number.isFinite(Date.parse(metadata.generatedAt))) {
        throw new Error(`Invalid ${dataset} snapshot metadata.`);
      }
      if (Date.parse(metadata.generatedAt) > (options.now || Date.now()) + 300000) {
        throw new Error(`${dataset} snapshot generation time is in the future.`);
      }
    }
    const ids = new Set();
    for (const row of data) {
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          typeof (row.title || row.name) !== 'string' || !(row.title || row.name).trim()) {
        throw new Error(`Invalid ${dataset} snapshot record.`);
      }
      if ((metadata || row.id) && !UUID.test(row.id || '')) throw new Error(`Invalid ${dataset} record UUID.`);
      if (row.id && ids.has(row.id)) throw new Error(`Duplicate ${dataset} UUID: ${row.id}`);
      if (row.id) ids.add(row.id);
      if (dataset === 'events') {
        if (row.lifecycle_status != null && !['scheduled', 'canceled', 'postponed'].includes(row.lifecycle_status)) throw new Error('Invalid event lifecycle status.');
        if (row.ends_at != null && (!Number.isFinite(Date.parse(row.ends_at)) || !row.starts_at || row.all_day || row.time_known === false || Date.parse(row.ends_at) <= Date.parse(row.starts_at))) throw new Error('Invalid event end time.');
        if (row.previous_schedule != null && (typeof row.previous_schedule !== 'object' || Array.isArray(row.previous_schedule))) throw new Error('Invalid previous event schedule.');
      }
      if (dataset === 'events' && row.date !== 'TBD') {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date || '') ||
            !Number.isFinite(Date.parse(row.date)) || new Date(row.date).toISOString().slice(0, 10) !== row.date) {
          throw new Error('Invalid event snapshot date.');
        }
      }
    }
    const ageDays = metadata ? Math.max(0, ((options.now || Date.now()) - Date.parse(metadata.generatedAt)) / 86400000) : null;
    return { data, metadata, ageDays, stale: ageDays === null || ageDays > MAX_AGE_DAYS };
  }

  function createSnapshot(dataset, data, generatedAt = new Date().toISOString()) {
    const payload = {
      _meta: { schemaVersion: 1, dataset, source: SOURCES[dataset], generatedAt, recordCount: data.length },
      [dataset]: data,
    };
    validateSnapshot(dataset, payload, { requireMetadata: true });
    return payload;
  }

  function eventFromRow(row) {
    if (!row || !UUID.test(row.id || '') || typeof row.title !== 'string' || !row.title.trim()) {
      throw new Error('Invalid public event row.');
    }
    let date = 'TBD';
    if (row.starts_at) {
      if (!Number.isFinite(Date.parse(row.starts_at))) throw new Error('Invalid event starts_at.');
      date = new Date(row.starts_at).toISOString().slice(0, 10);
    }
    return {
      ends_at: row.ends_at || null, lifecycle_status: row.lifecycle_status || 'scheduled',
      previous_schedule: row.previous_schedule || null, reschedule_note: row.reschedule_note || null,
      id: row.id, title: row.title, date, starts_at: row.starts_at || null, location: row.location || 'TBD',
      all_day: !!row.all_day, time_known: typeof row.time_known === 'boolean' ? row.time_known : null,
      external_links: Array.isArray(row.external_links) ? row.external_links : (row.external_url ? [{ url: row.external_url }] : []),
      description: row.description || '', url: row.external_url || '', source: row.source || 'supabase',
    };
  }

  const READ_SOURCE_PATH = '/snapshots/read-source.json';

  async function readSourcePreference(fetchImpl = root.fetch.bind(root)) {
    const response = await fetchImpl(READ_SOURCE_PATH, { cache: 'no-store', signal: AbortSignal.timeout(3500) });
    if (!response.ok) throw new Error('Published read source unavailable.');
    const preference = await response.json();
    if (preference.schemaVersion !== 1 || !['database-first', 'json-first'].includes(preference.mode) ||
        typeof preference.revision !== 'string' || !UUID.test(preference.revision)) {
      throw new Error('Published read source is invalid.');
    }
    return preference;
  }

  async function load(dataset, { live, preferLive = true, published = false, fetchImpl = root.fetch.bind(root), now } = {}) {
    let reason = '';
    const fromLive = async () => {
      if (!live) throw new Error('Supabase unavailable');
      const data = await live();
      validateSnapshot(dataset, { [dataset]: data }, { now });
      return { data, source: 'supabase', metadata: null, stale: false };
    };
    const fromSnapshot = async (url, source, requireMetadata = false) => {
      const response = await fetchImpl(url, { cache: 'no-store', ...(requireMetadata ? { signal: AbortSignal.timeout(5000) } : {}) });
      if (!response.ok) throw new Error(`${dataset} snapshot request failed (${response.status}).`);
      const snapshot = validateSnapshot(dataset, await response.json(), { now, requireMetadata });
      return { ...snapshot, source, reason };
    };
    const fromPublished = () => fromSnapshot(`/snapshots/${dataset}.json`, 'published', true);
    if (published) {
      const mode = (await readSourcePreference(fetchImpl).catch(() => null))?.mode;
      const readers = mode === 'json-first' ? [fromPublished, fromLive] : [fromLive, fromPublished];
      for (const read of readers) {
        try { return await read(); }
        catch (error) { reason = error.message || String(error); }
      }
      return fromSnapshot(`data/${dataset}.json`, 'static-fallback');
    }
    if (preferLive) {
      try {
        return await fromLive();
      } catch (error) {
        reason = error.message || String(error);
      }
    }
    return fromSnapshot(`data/${dataset}.json`, preferLive ? 'static-fallback' : 'static');
  }

  function snapshotEnvironment() {
    const host = root.location?.hostname;
    if (host === 'staging.snhpinballclub.com') return 'staging';
    if (host === 'snhpinballclub.com' || host === 'www.snhpinballclub.com') return 'production';
    return null;
  }

  async function readPages(makeQuery, signal) {
    const rows = [];
    for (let offset = 0; ; ) {
      const query = makeQuery();
      const result = await (signal ? query.abortSignal(signal) : query).range(offset, offset + 499);
      if (result.error) throw new Error(result.error.message || String(result.error));
      if (!Array.isArray(result.data)) throw new Error('Invalid Supabase response.');
      rows.push(...result.data);
      offset += result.data.length;
      if (typeof result.count === 'number') {
        if (offset === result.count) return rows;
        if (!result.data.length || offset > result.count) throw new Error('Inconsistent Supabase pagination.');
      } else if (result.data.length < 500) return rows;
    }
  }

  function validStintDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value);
    return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value;
  }

  function withStagingHainesHistory(game, savedGame) {
    const live = Array.isArray(game.locationStints) ? game.locationStints : [];
    // Keep staging's Haines history when it already has a record for this game.
    if (live.some(stint => /\bhaines\b/i.test(stint?.address || ''))) return game;
    const bridge = live.find(stint => /\bbridge\b/i.test(stint?.address || '') &&
      !stint.leftClubDate && stint.pinballMapMachineId);
    if (!bridge || !validStintDate(bridge.joinedClubDate) || !Array.isArray(savedGame?.locationStints)) return game;
    const previous = savedGame.locationStints.filter(stint =>
      /\bhaines\b/i.test(stint?.address || '') && !stint.dateUnknown &&
      stint.pinballMapMachineId === bridge.pinballMapMachineId &&
      stint.pinballMapLocationId === bridge.pinballMapLocationId &&
      validStintDate(stint.joinedClubDate) && validStintDate(stint.leftClubDate) &&
      stint.joinedClubDate <= stint.leftClubDate && stint.leftClubDate <= bridge.joinedClubDate);
    return previous.length ? { ...game, locationStints: [...live, ...previous] } : game;
  }

  async function loadGames() {
    const client = root.snhSupabase;
    const published = !!snapshotEnvironment();
    const result = await load('games', {
      preferLive: !!(root.SNH_CONFIG && root.SNH_CONFIG.gamesCatalogSource === 'db'),
      published,
      live: client && (() => readPages(() => client.from('games_catalog_v1').select('game', { count: 'exact' }).order('slug'),
        published ? AbortSignal.timeout(8000) : undefined)
        .then((rows) => rows.map((row) => row.game))),
    });
    if (!['supabase', 'published'].includes(result.source) || !result.data.length ||
        !root.document?.querySelector('.site-environment-banner')) return result;

    // Staging has separate catalog IDs and can lack the old location records.
    const history = await load('games', { preferLive: false }).catch(() => null);
    if (!history) return result;
    const savedBySlug = new Map(history.data.filter(game => game.slug).map(game => [game.slug, game]));
    return { ...result, data: result.data.map(game => withStagingHainesHistory(game, savedBySlug.get(game.slug))) };
  }

  function loadEvents() {
    const client = root.snhSupabase;
    const published = !!snapshotEnvironment();
    return load('events', {
      published,
      live: client && (() => readPages(() => client.from('events')
        .select('id,title,description,location,starts_at,external_url,source,all_day,time_known,external_links,ends_at,lifecycle_status,previous_schedule,reschedule_note', { count: 'exact' })
        .or('published.eq.true,published.is.null')
        .order('starts_at', { ascending: true, nullsFirst: false }).order('id'),
        published ? AbortSignal.timeout(8000) : undefined)
        .then((rows) => rows.map(eventFromRow))),
    });
  }

  function sourceLabel(result) {
    if (result.source === 'supabase') return 'Data source: Supabase';
    const saved = result.metadata ? result.metadata.generatedAt.slice(0, 10) : 'unknown date';
    const source = result.source === 'published' ? 'Published JSON' :
      result.source === 'static' ? 'JSON snapshot' : 'JSON fallback';
    return `Data source: ${source} (saved ${saved}${result.stale ? '; may be out of date' : ''})`;
  }

  const api = { MAX_AGE_DAYS, validateSnapshot, createSnapshot, eventFromRow, readSourcePreference, snapshotEnvironment, load, readPages, loadGames, loadEvents, sourceLabel };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SNHPublicData = api;
})(typeof window !== 'undefined' ? window : globalThis);
