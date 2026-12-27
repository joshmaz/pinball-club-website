import test from "node:test";
import assert from "node:assert/strict";
import { collectLive, dryRun, sandboxReport, paymentMemo } from "../supabase/functions/_shared/paypal-report.mjs";

test("non-production reports only return fixed vocabulary for payment memos", () => {
  assert.equal(paymentMemo("Person Nov - Jan membership. private@example.org"), "Membership · Nov – Jan");
  assert.equal(paymentMemo("Name October membership"), "Membership · Oct");
  assert.equal(paymentMemo("Someone, private@example.org"), "Note hidden on staging");
  assert.equal(paymentMemo("Example visit fee"), "Visit fee");
  assert.equal(paymentMemo("NEPL week 8"), "League payment");
  assert.equal(paymentMemo("Example\ntext", true), "Example text");
  assert.equal(paymentMemo("   "), null);
});

test("only production retains PayPal names, with structured fallback", async () => {
  const send = async (_, options) => {
    if (options.method === "POST") return Response.json(token);
    const page = batch(1, 4);
    page.account_number = "club";
    const names = [{ alternate_full_name: "  Jo\nSmith " }, { full_name: "Example LLC" },
      { given_name: "María", surname: "Pérez" }, undefined];
    page.transaction_details.forEach((entry, i) => { entry.payer_info.payer_name = names[i]; });
    return Response.json(page);
  };
  assert.deepEqual((await collectLive({ ...config, production: true }, send)).map(r => r.payerName),
    ["Jo Smith", "Example LLC", "María Pérez", null]);
  assert.ok((await collectLive(config, send)).every(r => r.payerName === null));
});

test("90-day collection uses the report owner even for withdrawals and deduplicates boundaries", async () => {
  const ranges = [];
  const send = async (url, options) => {
    if (options.method === "POST") return Response.json(token);
    ranges.push(new URL(url).searchParams);
    const page = batch(1, 1);
    page.account_number = "club";
    Object.assign(page.transaction_details[0].transaction_info,
      { transaction_event_code: "T0403", transaction_amount: { value: "-10.00" } });
    return Response.json(page);
  };
  const rows = await collectLive({ ...config, end: new Date(90 * 86400000) }, send);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].account, "club");
  assert.equal(ranges.length, 3);
  assert.equal(ranges[0].get("end_date"), ranges[1].get("start_date"));
});

test("live requires explicit selection, isolates credentials and returns counts only", async () => {
  const env = { PAYPAL_LIVE_CLIENT_ID: "example", PAYPAL_LIVE_SECRET: "fixture" };
  const calls = [];
  const send = async (url, options) => {
    calls.push([options.method, url.split("?")[0]]);
    return Response.json(calls.length === 1 ? token : batch(1, 2));
  };
  const end = new Date(172800000);
  await assert.rejects(dryRun([], env, end, send), /SANDBOX/);
  await assert.rejects(dryRun(["--live"], {}, end, send), /LIVE/);
  await assert.rejects(dryRun(["--live", "extra"], env, end, send), /Expected/);
  assert.deepEqual(await dryRun(["--live"], env, end, send), {
    environment: "live", start: new Date(0), end, records: 2, withReference: 0, withEmail: 2,
  });
  assert.deepEqual(calls, [
    ["POST", "https://api-m.paypal.com/v1/oauth2/token"],
    ["GET", "https://api-m.paypal.com/v1/reporting/transactions"],
  ]);
});

const config = { clientId: "sample", secret: "fake", start: new Date(0), end: new Date(86400000) };
const token = { access_token: "test-token" };
function batch(page, total) {
  return { page, total_items: total, total_pages: Math.ceil(total / 100),
    transaction_details: Array.from({ length: Math.min(100, total - (page - 1) * 100) }, (_, i) => ({
      transaction_info: { transaction_id: String(i), transaction_status: "S",
        transaction_event_code: page === 1 ? "T0002" : "T0013" },
      payer_info: { email_address: "mock@example.invalid", address: "private" },
    })) };
}
function simulate(...responses) {
  const calls = [], waits = [];
  const result = sandboxReport(config, async (url, options) => {
    calls.push({ url: new URL(url), options });
    const next = responses.shift();
    return typeof next === "number" ? new Response("private", { status: next }) : Response.json(next);
  }, async ms => waits.push(ms));
  return { result, calls, waits };
}

test("retry the same page and retain different events sharing an ID", async () => {
  const { result, calls, waits } = simulate(token, batch(1, 101), 429, 503, batch(2, 101));
  const rows = await result;
  assert.equal(rows.length, 101);
  assert.equal(rows[0].id, rows[100].id);
  assert.notEqual(rows[0].event, rows[100].event);
  assert.equal(JSON.stringify(rows).includes("private"), false);
  assert.deepEqual(waits, [1000, 2000]);
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].url.pathname, "/v1/oauth2/token");
  assert.ok(calls.every(c => c.url.origin === "https://api-m.sandbox.paypal.com"));
  assert.deepEqual(calls.slice(1).map(c => c.url.searchParams.get("page")), ["1","2","2","2"]);
  for (const { url, options } of calls.slice(1)) {
    assert.equal(options.method, "GET");
    assert.equal(options.headers.Authorization, "Bearer test-token");
    assert.equal(url.searchParams.get("start_date"), config.start.toISOString());
    assert.equal(url.href.includes("test-token"), false);
  }
});

test("failed or inconsistent reports never return a partial batch", async () => {
  for (const tail of [[500,500,500], [batch(2,102)], [batch(1,101)], [{ ...batch(2,101), transaction_details: [] }]]) {
    await assert.rejects(simulate(token, batch(1,101), ...tail).result, /HTTP 500|inconsistent/);
  }
});

test("permission failures omit response body and stop immediately", async () => {
  const { result, calls } = simulate(token, 403);
  await assert.rejects(result, { message: "PayPal HTTP 403" });
  assert.equal(calls.length, 2);
});

test("distinguish empty results from missing data", async () => {
  assert.deepEqual(await simulate(token, batch(1,0)).result, []);
  await assert.rejects(simulate(token, {}).result, /inconsistent/);
  await assert.rejects(simulate({}, batch(1,0)).result, /token/);
});

test("reject missing credentials and oversized windows before connecting", async () => {
  let attempts = 0;
  const send = () => attempts++;
  await assert.rejects(sandboxReport({ ...config, secret: "" }, send), /credentials/);
  await assert.rejects(sandboxReport({ ...config, end: new Date(32 * 86400000) }, send), /range/);
  assert.equal(attempts, 0);
});
