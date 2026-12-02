(() => {
  const status = document.getElementById('floor-status');
  const axis = document.getElementById('floor-axis');
  const list = document.getElementById('floor-list');
  const clubDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', dateStyle: 'short' });
  const labelDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

  const node = (tag, className, content) => {
    const element = document.createElement(tag);
    element.className = className;
    if (content) element.textContent = content;
    return element;
  };

  function currentStay(game, today) {
    const stints = Array.isArray(game.locationStints) ? game.locationStints : [];
    const open = stints.filter(stint => stint && !stint.leftClubDate && (!stint.joinedClubDate || stint.joinedClubDate <= today));
    const stint = open.sort((a, b) => (b.joinedClubDate || '').localeCompare(a.joinedClubDate || ''))[0];
    if (!stint || stint.dateUnknown || !validDate(stint.joinedClubDate)) return { start: null };

    // The cutover migration closed the old location records on April 23.
    // Matching an opening-week arrival to that closure suggests a transfer.
    const joined = stint.joinedClubDate;
    const movedFrom = /\bbridge\b/i.test(stint.address || '') && joined >= '2026-04-24' && joined <= '2026-04-30'
      ? stints.filter(previous => previous?.leftClubDate === '2026-04-23' &&
        /\bhaines\b/i.test(previous.address || ''))
      : [];
    const previous = movedFrom.length === 1 ? movedFrom[0] : null;
    if (previous && !previous.dateUnknown && validDate(previous.joinedClubDate) &&
        previous.joinedClubDate <= previous.leftClubDate) {
      return { start: previous.joinedClubDate, estimated: true };
    }
    return { start: joined };
  }

  function validDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(value);
    return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value;
  }

  function fullMonths(start, end) {
    const [year, month, day] = start.split('-').map(Number);
    const [endYear, endMonth, endDay] = end.split('-').map(Number);
    const daysInEndMonth = new Date(Date.UTC(endYear, endMonth, 0)).getUTCDate();
    return (endYear - year) * 12 + endMonth - month - Number(endDay < Math.min(day, daysInEndMonth));
  }

  function renderRow({ game, start, months, estimated }, maximum, live) {
    const row = node('li', 'floor-row');
    const identity = node('div', 'floor-game');
    const art = node('span', 'floor-art');
    art.setAttribute('aria-hidden', 'true');
    void loadArt(art, game, live);
    identity.append(art, node('span', '', game.title));
    const duration = node('span', 'floor-duration', months === null ? 'Date unknown' :
      months === 0 ? '<1 month' : `${estimated ? '~' : ''}${months} ${months === 1 ? 'month' : 'months'}`);
    const track = node('span', 'floor-track');
    track.setAttribute('aria-hidden', 'true');
    if (months !== null) {
      const bar = node('span', 'floor-bar');
      bar.style.width = months ? `${months / maximum * 100}%` : '0';
      if (!months) bar.style.minWidth = '3px';
      track.append(bar);
      duration.title = `${estimated ? 'Estimated continuous stay from' : 'Recorded arrival'} ${labelDate.format(new Date(start))}`;
    } else {
      track.style.visibility = 'hidden';
    }
    row.append(identity, track, duration);
    return row;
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

  async function render() {
    const result = await window.SNHPublicData.loadGames();
    const snapshotDate = result.metadata?.generatedAt?.slice(0, 10);
    const today = snapshotDate || clubDate.format(new Date());
    const rows = result.data.filter(game => !String(game.deletedAt ?? game.deleted_at ?? '').trim() &&
      (game.manualAtClubOverride ?? game.mapAtClub ?? game.atClub) === true)
      .map(game => {
        const stay = currentStay(game, today);
        return { game, ...stay, months: stay.start ? fullMonths(stay.start, today) : null };
      })
      .sort((a, b) => (b.months ?? -1) - (a.months ?? -1) ||
        (a.start || '').localeCompare(b.start || '') || a.game.title.localeCompare(b.game.title));

    const longest = rows[0]?.months;
    const interval = longest > 48 ? 12 * Math.ceil(longest / 48) : longest > 12 ? 12 : 3;
    const maximum = Math.max(interval, Math.ceil(longest / interval) * interval);
    if (longest != null) {
      const ticks = node('div', 'floor-ticks');
      for (let tick = 0; tick <= maximum; tick += interval) ticks.append(node('span', '', String(tick)));
      axis.append(ticks, node('span', 'floor-axis-unit', 'Months'));
      axis.hidden = false;
    }
    list.replaceChildren(...rows.map(row => renderRow(row, maximum, result.source === 'supabase')));
    const count = rows.length === 1 ? '1 game' : `${rows.length} games`;
    const date = snapshotDate ? ` · Snapshot from ${labelDate.format(new Date(snapshotDate))}` : '';
    status.textContent = (rows.length ? count : 'No games listed on the floor') + date;
  }

  render().catch(error => {
    console.error(error);
    status.textContent = 'The lineup is temporarily unavailable.';
  });
})();
