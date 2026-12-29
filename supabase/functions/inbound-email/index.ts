import { readFeatureFlag } from "../_shared/feature-flags.mjs";
import { inboxEvents, reconcile } from "./inbox-sync.mjs";
import { getInboundSample, isInboundStaging } from "./samples.mjs";
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.56.1";
import { Webhook } from "npm:svix@1.76.1";
import { syncRoutes } from "../_shared/directory-routing.mjs";
import { classifyInbound } from "./classify.mjs";
import { getReceivedEmail } from "./provider.ts";
import { forwardReceived } from "./forward.mjs";

// The existing scheduler drains both queues after the signed webhook commits.
async function classifyInbox(db: SupabaseClient) {
  const { data, error } = await db.rpc("snh_claim_inbound_email");
  if (error) throw error;
  for (const mail of data) {
    let classification = mail.attempts >= 5 ? "unknown" : "pending";
    try {
      const response = await getReceivedEmail(mail.resend_id);
      if (response.ok) classification = classifyInbound((await response.json()).headers);
      if (response.status === 404) classification = "unknown";
    } catch { /* Keep the lease deadline so the worker retries transient failures. */ }
    if (classification === "pending") continue;
    const result = await db.from("snh_inbound_email").update({ classification })
      .eq("id", mail.id).eq("attempts", mail.attempts).eq("classification", "pending");
    if (result.error) throw result.error;
  }
}

async function drainForwards(db: SupabaseClient, staging: boolean) {
  const stopClaimingAt = Date.now() + 60000;
  for (let batch = 0; batch < 10 && Date.now() < stopClaimingAt; batch++) {
    const claim = await db.rpc("snh_claim_email_forward");
    if (claim.error) throw claim.error;
    const job = claim.data;
    if (!job) return;
    let outcome = job.outcome;
    let providerId = null;
    if (!outcome && staging) outcome = "fixture";
    if (!outcome) {
      const result = await forwardReceived({
        getReceived: getReceivedEmail,
        inboundId: job.inbound_id,
        idempotencyKey: "club-forward/" + job.id,
        from: Deno.env.get("EMAIL_FORWARD_FROM"),
        to: job.destination,
        receiveKey: Deno.env.get("RESEND_INBOUND_API_KEY"),
        sendKey: Deno.env.get("RESEND_API_KEY"),
        stillEligible: async () => {
          const prepared = await db.rpc("snh_prepare_email_forward", {
            p_id: job.id, p_attempt: job.attempt, p_destination: job.destination,
          });
          if (prepared.error) throw prepared.error;
          return prepared.data;
        },
      });
      outcome = result.outcome === "retrying" && job.attempt >= 5 ? "exhausted" : result.outcome;
      providerId = result.providerId ?? null;
    }
    const done = await db.rpc("snh_finish_email_forward", {
      p_id: job.id, p_attempt: job.attempt, p_outcome: outcome, p_provider: providerId,
      p_webmaster: Deno.env.get("EMAIL_FORWARD_WEBMASTER_USER_ID") || null,
    });
    if (done.error) throw done.error;
  }
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response(null, { status: 405 });
  const staging = isInboundStaging(Deno.env.get("SUPABASE_URL"));
  const liveInbox = !staging && Deno.env.get("INBOX_SYNC_MODE") === "live";
  const inboxKey = Deno.env.get("RESEND_INBOX_API_KEY") || Deno.env.get("RESEND_INBOUND_API_KEY");
  const workerSecret = Deno.env.get("INBOUND_EMAIL_WORKER_SECRET");
  const scheduled = req.headers.get("x-inbound-worker-secret");
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
    const db = createClient(Deno.env.get("SUPABASE_URL")!, keys.default || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
      auth: { persistSession: false },
    });
    if (scheduled !== null) {
      if (!workerSecret || scheduled !== workerSecret) return new Response(null, { status: 401 });
      const canClassify = staging || !!Deno.env.get("RESEND_INBOUND_API_KEY");
      const sync = async () => {
        if (liveInbox && await readFeatureFlag(db, "inbox_threads")) await reconcile(db, inboxKey, null);
      };
      const batches = await Promise.allSettled([
        canClassify ? classifyInbox(db) : null,
        drainForwards(db, staging),
        Deno.env.get("SUPABASE_URL") === "https://dawypferbucqanrkcdkj.supabase.co" &&
          Deno.env.get("CF_EMAIL_ROUTING_TOKEN") ? syncRoutes(db,true) : null,
        sync(),
      ]);
      if (batches.some(batch => batch.status === "rejected")) throw new Error("Inbound worker batch failed");
      return new Response(canClassify ? "OK" : null, { status: canClassify ? 200 : 503 });
    }

    const secret = Deno.env.get("RESEND_INBOUND_WEBHOOK_SECRET");
    if (!secret) return new Response(null, { status: 503 });
    let verified;
    try {
      verified = new Webhook(secret).verify(await req.text(), Object.fromEntries(req.headers));
    } catch {
      return new Response(null, { status: 400 });
    }
    const event = verified as {
      type: string;
      created_at: string;
      data: { email_id: string; message_id?: string; from: string; to: string[]; cc?: string[]; bcc?: string[]; subject?: string; created_at: string };
    };
    if (liveInbox && inboxEvents.includes(event.type) && await readFeatureFlag(db, "inbox_threads")) {
      await reconcile(db, inboxKey, event);
      return new Response("OK");
    }
    if (event.type === "email.bounced" && !staging && typeof event.data.email_id === "string") {
      const bounce = await db.rpc("snh_record_forward_bounce", {
        p_provider: event.data.email_id, p_webmaster: Deno.env.get("EMAIL_FORWARD_WEBMASTER_USER_ID") || null,
      });
      if (bounce.error) throw bounce.error;
      // An immediate bounce can arrive before the worker has recorded acceptance.
      // Ask Resend to retry recent unmatched events while a forward is in flight.
      if (!bounce.data) {
        const active = await db.from("operations_job_runs").select("id").eq("job","email_forward")
          .eq("status","running").filter("result->>target_hash","not.is",null).limit(1);
        if (active.error) throw active.error;
        if (active.data.length && Date.now() - Date.parse(event.created_at) < 10 * 60000) {
          return new Response(null, { status: 503 });
        }
      }
      return new Response("OK");
    }
    if (event.type !== "email.received") return new Response("OK");
    const mail = event.data;
    if (staging && !getInboundSample(mail.email_id)) return new Response(null, { status: 422 });
    const { error } = await db.rpc("snh_route_inbound_email", {
      p_id: mail.email_id,
      p_message_id: mail.message_id ?? null,
      p_sender: mail.from,
      p_recipients: [...mail.to, ...(mail.cc ?? []), ...(mail.bcc ?? [])],
      p_subject: mail.subject ?? null,
      p_received: mail.created_at,
    });
    if (error) throw error;
    return new Response("OK");
  } catch {
    return new Response("Inbound email processing failed", { status: 500 });
  }
});
