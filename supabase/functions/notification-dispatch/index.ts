import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.56.1";

type Job = {
  id: string;
  lease_id: string;
  kind: string;
  recipient_member_id: string;
  recipient_email: string;
  subject: string;
  body: string;
  template_variables: Record<string, unknown> | null;
};

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function elevatedKey(): string {
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (keys) {
    try {
      const value = JSON.parse(keys).default;
      if (typeof value === "string" && value.startsWith("sb_secret_")) return value;
    } catch { /* use legacy key */ }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
}

function isStagingProject(): boolean {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  try {
    return new URL(supabaseUrl).hostname === "eptbdrwmcwogxcjleudv.supabase.co";
  } catch {
    return false;
  }
}


type ResendTemplatePayload = {
  id: string;
  variables: Record<string, string>;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function escapeHtml(value: string): string {
  const entities: Record<string, string> = {
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  };
  return value.replace(/[&<>"']/g, (character) => entities[character]);
}

function signupNoticeTemplate(kind: string, values: unknown, stagingPreview = false): ResendTemplatePayload | null {
  if (kind !== "member_signup") return null;
  const data = asRecord(values);
  if (!data) return null;
  const value = (key: string) => typeof data[key] === "string" && String(data[key]).trim()
    ? String(data[key]).trim() : "Not provided";
  const name = value("NEW_USER_NAME");
  const email = value("NEW_USER_EMAIL");
  return {
    id: "snhpc-member-signup-alert-v1",
    variables: {
      SUBJECT_PREFIX: stagingPreview ? "[STAGING PREVIEW] " : "",
      PREVIEW_BANNER: stagingPreview
        ? "STAGING PREVIEW — This copy was sent only to the configured test inbox. The queued message remains pending; its intended recipient was not contacted."
        : "",
      NEW_USER_NAME: name,
      NEW_USER_EMAIL: email,
      NEW_USER_NAME_HTML: escapeHtml(name),
      NEW_USER_EMAIL_HTML: escapeHtml(email),
    },
  };
}

function gameChangesTemplate(kind: string, values: unknown, stagingPreview = false): ResendTemplatePayload | null {
  if (kind !== "pinballmap_game_changes") return null;
  const data = asRecord(values);
  if (!data) return null;
  const gameNames = (key: string) => {
    const value = data[key];
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === "string")
      .map((item) => item.trim()).filter(Boolean).slice(0, 100);
  };
  const added = gameNames("ADDED_GAMES");
  const removed = gameNames("REMOVED_GAMES");
  return {
    id: "snhpc-pinballmap-game-changes-v1",
    variables: {
      SUBJECT_PREFIX: stagingPreview ? "[STAGING PREVIEW] " : "",
      PREVIEW_BANNER: stagingPreview
        ? "STAGING PREVIEW — This copy was sent only to the configured test inbox. The queued message remains pending; its intended recipient was not contacted."
        : "",
      ADDED_GAMES_HTML: added.length ? added.map(escapeHtml).join("<br>") : "No games added during this import.",
      REMOVED_GAMES_HTML: removed.length ? removed.map(escapeHtml).join("<br>") : "No games removed during this import.",
    },
  };
}

function onboardingTemplate(kind: string, stagingPreview = false): ResendTemplatePayload | null {
  const aliases: Record<string, string> = {
    member_confirmation_reminder: "snhpc-account-confirmation-reminder-v1",
    member_welcome: "snhpc-member-welcome-v1",
  };
  const id = aliases[kind];
  if (!id) return null;
  const siteRoot = isStagingProject() ? "https://staging.snhpinballclub.com" : "https://snhpinballclub.com";
  return {
    id,
    variables: {
      SUBJECT_PREFIX: stagingPreview ? "[STAGING PREVIEW] " : "",
      PREVIEW_BANNER: stagingPreview
        ? "STAGING PREVIEW — This copy was sent only to the configured test inbox. The queued message remains pending; its intended recipient was not contacted."
        : "",
      SIGNIN_URL: siteRoot + "/signin.html",
      GAMES_URL: siteRoot + "/games.html?view=all",
      EVENTS_URL: siteRoot + "/events.html",
    },
  };
}

function noteCreatedTemplate(kind: string, values: unknown, stagingPreview = false): ResendTemplatePayload | null {
  if (kind !== "club_note_created") return null;
  const data = asRecord(values);
  if (!data || !Array.isArray(data.NOTES)) return null;
  const source = typeof data.SOURCE_LABEL === "string" && data.SOURCE_LABEL.trim()
    ? data.SOURCE_LABEL.trim() : "Website";
  const allNotes = data.NOTES.filter((item): item is Record<string, unknown> =>
    Boolean(item) && typeof item === "object" && !Array.isArray(item));
  const notes = allNotes.slice(0, 100);
  if (!notes.length) return null;
  const omitted = allNotes.length - notes.length;
  const get = (note: Record<string, unknown>, key: string, fallback: string) =>
    typeof note[key] === "string" && String(note[key]).trim()
      ? String(note[key]).trim().slice(0, key === "body" ? 3000 : 300) : fallback;
  const html = notes.map((note) => {
    const title = escapeHtml(get(note, "title", "Untitled Note"));
    const game = escapeHtml(get(note, "game_title", "Club or facility"));
    const details = escapeHtml(get(note, "body", "No details provided")).replace(/\r?\n/g, "<br>");
    const submittedBy = escapeHtml(get(note, "submitted_by", "Not provided"));
    const status = escapeHtml(get(note, "status", "Open"));
    const submittedAt = escapeHtml(get(note, "submitted_at", "Not provided"));
    return '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #d9dee7;margin-top:16px;"><tr><td style="padding:14px 16px;font-family:Arial,Helvetica,sans-serif;font-size:17px;line-height:24px;color:#14243a;font-weight:bold;">' + title + '</td></tr>' +
      '<tr><td style="padding:0 16px 14px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:21px;color:#14243a;"><strong>Game:</strong> ' + game + '<br><strong>Details:</strong> ' + details + '<br><strong>Submitted by:</strong> ' + submittedBy + '<br><strong>Status:</strong> ' + status + '<br><strong>Submitted:</strong> ' + submittedAt + '</td></tr></table>';
  }).join("") + (omitted ? '<p style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:21px;color:#526174;">' + omitted + ' additional Notes from this import are not shown here.</p>' : "");
  const text = notes.map((note) => [
    get(note, "title", "Untitled Note"),
    "Game: " + get(note, "game_title", "Club or facility"),
    "Details: " + get(note, "body", "No details provided"),
    "Submitted by: " + get(note, "submitted_by", "Not provided"),
    "Status: " + get(note, "status", "Open"),
    "Submitted: " + get(note, "submitted_at", "Not provided"),
  ].join("\n")).join("\n\n") + (omitted ? "\n\n" + omitted + " additional Notes from this import are not shown here." : "");
  return {
    id: "snhpc-club-note-created-v1",
    variables: {
      SUBJECT_PREFIX: stagingPreview ? "[STAGING PREVIEW] " : "",
      PREVIEW_BANNER: stagingPreview
        ? "STAGING PREVIEW — This copy was sent only to the configured test inbox. The queued message remains pending; its intended recipient was not contacted."
        : "",
      SOURCE_LABEL: escapeHtml(source),
      NOTE_COUNT: allNotes.length,
      UPDATE_HEADING: allNotes.length === 1 ? "A new Note was added" : allNotes.length + " new Notes were added",
      SOURCE_SUMMARY: "Source: " + escapeHtml(source),
      NOTES_HTML: html,
      NOTES_TEXT: text,
    },
  };
}


function memberChangeTemplate(kind: string, values: unknown, stagingPreview = false): ResendTemplatePayload | null {
  const aliases: Record<string, string> = {
    member_role_granted: "snhpc-member-role-granted-v1",
    member_role_revoked: "snhpc-member-role-revoked-v1",
    full_access_activated: "snhpc-full-access-activated-v1",
    full_access_deactivated: "snhpc-full-access-deactivated-v1",
  };
  const id = aliases[kind];
  if (!id) return null;
  const data = asRecord(values) || {};
  const read = (key: string, fallback: string, max: number) =>
    typeof data[key] === "string" && String(data[key]).trim()
      ? String(data[key]).trim().slice(0, max) : fallback;
  const variables: Record<string, string> = {
    SUBJECT_PREFIX: stagingPreview ? "[STAGING PREVIEW] " : "",
    PREVIEW_BANNER: stagingPreview
      ? "STAGING PREVIEW — This copy was sent only to the configured test inbox. The queued message remains pending; its intended recipient was not contacted."
      : "",
    WEBMASTER_EMAIL: "webmaster@snhpinballclub.com",
    SUPPORT_EMAIL: "support@snhpinballclub.com",
  };
  if (kind === "member_role_granted" || kind === "member_role_revoked") {
    const name = read("ROLE_NAME", "Website role", 100);
    const description = read("ROLE_DESCRIPTION", "Responsibilities depend on the assigned website role.", 600);
    const accessNote = read("ROLE_ACCESS_NOTE", "Review your assigned access in your member profile.", 400);
    Object.assign(variables, {
      ROLE_NAME: name,
      ROLE_NAME_HTML: escapeHtml(name),
      ROLE_DESCRIPTION: description,
      ROLE_DESCRIPTION_HTML: escapeHtml(description),
      ROLE_ACCESS_NOTE: accessNote,
      ROLE_ACCESS_NOTE_HTML: escapeHtml(accessNote),
    });
  }
  return { id, variables };
}

function inboxAlertTemplate(kind: string, values: unknown, stagingPreview: boolean, stagingQueueTest: boolean): ResendTemplatePayload | null {
  if (kind !== "inbound_email") return null;
  const names = asRecord(values)?.MAILBOX_NAMES;
  if (typeof names !== "string" || !/^(Info|Support|Webmaster)(, (Info|Support|Webmaster)){0,2}$/.test(names)) {
    return null; // Older queued alerts retain their plain-text snapshot.
  }
  return {
    id: "snhpc-club-inbox-alert-v1",
    variables: {
      MAILBOX_NAMES: names,
      CLUB_INBOX_URL: (stagingPreview || stagingQueueTest ? "https://staging.snhpinballclub.com" : "https://www.snhpinballclub.com") +
        "/members.html?panel=inbox",
      SUBJECT_PREFIX: stagingPreview ? "[STAGING PREVIEW] " : stagingQueueTest ? "[STAGING TEST] " : "",
      PREVIEW_BANNER: stagingPreview || stagingQueueTest
        ? "This staging copy was sent to the configured test inbox."
        : "",
    },
  };
}

function duesTemplate(kind: string, values: unknown, test: boolean): ResendTemplatePayload | null {
  if (kind !== "dues_digest" && kind !== "dues_import_alert") return null;
  const data = asRecord(values);
  if (!data) return null;
  const layouts = {
    MONTH: { alias: "snhpc-membership-monthly-summary-v1", panel: "member-admin",
      keys: ["MONTH","MEMBERS","PREVIOUS","CHANGE","LINKED","UNLINKED","PENDING","CHECKED_THROUGH"] },
    PENDING: { alias: "snhpc-membership-review-reminder-v1", panel: "member-admin&tab=dues",
      keys: ["PENDING","OLDEST"] },
    STATUS: { alias: "snhpc-paypal-sync-alert-v1", panel: "operations&section=jobs",
      keys: ["STATUS","REASON","LAST_SUCCESS","CHECKED_THROUGH"] },
    RECOVERED: { alias: "snhpc-paypal-sync-recovered-v1", panel: "operations&section=jobs",
      keys: ["RECOVERED","CHECKED_THROUGH","ADDED","UPDATED"] },
  };
  const layout = kind === "dues_digest"
    ? ("MONTH" in data ? layouts.MONTH : layouts.PENDING)
    : ("RECOVERED" in data ? layouts.RECOVERED : layouts.STATUS);
  const variables: Record<string, string> = {
    SUBJECT_PREFIX: test ? "[STAGING TEST] " : "",
    PREVIEW_BANNER: test ? "Staging notification preview" : "",
    ACTION_URL: (test ? "https://staging.snhpinballclub.com" : "https://snhpinballclub.com")
      + "/members.html?panel=" + layout.panel,
  };
  for (const key of layout.keys) {
    const value = data[key];
    if (typeof value !== "number" && typeof value !== "string") return null;
    variables[key] = escapeHtml(String(value));
  }
  return { id: layout.alias, variables };
}

function notificationTemplate(kind: string, values: unknown, stagingPreview = false, stagingQueueTest = false): ResendTemplatePayload | null {
  return duesTemplate(kind, values, stagingPreview || stagingQueueTest)
    || signupNoticeTemplate(kind, values, stagingPreview)
    || gameChangesTemplate(kind, values, stagingPreview)
    || onboardingTemplate(kind, stagingPreview)
    || memberChangeTemplate(kind, values, stagingPreview)
    || noteCreatedTemplate(kind, values, stagingPreview)
    || inboxAlertTemplate(kind, values, stagingPreview, stagingQueueTest);
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return response({ error: "POST required" }, 405);
  const expectedSecret = Deno.env.get("NOTIFICATION_DISPATCH_SECRET");
  if (!expectedSecret || req.headers.get("x-notification-secret") !== expectedSecret) {
    return response({ error: "Unauthorized" }, 401);
  }

  const url = Deno.env.get("SUPABASE_URL");
  const key = elevatedKey();
  if (!url || !key) return response({ error: "Supabase configuration missing" }, 500);
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const request = await req.json().catch(() => ({}));
  if (request && request.action === "send_preview") return sendPreview(db, request.notification_id);
  if (request?.action === "send_synthetic") {
    if (!isStagingProject()) return response({ error: "Synthetic tests are available only in staging" }, 409);
    return dispatch(db, "test");
  }
  const scheduled = req.headers.get("x-notification-scheduled") === "true";
  const run = await db.from("operations_job_runs").insert({ job: "notification_dispatch" }).select("id").single();
  if (run.error) return response({ error: "Could not record job start" }, 503);
  await observeBacklog(db);
  let outcome: Response;
  try {
    outcome = scheduled && (Deno.env.get("NOTIFICATION_DELIVERY_MODE") || "preview") === "test"
      ? response({ mode: "test", sent: 0, skipped: true, reason: "Scheduled dispatch does not send synthetic test emails" })
      : await dispatch(db);
  } catch { outcome = response({ error: "Dispatcher failed unexpectedly" }, 500); }
  await observeBacklog(db);
  const summary = await outcome.clone().json();
  const configuredMode = Deno.env.get("NOTIFICATION_DELIVERY_MODE") || "preview";
  const next = summary.mode === "preview" && summary.next && typeof summary.next === "object" ? summary.next : null;
  const parsedCreatedAt = typeof next?.created_at === "string" ? Date.parse(next.created_at) : NaN;
  const availableAt = typeof next?.available_at === "string" ? Date.parse(next.available_at) : NaN;
  const deadlineAt = next?.delivery_deadline_at === "infinity" ? Infinity
    : typeof next?.delivery_deadline_at === "string" ? Date.parse(next.delivery_deadline_at) : NaN;
  const ageSeconds = Number.isFinite(parsedCreatedAt)
    ? Math.max(0, Math.floor((Date.now() - parsedCreatedAt) / 1000)) : null;
  const preview = next ? {
    kind: typeof next.kind === "string" ? next.kind.slice(0, 80) : "notification",
    subject: typeof next.subject === "string" ? next.subject.slice(0, 180) : "",
    created_at: typeof next.created_at === "string" ? next.created_at : null,
    age_seconds: ageSeconds,
    live_eligible: Number.isFinite(availableAt) && !Number.isNaN(deadlineAt)
      ? availableAt <= Date.now() && deadlineAt > Date.now()
      : null,
  } : null;
  const rawBudget = summary.budget && typeof summary.budget === "object" ? summary.budget : null;
  const safeCount = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
  const budget = rawBudget ? {
    rolling_limit: safeCount(rawBudget.rolling_limit),
    per_run_limit: safeCount(rawBudget.per_run_limit),
    sent_last_24h: safeCount(rawBudget.sent_last_24h),
    in_flight: safeCount(rawBudget.in_flight),
    used: safeCount(rawBudget.used),
    remaining: safeCount(rawBudget.remaining),
    eligible_pending: safeCount(rawBudget.eligible_pending),
    waiting_pending: safeCount(rawBudget.waiting_pending),
    expired_pending: safeCount(rawBudget.expired_pending),
  } : null;
  const safeError = outcome.ok && !summary.failed ? null
    : typeof summary.error === "string" && summary.error.trim()
      ? summary.error.replace(/[\r\n\t]/g, " ").slice(0, 180)
      : "Notification dispatch failed. Check dispatcher logs.";
  const finish = await db.from("operations_job_runs").update({
    finished_at: new Date().toISOString(),
    status: outcome.ok && !summary.failed ? "succeeded" : "failed",
    result: { mode: summary.mode || configuredMode, sent: summary.sent ?? 0,
      canceled: summary.canceled ?? 0, failed: summary.failed ?? 0,
      limited: summary.limited === true, preview, budget },
    error: safeError,
  }).eq("id", run.data.id);
  if (finish.error) return response({ error: "Could not record job completion" }, 503);
  return outcome;
});

async function observeBacklog(db: SupabaseClient): Promise<void> {
  try {
    const { error } = await db.rpc("snh_observe_notification_backlog");
    if (error) console.error("Could not record notification backlog observation", error.code);
  } catch {
    console.error("Could not record notification backlog observation");
  }
}

async function sendPreview(db: SupabaseClient, notificationId: unknown): Promise<Response> {
  if (!isStagingProject()) return response({ error: "Queued-message previews are available only in staging" }, 409);
  if (typeof notificationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(notificationId)) {
    return response({ error: "A valid queued message ID is required" }, 400);
  }
  const testEmail = Deno.env.get("NOTIFICATION_TEST_EMAIL")?.trim();
  const apiKey = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("NOTIFICATION_FROM");
  if (!testEmail || !apiKey || !from) return response({ error: "Staging preview email configuration is missing" }, 409);
  const queued = await db.from("notification_outbox").select("id,kind,subject,body,template_variables,status")
    .eq("id", notificationId).eq("status", "pending").maybeSingle();
  if (queued.error) return response({ error: "Could not load pending notification" }, 503);
  if (!queued.data) return response({ error: "Pending notification was not found" }, 404);
  const queuedSubject = String(queued.data.subject || "Notification");
  const subject = "[STAGING PREVIEW] " + queuedSubject;
  const text = [
    "STAGING PREVIEW — this copy was sent only to the configured test inbox.",
    "The queued message remains pending; its intended recipient was not contacted.",
    "",
    String(queued.data.body || "(No message body was saved.)"),
  ].join("\n");
  const template = notificationTemplate(String(queued.data.kind || ""), queued.data.template_variables, true);
  const result = await send(apiKey, from, testEmail, subject, text,
    "staging-preview-" + notificationId + "-" + crypto.randomUUID(), template || undefined,
    queued.data.kind === "inbound_email" && queuedSubject.startsWith("Club "));
  return response({ sent: result.ok, preview: true, error: result.ok ? undefined : result.error }, result.ok ? 200 : 502);
}

async function dispatch(db: SupabaseClient, mode = Deno.env.get("NOTIFICATION_DELIVERY_MODE") || "preview"): Promise<Response> {
  const isStaging = isStagingProject();
  if (!["preview", "test", "queue_test", "live"].includes(mode)) return response({ mode, error: "Invalid delivery mode" }, 500);
  if (isStaging && mode === "live") {
    return response({ mode, error: "Live delivery is disabled for staging" }, 409);
  }
  if (!isStaging && mode === "queue_test") {
    return response({ mode, error: "Queue test delivery is available only in staging" }, 409);
  }
  // Preview reports only safe metadata for the oldest pending message. Tests use
  // a synthetic payload so they never expose, consume, or repeatedly resend queue content.
  if (mode === "preview") {
    const [queue, status] = await Promise.all([
      db.from("notification_outbox").select("kind,subject,created_at,available_at,delivery_deadline_at")
        .eq("status", "pending").order("created_at").limit(1),
      db.rpc("snh_notification_live_status"),
    ]);
    if (queue.error || status.error || !status.data) return response({ mode, error: "Could not preview queue and live-send budget" }, 500);
    return response({ mode, next: queue.data?.[0] || null, budget: status.data });
  }

  if (mode === "test") {
    const testEmail = Deno.env.get("NOTIFICATION_TEST_EMAIL")?.trim();
    const apiKey = Deno.env.get("RESEND_API_KEY");
    const from = Deno.env.get("NOTIFICATION_FROM");
    if (!testEmail || !apiKey || !from) return response({ mode, error: "Test delivery configuration missing" }, 500);
    const subject = `${isStaging ? "[STAGING TEST]" : "[TEST]"} Notification dispatcher test`;
    const sentAt = new Date().toISOString();
    const text = [
      "This is a synthetic notification dispatcher test.",
      isStaging ? "STAGING ENVIRONMENT. Test delivery." : "Test delivery.",
      "No queued message was read or changed.",
      `Sent at ${sentAt}.`,
    ].join("\n\n");
    const result = await send(apiKey, from, testEmail, subject, text, `test-${crypto.randomUUID()}`);
    return response({ mode, sent: result.ok, synthetic: true, providerId: result.id || null,
      error: result.ok ? undefined : result.error }, result.ok ? 200 : 502);
  }

  const apiKey = Deno.env.get("RESEND_API_KEY");
  const from = Deno.env.get("NOTIFICATION_FROM");
  let route: QueueDeliveryRoute = { mode: "live" };
  if (mode === "queue_test") {
    const inbox = configuredQueueTestInbox();
    if (!inbox) return response({ mode, error: "Queue test requires a single valid test inbox" }, 409);
    route = { mode, inbox };
  }
  if (!apiKey || !from) return response({ mode, error: "Queue delivery configuration missing" }, 500);

  const cleanup = await db.rpc("snh_expire_notification_jobs");
  if (cleanup.error) return response({ mode, error: "Could not expire notification jobs" }, 503);

  const budgetResult = await db.rpc("snh_notification_live_status");
  if (budgetResult.error || !budgetResult.data) return response({ mode, error: "Could not check live-send budget" }, 503);
  const budget = budgetResult.data as { remaining?: number };
  if (!Number.isInteger(budget.remaining) || Number(budget.remaining) < 0) {
    return response({ mode, error: "Live-send budget is unavailable" }, 503);
  }
  const remainingAtStart = Number(budget.remaining);
  if (remainingAtStart === 0) {
    return response({ mode, sent: 0, canceled: 0, failed: 0, limited: true, budget: budgetResult.data });
  }

  let sent = 0;
  let canceled = 0;
  let failed = 0;
  const runLimit = Math.min(10, remainingAtStart);
  for (let i = 0; i < runLimit; i += 1) {
    const claim = await db.rpc("snh_claim_notification");
    if (claim.error) return response({ error: "Could not claim queue", sent, canceled, failed }, 500);
    const job = (claim.data as Job[] | null)?.[0];
    if (!job) break;

    // A confirmation reminder is useful only while the account remains unverified.
    // Fail closed: if Auth state cannot be checked, the lease will expire and retry.
    if (job.kind === "member_confirmation_reminder") {
      const member = await db.from("members").select("user_id").eq("id", job.recipient_member_id).maybeSingle();
      if (member.error) throw new Error("Could not check account confirmation status");
      if (!member.data?.user_id) {
        const canceledResult = await db.rpc("snh_finish_notification", {
          p_id: job.id, p_lease_id: job.lease_id, p_status: "canceled",
          p_provider_id: null, p_error: "Account profile was not found",
        });
        if (canceledResult.error || !canceledResult.data) return response({ error: "Could not record canceled reminder", sent, canceled, failed }, 500);
        canceled++;
        continue;
      }
      const authUser = await db.auth.admin.getUserById(member.data.user_id);
      if (authUser.error) throw new Error("Could not check account confirmation status");
      if (!authUser.data.user || authUser.data.user.email_confirmed_at) {
        const canceledResult = await db.rpc("snh_finish_notification", {
          p_id: job.id, p_lease_id: job.lease_id, p_status: "canceled",
          p_provider_id: null, p_error: authUser.data.user ? "Email was confirmed before the reminder was sent" : "Auth account was not found",
        });
        if (canceledResult.error || !canceledResult.data) return response({ error: "Could not record canceled reminder", sent, canceled, failed }, 500);
        canceled++;
        continue;
      }
    }

    if (job.kind === "dues_digest" || job.kind === "dues_import_alert") {
      const eligible = await db.rpc("snh_dues_notice_eligible", { p_job_id: job.id });
      if (eligible.error) return response({ error: "Could not verify dues notice", sent, canceled, failed }, 503);
      if (eligible.data !== true) {
        const result = await db.rpc("snh_finish_notification", {
          p_id: job.id, p_lease_id: job.lease_id, p_status: "canceled",
          p_provider_id: null, p_error: "Dues notice is out of date or recipient is no longer eligible",
        });
        if (result.error || !result.data) return response({ error: "Could not cancel dues notice", sent, canceled, failed }, 500);
        canceled++;
        continue;
      }
    }

    if (job.kind === "inbound_email") {
      const eligible = await db.rpc("snh_inbox_alert_still_needed", { p_job_id: job.id });
      if (eligible.error) return response({ error: "Could not verify Club Inbox alert", sent, canceled, failed }, 503);
      if (!eligible.data) {
        const result = await db.rpc("snh_finish_notification", {
          p_id: job.id, p_lease_id: job.lease_id, p_status: "canceled",
          p_provider_id: null, p_error: "Inbox message was reviewed or its alert recipient changed",
        });
        if (result.error || !result.data) return response({ error: "Could not record canceled inbox alert", sent, canceled, failed }, 500);
        canceled++;
        continue;
      }
    }

    const template = notificationTemplate(job.kind, job.template_variables, false, route.mode === "queue_test");
    const result = await sendQueued(apiKey, from, job, template || undefined, route);
    const status = result.ok ? "sent" : "failed";
    const providerId = result.id || null;
    const failure = result.error || null;
    const finish = await db.rpc("snh_finish_notification", {
      p_id: job.id, p_lease_id: job.lease_id, p_status: status,
      p_provider_id: providerId, p_error: failure,
    });
    if (finish.error || !finish.data) return response({ error: "Could not record delivery result", sent, canceled, failed }, 500);
    if (status === "sent") sent++;
    else failed++;
  }
  const refreshedBudget = await db.rpc("snh_notification_live_status");
  const finalBudget = !refreshedBudget.error && refreshedBudget.data ? refreshedBudget.data : {
    ...budgetResult.data,
    sent_last_24h: Number(budgetResult.data.sent_last_24h || 0) + sent,
    used: Number(budgetResult.data.used || 0) + sent,
    remaining: Math.max(0, remainingAtStart - sent),
  };
  return response({ mode, sent, canceled, failed,
    limited: Number(finalBudget.remaining || 0) === 0, budget: finalBudget });
}

function configuredQueueTestInbox(): string | null {
  const value = Deno.env.get("NOTIFICATION_TEST_EMAIL")?.trim();
  if (!value || value.length > 254) return null;
  const match = /^([a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*)@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.exec(value);
  return match && match[1].length <= 64 ? value : null;
}

type QueueDeliveryRoute = { mode: "queue_test"; inbox: string } | { mode: "live" };

function sendQueued(apiKey: string, from: string, job: Job, template: ResendTemplatePayload | undefined,
  route: QueueDeliveryRoute) {
  const useQueuedSubject = job.kind === "inbound_email" && job.subject.startsWith("Club ");
  if (route.mode === "queue_test") {
    const subject = useQueuedSubject ? "[STAGING TEST] " + job.subject : job.subject;
    return send(apiKey, from, route.inbox, subject, job.body, `staging-queue-test/${job.id}`, template, useQueuedSubject);
  }
  return send(apiKey, from, job.recipient_email, job.subject, job.body, job.id, template, useQueuedSubject);
}

async function send(apiKey: string, from: string, to: string, subject: string,
  text: string, idempotencyKey: string, template?: ResendTemplatePayload, useQueuedSubject = false): Promise<{ ok: boolean; id?: string; error?: string }> {
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        from,
        to: [to],
        reply_to: "support@snhpinballclub.com",
        ...(template ? { template, ...(useQueuedSubject ? { subject } : {}) } : { subject, text }),
      }),
    });
    if (!res.ok) return { ok: false, error: `Resend HTTP ${res.status}` };
    const data = await res.json();
    return { ok: true, id: data.id };
  } catch {
    return { ok: false, error: "Resend request failed" };
  }
}
