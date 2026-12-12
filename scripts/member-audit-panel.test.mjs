import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const context = { window: {} };
vm.runInNewContext(fs.readFileSync(new URL("../assets/js/member-audit-panel.js", import.meta.url), "utf8"), context);
const { changes, valueText, label } = context.window.SNHMemberAuditPanel;

test("updates include only changed, added, and removed fields", () => {
  const result = changes({ action: "update", old_data: { title: "Same", nested: { a: 1, b: 2 }, removed: 3 }, new_data: { title: "Same", nested: { b: 2, a: 1 }, added: false } });
  assert.equal(result.mode, "compare");
  assert.deepEqual(Array.from(result.fields, field => field.key), ["removed", "added"]);
});

test("create, delete, grant, revoke and unknown actions choose useful sides", () => {
  assert.equal(changes({ action: "create", new_data: { title: "New" } }).mode, "after");
  assert.equal(changes({ action: "delete", old_data: { title: "Old" } }).mode, "before");
  assert.equal(changes({ action: "grant", new_data: { role_slug: "admin" } }).mode, "after");
  assert.equal(changes({ action: "revoke", old_data: { role_slug: "admin" } }).mode, "before");
  assert.equal(changes({ action: "finalize_upload", old_data: { status: "draft" }, new_data: { status: "ready" } }).fields.length, 1);
  assert.equal(changes({ action: "update", old_data: null, new_data: null }).fields.length, 0);
});

test("generic labels and values remain readable", () => {
  assert.equal(label("external_url"), "External URL");
  assert.equal(label("future_field_name"), "Future field name");
  assert.equal(valueText(false), "No");
  assert.equal(valueText(null), "—");
  assert.equal(valueText(["a", "b"]), "a, b");
  assert.match(valueText({ nested: { ok: true } }), /"nested"/);
  assert.equal(valueText("2026-09-20", "start_date"), "Sep 20, 2026");
});

