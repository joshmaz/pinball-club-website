(() => {
  const status = document.getElementById('floor-status');
  const axis = document.getElementById('floor-axis');
  const list = document.getElementById('floor-list');
  const view = document.getElementById('floor-view');
  const sort = document.getElementById('floor-sort');
  const controls = document.getElementById('floor-controls');
  const note = document.getElementById('floor-note');
  const monthMs = 86400000 * 365.2425 / 12;
  const clubDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', dateStyle: 'short' });
  const labelDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

  const node = (tag, className, content) => {
    const element = document.createElement(tag);
    element.className = className;
    if (content) element.textContent = content;
    return element;
  };

  function tenure(game, today, previousStints) {
    const stints = Array.isArray(game.locationStints) ? game.locationStints : [];
    const recorded = stints.filter(stint => stint && !(validDate(stint.joinedClubDate) && stint.joinedClubDate > today));
    const open = recorded.filter(stint => !stint.leftClubDate);
    const current = open.sort((a, b) => String(b.joinedClubDate || '').localeCompare(String(a.joinedClubDate || '')))[0];
    const start = current && !current.dateUnknown && validDate(current.joinedClubDate) ? current.joinedClubDate : null;
    const ranges = [];
    let partial = !start;
    for (const stint of [...recorded, ...previousStints]) {
      const from = stint.joinedClubDate;
      const to = stint === current ? today : stint.leftClubDate;
      if (stint.dateUnknown || !validDate(from) || !validDate(to) || to < from) {
        partial = true;
        continue;
      }
      ranges.push([Date.parse(from), Date.parse(to > today ? today : to)]);
    }
    ranges.sort((a, b) => a[0] - b[0]);
    // Count calendar days covered by any dated stint once, leaving gaps out.
    let total = 0;
    let coveredThrough = -Infinity;
    for (const [from, to] of ranges) {
      total += Math.max(0, to - Math.max(from, coveredThrough));
      coveredThrough = Math.max(coveredThrough, to);
    }
    return {
      current: { elapsed: start ? Date.parse(today) - Date.parse(start) : null, start },
      all: { elapsed: ranges.length ? total : null, partial }
    };
  }

  function stagingHainesStints(game, snapshotGame) {
    const live = game.locationStints || [];
    // Prefer live Haines history whenever staging already has it.
    if (live.some(stint => /\bhaines\b/i.test(stint?.address || ''))) return [];
    const bridge = live.find(stint => /\bbridge\b/i.test(stint?.address || '') &&
      !stint.leftClubDate && stint.pinballMapMachineId);
    if (!bridge) return [];
    return (snapshotGame?.locationStints || []).filter(stint =>
      /\bhaines\b/i.test(stint?.address || '') && !stint.dateUnknown &&
      stint.pinballMapMachineId === bridge.pinballMapMachineId &&
      stint.pinballMapLocationId === bridge.pinballMapLocationId &&
      validDate(stint.joinedClubDate) && validDate(stint.leftClubDate) &&
      stint.leftClubDate <= bridge.joinedClubDate);
  }

  function validDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value);
    return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value;
  }

  function formatDuration(months) {
    if (months === 0) return '<1 month';
    if (months < 12) return `${months} ${months === 1 ? 'month' : 'months'}`;
    const years = Math.floor(months / 12);
    const remainder = months % 12;
    if (!remainder) return `${years} ${years === 1 ? 'year' : 'years'}`;
    return `${years} yr ${remainder} mo`;
  }

  function renderRow({ game, art, start, elapsed, partial }, maximum) {
    const row = node('li', 'floor-row');
    const identity = node('div', 'floor-game');
    identity.append(art, node('span', '', game.title));
    const months = elapsed === null ? null : Math.floor(elapsed / monthMs);
    let durationLabel = 'Date unknown';
    if (months !== null) {
      durationLabel = partial && months === 0 ? 'Partial data' : `${partial ? '≥' : ''}${formatDuration(months)}`;
    }
    const duration = node('span', 'floor-duration', durationLabel);
    const track = node('span', 'floor-track');
    track.setAttribute('aria-hidden', 'true');
    if (months !== null) {
      const bar = node('span', 'floor-bar');
      bar.style.width = `${elapsed / monthMs / maximum * 100}%`;
      if (!months) bar.style.minWidth = '3px';
      track.append(bar);
      if (start) duration.title = `Recorded arrival ${labelDate.format(new Date(start))}`;
      if (partial) duration.title = 'Some stint dates are missing';
    } else {
      track.style.visibility = 'hidden';
    }
    row.append(identity, track, duration);
    return row;
  }

  function gameArt(game, live) {
    const art = node(game.id ? 'a' : 'span', 'floor-art');
    if (game.id) {
      art.href = `games.html?game=${encodeURIComponent(game.id)}`;
      art.setAttribute('aria-label', `View details for ${game.title}`);
    }
    void loadArt(art, game, live);
    return art;
  }

  async function loadArt(art, game, live) {
    const primary = game.primaryImage;
    let backglass;
    if (live && game.id && primary?.imageType !== 'backglass') {
      try {
        const { data } = await window.snhSupabase.rpc('snh_public_game_images', { p_game_id: game.id });
        if (Array.isArray(data)) backglass = data.find(image => image?.imageType === 'backglass' && image.url);
      } catch {
        // Keep the catalog photo when the gallery is unavailable.
      }
    }
    const image = backglass || primary;
    if (!image?.url && !image?.displayUrl && !image?.locationValue) return;
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', () => {
      if (backglass && primary && img.dataset.fallback !== 'true') {
        img.dataset.fallback = 'true';
        window.SNHGameImages.applyForWidth(img, primary, 61);
      } else {
        img.hidden = true;
      }
    });
    window.SNHGameImages.applyForWidth(img, image, 61);
    art.append(img);
  }

  async function init() {
    const publicData = window.SNHPublicData;
    const result = await publicData.loadGames();
    const snapshotDate = result.metadata?.generatedAt?.slice(0, 10);
    const today = snapshotDate || clubDate.format(new Date());
    const staging = result.source === 'supabase' && document.querySelector('.site-environment-banner');
    let history;
    if (staging) {
      // Live staging has its own catalog IDs and may lack the old location records.
      history = await publicData.load('games', { preferLive: false }).catch(() => null);
    }
    const savedBySlug = new Map((history?.data || []).map(game => [game.slug, game]));
    const games = result.data.filter(game => !String(game.deletedAt ?? game.deleted_at ?? '').trim() &&
      (game.manualAtClubOverride ?? game.mapAtClub ?? game.atClub) === true)
      .map(game => {
        const previous = stagingHainesStints(game, savedBySlug.get(game.slug));
        return { game, art: gameArt(game, result.source === 'supabase'), tenure: tenure(game, today, previous) };
      });

    function render() {
      const mode = view.querySelector('input:checked').value;
      const direction = sort.querySelector('input:checked').value === 'oldest' ? -1 : 1;
      const rows = games.map(({ game, art, tenure }) => ({ game, art, ...tenure[mode] }));
      rows.sort((a, b) => {
        const unknownOrder = Number(a.elapsed === null) - Number(b.elapsed === null);
        return unknownOrder || direction * (a.elapsed - b.elapsed) || a.game.title.localeCompare(b.game.title);
      });
      const longest = rows.reduce((max, row) => Math.max(max, row.elapsed ?? 0), 0) / monthMs;
      const useYears = longest > 24;
      const interval = useYears ? 12 * Math.ceil(longest / 48) : longest > 12 ? 6 : 3;
      const maximum = Math.max(interval, Math.ceil(longest / interval) * interval);
      axis.replaceChildren();
      axis.hidden = rows[0]?.elapsed == null;
      if (!axis.hidden) {
        const ticks = node('div', 'floor-ticks');
        for (let tick = 0; tick <= maximum; tick += interval) {
          ticks.append(node('span', '', useYears ? `${tick / 12} yr` : `${tick} mo`));
        }
        axis.append(ticks);
      }
      list.replaceChildren(...rows.map(row => renderRow(row, maximum)));
      note.textContent = mode === 'all'
        ? 'Some games keep coming back for another ball. We add up their recorded stays at both club locations and skip the time away. A ≥ or “Partial data” label means some dates are missing.'
        : 'Fresh arrivals and familiar favorites. See how long each game has been on the floor this time around. Games that moved with us may show their April 2026 Bridge Street arrival.';
      if (mode === 'all' && staging && !history) {
        note.textContent += ' Some older stays may be missing from this view.';
      }
    }
    controls.addEventListener('change', render);
    render();
    controls.hidden = games.length === 0;
    const count = games.length === 1 ? '1 game' : `${games.length} games`;
    const date = snapshotDate ? ` · Snapshot from ${labelDate.format(new Date(snapshotDate))}` : '';
    status.textContent = (games.length ? count : 'No games listed on the floor') + date;
  }

  init().catch(error => {
    console.error(error);
    status.textContent = 'The lineup is temporarily unavailable.';
  });
})();
