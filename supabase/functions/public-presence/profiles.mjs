export const pinsideUrl = 'https://pinside.com/pinball/map/where-to-play/9355-southern-new-hampshire-pinball-club-nashua-nh';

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

// Only the named club's introductory paragraph and labeled profile fields.
// Stop before any games, photos, comments, or other locations.
export function pinsideProfile(doc) {
  const name = clean(doc.querySelector('h1')?.textContent);
  if (name !== 'Southern New Hampshire Pinball Club') throw new Error('Unexpected profile');
  const profile = { name, description: '', address: '', hours: '', website: '' };
  for (const node of doc.querySelectorAll('h2,h3,h4,p')) {
    const text = clean(node.textContent);
    if (/^(Games list|Comments|Nearby locations|Photos)$/i.test(text)) break;
    if (node.tagName === 'P') {
      if (!profile.description && /pinball club/i.test(text) && /Nashua/i.test(text))
        profile.description = text;
      continue;
    }
    const key = new Map([['Address','address'],['Opening hours','hours'],['Contact','website']]).get(text);
    if (!key) continue;
    const value = clean(node.nextElementSibling?.textContent);
    if (key === 'website') profile.website = value.match(/(?:www\.)?snhpinballclub\.com/i)?.[0] || '';
    else if (value && value.length < 400) profile[key] = value;
  }
  if (!/Nashua/i.test(profile.address) || !profile.hours || !profile.description)
    throw new Error('Incomplete club profile');
  return profile;
}
