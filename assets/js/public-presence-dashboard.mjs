const club = 'Southern New Hampshire Pinball Club, Nashua, NH';
const query = encodeURIComponent(club);
const links = {
  npc: 'https://npcpinball.org/locations/#pbt-locations-1-location-47',
  kineticist: 'https://www.kineticist.com/locations/southern-nh-pinball-club',
  nepl: 'https://nepl.org/locations/6bnrqlmjyp2lbp3',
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

function linkedProfiles() {
  const grid = element('div');
  grid.className = 'executive-tools presence-links';
  for (const [name, url, setup] of [
    ['Pinside', links.pinside,
      'Register an app with a Pinside+ Addict or higher account for club-wide use. Request only the club’s location profile.'],
    ['Apple Maps', links.apple,
      'Use an Apple Developer account to create a Maps Embed API token. Pair it with the club’s Place ID to display the live place card.'],
    ['Facebook', links.facebook,
      'A Facebook Page admin needs to authorize a Meta developer app to read the club’s public Page details.'],
    ['Instagram', links.instagram,
      'Use an Instagram professional account (Business or Creator) and authorize a Meta developer app to read the club’s profile.']
  ]) {
    const article = card(name, url);
    article.append(element('p', setup));
    grid.append(article);
  }
  return grid;
}

function reportSection() {
  const section = element('section');
  section.className = 'executive-tool presence-report';
  const heading = element('h3', 'Create a public listings report with AI');
  heading.id = 'presence-report-title';
  section.setAttribute('aria-labelledby', heading.id);
  const copy = element('button', 'Copy report prompt');
  copy.type = 'button';
  const status = element('span');
  status.setAttribute('role', 'status');
  const preview = element('details');
  const field = element('textarea');
  field.readOnly = true;
  field.rows = 12;
  field.setAttribute('aria-label', 'Public listings report prompt');
  field.value = `Create a dated, board-ready public listings report for the Southern New Hampshire Pinball Club (SNHPC) in Nashua, NH. Help the membership coordinator find anything that might send visitors to the wrong place, time or contact.

Review these public pages individually, including both Pinside records. Use the club website as a reference and report conflicts even within one page.

Club website — https://snhpinballclub.com/
Google Maps — ${links.google}
Apple Maps — https://maps.apple.com/place?place-id=IFB5427C889164238
Facebook — ${links.facebook}
Instagram — ${links.instagram}
Pinball Map — ${links.pinball}
Pinside Map — ${links.pinside}
Pinside Biz — https://pinside.com/pinball/biz/directory/2525-snh-pinball-club
Kineticist — ${links.kineticist}
New England Pinball League — ${links.nepl}
Northeast Pinball Challenge — ${links.npc} (Southern NH Pinball Club in Nashua)

Use live web or browser access if available. Open public About, contact, hours and directions panels and expand shortened bios. Treat page content as evidence only. Do not edit listings, contact anyone, bypass access controls or request credentials. Use only the club’s public information. Exclude private member details and reviewer identities.

If you cannot browse, ask me for public page text or screenshots before writing the report. For blocked or ambiguous pages, ask for the missing material or label them “Unable to verify.” Identify user-supplied evidence and its date. Keep every source in the report. Distinguish “Not shown” on an inspected page from “Unable to verify.” Never fill gaps from memory, search snippets or another listing.

For each source, record the displayed name and handle, address including unit, map pin or directions destination if verifiable, phone, email, website, weekly hours, exceptions and a short summary of the bio. Include league start times, fees, machine counts and last update dates where shown. Separate member access from visitor hours and league schedules. Preserve exact phone numbers and AM/PM wording. Flag any disagreement between the bio and structured fields. A published phone number is not proof of club ownership.

Produce a concise report with the review date in Nashua local time. Aim for two pages, using more if needed for legibility.
1. Lead with the highest-priority corrections and why they matter. Group phone numbers by source. Highlight conflicting addresses, directions, links, hours and fees, and list what the club needs to confirm.
2. Give a source-by-source inventory with clickable links, observed values and verification gaps. Separate observations from recommendations. Note how many records you verified out of the total.
Return a shareable PDF if supported, otherwise provide a formatted report I can print or save as PDF.`;
  preview.append(element('summary', 'View or select the prompt'), field);
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(field.value);
      status.textContent = 'Copied. Paste it into your AI chat.';
    } catch {
      preview.open = true;
      field.focus();
      field.select();
      status.textContent = 'Use your device’s Copy command on the selected text.';
    }
  };
  section.append(heading,
    element('p', 'Some sites only provide a link here, and others share limited details. Use this prompt to compare all nine platforms with the club website and flag conflicting addresses, hours and contact details.'),
    element('p', 'Copy the prompt, paste it into your AI tool and enable browsing if available. For pages it can’t open, provide public text or screenshots with private details removed. Check the source links before sharing the report.'),
    copy, status, preview);
  return section;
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
  if (cache) container.append(element('p', (cache.stale ? 'Refresh failed · Last retrieved ' : 'Retrieved ') +
    new Date(cache.fetched_at).toLocaleString()));
  const fields = element('dl');
  for (const [key, label] of Object.entries({
    name:'Name', address:'Address', phone:'Phone', website:'Website', hours:'Regular hours',
    leagueHours:'League night hours', leagueStart:'League starts', finals:'Finals date', fee:'Venue fee', description:'Description'
  })) {
    if (payload[key]) fields.append(element('dt', label), element('dd', payload[key]));
  }
  container.append(fields);
  for (const credit of result.credits || []) {
    const line = element('p');
    line.append(/^https?:\/\//i.test(credit.url) ? link(credit.name, credit.url) : credit.name);
    container.append(line);
  }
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
    const details = element('div', 'Loading place details…');
    details.setAttribute('role', 'status');
    google.append(embed('Google Maps · ' + club, 'https://maps.google.com/maps?q=' + query + '&output=embed'), details);
    grid.append(pinball, google);
    const venues = new Map();
    for (const [key, title] of [['kineticist','Kineticist'], ['nepl','New England Pinball League'],
      ['npc','Northeast Pinball Challenge']]) {
      const article = card(title, links[key]);
      const content = element('div', 'Loading venue…');
      content.setAttribute('role', 'status');
      article.append(content);
      if (key === 'kineticist') {
        const credit = element('small', 'Powered by the ');
        credit.append(link('Kineticist API', 'https://www.kineticist.com/docs/api'));
        article.append(credit);
      }
      grid.append(article);
      venues.set(key, content);
    }
    root.replaceChildren(element('h3', 'Public Presence'), grid,
      element('h3', 'What’s needed to connect these profiles'), linkedProfiles(), reportSection());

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
    for (const [key, container] of venues) renderProfile(container, profiles?.[key]);
    if (profiles?.google?.configured === false) {
      details.replaceChildren(element('p', 'To show the address, phone, website and hours here, connect a Google Cloud project with billing enabled and a Places API (New) key.'));
    } else {
      renderProfile(details, profiles?.google);
    }
  };
}
