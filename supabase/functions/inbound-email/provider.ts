export async function getReceivedEmail(id: string) {
  const key = Deno.env.get("RESEND_INBOUND_API_KEY");
  if (!key) return new Response(null, { status: 503 });
  return await fetch("https://api.resend.com/emails/receiving/" + encodeURIComponent(id) + "?html_format=cid", {
    headers: { Authorization: "Bearer " + key },
    signal: AbortSignal.timeout(8000),
  });
}
