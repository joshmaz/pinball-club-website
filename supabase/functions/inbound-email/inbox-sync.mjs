import { mailbox } from "./forward.mjs";

const addresses = ["info", "support", "webmaster"].map(name => name + "@snhpinballclub.com");
const folders = ["inbox", "archive", "sent", "spam", "trash"];
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const address = value => mailbox(value)?.toLowerCase();
const subject = value => (value || "").replace(/^(?:re:\s*)+/i, "").trim().toLowerCase();

function automated(email) {
  const headers = Object.fromEntries(Object.entries(email.headers ?? {}).map(([k,v]) =>
    [k.toLowerCase(), String(v).trim().toLowerCase()]));
  return ['api','agent'].includes(email.source) || !!headers['x-snh-club-forward'] ||
    (!!headers['auto-submitted'] && !/^no(?:;|$)/.test(headers['auto-submitted'])) ||
    /^(bulk|list|junk|auto_reply)$/.test(headers.precedence ?? '') ||
    /^(?:(?:re|fw|fwd)\s*:\s*)*(?:fw[d]?\s*:|auto(?:matic)?[ -]?(?:reply|response)|out of office|delivery status notification)/i.test(email.subject?.trim() ?? '');
}

export function summarize(thread, emails) {
  if (!uuid.test(thread.id) || !folders.includes(thread.folder) || !emails.length ||
      (thread.email_count !== undefined && thread.email_count !== emails.length)) throw Error("Incomplete thread");
  let inbound;
  const messages = [...emails].sort((a,b) => Date.parse(a.received_at) - Date.parse(b.received_at)).map(email => {
    const { id, direction, received_at: at } = email;
    if (!uuid.test(id) || !["inbound","outbound"].includes(direction) || !Number.isFinite(Date.parse(at))) {
      throw Error("Invalid message metadata");
    }
    if (direction === "inbound") {
      inbound = email;
      return { id, direction, at, sender: email.from, subject: email.subject };
    }
    const targets = (inbound?.reply_to?.length ? inbound.reply_to : [inbound?.from]).map(address).filter(Boolean);
    const recipients = email.to ?? [];
    const candidate = !!inbound && Date.parse(at) > Date.parse(inbound.received_at) &&
      !automated(email) && /^re:/i.test(email.subject || "") &&
      !!subject(inbound.subject) && subject(email.subject) === subject(inbound.subject) &&
      [...recipients, ...(email.cc ?? [])].some(to => targets.includes(address(to)));
    return { id, direction, at, candidate, subject: email.subject, recipients,
      ...(candidate ? { replyToId: inbound.id } : {}) };
  });
  return { id: thread.id, folder: thread.folder, messages };
}

export async function pages(get, path) {
  const result = [], seen = new Set();
  for (;;) {
    const after = result.length ? "&after=" + result.at(-1).id : "";
    const page = await get(path + (path.includes("?") ? "&" : "?") + "limit=100" + after);
    if (!Array.isArray(page.data) || typeof page.has_more !== "boolean" || (page.has_more && !page.data.length)) {
      throw Error("Incomplete page");
    }
    for (const row of page.data) {
      if (!uuid.test(row.id) || seen.has(row.id)) throw Error("Invalid pagination");
      seen.add(row.id);
      result.push(row);
    }
    if (!page.has_more) return result;
  }
}

async function rpc(db, name, args) {
  const { error } = await db.rpc(name, args);
  if (error) throw error;
}

export const inboxEvents = ["inbox.email.received", "inbox.email.sent", "inbox.draft.sent", "inbox.thread.created", "inbox.thread.folder.updated"];

// Fetch current provider state even for delayed webhook deliveries. Never use
// webhook arrival order to decide whether a conversation has been handled.
export async function reconcile(db, key, event, request = fetch) {
  if (!key) throw Error("Missing Inbox credentials");
  const data = event?.data;
  if (event && (!uuid.test(data?.inbox_id) || !uuid.test(data?.thread_id))) throw Error("Invalid event");
  let wait = 0, throttled = false;
  const get = async (path, retry = true) => {
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    const response = await request("https://api.resend.com/inboxes/" + path, {
      headers: { Authorization: "Bearer " + key }, signal: AbortSignal.timeout(6000),
    });
    wait = 200;
    if (response.status === 429 && retry) {
      const seconds = Number(response.headers.get("retry-after") || 1);
      if (seconds > 0 && seconds <= 5) {
        wait = Math.max(wait,seconds*1000);
        return get(path,false);
      }
    }
    throttled = response.status === 429;
    if (!response.ok) throw Error("Inbox request failed");
    return response.json();
  };
  const started = new Date().toISOString();
  const target = event ? await get(data.inbox_id) : null;
  if (event && !addresses.includes(target.email_address)) return;
  if (event && target.id !== data.inbox_id) throw Error("Mismatched inbox");
  // A draft may arrive before the email is accepted. Store only its metadata.
  // Never create a sent message or mark a mailbox stale for an early draft.
  if (event?.type === "inbox.draft.sent" || event?.type === "inbox.email.sent") {
    const draft = event.type === "inbox.draft.sent";
    if (!uuid.test(data.email_id) || (draft && !uuid.test(data.draft_id))) throw Error("Invalid send event");
    await rpc(db, "snh_inbox_send_evidence", {
      p_address: target.email_address, p_thread: data.thread_id, p_email: data.email_id,
      p_source: data.source, p_draft: draft ? data.draft_id : null,
      p_kind: draft ? data.draft?.type ?? null : null,
      p_reply: draft ? data.draft?.reply_to_email_id ?? null : null,
    });
    if (draft) return;
  }
  let failure;
  for (const box of target ? [target.email_address] : addresses) {
    const base = { p_address: box, p_started: started };
    try {
      const inbox = target || await get(encodeURIComponent(box));
      if (inbox.email_address !== box || !uuid.test(inbox.id) || !Number.isSafeInteger(inbox.unread) || inbox.unread < 0) {
        throw Error("Invalid mailbox");
      }
      const path = inbox.id + "/threads";
      const threads = event ? [await get(path + "/" + data.thread_id)] :
        await pages(get, path + "?folders=" + folders.join(","));
      const snapshots = [];
      for (const thread of threads) {
        if (!uuid.test(thread.id) || (event && thread.id !== data.thread_id)) throw Error("Invalid thread");
        const emails = await pages(get, path + "/" + thread.id + "/emails");
        const snapshot = summarize(thread, emails);
        if (event?.type.startsWith("inbox.email.") && !emails.some(m => m.id === data.email_id &&
            m.direction === (event.type === "inbox.email.sent" ? "outbound" : "inbound"))) {
          throw Error("Webhook email is not visible yet");
        }
        snapshots.push(snapshot);
      }
      await rpc(db, "snh_sync_inbox", { ...base, p_threads: snapshots, p_unread: event ? null : inbox.unread });
    } catch (error) {
      await rpc(db, "snh_sync_inbox", { ...base, p_threads: [], p_failed: true });
      failure = error;
      // Leave other boxes stale until the next poll if the team is throttled.
      if (throttled) break;
    }
  }
  if (failure) throw failure;
}
