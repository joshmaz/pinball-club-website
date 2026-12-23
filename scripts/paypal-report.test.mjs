import test from "node:test";
import assert from "node:assert/strict";
import { sandboxReport } from "../supabase/functions/_shared/paypal-report.mjs";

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
