import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import ts from "typescript";
const read = (path) => readFile(new URL("../" + path, import.meta.url), "utf8");
const source = await read("supabase/functions/pinballmap-ingest/merge.ts");
const code = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const { reconstructVisits, buildPinballRpcPayload: plan } = new Function(
  "exports",
  code + "\nreturn exports;",
)({});
const archive = "docs/archives/pinballmap/2026-12-30/";
const event = (id, created_at, arrival = true) => ({
  id,
  created_at,
  machine_id: 1,
  machine_name: "Sample (Test, 1999)",
  location_id: 8908,
  submission_type: arrival ? "new_lmx" : "remove_machine",
});
const feed = (...user_submissions) => ({ user_submissions });
const a = event(1, "2026-04-22T03:30:00Z"),
  b = event(2, "2026-04-24T03:30:00Z", false);
const c = event(3, "2026-04-24T04:01:00Z");
const game = {
  id: "g",
  title: "Alternate title",
  slug: "alias",
  manual_at_club_override: null,
  map_at_club: true,
};
const row = {
  game_id: "g",
  address: "Haines St",
  pinball_map_location_id: 8908,
  pinball_map_machine_id: 1,
  joined_club_date: "2026-04-21",
  left_club_date: null,
  date_unknown: false,
};
const stored = (...rows) => new Map([["g", rows]]);

test("both #447 snapshots preserve gaps after confirmed corrections independently of input order", async () => {
  for (const [path, count, pairs] of [
    ["data/pinballmap-location-8908-activity.json", 102, 140],
    ["feed.json", null, 142],
  ]) {
    const input = JSON.parse(await read(archive + path));
    const result = reconstructVisits(input);
    input.user_submissions.reverse();
    assert.deepEqual(reconstructVisits(input), result);
    const all = [...result.visits.values()].flat();
    assert.equal(all.filter((v) => v.end).length, pairs);
    if (count) {
      assert.equal(result.visits.size, count);
      const gaps = [...result.visits.values()]
        .map((list) =>
          list
            .slice(1)
            .reduce(
              (sum, v, i) => sum + (Date.parse(v.start.day) - Date.parse(list[i].end.day)) / 86400000,
              0,
            ),
        )
        .filter((n) => n > 0);
      assert.equal(gaps.length, 26);
      assert.equal(
        gaps.reduce((a, b) => a + b),
        14370,
      );
    } else {
      assert.equal(all.filter((v) => !v.end).length, 20);
      assert.deepEqual(result.reviews, []);
      const star = all.filter((v) => [670074, 679030].includes(v.start.id));
      assert.equal(star.length, 2);
      assert.equal(star.find((v) => v.start.id === 670074).end.id, 679031);
      assert.notEqual(star[0].start.machine, star[1].start.machine);
    }
  }
});

test("return across move, exact closure, duplicate input and unchanged replay", () => {
  const f = feed(c, b, a, c);
  const created = plan(f, [], stored()).creates[0];
  assert.deepEqual(
    created.locationStints.map((s) => [s.address, s.joinedClubDate, s.leftClubDate]),
    [
      ["Haines St", "2026-04-21", "2026-04-23"],
      ["Bridge St", "2026-04-24", undefined],
    ],
  );
  const first = plan(f, [game], stored(row));
  assert.deepEqual(
    first.updates.map((u) => u.stint),
    created.locationStints,
  );
  const replay = plan(
    f,
    [game],
    stored(
      { ...row, left_club_date: "2026-04-23" },
      { ...row, address: "Bridge St", joined_club_date: "2026-04-24" },
    ),
  );
  assert.deepEqual([replay.updates, replay.creates, replay.reviews], [[], [], []]);
  assert.throws(() => reconstructVisits(feed(a, { ...b, id: 1 })), /Conflicting/);
});

test("DST fall-back, timestamp ties and same-day changes are deterministic and held", () => {
  const start = event(9, "2025-11-02T01:59:00-04:00"),
    end = event(8, "2025-11-02T01:01:00-05:00", false);
  const result = reconstructVisits(feed(end, start));
  assert.equal(result.visits.get(1)[0].end.id, 8);
  assert.equal(plan(feed(end, start), [], stored()).creates.length, 0);
  const tied = { ...end, created_at: start.created_at, id: 10 };
  assert.equal(reconstructVisits(feed(tied, start)).visits.get(1)[0].end.id, 10);
  assert.equal(
    reconstructVisits(
      feed(event(4, "2025-03-09T04:59:00Z"), event(5, "2025-03-09T07:01:00Z", false)),
    ).visits.get(1)[0].start.day,
    "2025-03-08",
  );
});

