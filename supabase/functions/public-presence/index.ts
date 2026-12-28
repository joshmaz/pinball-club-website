import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';
import { json, preflight } from '../_shared/photo-v2.ts';
import { cachedResource, supabaseCacheStore } from '../_shared/external-api-cache.mjs';
import { googleProfile, pinballProfile, venueSources } from './profiles.mjs';

async function get(url: URL | string) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!response.ok) {
    console.warn('Club profile HTTP status', new URL(url).hostname, response.status);
    throw new Error('Profile unavailable');
  }
  return response;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return preflight();
  if (req.method !== 'POST') return json({error:'POST required'},405);
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const authorization = req.headers.get('authorization') || '';
    if (!/^Bearer /i.test(authorization)) return json({error:'Sign in required'},401);
    const user = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authorization } }, auth: { persistSession: false }
    });
    const identity = await user.auth.getUser();
    if (identity.error || !identity.data.user) return json({error:'Sign in required'},401);
    const gate = await user.rpc('snh_public_presence');
    if (gate.error || gate.data?.available !== true) return json({error:'Unavailable'},403);

    const store = supabaseCacheStore(createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!));
    const id = Deno.env.get('PINBALLMAP_LOCATION_ID')?.trim() || '8908';
    const googleRequest = googleProfile(Deno.env.get('GOOGLE_PLACES_API_KEY')).catch(() => null);
    const pinballRequest = cachedResource({
      store, provider: 'pinballmap', resourceType: 'club_profile', key: id,
      ttl: () => store.ttl('pinballmap', 'data', 43200),
      fetchPayload: async () => {
        const token = Deno.env.get('PINBALLMAP_API_TOKEN')?.trim();
        if (!token || !/^\d+$/.test(id)) throw new Error('Location unavailable');
        const endpoint = new URL('https://pinballmap.com/api/v1/locations/' + id + '.json');
        endpoint.searchParams.set('api_token', token);
        const body = await (await get(endpoint)).json();
        const location = pinballProfile(body, id);
        if (!location.machines) {
          endpoint.pathname = '/api/v1/locations/' + id + '/machine_details.json';
          try {
            const { machines } = await (await get(endpoint)).json();
            const names = machines.map((row: { name?: string }) => row.name).filter(Boolean);
            location.machines = names.sort().join(', ');
            location.count = names.length || location.count;
          } catch { /* Preserve the location if the separate lineup is unavailable. */ }
        }
        return location;
      }
    }).catch(() => null);
    const venue = async (provider: keyof typeof venueSources) => {
      const { key, load } = venueSources[provider];
      const result = await cachedResource({
        store, provider, resourceType: 'club_profile', key,
        ttl: () => 43200, fetchPayload: () => load(get)
      }).catch(() => null);
      return result?.cache.stale ? null : result;
    };
    const [google, pinball, kineticist, nepl, npc] = await Promise.all([
      googleRequest, pinballRequest, venue('kineticist'), venue('nepl'), venue('npc')
    ]);
    const response = json({ pinball, google, kineticist, nepl, npc });
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch {
    return json({error:'Profiles unavailable'},503);
  }
});
