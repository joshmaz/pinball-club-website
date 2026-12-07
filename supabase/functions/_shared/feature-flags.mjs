// Pass a server-side Supabase client. Evaluate after authorizing the operation.
export async function readFeatureFlag(client, key) {
  const { data, error } = await client.rpc('snh_server_feature_flag', { p_key: key });
  if (error || (data !== null && typeof data !== 'boolean')) {
    throw new Error('Feature flag lookup unavailable');
  }
  return data;
}

export async function isFeatureEnabled(client, key, { onUnavailable = false } = {}) {
  try {
    return (await readFeatureFlag(client, key)) === true;
  } catch {
    return onUnavailable === true;
  }
}
