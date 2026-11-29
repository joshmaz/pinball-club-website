import { getInboundSample, isInboundStaging } from "./samples.mjs";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.56.1";
import { Webhook } from "npm:svix@1.76.1";
import { classifyInbound } from "./classify.mjs";
import { getReceivedEmail } from "./provider.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response(null, { status: 405 });
  const staging = isInboundStaging(Deno.env.get("SUPABASE_URL"));
  const workerSecret = Deno.env.get("INBOUND_EMAIL_WORKER_SECRET");
  const scheduled = req.headers.get("x-inbound-worker-secret");
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}");
    const db = createClient(Deno.env.get("SUPABASE_URL")!, keys.default || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
      auth: { persistSession: false },
    });
    if (scheduled !== null) {
      if (!workerSecret || scheduled !== workerSecret) return new Response(null, { status: 401 });
      if (!staging && !Deno.env.get("RESEND_INBOUND_API_KEY")) return new Response(null, { status: 503 });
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
      return new Response("OK");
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
      data: { email_id: string; message_id?: string; from: string; to: string[]; cc?: string[]; bcc?: string[]; subject?: string; created_at: string };
    };
    if (event.type !== "email.received") return new Response("OK");
    const mail = event.data;
    if (staging && !getInboundSample(mail.email_id)) return new Response(null, { status: 422 });
    const { error } = await db.from("snh_inbound_email").upsert({
      resend_id: mail.email_id,
      internet_message_id: mail.message_id,
      sender: mail.from,
      recipients: [...new Set([...mail.to, ...(mail.cc ?? []), ...(mail.bcc ?? [])])],
      subject: mail.subject,
      received_at: mail.created_at,
    }, { onConflict: "resend_id", ignoreDuplicates: true });
    if (error) throw error;
    return new Response("OK");
  } catch {
    return new Response("Inbound email processing failed", { status: 500 });
  }
});
