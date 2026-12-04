import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../assets/js/umami-analytics.js", import.meta.url), "utf8");

function loadAnalytics(url, disabled = false) {
  const location = new URL(url);
  const storage = new Map(disabled ? [["umami.disabled", "1"]] : []);
  const tracker = new EventTarget();
  tracker.dataset = {};
  const requests = [];
  let installed = false;
  const document = {
    createElement: () => tracker,
    head: { appendChild() { installed = true; } }
  };
  const window = new EventTarget();
  Object.assign(window, {
    location,
    history: { replaceState(_state, _title, path) { location.href = new URL(path, location); } },
    localStorage: { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage), removeItem: storage.delete.bind(storage) }
  });
  vm.runInNewContext(source, { document, window });

  function finishLoading() {
    const props = { url: location.pathname, website: tracker.dataset.websiteId };
    window.umami = { track: (payload) => requests.push(structuredClone(payload ? payload(props) : props)) };
    if (tracker.dataset.autoPageview !== "false") window.umami.track();
    tracker.dispatchEvent(new Event("load"));
  }

  return { window, location, installed, tracker, requests, finishLoading };
}

test("tracks the initial member section once even if the tracker loads later", () => {
  const page = loadAnalytics("https://snhpinballclub.com/members.html?panel=games&game=private#auth-token");
  assert.equal(page.tracker.dataset.autoPageview, "false");
  assert.equal(page.tracker.dataset.excludeSearch, "true");
  assert.equal(page.tracker.dataset.excludeHash, "true");
  page.window.SNHTrackMemberPageView("games");
  page.window.SNHTrackMemberPageView("games");
  assert.deepEqual(page.requests, []);
  page.finishLoading();
  page.window.SNHTrackMemberPageView("games");
  assert.deepEqual(page.requests, [{ url: "/members/games", website: page.tracker.dataset.websiteId }]);
  assert.equal(page.location.search, "?panel=games&game=private");
});

test("tracks member section changes, including returning to a previously viewed section", () => {
  const page = loadAnalytics("https://www.snhpinballclub.com/members");
  page.finishLoading();
  for (const panel of ["membership", "profile", "profile", "events", "operations", "profile"]) {
    page.window.SNHTrackMemberPageView(panel);
  }
  assert.deepEqual(page.requests.map(({ url }) => url), [
    "/members/membership", "/members/profile", "/members/events", "/members/operations", "/members/profile"
  ]);
});

test("member navigation can proceed if the tracker is blocked", () => {
  const page = loadAnalytics("https://snhpinballclub.com/members");
  page.window.SNHTrackMemberPageView("membership");
  page.tracker.dispatchEvent(new Event("error"));
  assert.equal(page.window.SNHTrackMemberPageView, undefined);
  assert.deepEqual(page.requests, []);
});

test("tracking remains production-only and respects opt-out and opt-in", () => {
  for (const page of [
    loadAnalytics("https://staging.snhpinballclub.com/members"),
    loadAnalytics("https://snhpinballclub.com/members", true),
    loadAnalytics("https://snhpinballclub.com/members#umami-opt-out")
  ]) {
    assert.equal(page.installed, false);
    assert.equal(page.window.SNHTrackMemberPageView, undefined);
  }
  assert.equal(loadAnalytics("https://snhpinballclub.com/members#umami-opt-in", true).installed, true);
});

test("Time on Tilt loads the shared script and retains one automatic page view", async () => {
  const html = await readFile(new URL("../on-the-floor.html", import.meta.url), "utf8");
  assert.equal([...html.matchAll(/<script\b[^>]*src="\/assets\/js\/umami-analytics\.js"/g)].length, 1);
  const page = loadAnalytics("https://snhpinballclub.com/on-the-floor");
  page.finishLoading();
  assert.deepEqual(page.requests.map(({ url }) => url), ["/on-the-floor"]);
});
