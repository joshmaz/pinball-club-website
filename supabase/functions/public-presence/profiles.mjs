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
