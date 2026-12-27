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

async function review(row) {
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
  vm.runInNewContext("const authorized = true;\n" + code, scope);
  const root = new Node("section");
  await scope.showPayPalReview(root, []);
  const item = root.descendants().find(n => n.listeners.toggle);
  if (item) { item.open = true; item.listeners.toggle(); }
  return { calls, root };
}

const sample = { anchor: 7, revision: "v1", classification: "review", source: "mobile", code: "T0011",
  gross: 90, currency: "USD", n: 3, dates: ["2026-12-02"], history: [] };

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
  root.descendants().filter(n => n.type === "number").forEach(n => { n.value = "30"; });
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
