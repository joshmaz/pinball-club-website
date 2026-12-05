import { Webhook } from "npm:svix@1.76.1";
import { getInboundSample, sampleId } from "./samples.mjs";

export async function sendInboundSample(url: string, kind: string, secret: string) {
  const id = sampleId(kind);
  if (!id) return null;
  const [subject] = getInboundSample(id)!;
  const timestamp = new Date();
  const webhookId = "msg_" + crypto.randomUUID();
  const payload = JSON.stringify({
    type: "email.received",
    data: {
      email_id: id,
      message_id: "<" + id + "@example.test>",
      from: "Staging Sample <sample@example.test>",
      // The reserved example domain cannot match a real club inbox or alias.
      to: [kind === "unassigned" ? "unassigned@example.test" : "support@snhpinballclub.com"],
      subject: "[STAGING TEST] " + subject,
      created_at: timestamp.toISOString(),
    },
  });
  return await fetch(url + "/functions/v1/inbound-email", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "svix-id": webhookId,
      "svix-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
      "svix-signature": new Webhook(secret).sign(webhookId, timestamp, payload),
    },
    body: payload,
    signal: AbortSignal.timeout(8000),
  });
}
