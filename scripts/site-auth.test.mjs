import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = await readFile(path.join(root, "assets", "js", "site-auth.js"), "utf8");

function loadSiteAuth({ session = null, roles = [] } = {}) {
  let getSessionCalls = 0;
  let memberQueryCalls = 0;
  let roleQueryCalls = 0;
  let authListener = null;
  const location = {
    pathname: "/members.html",
    search: "?panel=games&game=123",
    hash: "#games",
    href: ""
  };
  const client = {
    auth: {
      async getSession() {
        getSessionCalls += 1;
        return { data: { session }, error: null };
      },
      onAuthStateChange(callback) {
        authListener = callback;
        return { data: { subscription: { unsubscribe() {} } } };
      },
      async signOut() {
        return { error: null };
      }
    },
    from(table) {
      if (table === "members") {
        memberQueryCalls += 1;
        return {
          select() { return this; },
          eq() { return this; },
          async maybeSingle() { return { data: { id: "member-1" }, error: null }; }
        };
      }
      assert.equal(table, "member_roles");
      roleQueryCalls += 1;
      return {
        select() { return this; },
        async eq() {
          return { data: roles.map((role_slug) => ({ role_slug })), error: null };
        }
      };
    }
  };
  const context = { window: { snhSupabase: client, location } };
  vm.runInNewContext(source, context, { filename: "site-auth.js" });
  return {
    auth: context.window.SNHSiteAuth,
    location,
    emitAuth: (event, nextSession) => authListener(event, nextSession),
    counts: () => ({ getSessionCalls, memberQueryCalls, roleQueryCalls })
  };
}

test("session lookup is cached and auth changes refresh the cached value", async () => {
  const signedIn = { user: { id: "user-1" } };
  const fixture = loadSiteAuth({ session: signedIn });
  assert.equal(await fixture.auth.getSession(), signedIn);
  assert.equal(await fixture.auth.getSession(), signedIn);
  assert.equal(fixture.counts().getSessionCalls, 1);

  fixture.emitAuth("SIGNED_OUT", null);
  assert.equal(await fixture.auth.getSession(), null);
  assert.equal(fixture.counts().getSessionCalls, 1);
});

test("role lookup is cached and capabilities map to canonical role groups", async () => {
  const fixture = loadSiteAuth({ roles: ["games_editor"] });
  const first = await fixture.auth.fetchMemberRoles("user-1");
  const second = await fixture.auth.fetchMemberRoles("user-1");
  assert.deepEqual(first, ["games_editor"]);
  assert.deepEqual(second, ["games_editor"]);
  assert.deepEqual(fixture.counts(), { getSessionCalls: 0, memberQueryCalls: 1, roleQueryCalls: 1 });
  assert.equal(fixture.auth.can(first, "games.manage"), true);
  assert.equal(fixture.auth.can(first, "events.manage"), false);
  assert.equal(fixture.auth.can(first, "unknown.capability"), false);
});

test("effective roles inherit domain editors and Website Administrator domain admins", () => {
  const fixture = loadSiteAuth();
  const assigned = ["events_admin"];
  const effective = fixture.auth.getEffectiveRoles(assigned);

  assert.deepEqual(assigned, ["events_admin"]);
  assert.deepEqual([...effective], ["events_admin", "events_editor", "website_volunteer"]);
  assert.equal(fixture.auth.memberHasAnyRole(assigned, "events_editor"), true);

  const websiteAdminRoles = fixture.auth.getEffectiveRoles(["club_admin"]);
  for (const role of [
    "membership_admin",
    "membership_editor",
    "events_admin",
    "events_editor",
    "photos_admin",
    "photos_editor",
    "games_admin",
    "games_editor",
    "publishing_admin",
    "publishing_editor",
    "website_volunteer"
  ]) {
    assert.equal(websiteAdminRoles.includes(role), true);
  }
});

test("no assigned roles do not derive Website Volunteer status", () => {
  const fixture = loadSiteAuth();

  assert.deepEqual([...fixture.auth.getEffectiveRoles([])], []);
  assert.equal(fixture.auth.can([], "website.volunteer"), false);
});

