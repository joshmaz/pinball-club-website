import { isFeatureEnabled } from "../_shared/feature-flags.mjs";
import { deleteAlias, syncRoutes } from "../_shared/directory-routing.mjs";
import { loadInboxFixtures } from "../inbound-email/inbox-fixture.mjs";
import { sendInboundSample } from "../inbound-email/send-sample.ts";
import { forwardReceived, mailbox } from "../inbound-email/forward.mjs";
import { getInboundSample } from "../inbound-email/samples.mjs";
import { getReceivedEmail } from "../inbound-email/provider.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.56.1";
import { getMatchplay } from "../matchplay-event-review/provider.mjs";
import { saveSnapshotSource } from "./snapshot-source.ts";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors,
    "Content-Type": "application/json", "Cache-Control": "no-store" } });
}
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const aliasAddress = /^[a-z0-9][a-z0-9._-]{0,63}@snhpinballclub\.com$/;

function serviceKey() {
  try { const key = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default; if (key) return key; }
  catch { /* legacy configuration */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
}
// Only aggregated counts leave Cloudflare. Both requests use the club zone.
async function forwardingAnalytics() {
  const token = Deno.env.get("CLOUDFLARE_FORWARDING_ANALYTICS_TOKEN");
  if (!token) return { enabled: null, days: null };
  const zone = "6416f7358946cbc778fb87020ba75152";
  const now = new Date();
  const days = Array.from({length: 30}, (_, i) => ({
    date: new Date(now.getTime() - (29 - i) * 86400000).toISOString().slice(0, 10),
    forwarded: 0, failed: 0, rejected: 0, dropped: 0,
  }));
  async function request(path: string, body?: object) {
    const response = await fetch("https://api.cloudflare.com/client/v4" + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Cloudflare unavailable");
    const payload = await response.json();
    if (payload.success === false || payload.errors?.length) throw new Error("Cloudflare unavailable");
    return payload;
  }

  const [routing, analytics] = await Promise.allSettled([
    request("/zones/" + zone + "/email/routing"),
    request("/graphql", {
      query: `query ($zone: string!, $start: Date!, $end: Date!) {
        viewer { zones(filter: {zoneTag: $zone}) {
          emailRoutingAdaptiveGroups(limit: 1000, filter: {
            date_geq: $start, date_leq: $end, eventType: "incoming"
          }) { count dimensions { date status action } }
        } }
      }`,
      variables: { zone, start: days[0].date, end: days[29].date },
    }),
  ]);
  const enabled = routing.status === "fulfilled" ? routing.value.result?.enabled : null;
  const groups = analytics.status === "fulfilled"
    ? analytics.value.data?.viewer?.zones?.[0]?.emailRoutingAdaptiveGroups : null;
  const status = { enabled: typeof enabled === "boolean" ? enabled : null };
  if (!Array.isArray(groups) || groups.length >= 1000) return { ...status, days: null };
  for (const { count, dimensions } of groups) {
    const day = days.find(row => row.date === dimensions?.date);
    if (!day || !Number.isSafeInteger(count) || count < 0) return { ...status, days: null };
    switch (dimensions.status) {
      case "delivered": if (dimensions.action === "forward") day.forwarded += count; break;
      case "deliveryFailed":
      case "failed": day.failed += count; break;
      case "rejected": day.rejected += count; break;
      case "dropped": day.dropped += count; break;
    }
  }
  return { ...status, days, checkedAt: now.toISOString() };
}

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ error: "POST required" }, 405);
  try {
    const bearer = req.headers.get("Authorization") || "";
    if (!bearer.startsWith("Bearer ")) return json({ error: "Sign in required" }, 401);
    const url = Deno.env.get("SUPABASE_URL") || "";
    const db = createClient(url, serviceKey(), { auth: { persistSession: false } });
    const { data: auth, error } = await db.auth.getUser(bearer.slice(7));
    if (error || !auth.user) return json({ error: "Invalid session" }, 401);
    const body = await req.json();
    const { action } = body;
    const roles = await db.from("members").select("member_roles!inner(role_slug)")
      .eq("user_id", auth.user.id).in("member_roles.role_slug", ["club_admin", "inbox_member"])
      .maybeSingle();
    const assigned = roles.data?.member_roles ?? [];
    const clubAdmin = assigned.some(role => role.role_slug === "club_admin");
    const inboxAction = ["inbound_list", "inbound_preview", "inbound_review", "inbound_alert_settings"].includes(action);
    const inboxMember = assigned.some(role => role.role_slug === "inbox_member");
    if (roles.error || (!clubAdmin && !(inboxMember && (inboxAction || action === "alias_directory")))) {
      return json({ error: "Access denied" }, 403);
    }
    const staging = new URL(url).hostname === "eptbdrwmcwogxcjleudv.supabase.co";
    if (action === "cloudflare_forwarding") return json(await forwardingAnalytics());
    if (action === "snapshot_source_save") {
      const production = new URL(url).hostname === "dawypferbucqanrkcdkj.supabase.co";
      if ((!staging && !production) || !clubAdmin) return json({ error: "Website Administrator access required." }, 403);
      if (!["database-first", "json-first"].includes(body.mode) ||
          typeof body.revision !== "string" || !uuid.test(body.revision)) {
        return json({ error: "Choose a source and reload the current revision." }, 400);
      }
      const environment = staging ? "staging" : "production";
      const { status, error, preference } = await saveSnapshotSource(environment, body.mode, body.revision);
      if (error) return json({ error }, status);
      console.info("snapshot_source", JSON.stringify({ environment, actor: auth.user.id, mode: body.mode, revision: preference.revision }));
      return json({ preference });
    }
    // The existing RPC calls the external-edit capability p_webmaster.
    const liveRoutes = url === "https://dawypferbucqanrkcdkj.supabase.co";
    if (action === "alias_preview" || action === "alias_sync") {
      if (!clubAdmin || !liveRoutes) return json({ error: "Live routing requires a production administrator." }, 403);
      try {
        return json({ routing: await syncRoutes(db, action === "alias_sync") });
      } catch {
        return json({ error: "Cloudflare sync is busy or unavailable. Retry shortly." }, 503);
      }
    }
    if (action === "alias_directory") {
      const result = await db.rpc("snh_alias_directory", { p_edit: clubAdmin, p_webmaster: clubAdmin });
      if (clubAdmin && !result.error && liveRoutes) {
        const state = await db.rpc("snh_routing_snapshot", { p_owner: null });
        if (state.error) return json({ error: "Routing status unavailable." }, 503);
        const rows = state.data || [];
        result.data.routing = Object.fromEntries(rows.map((r: {address:string,status:string}) => [r.address,r.status]));
        result.data.checked = rows[0]?.checked;
        result.data.live = true;
      }
      if (clubAdmin && staging && !result.error) {
        result.data.routing = Object.fromEntries(result.data.aliases.map(
          (a: {address:string,enabled:boolean}) => [a.address,a.enabled ? "simulated" : "disabled"]));
      }
      return result.error ? json({ error: "Could not load Address Directory." }, 503) : json(result.data);
    }
    if (action === "alias_save" || action === "alias_delete") {
      const address = typeof body.address === "string" ? body.address.trim().toLowerCase() : "";
      const revision = body.revision ?? null;
      if (mailbox(address) !== address || !aliasAddress.test(address) || /^(info|support|webmaster)@/.test(address) ||
        (revision !== null && (typeof revision !== "string" || !uuid.test(revision)))) {
        return json({ error: "Choose a valid alias address." }, 400);
      }
      if (action === "alias_delete") {
        if (!revision || (!liveRoutes && !staging)) return json({ error: "Reload the Address Directory." }, 409);
        try {
          await deleteAlias(db, address, revision, auth.user.id, Deno.env);
          return json({ ok: true });
        } catch {
          return json({ error: "Deletion could not be confirmed. Reload the directory and check the routing status before retrying." }, 409);
        }
      }
      const destination = body.destination ?? null;
      const member = body.member_id ?? null;
      const label = typeof body.label === "string" ? body.label.trim() : null;
      if ((destination !== null && (typeof destination !== "string" ||
        (destination !== "" && mailbox(destination) !== destination) || !label || label.length > 80 || label.includes("@"))) ||
        (member !== null && (typeof member !== "string" || !uuid.test(member))) ||
        typeof body.enabled !== "boolean") {
        return json({ error: "Choose one eligible member or enter one external email and a directory label." }, 400);
      }
      const saved = await db.rpc("snh_save_alias", {
        p_address: address, p_member: member, p_destination: destination,
        p_label: destination === null ? null : label, p_enabled: body.enabled,
        p_confirm: false, p_revision: revision, p_actor: auth.user.id, p_webmaster: clubAdmin,
      });
      if (saved.error || !saved.data) return json({ error: "Alias could not be saved. Check the route and reload the directory." }, 409);
      if (liveRoutes) {
        try {
          const routes = await syncRoutes(db,true);
          return json({ ok:true, status:routes[address] });
        } catch {
          return json({ ok:true, status:"queued" });
        }
      }
      return json({ ok: true });
    }
    if (action === "inbound_alert_settings") {
      const settings = await db.rpc("snh_inbox_alert_settings", { p_editable: clubAdmin });
      if (settings.error) return json({ error: "Alert settings could not load." }, 503);
      return json(settings.data);
    }
    if (action === "inbound_set_alert_recipient") {
      const memberId = body.member_id;
      if (typeof body.address !== "string" || (memberId !== null &&
        (typeof memberId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(memberId)))) {
        return json({ error: "Choose a mailbox and an eligible member." }, 400);
      }
      const result = await db.rpc("snh_set_inbox_alert_recipient", {
        p_address: body.address, p_member_id: memberId,
      });
      if (result.error) return json({ error: "Alert settings could not be saved." }, 503);
      if (!result.data) return json({ error: "That mailbox or member is no longer eligible." }, 409);
      return json({ ok: true });
    }
    const token = (Deno.env.get("MATCHPLAY_API_TOKEN") || "").trim();
    if (action === "inbound_send_sample") {
      if (!staging) return json({ error: "Synthetic email is available only in staging." }, 409);
      const secret = Deno.env.get("RESEND_INBOUND_WEBHOOK_SECRET");
      if (!secret) return json({ error: "The staging signing secret is missing." });
      const response = await sendInboundSample(url, body.kind, secret);
      if (!response) return json({ error: "Choose a sample email." });
      if (!response.ok) return json({ error: "The staging webhook rejected the sample." });
      return json({ ok: true });
    }
    if (action === "inbound_forward_unassigned") {
      const destination = typeof body.destination === "string" ? body.destination.trim() : "";
      if (!Number.isSafeInteger(body.id) || body.id < 1 || body.confirmed !== true ||
        mailbox(destination) !== destination || /(?:@|\.)(?:snhpinballclub\.com|resend\.app)$/i.test(destination)) {
        return json({ error: "Confirm one valid external email address." }, 400);
      }
      const from = Deno.env.get("EMAIL_FORWARD_FROM");
      const receiveKey = Deno.env.get("RESEND_INBOUND_API_KEY");
      const sendKey = Deno.env.get("RESEND_API_KEY");
      if (!staging && (!receiveKey || !sendKey ||
        !/@(?:[a-z0-9-]+\.)*snhpinballclub\.com$/i.test(mailbox(from) || ""))) {
        return json({ error: "Nothing was sent. Ask the site administrator to check the forwarding sender and Resend keys before retrying." }, 503);
      }
      const claim = await db.rpc("snh_claim_inbox_rescue", {
        p_id: body.id, p_actor: auth.user.id, p_destination: destination,
      });
      if (claim.error || !claim.data) return json({ error: "Could not start the forward." }, 503);
      if (claim.data.outcome === "already_forwarded") return json({ ok: true });
      if (claim.data.outcome !== "claimed") {
        const messages: Record<string, string> = {
          unavailable: "This message is no longer unassigned or is unavailable.",
          in_progress: "A forward is already in progress. Refresh the inbox before trying again.",
          destination_changed: "Retry using the same destination you originally confirmed.",
          closed: "This message cannot be retried. Check the previous outcome in the audit log.",
          invalid_destination: "Enter a valid external email address.",
        };
        return json({ error: messages[claim.data.outcome] ?? "The forward is unavailable." }, 409);
      }
      // Staging only simulates a forward for a synthetic inbound ID.
      const result = staging
        ? { outcome: getInboundSample(claim.data.resend_id) ? "fixture" : "original_unavailable", providerId: undefined }
        : await forwardReceived({
          getReceived: getReceivedEmail, inboundId: claim.data.resend_id,
          idempotencyKey: "club-inbox-rescue/" + claim.data.resend_id,
          from, to: destination, receiveKey, sendKey,
          stillEligible: async () => {
            const current = await db.rpc("snh_unassigned_inbox", { p_id: body.id }).select("id").maybeSingle();
            if (current.error) throw current.error;
            return current.data ? "ready" : "route_changed";
          },
        });
      const reason = 'reason' in result ? result.reason : undefined;
      if (reason) console.warn('inbox_rescue_failed', { id: body.id, reason });
      const recorded = await db.rpc("snh_finish_inbox_rescue", {
        p_id: body.id, p_lease: claim.data.lease, p_outcome: result.outcome, p_provider: result.providerId ?? null,
      });
      if (recorded.error || !recorded.data) {
        return json({ error: "Could not record the outcome. Refresh and retry using the same destination." }, 503);
      }
      if (result.outcome === "accepted" || result.outcome === "fixture") return json({ ok: true, fixture: staging });
      if (result.outcome === "original_unavailable") return json({ error: "Resend no longer has the original message." }, 409);
      if (result.outcome === "retrying") return json({ error: "Acceptance is unconfirmed. Retry using the same destination." }, 503);
      if (reason === 'sender_domain') return json({ error: "Resend denied the forwarding sender domain. Ask the site administrator to match the sender address to the sending key’s allowed domain and reopen this forward." }, 503);
      if (reason === 'send_permission') return json({ error: "Resend denied send access. Ask the site administrator to check the sending key and reopen this forward." }, 503);
      if (reason === 'message_invalid') return json({ error: "Resend rejected the forwarded message format. Ask the site administrator to check the send request in Resend." }, 409);
      const explanations: Record<string, string> = {
        loop_blocked: "Forwarding stopped to prevent a mail loop.",
        bounce_received: "Delivery failure notices cannot be forwarded.",
        route_changed: "Routing changed while forwarding. Refresh the inbox.",
        provider_rejected: "The provider or attachment checks rejected the forward. Ask the site administrator to check the Resend logs.",
        configuration: "The forwarding configuration is incomplete. Contact the site administrator.",
      };
      return json({ error: explanations[result.outcome] || "Forwarding stopped. Check the message and the audit log." }, 409);
    }
    const mirror = (action === "inbound_list" || action === "inbound_sync_fixture" || action === "inbound_preview") &&
      body.threads === true && (staging || Deno.env.get("INBOX_SYNC_MODE") === "live") &&
      await isFeatureEnabled(db, "inbox_threads");
    if (action === "inbound_sync_fixture") {
      if (!staging || !clubAdmin || !mirror) return json({ error: "Staging only." }, 403);
      await loadInboxFixtures(db, url, body.failed === true);
      return json({ ok: true });
    }
    if (action === "inbound_list") {
      const attention = ["pending", "message", "reply", "unknown"];
      const unassigned = body.unassigned === true;
      const before = Number.isSafeInteger(body.before) && body.before > 0 ? body.before : null;
      if (mirror) {
        const { data, error } = await db.rpc(body.sentMail === true ? "snh_inbox_conversations" : "snh_inbox_page", {
          p_attention: !unassigned && body.attention === true, p_unassigned: unassigned, p_before: before,
          p_key: typeof body.beforeAddress === "string" ? body.beforeAddress : "",
        });
        if (error || !data) return json({ error: "Inbox sync unavailable." }, 503);
        return json({ ...data, rows: data.rows.slice(0, 50), more: data.rows.length > 50,
          canForward: unassigned && clubAdmin, canRunFixtures: staging && clubAdmin, fixtures: staging });
      }
      const fields = "id,sender,recipients,subject,received_at,classification,reviewed_at,forwarded_at";
      let query = db.from("snh_inbound_email").select(fields)
        .order("id", { ascending: false }).limit(51);
      if (body.attention === true) query = query.is("reviewed_at", null).is("forwarded_at", null).in("classification", attention);
      if (before) query = query.lt("id", before);
      const [page, count] = await Promise.all([
        unassigned ? db.rpc("snh_unassigned_inbox", { p_before: before }).select(fields)
          .order("id", { ascending: false }) : query,
        db.from("snh_inbound_email").select("id", { count: "exact", head: true })
          .is("reviewed_at", null).is("forwarded_at", null).in("classification", attention),
      ]);
      if (page.error || count.error) return json({ error: "Inbound mail could not load." }, 503);
      return json({ rows: page.data.slice(0, 50), more: page.data.length > 50, attention: count.count, canForward: unassigned && clubAdmin, canSendSample: staging && clubAdmin });
    }
    if (action === "inbound_preview" && body.previewRef != null) {
      if (!mirror || typeof body.previewRef !== "string" || !/^[a-f0-9]{64}$/.test(body.previewRef)) {
        return json({ error: "Message unavailable." }, 403);
      }
      const { data: item, error } = await db.rpc("snh_sent_preview", { p_ref: body.previewRef });
      if (error || !item || !uuid.test(item.thread) || !uuid.test(item.email)) {
        return json({ error: "Message unavailable." }, 404);
      }
      if (staging) {
        const samples: Record<string, string> = {
          "02": "Yes, visitors are welcome on Saturday.",
          "03": "Saturday works for us. Can you make it?",
          "04": "Forwarding this question for your team to review.",
          "08": "Would you like to visit the club this weekend?",
          "09": "Can you join us for a tour on Saturday?",
        };
        const match = /^5a6a9a10-4f27-4b10-2358-0000000000(\d{2})$/.exec(item.email);
        return match && samples[match[1]] ? json({ text: samples[match[1]] }) : json({ error: "Sample unavailable." });
      }
      const key = Deno.env.get("RESEND_INBOX_API_KEY") || Deno.env.get("RESEND_INBOUND_API_KEY");
      if (!key) return json({ error: "Resend preview is temporarily unavailable." }, 503);
      try {
        const response = await fetch("https://api.resend.com/inboxes/" + encodeURIComponent(item.address) +
          "/threads/" + item.thread + "/emails/" + item.email, {
          headers: { Authorization: "Bearer " + key }, signal: AbortSignal.timeout(8000),
        });
        if (response.status === 404) return json({ error: "Resend no longer has this message." });
        if (!response.ok) throw Error("Provider unavailable");
        const mail = await response.json();
        if (mail.id !== item.email || mail.direction !== "outbound") throw Error("Unexpected message");
        return json({ text: typeof mail.text === "string" ? mail.text.slice(0, 50000) : "" });
      } catch {
        return json({ error: "Resend preview is temporarily unavailable." }, 503);
      }
    }
    if (action === "inbound_preview" || action === "inbound_review") {
      if (!Number.isSafeInteger(body.id) || body.id < 1) return json({ error: "Invalid message ID." }, 400);
      if (action === "inbound_review") {
        const result = await db.from("snh_inbound_email")
          .update({ reviewed_at: new Date().toISOString(), reviewed_by: auth.user.id })
          .eq("id", body.id).is("reviewed_at", null);
        if (result.error) return json({ error: "Review could not be saved." }, 503);
        return json({ ok: true });
      }
      const result = await db.from("snh_inbound_email")
        .select("resend_id").eq("id", body.id).maybeSingle();
      if (result.error || !result.data) return json({ error: "Message unavailable." });
      try {
        const response = await getReceivedEmail(result.data.resend_id);
        if (response.status === 404) return json({ error: "Resend no longer has this message." });
        if (!response.ok) return json({ error: "Resend preview is temporarily unavailable." });
        const mail = await response.json();
        return json({ text: typeof mail.text === "string" ? mail.text.slice(0, 50000) : "" });
      } catch {
        return json({ error: "Resend preview is temporarily unavailable." });
      }
    }
    if (action === "configuration") {
      const { data: budget } = await db.rpc("snh_notification_live_status");
      return json({
        providers: [
          { provider: "opdb", configured: Boolean(Deno.env.get("OPDB_REFERENCE_SYNC_SCHEDULER_SECRET")), test_supported: false,
            note: "Weekly validated V2 archive and IPDB crosswalk. Run history and freshness are in Jobs.",
            scheduler_configured: Boolean(Deno.env.get("OPDB_REFERENCE_SYNC_SCHEDULER_SECRET")) },
          { provider: "ipdb", configured: Boolean(Deno.env.get("IPDB_REFERENCE_SYNC_SCHEDULER_SECRET")), test_supported: false,
            note: "Monthly checked JSON reference archive for AI enrichment. Jobs shows the IPDB refresh date and import status.",
            scheduler_configured: Boolean(Deno.env.get("IPDB_REFERENCE_SYNC_SCHEDULER_SECRET")) },
          { provider: "kineticist", configured: true, test_supported: false,
            note: "On-demand game lookup by exact OPDB ID. Game responses are cached for 24 hours." },
          { provider: "pintips", configured: Boolean(Deno.env.get("PINTIPS_IMPORT_SCHEDULER_SECRET")), test_supported: false, note: "Daily export import. Manual refresh is in Games; counts are in Jobs." },
          { provider: "matchplay", configured: Boolean(token), test_supported: true },
          { provider: "ifpa", configured: null, test_supported: false, note: "Adapter not connected" },
          { provider: "pinballmap", configured: Boolean(Deno.env.get("PINBALLMAP_API_TOKEN")), test_supported: false,
            note: "Imports club activity and machine details. Run history and manual import are in Jobs.",
            scheduler_configured: Boolean(Deno.env.get("PINBALLMAP_INGEST_SCHEDULER_SECRET")) },
        ],
        dispatcher: { configured: Boolean(Deno.env.get("NOTIFICATION_DISPATCH_SECRET")),
          mode: Deno.env.get("NOTIFICATION_DELIVERY_MODE") || "preview",
          live_per_run_limit: budget?.per_run_limit ?? null, live_rolling_24h_limit: budget?.rolling_limit ?? null,
          is_staging: new URL(url).hostname === "eptbdrwmcwogxcjleudv.supabase.co",
          preview_email_configured: Boolean(Deno.env.get("NOTIFICATION_TEST_EMAIL") && Deno.env.get("RESEND_API_KEY") && Deno.env.get("NOTIFICATION_FROM")) },
      });
    }
    if (action === "set_ai_usage_budget") {
      const monthlyLimitUsd = Number(body.monthlyLimitUsd);
      if (!Number.isFinite(monthlyLimitUsd) || monthlyLimitUsd < 0 || monthlyLimitUsd > 100) {
        return json({ error: "Choose a monthly AI limit from $0 to $100." }, 400);
      }
      const userDb = createClient(url, serviceKey(), {
        global: { headers: { Authorization: bearer } },
        auth: { persistSession: false },
      });
      const { error: budgetError } = await userDb.rpc("snh_ai_usage_set_budget", { p_limit_usd: monthlyLimitUsd });
      if (budgetError) return json({ error: "Could not update the AI spending limit." }, 503);
      return json({ ok: true, message: "Monthly AI spending limit updated." });
    }
    if (action === "run_opdb_reference_sync") {
      const schedulerSecret = Deno.env.get("OPDB_REFERENCE_SYNC_SCHEDULER_SECRET") || "";
      const serviceRoleKey = serviceKey();
      if (!schedulerSecret || !serviceRoleKey) return json({ error: "OPDB reference sync is not configured." }, 409);
      try {
        const response = await fetch(`${url.replace(/\/+$/, "")}/functions/v1/opdb-reference-sync`, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(290_000),
          headers: {
            "Content-Type": "application/json",
            "apikey": serviceRoleKey,
            "Authorization": `Bearer ${serviceRoleKey}`,
            "x-opdb-reference-sync-secret": schedulerSecret,
          },
          body: "{}",
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) return json({ error: result.error || "OPDB refresh failed. Check Jobs for its safe error summary." }, response.status);
        return json(result);
      } catch {
        return json({ error: "OPDB refresh timed out or could not be reached. Check Jobs before retrying." }, 503);
      }
    }
    if (action === "run_ipdb_reference_sync") {
      const schedulerSecret = Deno.env.get("IPDB_REFERENCE_SYNC_SCHEDULER_SECRET") || "";
      const serviceRoleKey = serviceKey();
      if (!schedulerSecret || !serviceRoleKey) return json({ error: "IPDB reference sync is not configured." }, 409);
      try {
        const response = await fetch(`${url.replace(/\/+$/, "")}/functions/v1/ipdb-reference-sync`, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(290_000),
          headers: {
            "Content-Type": "application/json",
            "apikey": serviceRoleKey,
            "Authorization": `Bearer ${serviceRoleKey}`,
            "x-ipdb-reference-sync-secret": schedulerSecret,
          },
          body: "{}",
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) return json({ error: result.error || "IPDB refresh failed. Check Jobs for its safe error summary." }, response.status);
        return json({ ok: true, message: result.unchanged ? "IPDB export is unchanged; no download was needed." : "IPDB reference archive refreshed." });
      } catch {
        return json({ error: "IPDB refresh timed out or could not be reached. Check Jobs before retrying." }, 503);
      }
    }
    if (action === "test_matchplay") {
      if (!token) return json({ error: "Match Play is not configured" }, 409);
      const started = Date.now();
      const id = { provider: "matchplay", resource_type: "connection_test" };
      const attempt = await db.from("integration_status").upsert({ ...id, last_attempt_at: new Date(started).toISOString() });
      if (attempt.error) return json({ error: "Could not record connection test" }, 503);
      let ok = false;
      try { const payload = await getMatchplay("users/profile", token); ok = Boolean(payload?.data?.userId || payload?.userId); }
      catch { /* Return only a fixed safe summary, never a provider response. */ }
      const completed = new Date().toISOString();
      const status = await db.from("integration_status").upsert({ ...id, latency_ms: Date.now() - started,
        ...(ok ? { last_success_at: completed } : { last_error_at: completed, last_error: "Connection test failed" }) });
      if (status.error) return json({ error: "Could not record connection test result" }, 503);
      return json({ ok, message: ok ? "Connection successful" : "Connection test failed. Check provider configuration." });
    }
    if (action === "clear_staging_notification_queue") {
      if (new URL(url).hostname !== "eptbdrwmcwogxcjleudv.supabase.co") {
        return json({ error: "Queue clearing is available only in staging." }, 409);
      }
      const cleared = await db.rpc("snh_operations_clear_staging_notifications", {
        p_actor_user_id: auth.user.id,
      });
      if (cleared.error) return json({ error: "Could not clear staging notification queue." }, 503);
      const count = Number(cleared.data);
      if (!Number.isSafeInteger(count) || count < 0) return json({ error: "Invalid queue cleanup result." }, 503);
      return json({ ok: true, count, message: "Canceled " + count + " pending staging notification" + (count === 1 ? "." : "s.") });
    }
    if (action === "send_notification_preview") {
      if (new URL(url).hostname !== "eptbdrwmcwogxcjleudv.supabase.co") {
        return json({ error: "Queued-message preview sending is available only in staging." }, 409);
      }
      const notificationId = body.notificationId;
      if (typeof notificationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(notificationId)) {
        return json({ error: "A valid queued message ID is required." }, 400);
      }
      const secret = Deno.env.get("NOTIFICATION_DISPATCH_SECRET");
      if (!secret) return json({ error: "Dispatcher is not configured." }, 409);
      const userDb = createClient(url, serviceKey(), { global: { headers: { Authorization: bearer } }, auth: { persistSession: false } });
      const audit = await userDb.rpc("snh_operations_notification_preview_request", { p_id: notificationId });
      if (audit.error) return json({ error: "Only a pending message can be previewed." }, 409);
      try {
        const response = await fetch(`${url.replace(/\/+$/, "")}/functions/v1/notification-dispatch`, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(60000),
          headers: { "Content-Type": "application/json", "x-notification-secret": secret },
          body: JSON.stringify({ action: "send_preview", notification_id: notificationId }),
        });
        if (!response.ok) return json({ error: "Could not send staging preview. Check Resend configuration and dispatcher logs." }, response.status);
        const result = await response.json().catch(() => ({}));
        if (result.sent !== true) return json({ error: "Staging preview was not sent. Check Resend configuration and dispatcher logs." }, 502);
        return json({ ok: true, message: "Preview sent to the configured staging test inbox. The queued message remains pending." });
      } catch {
        return json({ error: "Staging preview timed out or could not be reached. Check Resend logs before retrying." }, 503);
      }
    }
    if (action === "dispatch") {
      const secret = Deno.env.get("NOTIFICATION_DISPATCH_SECRET");
      if (!secret) return json({ error: "Dispatcher is not configured" }, 409);
      // User-scoped RPC records the authenticated actor before any mail can be sent.
      const userDb = createClient(url, serviceKey(), { global: { headers: { Authorization: bearer } }, auth: { persistSession: false } });
      const audit = await userDb.rpc("snh_operations_dispatch_request");
      if (audit.error) return json({ error: "Could not audit dispatch request" }, 503);
      const response = await fetch(`${url}/functions/v1/notification-dispatch`, {
        method: "POST", headers: { "x-notification-secret": secret }, signal: AbortSignal.timeout(60000),
      });
      // Whitelist only delivery counts and mode; never forward preview content.
      const result = await response.json();
      const count = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
      const message = !response.ok ? "Dispatcher failed. See Jobs for the recorded error."
        : result.mode === "preview" ? "Preview completed. No messages were sent."
        : result.mode === "test" ? (result.sent ? "Test message sent to the configured test inbox. The queue was not consumed." : "Test completed. No message was sent; the queue is empty.")
        : result.mode === "queue_test" ? `Queue test completed: ${count(result.sent)} sent to the test inbox, ${count(result.failed)} failed, ${count(result.canceled)} canceled.`
        : result.mode === "live" ? `Dispatch completed: ${count(result.sent)} sent, ${count(result.failed)} failed, ${count(result.canceled)} canceled.`
        : "Dispatcher completed. See Jobs for the result.";
      return json({ ok: response.ok && !count(result.failed), message });
    }
    return json({ error: "Unknown operation" }, 400);
  } catch { return json({ error: "Operation could not be completed. Refresh Jobs before running again." }, 500); }
});