test("audit rows preview meaningful changes and expand to show the record and reason", async () => {
  function element(tag) {
    return {
      tag, children: [], textContent: "", hidden: false, value: "", checked: false,
      classList: { toggle() {} },
      appendChild(child) { this.children.push(child); },
      append(...children) { this.children.push(...children); },
      replaceChildren() { this.children = []; },
      addEventListener() {}, setAttribute() {}
    };
  }
  const nodes = new Map();
  for (const id of ["member-audit-section", "member-audit-table-body", "member-audit-status", "member-audit-module", "member-audit-automated", "member-audit-older", "member-audit-refresh"]) nodes.set(id, element());
  const eventId = "123e4567-e89b-42d3-a456-426614174000";
  const gameId = "223e4567-e89b-42d3-a456-426614174001";
  const browser = { window: { SNHMemberPortal: { async listAuditHistoryForAdmin() {
    return [
      { id: "audit-1", created_at: "2026-09-21T12:00:00Z", module: "events", entity_type: "event", entity_id: eventId, record_label: "Open House", action: "update" },
      { id: "audit-2", created_at: "2026-09-21T11:00:00Z", module: "games", entity_type: "game_image", entity_id: gameId, record_label: "Medieval Madness", action: "update" },
      { id: "audit-3", module: "operations", entity_type: "website_roadmap_feature", entity_id: eventId,
        action: "approved", old_data: { status: "draft" }, new_data: { status: "approved", survivor_id: null } },
      { id: "audit-4", module: "operations", entity_type: "feature_flag", entity_id: "website_roadmap_enabled",
        action: "update", old_data: { enabled: false }, new_data: { enabled: true }, metadata: { reason: "Taking another look" } },
      { id: "audit-5", module: "games", entity_type: "club_issue", entity_id: eventId, action: "update",
        old_data: { id: eventId, title: "Venom", body: "Still on site", status: "open" },
        new_data: { title: "Venom", status: "in_progress" } },
      { id: "audit-6", module: "games", entity_type: "club_issue", entity_id: eventId, action: "update",
        old_data: { status: "open" }, new_data: { status: "in_progress" },
        metadata: { audit_format: "field_changes_v1", record_label: "Venom",
          record_snapshot: { title: "Venom", body: "Still on site", game_title: "Venom (Premium)" } } },
      { id: "audit-7", module: "games", entity_type: "pintips_import", entity_id: "run-id", action: "import",
        new_data: { added: 1, changed: 3, removed: 0, vote_only: 2 },
        metadata: { game_changes: [{ opdb_group: "Gvenom", added: 1, edited: 1, vote_only: 2, removed: 0,
          games: [{ id: gameId, title: "Venom (Premium)" }] }] } },
      { id: "audit-8", module: "games", entity_type: "pintips_import", entity_id: "older-run", action: "import",
        new_data: { added: 1, changed: 3, removed: 0 } },
      { id: "audit-9", module: "games", entity_type: "game", entity_id: gameId, action: "update",
        old_data: { map_at_club: true }, new_data: { map_at_club: false },
        metadata: { catalog_event: "departed", record_label: "Venom (Premium)", departure_date: null,
          run_id: eventId, stints: [], images: [] } },
      { id: "audit-10", module: "operations", entity_type: "email_template", entity_id: "snhpc-club-inbox-alert-v1",
        action: "template_test_requested", new_data: { ai_sample_used: false, recipient: "configured_test_inbox" },
        metadata: { record_label: "Club Inbox alert", outcome: "submitted", provider_id: "provider-1" } },
      { id: "audit-11", module: "operations", entity_type: "email_alias", entity_id: "club@example.test",
        action: "alias_saved", old_data: { member_id: eventId }, new_data: { member_id: gameId, enabled: true },
        metadata: { alias_event: "reassigned", alias_destination_labels: { before: "Alex", after: "Joshua" } } },
      { id: "audit-12", module: "operations", entity_type: "email_alias", entity_id: "legacy@example.test",
        action: "alias_saved", new_data: { member_id: gameId }, current_destination_label: "Joshua" }
    ];
  } } }, document: { getElementById: id => nodes.get(id), createElement: element }, navigator: {} };
  vm.runInNewContext(fs.readFileSync(new URL("../assets/js/member-audit-panel.js", import.meta.url), "utf8"), browser);
  browser.window.SNHMemberAuditPanel.init(["club_admin"]);
  await browser.window.SNHMemberAuditPanel.load(false);
  const rows = nodes.get("member-audit-table-body").children;
  assert.equal(rows[1].children[0].children[0].textContent, "Event: Open House");
  assert.equal(rows[1].children[0].children.at(-1).textContent, "Audit entry ID: audit-1");
  assert.equal(rows[3].children[0].children[0].textContent, "Game image: Medieval Madness");
  assert.equal(rows[3].children[0].children.at(-1).textContent, "Audit entry ID: audit-2");
  assert.equal(rows[0].children[4].textContent, "Open House");
  assert.equal(rows[4].children[3].children[0].textContent, "Status · draft → approved");
  assert.equal(rows[5].children[0].children[1].children.length, 1);
  assert.equal(rows[6].children[3].children[0].textContent, "Enabled · No → Yes");
  assert.equal(rows[6].children[4].textContent, "website_roadmap_enabled");
  assert.equal(rows[7].children[0].children[2].textContent, "Reason: Taking another look");
  assert.equal(rows[8].children[3].children[0].textContent, "Legacy entry · submitted fields");
  assert.equal(rows[8].children[4].children[0].textContent, "Club ticket");
  const legacy = rows[9].children[0].children;
  assert.equal(legacy[1].textContent, "Submitted fields");
  assert.deepEqual(legacy[3].children.map(field => field.children[0].textContent), ["Title", "Status"]);
  assert.equal(legacy[4].textContent, "Record before the edit");
  assert.equal(rows[10].children[3].children[0].textContent, "Status · Incoming → In progress");
  assert.equal(rows[10].children[4].children[0].textContent, "Venom (Premium)");
  const saved = rows[11].children[0].children;
  assert.equal(saved[0].textContent, "Club ticket: Venom");
  assert.equal(saved[1].textContent, "Saved changes");
  assert.equal(saved[2].children.length, 1);
  assert.equal(saved[3].textContent, "Record before the edit");
  assert.equal(saved[5].textContent, "Record ID: " + eventId);
  assert.equal(rows[12].children[3].children[0].textContent, "1 added · 1 updated · 2 vote-only");
  assert.equal(rows[12].children[4].textContent, "PinTips import");
  const [name, totals, gameRef] = rows[13].children[0].children[3].children[0].children;
  assert.equal(name.textContent, "Venom (Premium)");
  assert.equal(totals.textContent, "1 added · 1 updated · 2 vote-only");
  assert.equal(gameRef.textContent, "Venom (Premium) · Game ID " + gameId);
  assert.match(rows[15].children[0].children[2].textContent, /recorded totals only/);
  assert.equal(rows[16].children[3].children[0].textContent,
    "Removed from club via Pinball Map · Departure date unknown");
  assert.ok(rows[17].children[0].children.some(child =>
    child.textContent === "Game ID " + gameId + " · Import run ID " + eventId));
  assert.equal(rows[18].children[3].textContent, "Template test");
  assert.equal(rows[18].children[3].children[0].textContent, "Accepted");
  assert.equal(rows[18].children[4].textContent, "Club Inbox alert");
  assert.equal(rows[19].children[0].children[1].textContent, "Accepted by Resend");
  assert.equal(rows[20].children[3].textContent, "Alias reassigned");
  assert.equal(rows[20].children[3].children.length, 0);
  assert.equal(rows[20].children[4].children[0].textContent, "club@example.test");
  assert.equal(rows[21].children[0].children[1].tag, "p");
  assert.equal(rows[21].children[0].children[1].textContent, "Alex → Joshua");
  assert.equal(rows[23].children[0].children[1].textContent, "Forwarding destination: Joshua (current member name)");
});

test("Games history shows the owner change and drops legacy boolean and timestamp noise", () => {
  const result = changes({
    module: "games",
    action: "update",
    old_data: { partyId: null, hideOwnerPublic: "false", updated_at: "old" },
    new_data: { partyId: "party-uuid", hideOwnerPublic: false, updated_at: "new" },
    owner_labels: { after: "Club Owner" }
  });
  assert.deepEqual(Array.from(result.fields, field => [field.key, field.before, field.after]),
    [["partyId", null, "Club Owner"]]);
});

test("saved ticket clears are explicit", () => {
  const result = changes({ module: "games", entity_type: "club_issue", action: "update",
    old_data: { body: "Previous note" }, new_data: { body: null }, metadata: { audit_format: "field_changes_v1" } });
  assert.equal(result.fields[0].after, "Cleared");
});