test("unknown assigned roles do not derive volunteer status or other authorization", () => {
  const fixture = loadSiteAuth();
  const effective = fixture.auth.getEffectiveRoles(["unknown_role"]);

  assert.deepEqual([...effective], []);
  assert.equal(fixture.auth.can(["unknown_role"], "website.volunteer"), false);
  assert.equal(fixture.auth.memberHasAnyRole(["unknown_role"], "events_editor"), false);
  assert.equal(fixture.auth.memberHasAnyRole(["unknown_role"], "club_admin"), false);
});

test("directly supplied Website Volunteer status is not an assignable role", () => {
  const fixture = loadSiteAuth();
  const assigned = ["website_volunteer"];

  assert.deepEqual([...fixture.auth.getEffectiveRoles(assigned)], []);
  assert.equal(fixture.auth.can(assigned, "website.volunteer"), false);
  assert.deepEqual(assigned, ["website_volunteer"]);
});

test("recognized assignable roles derive Website Volunteer without changing assignment data", () => {
  const fixture = loadSiteAuth({ roles: ["photos_admin"] });
  const assigned = ["photos_admin"];

  assert.equal(fixture.auth.can(assigned, "website.volunteer"), true);
  assert.deepEqual([...fixture.auth.getEffectiveRoles(assigned)], [
    "photos_admin",
    "photos_editor",
    "website_volunteer"
  ]);
  assert.deepEqual(assigned, ["photos_admin"]);
});

test("requireAuth preserves the member route when redirecting to sign in", async () => {
  const fixture = loadSiteAuth({ session: null });
  assert.equal(await fixture.auth.requireAuth({ redirectToSignin: true }), null);
  assert.equal(
    fixture.location.href,
    "signin.html?next=" + encodeURIComponent("members.html?panel=games&game=123#games")
  );
});


test("delegation requires an assignable catalog target and the correct administrator", () => {
  const { auth } = loadSiteAuth();
  const targets = Object.keys(auth.ROLE_CATALOG).filter(slug => auth.ROLE_CATALOG[slug].assignable);
  assert.equal(targets.length, 13);
  assert.ok(targets.includes("game_coordinator"));
  assert.ok(targets.includes("inbox_member"));
  for (const actor of [[], ["membership_editor"], ["membership_admin"], ["club_admin"],
    ["events_admin"], ["game_coordinator"], ["board"], ["website_volunteer"], ["unknown_role"],
    ["membership_editor", "membership_admin"]]) {
    for (const target of targets) {
      const expected = actor.includes("club_admin") ||
        (actor.includes("membership_admin") && !["club_admin", "membership_admin", "inbox_member"].includes(target));
      assert.equal(auth.canAssignMemberRole(actor, target), expected, `${actor} -> ${target}`);
      assert.equal(auth.canAssignMemberRole(actor, ` ${target.toUpperCase()} `), expected);
    }
    for (const target of ["website_volunteer", "unknown_role", "toString", "__proto__", "", null]) {
      assert.equal(auth.canAssignMemberRole(actor, target), false);
    }
  }
  assert.equal(auth.can(["membership_editor"], "membership.manage"), true);
});

test("portal assignable roles are derived from catalog metadata, not effective access groups", async () => {
  const { auth } = loadSiteAuth();
  const portal = await readFile(path.join(root, "assets/js/member-portal.js"), "utf8");
  const declaration = portal.slice(portal.indexOf("  var ASSIGNABLE_MEMBER_ROLES ="), portal.indexOf("  async function fetchMemberAdminStats"));
  const catalog = { ...auth.ROLE_CATALOG, derived_test: { assignable: false } };
  const context = { window: { SNHSiteAuth: { ROLE_CATALOG: catalog } } };
  vm.runInNewContext(declaration, context);
  assert.deepEqual([...context.ASSIGNABLE_MEMBER_ROLES], Object.keys(catalog).filter(slug => catalog[slug].assignable));
  assert.equal(context.ASSIGNABLE_MEMBER_ROLES.includes("website_volunteer"), false);
});
