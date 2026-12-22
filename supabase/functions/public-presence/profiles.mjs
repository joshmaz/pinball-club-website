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
