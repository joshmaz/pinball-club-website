import { getInboundSample, isInboundStaging } from "./samples.mjs";

export async function getReceivedEmail(id: string) {
  if (isInboundStaging(Deno.env.get("SUPABASE_URL"))) {
    const sample = getInboundSample(id);
    if (sample) return Response.json({ headers: sample[1], text: sample[2] });
    return new Response(null, { status: 404 });
  }
  const key = Deno.env.get("RESEND_INBOUND_API_KEY");
  if (!key) return new Response(null, { status: 503 });
  return await fetch("https://api.resend.com/emails/receiving/" + encodeURIComponent(id) + "?html_format=cid", {
    headers: { Authorization: "Bearer " + key },
    signal: AbortSignal.timeout(8000),
  });
}
