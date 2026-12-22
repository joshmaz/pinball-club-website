const club = 'Southern New Hampshire Pinball Club, Nashua, NH';
const query = encodeURIComponent(club);
const links = {
  google: 'https://www.google.com/maps/search/?api=1&query=' + query + '&query_place_id=ChIJuXA6EuOw44kRWpglWKi4k2A',
  apple: 'https://maps.apple.com/?q=' + query,
  facebook: 'https://www.facebook.com/snhpinball',
  instagram: 'https://www.instagram.com/snhpinball/',
  pinball: 'https://pinballmap.com/map/?by_location_id=8908',
  pinside: 'https://pinside.com/pinball/map/where-to-play/9355-southern-new-hampshire-pinball-club-nashua-nh'
};

function element(tag, text = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function link(text, href) {
  return Object.assign(element('a', text), { href, target: '_blank', rel: 'noopener noreferrer' });
}

function card(title, href) {
  const article = element('article');
  article.className = 'executive-tool';
  const heading = element('h4');
  heading.append(link(title + ' ↗', href));
  article.append(heading);
  return article;
}

function embed(title, src) {
  return Object.assign(element('iframe'), { title, src, loading: 'lazy', referrerPolicy: 'no-referrer' });
}

function renderProfile(container, result) {
  container.replaceChildren();
  if (!result?.payload) {
    container.append(element('p', 'Couldn’t load this profile. Open the source above to check it directly.'));
    return;
  }
  const { payload, cache } = result;
  container.append(element('p', (cache.stale ? 'Refresh failed · Last retrieved ' : 'Retrieved ') +
    new Date(cache.fetched_at).toLocaleString()));
  const fields = element('dl');
  for (const [key, label] of Object.entries({
    name:'Name', address:'Address', hours:'Hours', website:'Website', phone:'Phone', description:'Description'
  })) {
    if (payload[key]) fields.append(element('dt', label), element('dd', payload[key]));
  }
  container.append(fields);
  if (payload.machines) {
    const games = element('details');
    games.append(element('summary', 'Machines' + (payload.count ? ' (' + payload.count + ')' : '')),
      element('p', payload.machines));
    container.append(games);
  } else if (payload.count != null) container.append(element('p', 'Machines listed · ' + payload.count));
}

export async function mountPresence(client, showSection) {
  const tab = document.getElementById('presence-tab');
  const root = document.getElementById('presence');
  const gate = await client.rpc('snh_public_presence');
  if (gate.error || !gate.data?.available) return;

  tab.hidden = false;
  document.getElementById('executive-sections').hidden = false;
  let loaded = false;
  tab.onclick = async () => {
    showSection('presence');
    if (loaded) return;
    loaded = true;
    const grid = element('div');
    grid.className = 'executive-tools';
    const pinball = card('Pinball Map', links.pinball);
    const google = card('Google Maps', links.google);
    const data = element('div', 'Loading location…');
    data.setAttribute('role', 'status');
    pinball.append(data);
    google.append(embed('Google Maps · ' + club, 'https://maps.google.com/maps?q=' + query + '&output=embed'));
    const sources = element('nav');
    sources.setAttribute('aria-label', 'Club listings and social profiles');
    sources.append(link('Pinside ↗', links.pinside), link('Apple Maps ↗', links.apple),
      link('Facebook ↗', links.facebook), link('Instagram ↗', links.instagram));
    grid.append(pinball, google);
    root.replaceChildren(element('h3', 'Public Presence'), sources, grid);

    let response;
    try {
      response = await client.functions.invoke('public-presence', { body: {} });
    } catch { /* Source links remain usable during outages. */ }
    if ([401, 403].includes(response?.error?.context?.status)) {
      root.replaceChildren();
      tab.hidden = true;
      if (!root.hidden) showSection('overview');
      return;
    }
    const profiles = response?.data;
    if (/^https:\/\/pinballmap\.com\/map\/\?by_location_id=\d+$/.test(profiles?.pinball?.payload?.url))
      pinball.querySelector('a').href = profiles.pinball.payload.url;
    renderProfile(data, profiles?.pinball);
  };
}
