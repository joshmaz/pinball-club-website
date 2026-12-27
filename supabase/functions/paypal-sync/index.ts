import { collectLive } from "../_shared/paypal-report.mjs";

async function rpc(name: string, body: Record<string, unknown>) {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const response = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/rpc/snh_paypal_" + name, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error("Database request failed");
  return response.json();
}

Deno.serve(async request => {
  const job = request.headers.get("x-paypal-job");
  if (request.method !== "POST" || !job || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(job)) {
    return new Response(null, { status: 403 });
  }
  let stage = "claim";
  try {
    const range = await rpc("claim", { job });
    if (!range) return new Response(null, { status: 403 });
    stage = "report";
    const rows = await collectLive({
      clientId: Deno.env.get("PAYPAL_LIVE_CLIENT_ID"),
      secret: Deno.env.get("PAYPAL_LIVE_SECRET"),
      production: Deno.env.get("SUPABASE_URL") === "https://dawypferbucqanrkcdkj.supabase.co",
      start: range.start, end: range.end,
    });
    stage = "publish";
    await rpc("finish", { job, payload: rows, failure: null });
    return Response.json({ records: rows.length });
  } catch {
    if (stage !== "claim") {
      await rpc("finish", { job, payload: null, failure: stage }).catch(() => null);
    }
    return Response.json({ stage }, { status: 502 });
  }
});
