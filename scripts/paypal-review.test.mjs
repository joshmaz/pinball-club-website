import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const script = readFileSync(new URL("../assets/js/member-dues-reconciliation.js", import.meta.url), "utf8");

class Node {
  constructor(tag) {
    this.style = {};
    this.tag = tag;
    this.value = "";
    this.children = [];
    this.isConnected = true;
    this.listeners = {};
    this.dataset = {};
  }
  append(node) { this.children.push(node); node.parentElement = this; }
  replaceChildren() { this.children = []; }
  remove() { this.removed = true; }
  setAttribute() {}
  querySelector(selector) { return this.descendants().find(n=>n.tag===selector || n.className===selector.slice(1)); }
  checkValidity() { return true; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  removeEventListener(type) { delete this.listeners[type]; }
  descendants() { return [this, ...this.children.flatMap(n => n.descendants())]; }
}

for (const staging of [true,false]) test((staging?"staging":"production")+" ledger combines payment methods and attaches subscription controls to one payer", async () => {
  const root=new Node("section"), calls=[];
  const person={key:"P1",member:null,name:"Payer P1",start:"2026-11-01",months:1};
  const pay={payer:"P1",date:"2026-11-01",cents:4000,people:[person],kind:"dues"};
  const ledger=[{...pay,id:2,origin:"paypal",anchor:7,name:"Sample Payer",email:"payer@example.com"},{...pay,id:1,origin:"cash"}];
  const endpoint=staging?"snh_stage_ledger":"snh_payment_ledger";
  const scope={
    staging,
    document:{createElement:tag=>new Node(tag)},crypto:{randomUUID:()=>"token"},
    window:{confirm:()=>true,snhSupabase:{async rpc(name,args){
      calls.push({name,args});
      if(name===endpoint)return {data:ledger};
      if(name==="snh_paypal_status")return {data:{success:new Date().toISOString(),through:new Date().toISOString()}};
      return {data:[{...sample,classification:"dues",source:"subscription",gross:40,notes:[]}]};
    }}}
  };
  const part=(start,end)=>script.slice(script.indexOf("  "+start),script.indexOf("  "+end));
  vm.runInNewContext("const authorized=true, generation=1, overviewRows=null; async function render(){}\n"+
    part("function element(","async function request(")+part("function shiftMonths","function overdue")+
    part("function clubDate","function renderPayer")+part("const paypalKinds","async function render(message"),scope);
  await scope.renderLedger(root,[{id:"member",name:"Sample account"}],1);
  const nodes=root.descendants();
  assert.equal(nodes.some(n=>n.textContent?.includes("payer@example.com")),!staging);
  assert.equal(nodes.some(n=>n.tag==="summary"&&n.textContent?.startsWith("Sample Payer")),!staging);
  assert.equal(nodes.filter(n=>n.className==="ledger-payer").length,1);
  assert.ok(nodes.some(n=>n.textContent==="Payment history (2)"));
  assert.ok(nodes.some(n=>n.textContent?.startsWith("Review classification")));
  const picker=nodes.find(n=>n.textContent?.startsWith("Member for this payment history")).children[0];
  picker.value="member";
  await nodes.find(n=>n.textContent==="Save link").listeners.click();
  assert.equal(calls.at(-1).name,endpoint);
  assert.equal(calls.at(-1).args.p_action,"link");
  assert.equal(calls.at(-1).args.p_data.person,"P1");
  assert.equal(calls.at(-1).args.p_data.member,"member");
});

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
  const box = new Node("div");
  window.SNHDuesReconciliation.renderMemberPayments(box,"a");
  assert.equal(box.children.length,0);
  assert.ok(find("[data-member-payments]").removed);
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

test("monthly bars split covered people using current links and separate paying accounts", () => {
  const scope = {document:{createElement:tag => new Node(tag)},window:{SNHMemberPortal:{adminMemberName:r=>r.name}}};
  vm.runInNewContext(script.slice(script.indexOf("  function element("),script.indexOf("  async function request(")) +
    script.slice(script.indexOf("  function drawCoverageChart"),script.indexOf("  let overviewGeneration")),scope);
  const root = new Node("section");
  scope.drawCoverageChart(root,[{date:"2026-12-27",partial:true,total:2,covered:4,linked:["a"],
    unlinked:[{name:"C"},{name:"B"},{name:"D"}]}],[{member_id:"a",name:"Website name"}]);
  const nodes = root.descendants();
  assert.deepEqual(nodes.filter(n=>n.tag==="i").map(n=>n.style.width),["25%","75%"]);
  assert.deepEqual(nodes.filter(n=>n.tag==="li").map(n=>n.textContent),["Website name","B","C","D"]);
  assert.ok(nodes.some(n=>n.textContent==="1 linked · 3 unlinked · 2 paying accounts"));
  const summary = nodes.find(n=>n.tag==="summary");
  assert.ok(!summary.descendants().some(n=>n.textContent?.includes?.("paying accounts")));
  assert.ok(summary.descendants().some(n=>n.tag==="strong" && String(n.textContent)==="4"));
});

function directoryPayments(credits, id="a") {
  const scope = {document:{createElement:tag => new Node(tag)}};
  vm.runInNewContext(script.slice(script.indexOf("  function element("),script.indexOf("  async function request(")) +
    script.slice(script.indexOf("  function shiftMonths"),script.indexOf("  function overdue")) +
    script.slice(script.indexOf("  function membershipPaymentStatus"),script.indexOf("  function membershipAccessSuggestion")) +
    script.slice(script.indexOf("  function coverageSnapshot"),script.indexOf("  function duesHistory")) +
    script.slice(script.indexOf("  function paymentArrangement"),script.indexOf("  let directorySnapshot")),scope);
  const root = new Node("section");
  const latest = scope.coverageSnapshot(credits,"2026-12-28");
  scope.drawMemberPayments(root,id,{latest,health:"current"},()=>{});
  return root.descendants().map(n=>n.textContent).join(" ");
}

test("directory history uses the rolling year, newest first, without financial fields",()=>{
  const rows = [
    {member_id:"a",received:"2025-12-28",kind:"manual"},
    {member_id:"a",received:"2025-12-29",kind:"manual"},
    {member_id:"a",received:"2026-12-15",subscription:true,amount:987,notes:"private",email:"hidden@example.org"},
    {member_id:"b",received:"2026-12-21",kind:"family"}
  ];
  const text = directoryPayments(rows);
  assert.match(text,/Current as of Dec 28, 2026.*Monthly subscription.*Jan 14, 2027.*2 payments.*Dec 15, 2026 · PayPal.*Dec 29, 2025 · Manual import/);
  assert.doesNotMatch(text,/987|private|hidden|Dec 28, 2025|Dec 21, 2026/);
  assert.match(directoryPayments(rows,"b"),/Family membership.*PayPal family payment/);
  const unknown = directoryPayments(rows,"c");
  assert.match(unknown,/No linked payment history.*Review payment matching/);
  assert.doesNotMatch(unknown,/late|overdue|renewal/i);
});

test("directory uses the actual prepaid period and keeps older receipts out of history",()=>{
  const text = directoryPayments([{member_id:"a",received:"2026-12-03",coverage_start:"2026-11-01",months_paid:3}]);
  assert.match(text,/Prepaid dues.*Jan 31, 2027.*1 payment in.*Nov 1, 2026 – Jan 31, 2027/);
  assert.match(directoryPayments([{member_id:"a",received:"2024-01-01"}]),/No payments recorded in the last 12 months/);
});

test("automatic dues lead with the latest payment and flag only matched receipts", async () => {
  const { root } = await review({...sample,source:"subscription",classification:"dues",gross:40,
    dates:["2026-10-02T12:00Z","2026-11-02T12:00Z","2026-12-02T12:00Z"],
    event_ids:[10,11,12],manual_event_ids:[10,11]});
  const nodes=root.descendants();
  assert.ok(nodes.some(n=>n.tag==="summary" && n.textContent.includes("$40.00/month · Automatic dues · Last payment 12/2/2026")));
  assert.ok(nodes.some(n=>n.textContent==="Payment history (3)"));
  assert.deepEqual(nodes.filter(n=>n.textContent?.includes("Also in manual history")).map(n=>n.textContent.split(" · ")[0]),
    ["11/2/2026","10/2/2026"]);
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

test("individual payments remain reviewable without financial summaries or exports", async () => {
  for (const staging of [true, false]) {
    const { root } = await review(sample, true, staging);
    const nodes = root.descendants();
    assert.ok(nodes.some(n => n.tag === "summary" && n.textContent.includes("$90.00")));
    assert.ok(!nodes.some(n => n.download || n.href?.startsWith("data:text/csv") ||
      n.id === "paypal-monthly-report" || /Monthly PayPal report|Download monthly totals/.test(n.textContent)));
  }
});

test("missing, stale, running and failed reports never imply an up-to-date review", async () => {
  const state = vm.runInNewContext("(" + script.slice(script.indexOf("  function paypalImportState"),
    script.indexOf("  async function showPayPalReview")) + ")");
  const now = Date.parse("2026-12-27T12:00:00Z");
  const fresh = { success: "2026-12-27T11:00:00Z", through: "2026-12-27T08:00:00Z" };
  assert.equal(state({}, now), "missing");
  assert.equal(state({ ...fresh, through: null }, now), "missing");
  const age = hours => state({success:new Date(now-hours*3600000).toISOString(),
    through:new Date(now-(hours+3)*3600000).toISOString()},now);
  assert.equal(age(13),"current");
  assert.equal(age(17.99),"current");
  assert.equal(age(18),"delayed");
  assert.equal(age(35.99),"delayed");
  assert.equal(age(36),"stale");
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