test("manual changes, unlinked aliases, partial feeds and unapproved history stay untouched", () => {
  for (const result of [
    plan(feed(b), [game], stored(row)),
    plan(feed(c), [game], stored(row)),
    plan(feed(a, b), [game], stored({ ...row, date_unknown: true })),
    plan(feed(a, b), [game], stored({ ...row, left_club_date: "2026-04-22" })),
    plan(feed(a, b), [{ ...game, manual_at_club_override: false }], stored(row)),
    plan(feed(a, b), [{ ...game, title: "Sample" }], stored()),
    plan({ ...feed(a, b, c), afterInstant: Date.parse("2026-12-30") }, [game], stored(row)),
    plan(feed(a, c), [], stored()),
    plan(feed(a), [], stored()),
  ]) {
    assert.deepEqual([result.updates, result.creates], [[], []]);
    assert.ok(result.reviews.length);
  }
});
test("a new Bridge Street visit appends after a closed visit without rewriting history", () => {
  const departure = event(4, "2026-09-05T16:00:00Z", false);
  const returned = event(5, "2027-01-15T16:00:00Z");
  const data = {
    ...feed(returned, departure, c),
    afterInstant: Date.parse("2026-12-30T03:38:58.690Z"),
  };
  const prior = {
    ...row,
    address: "Bridge St",
    joined_club_date: "2026-04-24",
    left_club_date: "2026-09-05",
  };
  const first = plan(data, [{ ...game, map_at_club: false }], stored(prior));
  assert.equal(first.updates.length, 1);
  assert.equal(first.updates[0].stint.joinedClubDate, "2027-01-15");
  assert.equal(first.updates[0].mapAtClub, true);
  const current = { ...prior, joined_club_date: "2027-01-15", left_club_date: null };
  const replay = plan(data, [game], stored(prior, current));
  assert.deepEqual([replay.updates, replay.creates, replay.reviews], [[], [], []]);
});

test("verified address aliases preserve stored text on departure and reject other premises", () => {
  const haines = "134 Haines Street, Nashua, NH";
  const bridge = "48 Bridge St, Unit 3A, Nashua";
  const departure = event(4, "2027-01-04T16:00:00Z", false);
  for (const [start, end, address, joined] of [
    [a, b, haines, "2026-04-21"],
    [c, departure, bridge, "2026-04-24"],
  ]) {
    const prior = { ...row, joined_club_date: joined, address };
    const result = plan(feed(start, end), [game], stored(prior));
    assert.deepEqual(result.reviews, []);
    assert.equal(result.updates[0].stint.address, address);
    for (const wrong of [address === haines ? bridge : haines, "48 Bridge St, Unit 9, Nashua"]) {
      const held = plan(feed(start, end), [game], stored({ ...prior, address: wrong }));
      assert.equal(held.updates.length, 0);
      assert.equal(held.reviews.length, 1);
    }
  }
});

test("confirmed Premium and Bally visits replay without changes, Grand Prix uses Eastern time", async () => {
  const input = JSON.parse(await read(archive + "feed.json"));
  const original = structuredClone(input);
  const { visits } = reconstructVisits(input);
  assert.deepEqual(input, original);
  assert.equal(visits.has(3433), false);
  const rush = visits.get(3432);
  assert.equal(rush.length, 1);
  assert.equal(rush[0].start.name, "Rush (Premium)");
  assert.equal(visits.get(760).length, 3);
  assert.equal(visits.get(793).at(-1).start.day, "2026-11-30");
  for (const [machine, start, end] of [
    [3432, "2024-04-18", "2024-08-29"], [760, "2024-09-05", "2025-04-13"],
  ]) {
    const visit = visits.get(machine).at(-1);
    assert.deepEqual([visit.start.day, visit.end.day], [start, end]);
    const rows = input.user_submissions.filter(r =>
      [3432, 3433, 760].includes(r.machine_id) && r.id >= visit.start.id && r.id <= visit.end.id);
    const result = plan(feed(...rows), [{ ...game, map_at_club: false }], stored({
      ...row, pinball_map_machine_id: machine, joined_club_date: start, left_club_date: end,
    }));
    assert.deepEqual([result.updates, result.creates, result.reviews], [[], [], []]);
  }
});

test("changed evidence, other locations and future movements retain normal review", async () => {
  const input = JSON.parse(await read(archive + "feed.json"));
  const rush = input.user_submissions.filter(r => [3432,3433].includes(r.machine_id));
  const first = rush.find(r => r.id === 387628);
  const extra = { ...first, id: 999999, created_at: "2024-05-04T10:00:00Z" };
  for (const data of [
    feed(...rush.filter(r => r.id !== 391002)),
    feed(...rush, extra),
    { meta: { location_id: 77 }, user_submissions: rush.map(r => ({ ...r, location_id: 77 })) },
  ]) assert.ok(reconstructVisits(data).blocked.has(3433));
  const future = { ...extra, created_at: "2027-01-01T15:00:00Z" };
  const result = reconstructVisits(feed(...rush, future, { ...future, id: 1000000, submission_type: "remove_machine" }));
  assert.ok(result.blocked.has(3433));
  assert.equal(result.visits.get(3432).length, 1);
});
