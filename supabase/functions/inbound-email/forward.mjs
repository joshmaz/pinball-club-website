const api = 'https://api.resend.com';
const loopHeader = 'x-snh-club-forward';
const emailPattern = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function mailbox(value) {
  if (typeof value !== 'string' || /[\r\n]/.test(value)) return undefined;
  const address = (value.match(/<([^<>]+)>\s*$/)?.[1] ?? value).trim();
  return address.length <= 254 && address.split('@')[0].length <= 64 && emailPattern.test(address)
    ? address : undefined;
}

class ForwardError extends Error {
  constructor(outcome, reason) {
    super(outcome);
    this.reason = reason;
  }
}

async function result(response, onMissing = 'provider_rejected') {
  if (response.ok) return response.json();
  if (response.status === 409) {
    const error = await response.json().catch(() => null);
    if (error?.name === 'concurrent_idempotent_requests') throw new ForwardError('retrying');
  }
  if (response.status === 408 || response.status === 429 || response.status >= 500) throw new ForwardError('retrying');
  if (response.status === 404) throw new ForwardError(onMissing);
  throw new ForwardError('provider_rejected');
}

export async function sendForwardPayload(fetcher, key, idempotencyKey, payload, signal) {
  const response = await fetcher(api + '/emails', {
    method: 'POST', signal,
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify(payload),
  });
  // Never expose provider response bodies, addresses or credentials to the UI or logs.
  if (response.status === 403 || response.status === 401) {
    const detail = await response.json().catch(() => null);
    const domainDenied = response.status === 403 &&
      /not authorized to send emails from/i.test(detail?.message || '');
    throw new ForwardError('configuration', domainDenied ? 'sender_domain' : 'send_permission');
  }
  if (response.status === 422 || response.status === 400) {
    throw new ForwardError('provider_rejected', 'message_invalid');
  }
  const accepted = await result(response);
  if (typeof accepted.id !== 'string' || !accepted.id) throw new ForwardError('retrying');
  return accepted.id;
}

export async function forwardReceived({ fetcher = fetch, getReceived, inboundId, idempotencyKey,
  from, to, receiveKey, sendKey, stillEligible }) {
  if (!receiveKey || !sendKey || !/@(?:[a-z0-9-]+\.)*snhpinballclub\.com$/i.test(mailbox(from) ?? '')) {
    return { outcome: 'configuration' };
  }
  if (mailbox(to) !== to || /(?:@|\.)(?:snhpinballclub\.com|resend\.app)$/i.test(to)) {
    return { outcome: 'ineligible' };
  }
  const signal = AbortSignal.timeout(45000);
  try {
    const message = await result(await getReceived(inboundId), 'original_unavailable');
    const sender = mailbox(message.from);
    const headers = Object.fromEntries(Object.entries(message.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
    if (Object.hasOwn(headers, loopHeader) || sender?.toLowerCase() === mailbox(from)?.toLowerCase()) {
      return { outcome: 'loop_blocked' };
    }
    if (/report-type\s*=\s*"?delivery-status/i.test(headers['content-type'] ?? '')) return { outcome: 'bounce_received' };

    // Resend's CID representation keeps HTML references and attachment IDs paired.
    const attachments = [];
    let size = 0;
    for (const item of message.attachments ?? []) {
      size += item.size;
      if (!Number.isFinite(size) || size > 28 * 1024 * 1024) throw new ForwardError('provider_rejected');
      const endpoint = '/emails/receiving/' + encodeURIComponent(inboundId) + '/attachments/' + encodeURIComponent(item.id);
      const details = await result(await fetcher(api + endpoint, {
        headers: { Authorization: 'Bearer ' + receiveKey }, signal,
      }), 'original_unavailable');
      const url = new URL(details.download_url);
      if (url.protocol !== 'https:' || url.hostname !== 'cdn.resend.app' || url.username || url.password || url.port) {
        throw new ForwardError('provider_rejected');
      }
      const download = await fetcher(url, { signal, redirect: 'error' });
      if (!download.ok) throw new ForwardError('retrying');
      const bytes = new Uint8Array(await download.arrayBuffer());
      if (bytes.length !== item.size) throw new ForwardError('retrying');
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      }
      attachments.push({
        filename: item.filename || 'attachment',
        content_type: item.content_type,
        content_id: item.content_id?.replace(/^<|>$/g, '') || undefined,
        content: btoa(binary),
      });
    }

    // Recheck eligibility after fetching the original, immediately before sending.
    const eligibility = await stillEligible();
    if (eligibility !== 'ready') return { outcome: eligibility };
    const providerId = await sendForwardPayload(fetcher, sendKey, idempotencyKey, {
      from, to: [to], subject: message.subject || '(No subject)',
      text: message.text ?? undefined,
      html: message.html ?? undefined,
      reply_to: (Array.isArray(message.reply_to) ? message.reply_to.map(mailbox).find(Boolean) : undefined) ?? sender,
      headers: { [loopHeader]: '1' },
      attachments,
    }, signal);
    return { outcome: 'accepted', providerId };
  } catch (error) {
    if (error instanceof ForwardError && error.reason) {
      return { outcome: error.message, reason: error.reason };
    }
    return { outcome: error instanceof ForwardError ? error.message : 'retrying' };
  }
}
