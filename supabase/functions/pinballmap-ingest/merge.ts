/**
 * Pinball Map user_submissions → RPC payload for snh_pinballmap_upsert_from_activity.
 * Movement decisions are based on listing IDs, never inferred physical cabinets.
 */

const RE_PINBALLMAP_SUFFIX = / \(([^)]+, \d{4})\)\s*$/;
const LEGACY_PINBALLMAP_LOCATION_ID = 8908;
const HAINES_ADDRESS = "Haines St";
const BRIDGE_ADDRESS = "Bridge St";
// Only verified club aliases. Never infer a match from a street name alone.
const clubAddresses = new Map([
  ["134 haines street, nashua, nh", HAINES_ADDRESS],
  ["48 bridge st, unit 3a, nashua", BRIDGE_ADDRESS],
  ["haines st", HAINES_ADDRESS],
  ["bridge st", BRIDGE_ADDRESS],
]);
function storedSite(location: number, address: string) {
  if (location !== LEGACY_PINBALLMAP_LOCATION_ID) return address;
  return clubAddresses.get(address.trim().toLowerCase()) ?? address;
}

const HAINES_LAST_DAY = "2026-04-23";
const BRIDGE_FIRST_DAY = "2026-04-24";

export type DbGame = {
  id: string;
  deleted_at?: string | null;
  slug: string;
  title: string;
  map_at_club: boolean;
  manual_at_club_override: boolean | null;
  release_date?: string | null;
  manufacturer?: string | null;
  ipdb_url?: string | null;
  opdb_id?: string | null;
  opdb_matched_via?: string | null;
  opdb_canonical_name?: string | null;
};

export type DbStint = {
  id: string;
  game_id: string;
  address: string;
  pinball_map_location_id: number | null;
  pinball_map_machine_id: number | null;
  joined_club_date: string | null;
  left_club_date: string | null;
  date_unknown: boolean;
  created_at?: string | null;
};

export type ActivityRow = {
  deleted_at?: string | null;
  location_id?: number;
  id?: number | string;
  submission_type?: string;
  comment?: string | null;
  machine_name?: string;
  machine_id?: number | null;
  created_at?: string;
};

export type MachineDetail = {
  id?: number | string;
  name?: string | null;
  year?: number | string | null;
  manufacturer?: string | null;
  ipdb_id?: number | string | null;
  opdb_id?: string | null;
};

export type ActivityPayload = {
  afterInstant?: number;
  meta?: { location_id?: number | string; location_name?: string };
  user_submissions?: ActivityRow[];
  machine_details?: MachineDetail[];
};

export function buildPinballConditionPayload(activity: ActivityPayload): {
  location_id: number;
  rows: Record<string, unknown>[];
} {
  const meta = activity.meta || {};
  const locationId =
    Number(meta.location_id ?? LEGACY_PINBALLMAP_LOCATION_ID) || LEGACY_PINBALLMAP_LOCATION_ID;
  const rows: Record<string, unknown>[] = [];
  for (const row of activity.user_submissions || []) {
    if (row.submission_type !== "new_condition") continue;
    const submissionId = row.id != null ? String(row.id) : "";
    const comment = String(row.comment || "").trim();
    const machineName = String(row.machine_name || "").trim();
    const createdAt = String(row.created_at || "").trim();
    if (!submissionId || !comment || !machineName || !createdAt) continue;
    rows.push({
      submissionId,
      machineName,
      machineId: row.machine_id != null ? Number(row.machine_id) : null,
      comment,
      createdAt,
    });
  }
  return { location_id: locationId, rows };
}

function normalizeMapTitle(machineName: string): string {
  let s = (machineName || "").trim();
  for (;;) {
    const m = RE_PINBALLMAP_SUFFIX.exec(s);
    if (!m) break;
    s = s.slice(0, m.index).trim();
  }
  return s;
}

function parseYearMfr(machineName: string): { mfr: string | null; yr: string | null } {
  const m = /\(([^)]+), (\d{4})\)\s*$/.exec(machineName.trim());
  if (!m) return { mfr: null, yr: null };
  const inner = m[1].trim();
  if (inner.includes(")")) return { mfr: null, yr: null };
  return { mfr: inner, yr: m[2].trim() };
}

