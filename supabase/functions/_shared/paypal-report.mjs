const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function request(url, options, send, sleep) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let response;
    try {
      response = await send(url, {
        ...options, redirect: "error", signal: AbortSignal.timeout(15000),
      });
    } catch {
      if (attempt === 2) throw new Error("PayPal connection failed");
    }
    if (response?.ok) {
      try {
        return await response.json();
      } catch {
        throw new Error("Invalid PayPal response");
      }
    }
    if (response) {
      await response.body?.cancel();
      const status = response.status;
      if (attempt === 2 || (status !== 429 && status < 500)) {
        throw new Error("PayPal HTTP " + status);
      }
    }
    const retry = response?.headers.get("retry-after");
    const wait = retry ? (Number.isFinite(+retry) ? +retry * 1000 : Date.parse(retry) - Date.now()) : 0;
    if (wait > 30000) throw new Error("PayPal requested a later retry");
    await sleep(Math.max(1000 * 2 ** attempt, wait || 0));
  }
}

function payerDisplayName(name) {
  const clean = value => typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
  const full = clean(name?.alternate_full_name) || clean(name?.full_name)
    || [name?.given_name, name?.middle_name, name?.surname].map(clean).filter(Boolean).join(" ");
  return full ? Array.from(full).slice(0, 256).join("") : null;
}

// Only emit fixed vocabulary on staging. Free text can contain names or contact details.
export function paymentMemo(value, production = false) {
  if (typeof value !== "string") return null;
  const note = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!note) return null;
  if (production) return Array.from(note).slice(0, 1000).join("");
  if (/\b(donat\w*|gift|goodwill)\b/i.test(note)) return "Donation";
  if (/\bmembership\b/i.test(note)) {
    const names = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
    const months = (note.match(/\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/gi) || [])
      .slice(0, 2).map(m => names.find(name => name.toLowerCase() === m.slice(0, 3).toLowerCase()));
    return ["Membership", months.join(" – ")].filter(Boolean).join(" · ");
  }
  if (/\bNEPL\b/i.test(note)) return "League payment";
  if (/\bvisit fee\b/i.test(note)) return "Visit fee";
  return "Note hidden on staging";
}

// Query inclusive whole seconds. Use one second of overlap at internal
// boundaries so fractional timestamps cannot fall between requests.
export async function collectLive({ clientId, secret, start, end, production = false }, send = fetch, sleep = delay) {
  const from = Date.parse(start), through = Date.parse(end);
  const windowMs = 30 * 86400000;
  if (!(through > from && through - from <= 4 * windowMs)) throw new Error("Invalid collection period");
  const unique = new Map();
  let account;
  for (let cursor = from; cursor < through; cursor += windowMs) {
    const rows = await report("https://api-m.paypal.com", {
      clientId, secret, production, start: new Date(cursor), end: new Date(Math.min(through, cursor + windowMs)),
    }, send, sleep);
    for (const row of rows) {
      account ??= row.account;
      if (!account || account !== row.account) throw new Error("Inconsistent PayPal account");
      const key = JSON.stringify([row.account, row.id, row.event, Math.sign(Number(row.gross?.value))]);
      if (unique.has(key) && unique.get(key) !== JSON.stringify(row)) {
        throw new Error("Ambiguous reporting identity");
      }
      unique.set(key, JSON.stringify(row));
    }
  }
  return Array.from(unique.values(), value => JSON.parse(value));
}

export function sandboxReport(config, send = fetch, sleep = delay) {
  return report("https://api-m.sandbox.paypal.com", config, send, sleep);
}

export async function dryRun(args, env, end, send = fetch) {
  const live = args.length === 1 && args[0] === "--live";
  if (args.length && !live) throw new Error("Expected --live or no arguments");
  const prefix = live ? "PAYPAL_LIVE_" : "PAYPAL_SANDBOX_";
  const start = new Date(end.getTime() - 48 * 3600000);
  const clientId = env[prefix + "CLIENT_ID"];
  const secret = env[prefix + "SECRET"];
  if (!clientId || !secret) throw new Error("Missing " + prefix + "CLIENT_ID or " + prefix + "SECRET");
  const rows = await report(live ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com",
    { clientId, secret, start, end }, send, delay);
  return { environment: live ? "live" : "sandbox", start, end, records: rows.length,
    withReference: rows.filter(row => row.reference).length,
    withEmail: rows.filter(row => row.email).length };
}

async function report(base, { clientId, secret, start, end, production = false }, send, sleep) {
  if (!clientId || !secret) throw new Error("Missing PayPal credentials");
  const span = end - start;
  if (!(span > 0 && span <= 31 * 86400000)) throw new Error("Invalid PayPal date range");
  const params = new URLSearchParams({
    start_date: start.toISOString(), end_date: end.toISOString(),
    fields: "transaction_info,payer_info", balance_affecting_records_only: "Y", page_size: "100",
  });
  const auth = await request(base + "/v1/oauth2/token", {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(clientId + ":" + secret),
      "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  }, send, sleep);
  if (typeof auth?.access_token !== "string" || !auth.access_token.trim()) {
    throw new Error("Missing PayPal token");
  }

  const rows = [];
  let total;
  for (let page = 1; ; page++) {
    params.set("page", String(page));
    const batch = await request(base + "/v1/reporting/transactions?" + params, {
      method: "GET", headers: { Authorization: "Bearer " + auth.access_token },
    }, send, sleep);
    total ??= batch?.total_items;
    const entries = batch?.transaction_details ?? (total === 0 ? [] : null);
    if (!Number.isSafeInteger(total) || total < 0 || batch.total_items !== total ||
        batch.page !== page || !Array.isArray(entries) ||
        entries.length !== Math.min(100, total - rows.length) ||
        (batch.total_pages !== Math.ceil(total / 100) && !(total === 0 && batch.total_pages === 1))) {
      throw new Error("Incomplete or inconsistent PayPal report");
    }
    for (const entry of entries) {
      const info = entry?.transaction_info;
      if (!info?.transaction_id || !info.transaction_event_code || !info.transaction_status) {
        throw new Error("Incomplete PayPal transaction");
      }
      // Leave ambiguous identities for reconciliation. Reporting IDs can repeat.
      rows.push({
        id: info.transaction_id, event: info.transaction_event_code, status: info.transaction_status,
        account: batch.account_number, reference: info.paypal_reference_id,
        memo: paymentMemo(info.transaction_note, production),
        payerName: production ? payerDisplayName(entry.payer_info?.payer_name) : null,
        referenceType: info.paypal_reference_id_type, initiated: info.transaction_initiation_date,
        updated: info.transaction_updated_date, gross: info.transaction_amount, fee: info.fee_amount,
        payerId: entry.payer_info?.account_id, email: entry.payer_info?.email_address,
      });
    }
    if (rows.length === total) return rows;
  }
}
