import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.56.1";
import {
  buildPinballConditionPayload,
  buildPinballRpcPayload,
  type ActivityPayload,
  type DbGame,
  type DbStint,
  type MachineDetail,
} from "./merge.ts";
import { importOpdbImages, prepareNewGameOpdbImports } from "../_shared/opdb-images.ts";

import { authorizeIngest, ingestMethodResponse } from "./auth.ts";

const LOCATION_DEFAULT = 8908;

/** Prefer new default `SUPABASE_SECRET_KEYS` JSON; fall back to legacy JWT service role. */
function resolveElevatedApiKey(): string | null {
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const dict = JSON.parse(raw) as Record<string, unknown>;
      if (dict && typeof dict === "object") {
        const d = dict.default;
        if (typeof d === "string" && d.trim()) return d.trim();
        for (const v of Object.values(dict)) {
          if (typeof v === "string" && v.trim()) return v.trim();
        }
      }
    } catch {
      /* fall through */
    }
  }
  const legacy = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "").trim();
  return legacy || null;
}

Deno.serve(async (req) => {
  const methodResponse = ingestMethodResponse(req);
  if (methodResponse) return methodResponse;

  let runId: string | null = null;
  let worker: SupabaseClient | null = null;
  let stage = "Import configuration";
  let warning: string | null = null;
  async function outcome(body: Record<string, unknown>, status = 200): Promise<Response> {
    if (runId && worker) {
      const recorded = await worker.rpc("snh_pinballmap_finish", {
        p_run: runId, p_error: status >= 400 ? `${stage} failed. Check configuration and retry from Jobs.` : null,
        p_warning: warning,
      });
      if (recorded.error) return jsonResponse({ ok: false, error: "Completion could not be recorded. Check Jobs before retrying." }, 503);
      runId = null;
    }
    return jsonResponse(body, status);
  }
  try {
    const supabaseUrl = (Deno.env.get("SUPABASE_URL") || "").trim().replace(/\/+$/, "");
    const supabaseKey = resolveElevatedApiKey();
    if (!supabaseUrl || !supabaseKey) {
      return jsonResponse(
        {
          ok: false,
          error:
            "Missing SUPABASE_URL or an elevated API key. Hosted projects inject SUPABASE_SECRET_KEYS (JSON) and/or legacy SUPABASE_SERVICE_ROLE_KEY by default. If both are empty here, check Edge Function runtime docs or add a custom secret from Project Settings → API (secret key or legacy service_role JWT).",
        },
        500,
      );
    }
    if (supabaseKey.startsWith("sb_publishable_")) {
      return jsonResponse(
        {
          ok: false,
          error:
            "Resolved API key is publishable (anon). Ingest needs a secret key (SUPABASE_SECRET_KEYS.default / sb_secret_…) or legacy service_role JWT, never a browser publishable key.",
        },
        500,
      );
    }

    // Created lazily only on the manual path; scheduler auth needs no member client.
    let userClient: SupabaseClient | undefined;
    const authorization = await authorizeIngest(req, {
      schedulerSecret: Deno.env.get("PINBALLMAP_INGEST_SCHEDULER_SECRET"),
      getUser: async (bearer) => {
        const anonKey = (Deno.env.get("SUPABASE_ANON_KEY") || "").trim();
        if (!anonKey) throw new Error("Missing caller client configuration");
        userClient = createClient(supabaseUrl, anonKey, {
          global: { headers: { Authorization: `Bearer ${bearer}` } },
          auth: { persistSession: false },
        });
        const result = await userClient.auth.getUser(bearer);
        return result.error ? null : result.data.user?.id || null;
      },
      hasGamesAccess: async () => {
        if (!userClient) return false;
        const { data: allowed, error } = await userClient.rpc("snh_member_has_games_access");
        if (error) throw new Error("Games authorization check failed");
        return allowed === true;
      },
    });
    if (!authorization.ok) return jsonResponse({ ok: false, error: authorization.error }, authorization.status);
    const manualActorUserId = authorization.manualActorUserId;

    const locationId = Number(Deno.env.get("PINBALLMAP_LOCATION_ID") || LOCATION_DEFAULT) || LOCATION_DEFAULT;
    const supabase = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    worker = supabase;
    const start = await supabase.rpc("snh_pinballmap_begin", { p_actor: manualActorUserId, p_location: locationId });
    if (start.error) return jsonResponse({ ok: false, error: "Could not record import start. Check the Operations migration." }, 503);
    if (!start.data) return jsonResponse({ ok: false, error: "An import is running or was just requested. Check Jobs before retrying." }, 409);
    runId = String(start.data);
    const fetchSignal = AbortSignal.timeout(240000);
    const pinballMapApiToken = (Deno.env.get("PINBALLMAP_API_TOKEN") || "").trim();
    if (!pinballMapApiToken) {
      return await outcome(
        {
          ok: false,
          error: "Missing PINBALLMAP_API_TOKEN. Add the approved Pinball Map token to the Edge Function secrets.",
        },
        500,
      );
    }

    const baseQs = `id=${locationId}&limit=50`;
    const rawActivityBase =
      Deno.env.get("PINBALLMAP_ACTIVITY_URL") ||
      `https://pinballmap.com/api/v1/user_submissions/location.json?${baseQs}`;
    const activityUrl = new URL(rawActivityBase.replace(/([?&])location_id=/g, "$1id="));
    activityUrl.searchParams.set("api_token", pinballMapApiToken);

    stage = "Pinball Map activity fetch";
    const merged: ActivityPayload = { meta: { location_id: locationId }, user_submissions: [] };
    const seen = new Set<number>();
    let expected = 0, pages = 0, firstPage = "";
    // Re-read page one after pagination to catch a moving feed before any writes.
    for (let page = 1; page <= 81; page += 1) {
      const replay = pages > 0 && page > pages;
      const requested = replay ? 1 : page;
      activityUrl.searchParams.set("page", String(requested));
      const url = activityUrl.toString();
      const actRes = await fetch(url, { signal: fetchSignal });
      if (!actRes.ok) {
        stage = `Pinball Map activity fetch (HTTP ${actRes.status})`;
        return await outcome({ ok: false, error: `Pinball Map fetch failed: ${actRes.status}` }, 502);
      }
      let pageJson = (await actRes.json()) as ActivityPayload & { errors?: string; pagy?: { page:number; pages:number; count:number } };
      if (pageJson.errors && pageJson.errors.toLowerCase().includes("failed to find location") && url.includes("location_id=")) {
        const retryUrl = url.replace(/([?&])location_id=/g, "$1id=");
        const retry = await fetch(retryUrl, { signal: fetchSignal });
        if (!retry.ok) {
          stage = `Pinball Map activity fetch (HTTP ${retry.status})`;
          return await outcome({ ok: false, error: `Pinball Map fetch failed: ${retry.status}` }, 502);
        }
        pageJson = (await retry.json()) as ActivityPayload & { errors?: string; pagy?: { page:number; pages:number; count:number } };
      }
      if (pageJson.errors) {
        return await outcome({ ok: false, error: `Pinball Map API error: ${pageJson.errors}` }, 502);
      }
      const batch = pageJson.user_submissions ?? [];
      const pagination = pageJson.pagy;
      if (!pagination || pagination.page !== requested || !batch.length ||
          !Number.isSafeInteger(pagination.pages) || pagination.pages < 1 || pagination.pages > 80 ||
          !Number.isSafeInteger(pagination.count) || pagination.count < 1) throw Error("Invalid pagination");
      if (page === 1) {
        expected = pagination.count;
        pages = pagination.pages;
        firstPage = JSON.stringify(batch);
      }
      if (pagination.pages !== pages || pagination.count !== expected) throw Error("Changing feed");
      if (replay) {
        if (JSON.stringify(batch) !== firstPage || seen.size !== expected) throw Error("Partial feed");
        break;
      }
      for (const row of batch) {
        const id = Number(row.id);
        if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id) || Number(row.location_id) !== locationId)
          throw Error("Invalid or repeated submission");
        seen.add(id);
        if (!row.deleted_at) merged.user_submissions!.push(row);
      }
    }
    // #447 retrieval instant. Older movements require a separate reviewed backfill.
    if (locationId === 8908) merged.afterInstant = Date.parse("2026-12-30T03:38:58.690Z");
    const rawDetailsUrl =
      Deno.env.get("PINBALLMAP_MACHINE_DETAILS_URL") ||
      `https://pinballmap.com/api/v1/locations/${locationId}/machine_details.json`;
    const detailsUrl = new URL(rawDetailsUrl);
    detailsUrl.searchParams.set("api_token", pinballMapApiToken);
    stage = "Pinball Map machine details fetch";
    const detailsRes = await fetch(detailsUrl, { signal: fetchSignal });
    if (!detailsRes.ok) {
      stage = `Pinball Map machine details fetch (HTTP ${detailsRes.status})`;
      return await outcome(
        { ok: false, error: `Pinball Map machine details fetch failed: ${detailsRes.status}` },
        502,
      );
    }
    const detailsJson = (await detailsRes.json()) as { machines?: MachineDetail[]; errors?: string };
    if (detailsJson.errors) {
      return await outcome(
        { ok: false, error: `Pinball Map machine details API error: ${detailsJson.errors}` },
        502,
      );
    }
    merged.machine_details = Array.isArray(detailsJson.machines) ? detailsJson.machines : [];
    const activity = merged;

    // Do not force Authorization: Bearer for sb_secret_* keys; PostgREST rejects non-JWT Bearer.
    // createClient sets the correct headers for both legacy JWT and new secret API keys.

    stage = "Catalog read";
    const { data: gameRows, error: gErr } = await supabase.from("games").select("id,deleted_at,slug,title,map_at_club,manual_at_club_override,release_date,manufacturer,ipdb_url,opdb_id,opdb_matched_via,opdb_canonical_name");
    if (gErr) return await outcome({ ok: false, error: gErr.message }, 500);

    const { data: stintRows, error: sErr } = await supabase.from("game_location_stints").select(
      "id,game_id,address,pinball_map_location_id,pinball_map_machine_id,joined_club_date,left_club_date,date_unknown,created_at"
    );
    if (sErr) return await outcome({ ok: false, error: sErr.message }, 500);

    const stintsByGameId = new Map<string, DbStint[]>();
    for (const s of stintRows || []) {
      const gid = String((s as { game_id: string }).game_id);
      const arr = stintsByGameId.get(gid) || [];
      arr.push({
        id: String((s as { id: string }).id),
        game_id: gid,
        address: String((s as { address: string }).address || ""),
        pinball_map_location_id: (s as { pinball_map_location_id: number | null }).pinball_map_location_id ?? null,
        pinball_map_machine_id: (s as { pinball_map_machine_id: number | null }).pinball_map_machine_id ?? null,
        joined_club_date: (s as { joined_club_date: string | null }).joined_club_date,
        left_club_date: (s as { left_club_date: string | null }).left_club_date,
        date_unknown: !!(s as { date_unknown: boolean }).date_unknown,
        created_at: (s as { created_at?: string | null }).created_at ?? null,
      });
      stintsByGameId.set(gid, arr);
    }

    const games = (gameRows || []) as unknown as DbGame[];
    const payload = buildPinballRpcPayload(activity, games, stintsByGameId);
    if (manualActorUserId) (payload as Record<string, unknown>).manual_actor_user_id = manualActorUserId;

    // New games and their approved photos are committed together. A provider
    // outage stops before writes so the next scheduled/manual run can retry.
    stage = "OPDB matching for new games (no catalog changes saved; retry import)";
    const newGameOpdb = payload.creates.length ? await prepareNewGameOpdbImports(payload.creates) : null;
    if (newGameOpdb && (newGameOpdb.unmatched.length || newGameOpdb.ambiguous.length || newGameOpdb.withoutImages.length)) {
      warning = `New-game OPDB: ${newGameOpdb.unmatched.length} unmatched, ${newGameOpdb.ambiguous.length} ambiguous, ${newGameOpdb.withoutImages.length} matched without images. Review these games in Games Editor.`;
    }

    if (payload.reviews?.length) {
      const summary = payload.reviews.slice(0, 8).map(r => r.machine + " " + r.reason).join(", ");
      warning = [warning, "Listing review (" + payload.reviews.length + "): " + summary].filter(Boolean).join(" ");
    }
    stage = "Catalog import";
    (payload as Record<string, unknown>).run_id = runId;
    const { data, error } = await supabase.rpc("snh_pinballmap_upsert_from_activity", {
      p_payload: payload,
    });
    if (error) {
      return await outcome(
        {
          ok: false,
          error: error.message,
          hint:
            error.message.includes("service role") || error.code === "42501"
              ? "RPCs expect elevated access (service_role). Use default SUPABASE_SECRET_KEYS or legacy SUPABASE_SERVICE_ROLE_KEY; do not send sb_secret_* as Authorization: Bearer manually."
              : undefined,
        },
        500,
      );
    }

    // Existing games keep the reference-only refresh and curated defaults.
    // New games already received their images in the catalog transaction.
    const opdbIds = payload.updates
      .map((row) => String(row.opdbId || "").trim())
      .filter(Boolean);
    let imageSync: unknown = { requested: 0, matched: 0, imported: 0, missing: [] };
    let imageSyncWarning: string | null = null;
    if (opdbIds.length) {
      try {
        imageSync = await importOpdbImages({ rpc: (_name, args) => supabase.rpc("snh_pinballmap_import_images", { ...args, p_run: runId }) }, opdbIds);
      } catch (syncError) {
        imageSyncWarning = "OPDB image refresh failed. Catalog changes were retained.";
        warning = [warning, imageSyncWarning].filter(Boolean).join(" ");
      }
    }

    stage = "Condition import";
    const conditionPayload = buildPinballConditionPayload(activity);
    let conditionResult: unknown = { ok: true, imported: 0 };
    if (conditionPayload.rows.length) {
      const cond = await supabase.rpc("snh_pinballmap_import_conditions", {
        p_payload: { ...conditionPayload, run_id: runId },
      });
      if (cond.error) {
        return await outcome(
          {
            ok: false,
            error: cond.error.message,
            hint:
              cond.error.message.includes("service role") || cond.error.code === "42501"
                ? "Same as snh_pinballmap_upsert_from_activity: elevated API key required (see other hint)."
                : undefined,
          },
          500,
        );
      }
      conditionResult = cond.data;
    }

    return await outcome({
      ok: true,
      result: data,
      newGameOpdb,
      imageSync,
      imageSyncWarning,
      conditions: conditionResult,
      reviews: payload.reviews,
      counts: {
        updates: payload.updates.length,
        creates: payload.creates.length,
        conditionRows: conditionPayload.rows.length,
      },
    });
  } catch (e) {
    const msg = `${stage} failed. Check Jobs before retrying.`;
    return await outcome({ ok: false, error: msg }, 500);
  }
});

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