function addressForLocation(locationId: number, meta: ActivityPayload["meta"]): string {
  if (locationId === LEGACY_PINBALLMAP_LOCATION_ID) return HAINES_ADDRESS;
  const name = meta?.location_name;
  if (name) return `${name} (Pinball Map location ${locationId})`;
  return `Pinball Map location ${locationId}`;
}

const localDay = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" });
type Movement = {
  id: number;
  machine: number;
  name: string;
  raw: string;
  instant: number;
  day: string;
  arrival: boolean;
};
type Visit = { start: Movement; end?: Movement; address: string };
type Review = { reason: string; machine: number; ids: number[] };

// Club-confirmed corrections at location 8908. Only collapse a complete, unchanged
// sequence; any new movement in its date range goes through normal review.
function reconcileClubVisits(events: Map<number, Movement>) {
  function continuousVisit(models: number[], from: string, to: string, expected: [number, number, string][]) {
    const rows = [...events.values()]
      .filter(r => models.includes(r.machine) && r.day >= from && r.day <= to)
      .sort((a, b) => a.instant - b.instant || a.id - b.id);
    if (rows.length !== expected.length || !rows.every((r, i) => {
      const [id, machine, day] = expected[i];
      return r.id === id && r.machine === machine && r.day === day && r.arrival === (i % 2 === 0);
    })) return;
    // Preserve the original arrival time and use the confirmed model at departure.
    const first = rows[0], last = rows[rows.length - 1];
    events.set(first.id, { ...first, machine: last.machine, name: last.name });
    for (const row of rows.slice(1, -1)) events.delete(row.id);
  }

  // Enhanced lighting led to a mistaken LE listing. One Rush Premium throughout.
  continuousVisit([3433, 3432], "2024-04-18", "2024-08-29", [
    [387628, 3433, "2024-04-18"], [391001, 3433, "2024-05-02"],
    [391002, 3433, "2024-05-02"], [406853, 3433, "2024-06-24"],
    [406854, 3432, "2024-06-24"], [425562, 3432, "2024-08-29"],
  ]);
  // The Bally Game Show never left on September 26.
  continuousVisit([760], "2024-09-05", "2025-04-13", [
    [427749, 760, "2024-09-05"], [433531, 760, "2024-09-26"],
    [433568, 760, "2024-09-26"], [488862, 760, "2025-04-13"],
  ]);
}

export function reconstructVisits(activity: ActivityPayload) {
  const location = Number(activity.meta?.location_id ?? LEGACY_PINBALLMAP_LOCATION_ID);
  const events = new Map<number, Movement>();
  const reviews: Review[] = [];
  const blocked = new Set<number>();
  function flag(reason: string, ...rows: Movement[]) {
    for (const row of rows) blocked.add(row.machine);
    reviews.push({ reason, machine: rows[0].machine, ids: rows.map((r) => r.id) });
  }
  for (const row of activity.user_submissions ?? []) {
    if (row.deleted_at || !["new_lmx", "remove_machine"].includes(row.submission_type ?? "")) continue;
    if (row.location_id != null && Number(row.location_id) !== location) continue;
    const id = Number(row.id),
      machine = Number(row.machine_id),
      raw = row.created_at ?? "";
    const instant = Date.parse(raw);
    if (
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      !Number.isSafeInteger(machine) ||
      machine <= 0 ||
      !Number.isFinite(instant) ||
      !/(Z|[+-]\d\d:\d\d)$/.test(raw)
    )
      throw Error("Invalid listing movement");
    const event = {
      id,
      machine,
      raw,
      instant,
      name: normalizeMapTitle(row.machine_name ?? ""),
      day: localDay.format(instant),
      arrival: row.submission_type === "new_lmx",
    };
    const prev = events.get(id);
    if (prev && JSON.stringify(prev) !== JSON.stringify(event)) throw Error("Conflicting submission ID");
    events.set(id, event);
  }
  if (location === LEGACY_PINBALLMAP_LOCATION_ID) reconcileClubVisits(events);
  const visits = new Map<number, Visit[]>();
  const ordered = [...events.values()].sort((a, b) => a.instant - b.instant || a.id - b.id);
  const byDay = new Map<string, Movement[]>();
  for (const event of ordered) {
    const { machine, day } = event;
    const list = visits.get(machine) ?? [];
    visits.set(machine, list);
    const last = list.at(-1);
    const sameDay = byDay.get(day) ?? [];
    for (const other of sameDay) {
      if (other.machine === machine) flag("same-day movements", other, event);
      else if (
        other.arrival !== event.arrival &&
        event.name &&
        other.name.replace(/\s*\([^()]+\)$/, "").toLowerCase() ===
          event.name.replace(/\s*\([^()]+\)$/, "").toLowerCase()
      ) {
        // Owner verified separate Star Wars cabinets in #447. Never merge editions.
        if (!(location === 8908 && other.id === 679030 && event.id === 679031))
          flag("possible edition change", other, event);
      }
    }
    sameDay.push(event);
    byDay.set(day, sameDay);
    if (event.arrival) {
      if (last && !last.end) flag("consecutive arrivals", last.start, event);
      list.push({
        start: event,
        address:
          location === LEGACY_PINBALLMAP_LOCATION_ID
            ? day < BRIDGE_FIRST_DAY
              ? HAINES_ADDRESS
              : BRIDGE_ADDRESS
            : addressForLocation(location, activity.meta),
      });
    } else if (!last || last.end) flag("unmatched departure", event);
    else last.end = event;
  }
  for (const list of visits.values())
    for (const v of list) {
      if (v.address === HAINES_ADDRESS && (!v.end || v.end.day > HAINES_LAST_DAY))
        flag("unresolved move boundary", v.start);
    }
  return { visits, reviews, blocked };
}

