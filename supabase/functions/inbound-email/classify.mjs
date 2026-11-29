export function classifyInbound(headers = {}) {
  const normalized = Object.fromEntries(
    Object.entries(headers ?? {}).map(([key, value]) => [key.toLowerCase(), String(value).trim().toLowerCase()]),
  );
  const type = normalized['content-type'] ?? '';
  if (/report-type\s*=\s*"?delivery-status\b/.test(type)) return 'bounce';
  if (normalized['x-spam-flag'] === 'yes' || normalized['x-spam-status']?.startsWith('yes')) {
    return 'suspected_spam';
  }
  const autoSubmitted = normalized['auto-submitted']?.split(';')[0].trim();
  if (autoSubmitted === 'auto-replied') return 'auto_reply';
  if (normalized['in-reply-to'] || normalized.references) return 'reply';
  return 'message';
}
