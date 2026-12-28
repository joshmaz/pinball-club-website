const kineticistUrl = 'https://www.kineticist.com/locations/southern-nh-pinball-club';
const neplUrl = 'https://nepl.org/locations/6bnrqlmjyp2lbp3';

export function kineticistProfile({data}) {
  if (data?.url !== kineticistUrl || data.type !== 'locations') throw new Error('Unexpected venue');
  const markdown = data.markdown.replaceAll('\r', '');
  const intro = markdown.split(/^## /m)[0].trim().split('\n');
  const name = clean(intro.shift()?.replace(/^# /, ''));
  const address = clean(markdown.match(/^## Address\s*\n([^\n]+)/m)?.[1]);
  if (!name || !address) throw new Error('Incomplete venue');
  const count = markdown.match(/^## Machines\s*\n(\d+) machines? on location/m);
  return {name, address, description: clean(intro.join(' ')), count: count ? Number(count[1]) : null};
}

export function neplProfile(html) {
  // Use the venue's published schema.org record, not league-wide or player data.
  const blocks = html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const [, raw] of blocks) {
    const venue = JSON.parse(raw);
    if (venue['@type'] !== 'LocalBusiness' || venue.url !== neplUrl) continue;
    const address = venue.address;
    if (!venue.name || !address?.streetAddress) throw new Error('Incomplete venue');
    return {
      name: clean(venue.name), phone: clean(venue.telephone),
      address: [address.streetAddress, address.addressLocality, address.addressRegion, address.postalCode]
        .map(clean).filter(Boolean).join(', '),
      leagueHours: clean(html.match(/>Hours Open<\/span>\s*<span[^>]*>([^<]+)/i)?.[1]),
      leagueStart: clean(html.match(/>League Start Time<\/span>\s*<span[^>]*>([^<]+)/i)?.[1]),
      fee: clean(html.match(/>Venue fee \/ coin drop:\s*<\/strong>([^<]+)/i)?.[1])
    };
  }
  throw new Error('Missing club record');
}

export function npcProfile(html) {
  // NPC publishes every venue together. Only read the matching Nashua article.
  const matches = [...html.matchAll(/<article\b([^>]*)>([\s\S]*?)<\/article>/gi)]
    .filter(([, attrs]) => /\bdata-title="Southern NH Pinball Club"/i.test(attrs)
      && /\bdata-town="Nashua, NH"/i.test(attrs));
  if (matches.length !== 1) throw new Error('Missing or ambiguous NPC venue');
  const article = matches[0][2];
  const fields = new Map();
  for (const [, label, value] of article.matchAll(/<span class="pbt-location__label">([^<]+):<\/span>([^<]*)/gi)) {
    fields.set(label, clean(value).replaceAll('&amp;', '&').replaceAll('&#8217;', '’'));
  }
  const address = fields.get('Address');
  if (!/Nashua, NH/i.test(address) || !fields.get('League Nights')) throw new Error('Incomplete NPC venue');
  return {
    name: 'Southern NH Pinball Club', address,
    leagueStart: fields.get('League Start Date'), leagueHours: fields.get('League Nights'),
    fee: fields.get('Fees'), finals: fields.get('Finals Date'), description: fields.get('Info')
  };
}

export const venueSources = {
  npc: {
    key: 'southern-nh-pinball-club',
    load: async get => npcProfile(await (await get('https://npcpinball.org/locations/')).text())
  },
  kineticist: {
    key: 'southern-nh-pinball-club',
    load: async get => kineticistProfile(await (await get('https://www.kineticist.com/api/v1/page?url=' + encodeURIComponent(kineticistUrl))).json())
  },
  nepl: {
    key: '6bnrqlmjyp2lbp3',
    load: async get => neplProfile(await (await get(neplUrl)).text())
  }
};

// Fixed club Place ID. Never accept a billable search target from the caller.
export async function googleProfile(key, request = fetch) {
  if (!key?.trim()) return { configured: false };
  const response = await request('https://places.googleapis.com/v1/places/ChIJuXA6EuOw44kRWpglWKi4k2A?languageCode=en', {
    headers: {
      'X-Goog-Api-Key': key.trim(),
      'X-Goog-FieldMask': 'displayName,formattedAddress,nationalPhoneNumber,websiteUri,regularOpeningHours.weekdayDescriptions,attributions'
    },
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(6000)
  });
  if (!response.ok) throw new Error('Google Maps unavailable');
  const place = await response.json();
  if (!clean(place.displayName?.text)) throw new Error('Missing place name');
  return {
    configured: true,
    payload: {
      name: clean(place.displayName.text),
      address: clean(place.formattedAddress),
      phone: clean(place.nationalPhoneNumber),
      website: clean(place.websiteUri),
      hours: place.regularOpeningHours?.weekdayDescriptions?.map(clean).join('\n')
    },
    credits: (place.attributions || []).map(a => ({
      name: clean(a.provider), url: clean(a.providerUri)
    })).filter(a => a.name)
  };
}

function clean(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 1600) : '';
}

export function pinballProfile(body, id) {
  const place = body?.location ?? body?.locations?.find(row => String(row.id) === id) ?? body;
  // The configured location ID is stable when the club changes its display name.
  if (String(place?.id) !== id || !clean(place.name))
    throw new Error('Unexpected location');
  const machines = place.location_machine_xrefs?.map(row => clean(row.machine?.name)).filter(Boolean);
  return {
    name: clean(place.name),
    address: [place.street, place.city, place.state, place.zip].map(clean).filter(Boolean).join(', '),
    phone: clean(place.phone), website: clean(place.website), description: clean(place.description),
    hours: clean(place.hours), machines: machines?.sort().join(', ') || '',
    count: Number.isInteger(place.machine_count) ? place.machine_count : machines?.length || null,
    url: 'https://pinballmap.com/map/?by_location_id=' + id
  };
}
