import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const script = readFileSync(new URL("../assets/js/member-dues-reconciliation.js", import.meta.url), "utf8");

class Node {
  constructor(tag) {
    this.tag = tag;
    this.value = "";
    this.children = [];
    this.isConnected = true;
    this.listeners = {};
  }
  append(node) { this.children.push(node); node.parentElement = this; }
  replaceChildren() { this.children = []; }
  setAttribute() {}
  addEventListener(type, fn) { this.listeners[type] = fn; }
  removeEventListener(type) { delete this.listeners[type]; }
  descendants() { return [this, ...this.children.flatMap(n => n.descendants())]; }
}

test("digest link opens dues only for authorized reviewers", () => {
  const nodes = new Map();
  function find(id) {
    if (!nodes.has(id)) nodes.set(id, Object.assign(new Node(id), {
      querySelector: find, querySelectorAll: () => [], parentElement: {}, removeAttribute() {}, reset() {}
    }));
    return nodes.get(id);
  }
  const calls = [];
  const window = {
    location: { search: "?panel=member-admin&tab=dues" },
    snhSupabase: { rpc(name) { calls.push(name); return new Promise(() => {}); } },
    SNHMemberPortal: { listMembersForAdmin: () => [] }
  };
  vm.runInNewContext(script, { window, URLSearchParams, document: { getElementById: find } });
  window.SNHDuesReconciliation.setRoles(["membership_editor"]);
  assert.equal(find("member-dues-reconciliation").hidden, true);
  assert.equal(calls.length, 0);
  window.SNHDuesReconciliation.setRoles(["membership_admin"]);
  assert.equal(find("member-dues-reconciliation").hidden, false);
  assert.ok(calls.includes("snh_reconcile_dues"));
});

async function review(row, current = true, staging = true) {
  const calls = [];
  const scope = {
    document: { createElement: tag => new Node(tag) },
    window: { confirm: () => true, snhSupabase: { async rpc(name, args) {
      calls.push({ name, args });
      return { data: [row] };
    } } },
  };
  const code = script.slice(script.indexOf("  function element("), script.indexOf("  async function request("))
    + script.slice(script.indexOf("  const paypalKinds"), script.indexOf("  async function showPayPalStatus"));
  scope.staging = staging;
  vm.runInNewContext("const authorized = true, overviewRows = null;\n" + code, scope);
  const root = new Node("section");
  await scope.showPayPalReview(root, [], current);
  const item = root.descendants().find(n => n.listeners.toggle);
  if (item) { item.open = true; item.listeners.toggle(); }
  return { calls, root };
}

const sample = { anchor: 7, revision: "v1", classification: "review", source: "mobile", code: "T0011",
  gross: 90, currency: "USD", status: "S", n: 3, dates: ["2026-12-02"], history: [] };

test("monthly report uses Eastern receipt months, counts payments once and separates non-dues", () => {
  const totals = vm.runInNewContext("(" + script.slice(script.indexOf("  function paypalMonthlyTotals"),
    script.indexOf("  function showMonthlyReport")) + ")");
  const rows = [
    { ...sample, classification: "family", dates: ["2026-11-01T01:00:00Z", "2026-11-30T14:00:00Z"] },
    { ...sample, classification: "special", gross: 135, months_paid: 3 },
    { ...sample, classification: "gift", gross: 10.80 },
    { ...sample, classification: "other", gross: 10 },
    { ...sample, gross: 5 },
    { ...sample, status: "P" }, { ...sample, currency: "EUR" }, { ...sample, classification: "hold" }
  ];
  const result = JSON.parse(JSON.stringify(totals(rows)));
  assert.deepEqual(result[0], ["2026-12", { count: 4, dues: 13500, gifts: 1080, other: 1000, review: 500, excluded: 3 }]);
  assert.equal(result[1][1].dues, 9000);
  assert.equal(result[2][0], "2026-10");
  assert.equal(result[2][1].dues, 9000);
});

test("payer name is a production-only label with email fallback", async () => {
  const row = { ...sample, payer_name: "Demo Person", payer: "demo@example.org" };
  const live = await review(row, true, false);
  assert.ok(live.root.descendants().some(n => n.tag === "summary" && n.textContent.startsWith("Demo Person ·")));
  assert.ok(live.root.descendants().some(n => n.textContent === "PayPal email · demo@example.org"));
  const fallback = await review({ ...row, payer_name: null }, true, false);
  assert.ok(fallback.root.descendants().some(n => n.tag === "summary" && n.textContent.startsWith("demo@example.org ·")));
  const masked = await review(row);
  assert.ok(!masked.root.descendants().some(n => /Demo Person|demo@example/.test(n.textContent)));
});

test("monthly CSV contains aggregate data only", async () => {
  const { root } = await review({ ...sample, payer_name: "Personal name", payer: "private@example.invalid", classification: "special",
    gross: 135, notes: [{ date: sample.dates[0], text: "Personal note" }] }, true, false);
  const csv = decodeURIComponent(root.descendants().find(n => n.download).href);
  assert.match(csv, /2026-12,1,135.00,0.00,0.00,0.00,135.00,0/);
  assert.doesNotMatch(csv, /private|Personal/);
});

