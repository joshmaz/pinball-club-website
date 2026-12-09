// UI visibility only. Pass the site's configured Supabase client.
export async function isFeatureEnabled(client, key) {
  try {
    const { data, error } = await client.rpc('snh_browser_feature_flag', { p_key: key });
    return !error && data === true;
  } catch {
    return false;
  }
}