export function buildPinballRpcPayload(
  activity: ActivityPayload,
  games: DbGame[],
  stintsByGameId: Map<string, DbStint[]>,
): {
  location_id: number;
  location_address: string;
  reviews: Review[];
  updates: Record<string, unknown>[];
  creates: Record<string, unknown>[];
} {
  const meta = activity.meta || {};
  const locationId = Number(meta.location_id ?? 8908) || 8908;
  const locationAddress = addressForLocation(locationId, meta);
  const subs = activity.user_submissions || [];
  const machineDetailsById = new Map<number, MachineDetail>();
  for (const detail of activity.machine_details || []) {
    const id = Number(detail.id);
    if (Number.isFinite(id)) machineDetailsById.set(id, detail);
  }

  function metadataFromDetail(machineId: number | null): Record<string, unknown> {
    if (machineId == null) return {};
    const detail = machineDetailsById.get(machineId);
    if (!detail) return {};
    const out: Record<string, unknown> = {};
    const manufacturer = String(detail.manufacturer || "").trim();
    const year = String(detail.year || "").trim();
    const ipdbId = String(detail.ipdb_id || "").trim();
    const opdbId = String(detail.opdb_id || "").trim();
    const canonicalName = String(detail.name || "").trim();
    if (manufacturer) out.manufacturer = manufacturer;
    if (/^\d{4}$/.test(year)) out.releaseDate = `${year}-01-01`;
    if (/^\d+$/.test(ipdbId)) out.ipdbUrl = `https://www.ipdb.org/machine.cgi?id=${ipdbId}`;
    if (opdbId) {
      out.opdbId = opdbId;
      out.opdbMatchedVia = "pinballmap_machine_details";
      if (canonicalName) out.opdbCanonicalName = canonicalName;
    }
    return out;
  }

  const { visits, reviews, blocked } = reconstructVisits(activity);
  const updates: Record<string, unknown>[] = [],
    creates: Record<string, unknown>[] = [];
  const titleKey = (name: string) =>
    normalizeMapTitle(name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const aliases = (name: string) =>
    titleKey(name)
      .replace(/^(the|a|an) /, "")
      .replace(/ (the|a|an)$/, "");
  const names = [...visits.values()].map((list) => aliases(list.at(-1)?.start.name ?? ""));
  for (const [machine, list] of visits) {
    if (!list.length || blocked.has(machine)) continue;
    const latest = list.at(-1)!;
    const title = latest.start.name;
    const key = titleKey(title);
    const on = !latest.end;
    const review = (reason: string) => reviews.push({ reason, machine, ids: list.map((v) => v.start.id) });
    const linked = games.filter((g) =>
      stintsByGameId
        .get(g.id)
        ?.some((s) => s.pinball_map_location_id === locationId && s.pinball_map_machine_id === machine),
    );
    if (linked.length > 1 || linked[0]?.deleted_at) {
      review("ambiguous or archived game");
      continue;
    }
    const metadata = metadataFromDetail(machine);
    const stint = (v: Visit) => ({
      address: v.address,
      pinballMapLocationId: locationId,
      pinballMapMachineId: machine,
      joinedClubDate: v.start.day,
      ...(v.end ? { leftClubDate: v.end.day } : {}),
    });
    // Historical gaps require the separate reviewed backfill, never a scheduled repair.
    const eligible = (v: Visit) => v.start.instant > (activity.afterInstant ?? -Infinity);
    const game = linked[0];
    if (!game) {
      const slug = key.replaceAll(" ", "-");
      if (
        !key ||
        names.filter((n) => n === aliases(title)).length !== 1 ||
        games.some(
          (g) =>
            g.slug === slug ||
            aliases(g.title) === aliases(title) ||
            titleKey(g.title).startsWith(key + " ") ||
            key.startsWith(titleKey(g.title) + " ") ||
            (metadata.opdbId && metadata.opdbId === g.opdb_id) ||
            (metadata.ipdbUrl && metadata.ipdbUrl === g.ipdb_url),
        )
      ) {
        review("unresolved title or model identity");
        continue;
      }
      if (!list.every(eligible)) {
        review("historical identity requires review");
        continue;
      }
      const { mfr, yr } = parseYearMfr(
        subs.find((r) => Number(r.id) === latest.start.id)?.machine_name ?? "",
      );
      creates.push({
        slug,
        title,
        details: "Listed on Pinball Map on " + list[0].start.day + ".",
        manufacturer: mfr,
        releaseDate: yr ? yr + "-01-01" : null,
        ...metadata,
        mapAtClub: on,
        locationStints: list.map(stint),
      });
      continue;
    }
    const existing = stintsByGameId.get(game.id) ?? [];
    if (
      game.manual_at_club_override != null ||
      existing.some(
        (s) =>
          s.date_unknown ||
          !s.joined_club_date ||
          s.pinball_map_machine_id !== machine ||
          s.pinball_map_location_id !== locationId,
      )
    ) {
      review("manual override, unknown dates or mixed identity");
      continue;
    }
    const changes: Visit[] = [];
    let conflict = false;
    for (const row of existing) {
      const visit = list.find((v) => v.start.day === row.joined_club_date);
      if (
        !visit ||
        storedSite(locationId, row.address) !== visit.address ||
        (row.left_club_date && row.left_club_date !== visit.end?.day)
      ) {
        conflict = true;
        break;
      }
      if (!row.left_club_date && visit.end) {
        if (visit.end.instant <= (activity.afterInstant ?? -Infinity)) conflict = true;
        else changes.push({ ...visit, address: row.address });
      }
    }
    if (conflict) {
      review("partial history or corrected visit");
      continue;
    }
    for (const visit of list) {
      if (existing.some((s) => s.joined_club_date === visit.start.day)) continue;
      if (!eligible(visit)) {
        conflict = true;
        break;
      }
      changes.push(visit);
    }
    if (conflict) {
      review("historical gap");
      continue;
    }
    if (
      !changes.length &&
      game.map_at_club !== on &&
      (latest.end ?? latest.start).instant <= (activity.afterInstant ?? -Infinity)
    ) {
      review("historical presence differs");
      continue;
    }
    const missing: Record<string, unknown> = {};
    if (!game.manufacturer && metadata.manufacturer) missing.manufacturer = metadata.manufacturer;
    if (!game.release_date && metadata.releaseDate) missing.releaseDate = metadata.releaseDate;
    if (!game.ipdb_url && metadata.ipdbUrl) missing.ipdbUrl = metadata.ipdbUrl;
    if (!game.opdb_id && metadata.opdbId)
      Object.assign(missing, {
        opdbId: metadata.opdbId,
        opdbMatchedVia: metadata.opdbMatchedVia,
        opdbCanonicalName: metadata.opdbCanonicalName,
      });
    const base = { slug: game.slug, title: game.title, mapAtClub: on };
    if (!changes.length && (game.map_at_club !== on || Object.keys(missing).length))
      updates.push({ ...base, ...missing });
    changes
      .sort((a, b) => a.start.instant - b.start.instant)
      .forEach((v, i) => updates.push({ ...base, ...(i ? {} : missing), stint: stint(v) }));
  }
  return { location_id: locationId, location_address: locationAddress, updates, creates, reviews };
}