test("missing, stale, running and failed reports never imply an up-to-date review", async () => {
  const state = vm.runInNewContext("(" + script.slice(script.indexOf("  function paypalImportState"),
    script.indexOf("  function paypalMonthlyTotals")) + ")");
  const now = Date.parse("2026-12-27T12:00:00Z");
  const fresh = { success: "2026-12-27T11:00:00Z", through: "2026-12-27T08:00:00Z" };
  assert.equal(state({}, now), "missing");
  assert.equal(state({ ...fresh, through: null }, now), "missing");
  assert.equal(state({ ...fresh, through: "2026-11-22T11:59:59Z" }, now), "stale");
  assert.equal(state({ ...fresh, running: true }, now), "running");
  assert.equal(state({ ...fresh, timeout: true }, now), "failed");
  assert.equal(state({ ...fresh, lastFailure: "2026-12-27T11:30:00Z" }, now), "failed");
  assert.equal(state({ ...fresh, lastFailure: "2026-12-27T10:30:00Z" }, now), "current");
  const previous = await review({ ...sample, classification: "other" }, false);
  assert.ok(previous.root.descendants().some(n => n.textContent?.startsWith("Previous import")));
  assert.ok(!previous.root.descendants().some(n => n.textContent?.startsWith("No decisions needed")));
});

test("family form sends only split, reason and versioned decision to review RPC", async () => {
  const { calls, root } = await review(sample);
  const choice = root.descendants().find(n => n.tag === "select");
  choice.value = "family";
  choice.listeners.change();
  const click = label => root.descendants().find(n => n.textContent === label).listeners.click();
  await click("Add beneficiary");
  await click("Save decision");
  assert.equal(calls.length, 1);
  const text = root.descendants().filter(n => n.type === "text");
  ["A", "B", "C", "Confirmed"].forEach((value, i) => { text[i].value = value; });
  root.descendants().filter(n => n.type === "number" && n.parentElement.textContent.startsWith("Share")).forEach(n => { n.value = "30"; });
  await click("Save decision");
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), {
    name: "snh_paypal_review", args: { p_anchor: 7, p_revision: "v1", p_kind: "family",
      p_reason: "Confirmed", p_split: ["A","B","C"].map(roster => ({ roster, amount: "30" })) },
  });
});

test("holds are read only and gifts remain reversible", async () => {
  const held = await review({ ...sample, classification: "hold" });
  assert.equal(held.root.descendants().some(n => n.tag === "button"), false);
  const gift = await review({ ...sample, classification: "gift", source: "subscription" });
  assert.ok(gift.root.descendants().some(n => n.value === "reopen"));
  assert.ok(gift.root.descendants().some(n => n.textContent === "Saved decisions (1)"));
});

test("a new standard subscription can be confirmed without a note or prompt", async () => {
  const row = { ...sample, source: "subscription", segment: 1, gross: 40, payer: "Masked payer abc12345" };
  const { root, calls } = await review(row);
  assert.ok(root.descendants().some(n => n.textContent === "Likely standard dues (1)"));
  assert.ok(!root.descendants().some(n => n.textContent?.includes("abc12345")));
  await root.descendants().find(n => n.textContent === "Confirm standard dues").listeners.click();
  assert.equal(calls[1].args.p_kind, "dues");
  assert.equal(calls[1].args.p_reason, "Confirmed standard monthly dues");
  for (const changed of [{ segment: 2 }, { history: [{ kind: "reopen" }] }, { currency: "EUR" }]) {
    const result = await review({ ...row, ...changed });
    assert.ok(!result.root.descendants().some(n => n.textContent === "Confirm standard dues"));
  }
});

test("individual decisions record a default audit note", async () => {
  const { root, calls } = await review(sample);
  root.descendants().find(n => n.tag === "select").value = "other";
  await root.descendants().find(n => n.textContent === "Save decision").listeners.click();
  assert.equal(calls[1].args.p_reason, "Selected Other payment");
});

test("automatic dues are separated from saved decisions and can be reopened", async () => {
  const { root } = await review({ ...sample, classification: "dues", gross: 40, source: "subscription" });
  assert.ok(root.descendants().some(n => n.textContent === "Automatically recognized dues (1)"));
  assert.ok(root.descendants().some(n => n.value === "reopen"));
});

test("payment notes are text and prepaid months carry over into the new year", async () => {
  const { root, calls } = await review({ ...sample, n: 1, gross: 135, suggested_rate: 45,
    notes: [{ date: "2026-12-02", text: "<b>Membership</b>" }] });
  assert.ok(root.descendants().some(n => n.textContent?.includes("<b>Membership</b>")));
  const choice = root.descendants().find(n => n.tag === "select");
  choice.value = "period";
  choice.listeners.change();
  root.descendants().find(n => n.type === "month").value = "2026-11";
  const save = root.descendants().find(n => n.textContent === "Save decision");
  await save.listeners.click();
  assert.equal(calls[1].name, "snh_paypal_period");
  assert.equal(calls[1].args.p_rate, 45);
  assert.equal(calls[1].args.p_start, "2026-11-01");
  const saved = await review({ ...sample, coverage_start: "2026-11-01", monthly_rate: 45, months_paid: 3 });
  assert.ok(saved.root.descendants().some(n => n.textContent === "Nov 2026 – Jan 2027 · $45 per month"));
});
