(function () {
  var PASSWORD_RECOVERY_STORAGE_KEY = "snh_pw_recovery_v1";
  var PASSWORD_RECOVERY_TTL_MS = 1000 * 60 * 45; // 45 minutes
  var passwordRecoveryListenerAttached = false;

  function getClient() {
    return window.snhSupabase || null;
  }

  function hasPasswordRecoveryHash() {
    return window.location.hash.indexOf("type=recovery") !== -1;
  }

  function setPasswordRecoveryIntent(active) {
    try {
      if (active) {
        var payload = JSON.stringify({
          v: 1,
          exp: Date.now() + PASSWORD_RECOVERY_TTL_MS
        });
        window.sessionStorage.setItem(PASSWORD_RECOVERY_STORAGE_KEY, payload);
      } else {
        window.sessionStorage.removeItem(PASSWORD_RECOVERY_STORAGE_KEY);
      }
    } catch (err) {
      // ignore storage failures (private mode, blocked storage, etc.)
    }
  }

  function isPasswordRecoveryIntentActive() {
    try {
      var raw = window.sessionStorage.getItem(PASSWORD_RECOVERY_STORAGE_KEY);
      if (!raw) return false;

      // Back-compat for older "1" flag
      if (raw === "1") return true;

      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed.exp !== "number") {
        window.sessionStorage.removeItem(PASSWORD_RECOVERY_STORAGE_KEY);
        return false;
      }
      if (Date.now() > parsed.exp) {
        window.sessionStorage.removeItem(PASSWORD_RECOVERY_STORAGE_KEY);
        return false;
      }
      return true;
    } catch (err) {
      return false;
    }
  }

  function capturePasswordRecoveryIntentFromLocation() {
    if (hasPasswordRecoveryHash()) {
      setPasswordRecoveryIntent(true);
    }
  }

  function attachPasswordRecoveryListener() {
    if (passwordRecoveryListenerAttached) return;
    var client = getClient();
    if (!client || !client.auth || typeof client.auth.onAuthStateChange !== "function") {
      return;
    }

    passwordRecoveryListenerAttached = true;
    client.auth.onAuthStateChange(function (event, session) {
      if (event === "PASSWORD_RECOVERY") {
        setPasswordRecoveryIntent(true);
      }
    });
  }

  function clearPasswordRecoveryIntent() {
    setPasswordRecoveryIntent(false);
  }

  function getFriendlyAuthErrorMessage(err) {
    if (!err || !err.message) return "Unable to complete that request right now.";
    return err.message;
  }

  var EXTERNAL_PROVIDER_IFPA = "ifpa";
  var EXTERNAL_PROVIDER_STERN = "stern_insider";
  var EXTERNAL_PROVIDER_MATCHPLAY = "matchplay_events";

  async function getSession() {
    return window.SNHSiteAuth.getSession();
  }

  async function signOut() {
    return window.SNHSiteAuth.signOut();
  }

  async function updatePassword(newPassword) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.auth.updateUser({ password: newPassword });
    if (result.error) throw result.error;
    clearPasswordRecoveryIntent();
    return result.data;
  }

  async function updatePasswordWithCurrentPassword(currentPassword, newPassword, email) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    if (!currentPassword) throw new Error("Current password is required.");

    var sessionResult = await client.auth.getSession();
    var session = sessionResult && sessionResult.data ? sessionResult.data.session : null;
    var userEmail = email || (session && session.user ? session.user.email : "");
    if (!userEmail) throw new Error("Could not verify your account email.");

    var signInResult = await client.auth.signInWithPassword({
      email: userEmail,
      password: currentPassword
    });
    if (signInResult.error) throw signInResult.error;

    return updatePassword(newPassword);
  }

  async function requireAuth(options) {
    return window.SNHSiteAuth.requireAuth(options);
  }

  async function applyAuthChrome(options) {
    options = options || {};
    var statusEl = document.getElementById(options.statusElementId || "auth-status");
    var logoutBtn = document.getElementById(options.logoutButtonId || "logout-btn");
    var membersLinks = document.querySelectorAll(options.membersLinkSelector || "[data-members-link]");
    var session = await getSession();
    var user = session && session.user;
    var authLabel = user ? user.email : "";
    var recoveryActive = isPasswordRecoveryIntentActive();

    if (user && user.id) {
      try {
        var profile = await fetchProfile(user.id, user.email);
        if (profile && profile.display_name) {
          authLabel = profile.display_name;
        }
      } catch (err) {
        authLabel = user.email;
      }
    }

    if (statusEl) {
      if (!user) {
        statusEl.textContent = "";
      } else if (recoveryActive) {
        statusEl.textContent = "Password reset in progress for " + authLabel + ".";
      } else {
        statusEl.textContent = "Signed in as " + authLabel;
      }
    }
    if (logoutBtn) {
      logoutBtn.hidden = !user;
    }
    for (var i = 0; i < membersLinks.length; i += 1) {
      membersLinks[i].setAttribute("href", user ? "members.html" : "signin.html");
      membersLinks[i].textContent = user ? "My Account" : "Members";
    }
    return session;
  }

  async function fetchProfile(userId, email) {
    var client = getClient();
    var base = {
      user_id: userId,
      email: email || "",
      first_name: "",
      last_name: "",
      display_name: "",
      avatar_url: "",
      ifpa_player_id: "",
      stern_insider_username: "",
      matchplay_player_id: ""
    };
    if (!client) return base;

    var result = await client
      .from("members")
      .select("id,user_id,email,first_name,last_name,display_name,avatar_url,created_at")
      .eq("user_id", userId)
      .maybeSingle();

    if (result.error) {
      throw result.error;
    }
    if (result.data) {
      base = result.data;
    }

    var externalRows = [];
    var externalRpc = await client.rpc("snh_get_my_external_accounts");
    if (!externalRpc.error) {
      var rpcData = externalRpc.data;
      if (typeof rpcData === "string") {
        try {
          rpcData = JSON.parse(rpcData);
        } catch (e) {
          rpcData = [];
        }
      }
      if (Array.isArray(rpcData)) {
        externalRows = rpcData;
      } else if (rpcData && typeof rpcData === "object") {
        externalRows = [rpcData];
      }
    } else if (base.id) {
      var externalResult = await client
        .from("external_accounts")
        .select("provider_slug,account_handle,account_url")
        .eq("member_id", base.id);
      if (!externalResult.error && Array.isArray(externalResult.data)) {
        externalRows = externalResult.data;
      }
    }

    for (var i = 0; i < externalRows.length; i += 1) {
      var ext = externalRows[i] || {};
      var slug = String(ext.provider_slug || "").toLowerCase();
      if (slug === EXTERNAL_PROVIDER_IFPA || slug === "ifpa_player" || slug === "ifpa_profile") {
        var ifpaDigits = String(ext.account_handle || "").replace(/\D/g, "").slice(0, 12);
        if (ifpaDigits) {
          base.ifpa_player_id = ifpaDigits;
        }
      } else if (
        slug === EXTERNAL_PROVIDER_STERN ||
        slug === "stern" ||
        slug === "sterninsider" ||
        slug === "stern_insider_username"
      ) {
        var sternHandle = String(ext.account_handle || "").trim();
        if (sternHandle) {
          base.stern_insider_username = sternHandle;
        }
      } else if (
        slug === EXTERNAL_PROVIDER_MATCHPLAY ||
        slug === "matchplay" ||
        slug === "matchplay_player" ||
        slug === "matchplay_player_id"
      ) {
        var matchplayHandle = String(ext.account_handle || "").trim();
        if (matchplayHandle) {
          base.matchplay_player_id = matchplayHandle;
        }
      }
    }

    return base;
  }

  /** Canonical IFPA web profile URL for a numeric player id (digits only, max 12). */
  function buildIfpaPlayerProfileUrl(playerId) {
    var id = playerId ? String(playerId).replace(/\D/g, "").slice(0, 12) : "";
    if (!id) return "";
    return "https://www.ifpapinball.com/player.php?p=" + id;
  }

  /** Canonical MatchPlay user profile URL. Encoded for safety; expected to be a numeric id. */
  function buildMatchplayPlayerProfileUrl(playerId) {
    var id = playerId ? String(playerId).trim() : "";
    if (!id) return "";
    return "https://app.matchplay.events/users/" + encodeURIComponent(id);
  }

  async function upsertExternalAccount(memberId, providerSlug, accountHandle, accountUrl) {
    var client = getClient();
    if (!client || !memberId || !providerSlug) return;
    var handle = accountHandle ? String(accountHandle).trim() : "";
    var url = accountUrl ? String(accountUrl).trim() : "";
    if (!handle && !url) {
      await client.from("external_accounts").delete().eq("member_id", memberId).eq("provider_slug", providerSlug);
      return;
    }
    var result = await client.from("external_accounts").upsert(
      {
        member_id: memberId,
        provider_slug: providerSlug,
        account_handle: handle,
        account_url: url
      },
      { onConflict: "member_id,provider_slug" }
    );
    if (result.error) throw result.error;
  }

  async function upsertProfile(profile) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");

    var row = {
      user_id: profile.user_id,
      first_name: profile.first_name,
      last_name: profile.last_name,
      display_name: profile.display_name
    };
    if (Object.prototype.hasOwnProperty.call(profile, "avatar_url")) {
      row.avatar_url = profile.avatar_url ? String(profile.avatar_url).trim() : "";
    }
    var result = await client
      .from("members")
      .upsert(row, { onConflict: "user_id" })
      .select("id,user_id,email,first_name,last_name,display_name,avatar_url,created_at")
      .single();
    if (result.error) throw result.error;

    var memberId = result && result.data && result.data.id ? result.data.id : "";
    if (memberId) {
      var ifpaDigitsForExternal = Object.prototype.hasOwnProperty.call(profile, "ifpa_player_id")
        ? String(profile.ifpa_player_id || "").replace(/\D/g, "").slice(0, 12)
        : "";
      var sternHandleForExternal = Object.prototype.hasOwnProperty.call(profile, "stern_insider_username")
        ? String(profile.stern_insider_username || "").trim()
        : "";
      var matchplayHandleForExternal = Object.prototype.hasOwnProperty.call(profile, "matchplay_player_id")
        ? String(profile.matchplay_player_id || "").trim()
        : "";
      await upsertExternalAccount(
        memberId,
        EXTERNAL_PROVIDER_IFPA,
        ifpaDigitsForExternal,
        buildIfpaPlayerProfileUrl(ifpaDigitsForExternal)
      );
      await upsertExternalAccount(memberId, EXTERNAL_PROVIDER_STERN, sternHandleForExternal, "");
      await upsertExternalAccount(
        memberId,
        EXTERNAL_PROVIDER_MATCHPLAY,
        matchplayHandleForExternal,
        buildMatchplayPlayerProfileUrl(matchplayHandleForExternal)
      );
    }

    return result.data;
  }

  /**
   * Role slugs from public.member_roles for this auth user (via members.id).
   * Returns [] if no member row, table missing, or RLS/query error.
   */
  async function fetchMemberRoles(userId) {
    return window.SNHSiteAuth.fetchMemberRoles(userId);
  }

  function memberHasAnyRole(userRoles, rolesCsv) {
    return window.SNHSiteAuth.memberHasAnyRole(userRoles, rolesCsv);
  }

  async function fetchMembership(userId) {
    var client = getClient();
    if (!client) return null;
    var memberResult = await client
      .from("members")
      .select("id")
      .eq("user_id", userId)
      .maybeSingle();
    if (memberResult.error || !memberResult.data) {
      return null;
    }

    var result = await client
      .from("memberships")
      .select("status,tier,end_date,created_at")
      .eq("member_id", memberResult.data.id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (result.error) {
      return null;
    }
    return result.data || null;
  }

  function formatDate(isoDate) {
    if (!isoDate) return "Not set";
    var parsed = new Date(isoDate);
    if (Number.isNaN(parsed.getTime())) return "Not set";
    return parsed.toLocaleDateString();
  }

  function formatMembershipStatusLabel(status) {
    var normalized = String(status || "").trim().toLowerCase();
    if (!normalized) return "Not set";
    if (normalized === "active") return "Active";
    if (normalized === "past_due") return "Past due";
    if (normalized === "expired") return "Expired";
    if (normalized === "canceled") return "Canceled";
    if (normalized === "inactive") return "Inactive";
    return normalized.replace(/_/g, " ");
  }

  /**
   * Canonical role groups used by the members UI sidebar gating and access notes.
   *
   * These slugs MUST stay in sync with the RLS policies and `SECURITY DEFINER`
   * RPCs in `supabase/migrations/`. UI gating is not a security boundary; it
   * is purely a hint about what helpers will see. The README has the full table
   * of which sidebar section each group unlocks.
   */
  var ROLE_GROUPS = window.SNHSiteAuth.ROLE_GROUPS;

  function rolesToCsv(rolesList) {
    return window.SNHSiteAuth.rolesToCsv(rolesList);
  }

  /** Assigned roles only; inherited capabilities and volunteer status are never persisted. */
  var ASSIGNABLE_MEMBER_ROLES = Object.freeze(
    Object.keys(window.SNHSiteAuth.ROLE_CATALOG).filter(function (slug) {
      return window.SNHSiteAuth.ROLE_CATALOG[slug].assignable === true;
    })
  );

  async function fetchMemberAdminStats() {
    var client = getClient();
    if (!client) return null;
    var result = await client.rpc("snh_get_member_admin_stats");
    if (result.error) return null;
    var data = result.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch (e) {
        return null;
      }
    }
    return data;
  }

  function adminMemberName(row) {
    return ((row.first_name || "") + " " + (row.last_name || "")).trim()
      || row.display_name || row.email || "Unnamed member";
  }

  async function listMembersForAdmin() {
    var client = getClient();
    if (!client) return null;
    var result = await client.rpc("snh_list_members_for_admin");
    if (result.error) return null;
    var data = result.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch (e) {
        return null;
      }
    }
    if (Array.isArray(data)) return data;
    if (data && typeof data === "object") return [data];
    return [];
  }

  async function listAuditHistoryForAdmin(options) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    options = options || {};
    var paging = {
      p_before_created_at: options.beforeCreatedAt || null,
      p_before_id: options.beforeId || null
    };
    var result = options.importRunId
      ? await client.rpc("snh_import_run_audit_history", Object.assign({ p_run_id: options.importRunId }, paging))
      : options.flagKey
      ? options.flagSearch
        ? await client.rpc("snh_feature_flag_audit_search", Object.assign({ p_query: options.flagKey }, paging))
        : await client.rpc("snh_feature_flag_audit_history", Object.assign({ p_key: options.flagKey }, paging))
      : await client.rpc("snh_audit_history_for_admin", Object.assign({
        p_module: options.module || null, p_show_automated: options.showAutomated === true, p_limit: 50
      }, paging));
    if (result.error) throw result.error;
    var data = result.data;
    if (typeof data === "string") data = JSON.parse(data);
    if (!Array.isArray(data)) throw new Error("Invalid audit history response.");
    return data;
  }

  async function saveMemberRoles(memberId, added, removed) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_save_member_roles", {
      p_member_id: memberId, p_add: added, p_remove: removed
    });
    if (result.error) throw result.error;
  }

  async function grantMemberRole(memberId, roleSlug) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_grant_member_role", {
      p_member_id: memberId,
      p_role_slug: roleSlug
    });
    if (result.error) throw result.error;
  }

  async function revokeMemberRole(memberId, roleSlug) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_revoke_member_role", {
      p_member_id: memberId,
      p_role_slug: roleSlug
    });
    if (result.error) throw result.error;
  }

  async function setMemberMembership(memberId, fields) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var payload = fields || {};
    var statusValue = payload.fullAccess ? "active" : "inactive";
    var tierValue = "standard";
    var endDateValue = null;
    var result = await client.rpc("snh_set_member_membership", {
      p_member_id: memberId,
      p_status: statusValue,
      p_tier: tierValue,
      p_end_date: endDateValue || null
    });
    if (result.error) throw result.error;
  }

  async function fetchDoorCode() {
    var result = await getClient().rpc("snh_get_door_code");
    if (result.error) throw result.error;
    return result.data;
  }

  async function setDoorCode(value) {
    var result = await getClient().rpc("snh_set_door_code", {p_code: String(value || "").trim()});
    if (result.error) throw result.error;
  }

  async function listEventsForAdmin() {
    var client = getClient();
    if (!client) return null;
    var result = await client
      .from("events")
      .select("id,title,description,location,starts_at,external_url,source,published,updated_at,all_day,time_known,external_links,ends_at,lifecycle_status,previous_schedule,reschedule_note,matchplay_format")
      .order("starts_at", { ascending: false, nullsFirst: false })
      .limit(500);
    if (result.error) return null;
    return Array.isArray(result.data) ? result.data : [];
  }

  async function matchplayEventRequest(body) {
    var client = getClient();
    if (!client || !client.functions) throw new Error("Supabase is not available.");
    var result = await client.functions.invoke("matchplay-event-review", {
      body: body
    });
    if (result.error) {
      var message = result.error.message || "Could not review MatchPlay tournament.";
      if (result.error.context && typeof result.error.context.json === "function") {
        try {
          var details = await result.error.context.json();
          if (details && details.error) message = details.error;
        } catch (e) { /* use the original error */ }
      }
      throw new Error(message);
    }
    return result.data;
  }

  function reviewMatchplayTournament(input) {
    return matchplayEventRequest({ tournament: String(input || "").trim() });
  }

  function discoverMatchplayTournaments(scope, value, page) {
    return matchplayEventRequest({ mode: "discover", scope: scope, value: value, page: page });
  }

  function scanMatchplayEvents() {
    return matchplayEventRequest({ mode: "scan" });
  }

  function reconcileMatchplayEvents() {
    return matchplayEventRequest({ mode: "reconcile" });
  }

  async function saveEventForAdmin(eventInput) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var payload = {
      title: eventInput.title,
      description: eventInput.description || null,
      location: eventInput.location || null,
      starts_at: eventInput.starts_at || null,
      external_url: eventInput.external_url || null,
      source: eventInput.source || "manual",
      published: !!eventInput.published,
      matchplay_format: eventInput.matchplay_format || null
    };
    if (Array.isArray(eventInput.external_links)) {
      payload.external_links = window.SNHEventLinks.normalize(eventInput.external_links, true);
      payload.external_url = payload.external_links[0]?.url || null;
    }
    if (typeof eventInput.all_day === "boolean") payload.all_day = eventInput.all_day;
    if (Object.prototype.hasOwnProperty.call(eventInput, "time_known")) payload.time_known = eventInput.time_known;
    for (var field of ["ends_at", "lifecycle_status", "previous_schedule", "reschedule_note"]) {
      if (Object.prototype.hasOwnProperty.call(eventInput, field)) payload[field] = eventInput[field];
    }
    if (eventInput.id) {
      payload.id = eventInput.id;
    }
    var result = await client
      .from("events")
      .upsert(payload, { onConflict: "id" })
      .select("id")
      .single();
    if (result.error) throw result.error;
    return result.data;
  }

  async function updateEventFieldForAdmin(eventId, field, value, options) {
    var client = getClient();
    options = options || {};
    if (!client) throw new Error("Supabase is not available.");
    var allowed = ["title", "starts_at", "location", "description", "matchplay_format", "external_links"];
    if (!eventId || !allowed.includes(field)) throw new Error("Unsupported event update.");
    var patch = {};
    if (field === "external_links") {
      patch.external_links = window.SNHEventLinks.normalize(value, true);
      patch.external_url = patch.external_links[0]?.url || null;
    } else {
      patch[field] = value == null || value === "" ? null : value;
    }
    if (field === "starts_at" && options.markRescheduled) {
      var current = await client.from("events")
        .select("starts_at,ends_at,all_day,time_known,lifecycle_status")
        .eq("id", eventId).single();
      if (current.error) throw current.error;
      patch.previous_schedule = {
        starts_at: current.data.starts_at,
        ends_at: current.data.ends_at || null,
        all_day: !!current.data.all_day,
        time_known: current.data.time_known
      };
      patch.reschedule_note = String(options.rescheduleNote || "Updated from Match Play").trim().slice(0, 1000) || null;
      patch.lifecycle_status = "scheduled";
    }
    var result = await client.from("events").update(patch).eq("id", eventId).select("id").single();
    if (result.error) throw result.error;
    return result.data;
  }

  async function deleteEventForAdmin(eventId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.from("events").delete().eq("id", eventId);
    if (result.error) throw result.error;
  }

  async function pinballmapIngestStatus() {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_pinballmap_ingest_status");
    if (result.error) throw result.error;
    var data = result.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch (e) {
        data = null;
      }
    }
    return data;
  }

  async function pintipsImportInvoke() {
    return invokeGameImport("pintips-import");
  }

  async function pinballmapIngestInvoke() {
    return invokeGameImport("pinballmap-ingest");
  }

  async function invokeGameImport(functionName) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    if (!client.functions || typeof client.functions.invoke !== "function") {
      throw new Error("Edge Functions are not available in this browser build.");
    }
    var result = await client.functions.invoke(functionName, { body: {} });
    if (result.error) {
      var msg = result.error.message || String(result.error);
      var ctx = result.error.context;
      if (ctx && typeof ctx.json === "function") {
        try {
          var parsed = await ctx.json();
          if (parsed && typeof parsed === "object") {
            if (parsed.error) msg = String(parsed.error);
            else if (parsed.message) msg = String(parsed.message);
            if (parsed.hint) msg = msg + " " + String(parsed.hint);
          }
        } catch (ignore) {
          /* keep msg */
        }
      }
      throw new Error(msg);
    }
    var body = result.data;
    if (body && body.ok === false && body.error) {
      var line = String(body.error);
      if (body.hint) line = line + " " + String(body.hint);
      throw new Error(line);
    }
    return body;
  }

  async function gamesEditorLoad() {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_games_editor_load");
    if (result.error) throw result.error;
    var data = result.data;
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch (e) {
        data = null;
      }
    }
    return data;
  }

  async function gamesUpsert(gameId, fields) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_games_upsert", { p_game_id: gameId, p_fields: fields });
    if (result.error) throw result.error;
  }

  async function gamesCreate(fields) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_games_create", { p_fields: fields });
    if (result.error) throw result.error;
    return result.data;
  }

  async function gameImageUpsert(imageId, gameId, fields) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_game_images_upsert", {
      p_id: imageId || null,
      p_game_id: gameId,
      p_fields: fields
    });
    if (result.error) throw result.error;
    return result.data;
  }

  async function gameImageSetPrimary(gameId, imageId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_game_images_set_primary", {
      p_game_id: gameId,
      p_image_id: imageId
    });
    if (result.error) throw result.error;
  }

  async function gameImageUpload(gameId, file, fields) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    if (!gameId || !file) throw new Error("Choose an image file first.");

    var allowedTypes = {
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
      "image/gif": "gif"
    };
    var extension = allowedTypes[file.type];
    if (!extension) throw new Error("Use a JPEG, PNG, WebP, or GIF image.");
    if (file.size > 10 * 1024 * 1024) throw new Error("Images must be 10 MB or smaller.");

    var derivatives = await window.SNHGameImages.generate(file);
    var deliveryVariants = [];
    var objectId = window.crypto && window.crypto.randomUUID
      ? window.crypto.randomUUID()
      : String(Date.now()) + "-" + Math.random().toString(16).slice(2);
    var storagePath = gameId + "/" + objectId + "." + extension;
    var upload = await client.storage.from("game-images").upload(storagePath, file, {
      cacheControl: "3600",
      contentType: file.type,
      upsert: false
    });
    if (upload.error) throw upload.error;

    for (var derivative of derivatives) {
      var derivativePath = storagePath + ".w" + derivative.target + ".webp";
      var derivativeUpload = await client.storage.from("game-images").upload(derivativePath, derivative.blob, {
        cacheControl: "31536000", contentType: "image/webp", upsert: false
      });
      if (derivativeUpload.error) throw derivativeUpload.error;
      deliveryVariants.push({ width: derivative.width, height: derivative.height,
        url: client.storage.from("game-images").getPublicUrl(derivativePath).data.publicUrl,
        path: derivativePath, sizeBytes: derivative.blob.size });
    }

    // A failed response may follow a committed association. Never delete on failure.
    var publicResult = client.storage.from("game-images").getPublicUrl(storagePath);
    var publicUrl = publicResult && publicResult.data ? publicResult.data.publicUrl : "";
    if (!publicUrl) throw new Error("Supabase did not return a public image URL.");

    return await gameImageUpsert(null, gameId, {
      sourceType: "club",
      sourceKey: "storage:" + storagePath,
      locationType: "remote_url",
      locationValue: publicUrl,
      imageType: "game_photo",
      altText: fields && fields.altText ? fields.altText : null,
      usageStatus: "approved",
      makePrimary: !fields || fields.makePrimary !== false,
      metadata: {
        storageBucket: "game-images",
        storagePath: storagePath,
        originalFilename: file.name,
        contentType: file.type,
        sizeBytes: file.size,
        deliveryVariants: deliveryVariants
      }
    });
  }

  async function gameImageDeleteUploaded(gameId, imageId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_game_images_delete_uploaded", {
      p_game_id: gameId,
      p_image_id: imageId
    });
    if (result.error) throw result.error;

    var storageInfo = result.data || {};
    var cleanup = await client.storage.from(storageInfo.bucket || "game-images").remove([storageInfo.path].concat(window.SNHGameImages.widths.map(function (width) {
      return storageInfo.path + ".w" + width + ".webp";
    })));
    return cleanup.error
      ? { warning: "The image was removed from the game, but its stored file could not be cleaned up." }
      : { warning: null };
  }

  async function opdbGameImageSync(gameId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var sessionResult = await client.auth.getSession();
    var session = sessionResult && sessionResult.data ? sessionResult.data.session : null;
    if (!session || !session.access_token) throw new Error("You must be signed in to sync OPDB images.");

    var cfg = window.SNH_CONFIG || {};
    if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) throw new Error("Missing Supabase configuration.");
    var fnUrl = String(cfg.supabaseUrl).replace(/\/+$/, "") + "/functions/v1/opdb-image-sync";
    var response = await fetch(fnUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: cfg.supabaseAnonKey,
        Authorization: "Bearer " + session.access_token
      },
      body: JSON.stringify({ gameId: gameId })
    });
    var body = null;
    try {
      body = await response.json();
    } catch (e) {
      body = null;
    }
    if (!response.ok || !body || body.ok === false) {
      throw new Error((body && body.error) || "OPDB image sync failed (" + response.status + ").");
    }
    return body;
  }

  async function gamesUpsertStint(gameId, stint) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_games_upsert_stint", { p_game_id: gameId, p_stint: stint });
    if (result.error) throw result.error;
    return result.data;
  }

  async function gamesDeleteStint(stintId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_games_delete_stint", { p_stint_id: stintId });
    if (result.error) throw result.error;
  }

  async function gamesSoftDelete(gameId, note) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_games_soft_delete", {
      p_game_id: gameId,
      p_note: note || null
    });
    if (result.error) throw result.error;
  }

  async function gamesRestore(gameId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_games_restore", { p_game_id: gameId });
    if (result.error) throw result.error;
  }

  async function gamesSetManualAtClub(gameId, overrideBool, note) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_games_set_manual_at_club", {
      p_game_id: gameId,
      p_override: overrideBool,
      p_note: note || null
    });
    if (result.error) throw result.error;
  }

  async function gamesClearManualAtClub(gameId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_games_clear_manual_at_club", { p_game_id: gameId });
    if (result.error) throw result.error;
  }

  async function gamesGetSaleListing(gameId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_games_get_sale_listing", { p_game_id: gameId });
    if (result.error) throw result.error;
    return result.data;
  }

  async function gamesSetSaleListing(gameId, listing) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_games_set_sale_listing", { p_game_id: gameId, p_listing: listing });
    if (result.error) throw result.error;
  }

  async function aiGameEnrichPropose(payload) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var sessionResult = await client.auth.getSession();
    var session = sessionResult && sessionResult.data ? sessionResult.data.session : null;
    if (!session || !session.access_token) throw new Error("You must be signed in to use AI enrichment.");

    var cfg = window.SNH_CONFIG || {};
    var fnUrl = String((cfg.supabaseUrl || "").replace(/\/+$/, "")) + "/functions/v1/ai-game-enrich-propose";
    if (!cfg.supabaseUrl || !cfg.supabaseAnonKey) {
      throw new Error("Missing Supabase config for AI enrichment.");
    }

    var resp = null;
    try {
      resp = await fetch(fnUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: cfg.supabaseAnonKey,
          Authorization: "Bearer " + session.access_token,
        },
        body: JSON.stringify(payload || {}),
      });
    } catch (fetchErr) {
      var netMsg = fetchErr && fetchErr.message ? String(fetchErr.message) : "Network error";
      throw new Error(
        "Could not reach AI enrichment function. " +
          netMsg +
          ". Verify the Edge Function is deployed at " +
          fnUrl +
          "."
      );
    }
    var raw = await resp.text();
    var data = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch (e) {
      data = null;
    }
    if (!resp.ok) {
      var msg = (data && data.error) || ("AI enrichment request failed (" + resp.status + ").");
      if (resp.status === 404) {
        msg += " Deploy the ai-game-enrich-propose function to this Supabase project.";
      }
      throw new Error(msg);
    }
    return data;
  }

  async function parseRpcJson(data) {
    if (data == null) return null;
    if (typeof data === "string") {
      try {
        return JSON.parse(data);
      } catch (e) {
        return null;
      }
    }
    return data;
  }

  async function gameHighScoresList(gameId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_game_high_scores_list", { p_game_id: gameId });
    if (result.error) throw result.error;
    return parseRpcJson(result.data);
  }

  async function gameHighScoresUpsert(scoreId, gameId, fields) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_game_high_scores_upsert", {
      p_id: scoreId || null,
      p_game_id: gameId,
      p_fields: fields
    });
    if (result.error) throw result.error;
  }

  async function gameHighScoresDelete(scoreId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_game_high_scores_delete", { p_id: scoreId });
    if (result.error) throw result.error;
  }

  async function pingolfTargetsListEditor(gameId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_pingolf_targets_list_editor", { p_game_id: gameId });
    if (result.error) throw result.error;
    return parseRpcJson(result.data);
  }

  async function pingolfTargetUpsert(targetId, gameId, fields) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_pingolf_target_upsert", {
      p_id: targetId || null,
      p_game_id: gameId,
      p_fields: fields
    });
    if (result.error) throw result.error;
  }

  async function pingolfTargetDelete(targetId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_pingolf_target_delete", { p_id: targetId });
    if (result.error) throw result.error;
  }

  async function gameCustomModsList(gameId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_game_custom_mods_list", { p_game_id: gameId });
    if (result.error) throw result.error;
    return parseRpcJson(result.data);
  }

  async function gameCustomModsUpsert(modId, gameId, fields) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_game_custom_mods_upsert", {
      p_id: modId || null,
      p_game_id: gameId,
      p_fields: fields
    });
    if (result.error) throw result.error;
  }

  async function gameCustomModsDelete(modId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_game_custom_mods_delete", { p_id: modId });
    if (result.error) throw result.error;
  }

  async function clubIssuesList() {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_club_issues_list");
    if (result.error) throw result.error;
    return parseRpcJson(result.data);
  }

  async function clubIssuesUpsert(issueId, fields) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_club_issues_upsert", {
      p_id: issueId || null,
      p_fields: fields
    });
    if (result.error) throw result.error;
  }

  async function clubIssuesGameOptions(includeGameId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var payload = {};
    if (includeGameId) payload.p_include_game_id = includeGameId;
    var result = await client.rpc("snh_club_issues_game_options", payload);
    if (result.error) throw result.error;
    return parseRpcJson(result.data);
  }

  async function publicGameMoreInfo(gameId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_public_game_more_info", { p_game_id: gameId });
    if (result.error) throw result.error;
    return parseRpcJson(result.data);
  }

  async function ownerPartiesList() {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_owner_parties_list");
    if (result.error) throw result.error;
    return parseRpcJson(result.data);
  }

  async function ownerPartiesUpsert(partyId, fields) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_owner_parties_upsert", {
      p_id: partyId || null,
      p_fields: fields
    });
    if (result.error) throw result.error;
    return result.data;
  }

  async function ownerPartiesDelete(partyId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_owner_parties_delete", { p_id: partyId });
    if (result.error) throw result.error;
  }

  // ---------------------------------------------------------------------
  // Photos
  // ---------------------------------------------------------------------

  async function photoAlbumsListEditor() {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_photo_albums_list_editor");
    if (result.error) throw result.error;
    return parseRpcJson(result.data) || [];
  }

  async function photoAlbumOrderSettings() {
    var result = await getClient().rpc("snh_photo_album_order_settings");
    if (result.error) throw result.error;
    return parseRpcJson(result.data);
  }
  async function photoAlbumOrderSave(mode, ids, revision) {
    var result = await getClient().rpc("snh_photo_album_order_save", { p_mode: mode, p_album_ids: ids, p_revision: revision });
    if (result.error) throw result.error;
    return parseRpcJson(result.data);
  }

  async function photoAlbumUpsert(albumId, fields) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_photo_album_upsert", {
      p_album_id: albumId || null,
      p_fields: fields
    });
    if (result.error) throw result.error;
    return result.data;
  }

  async function photoAlbumDelete(albumId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_photo_album_delete", { p_album_id: albumId });
    if (result.error) throw result.error;
    return parseRpcJson(result.data);
  }

  async function photoAssetsListEditor(albumId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_photo_assets_list_editor", { p_album_id: albumId });
    if (result.error) throw result.error;
    return parseRpcJson(result.data) || [];
  }

  async function photoAssetOrderSave(albumId, ids, expected) {
    var result = await getClient().rpc("snh_photo_asset_order_save", { p_album_id: albumId, p_asset_ids: ids, p_expected: expected });
    if (result.error) throw result.error;
  }

  async function photoAssetSetMetadata(assetId, fields) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_photo_asset_set_metadata", {
      p_asset_id: assetId,
      p_fields: fields
    });
    if (result.error) throw result.error;
  }

  async function photoEventsListForPhotoLink() {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_events_list_for_photo_link");
    if (result.error) throw result.error;
    return parseRpcJson(result.data) || [];
  }

  async function publicEventPromoAsset(eventId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    if (!eventId) return null;
    var result = await client.rpc("snh_public_event_promo_asset", { p_event_id: eventId });
    if (result.error) throw result.error;
    return parseRpcJson(result.data);
  }

  async function eventPhotoDigestForEditor(eventId) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    if (!eventId) return { albums: [], hero: null };
    var result = await client.rpc("snh_event_photo_digest_for_editor", { p_event_id: eventId });
    if (result.error) throw result.error;
    var data = await parseRpcJson(result.data);
    if (!data || typeof data !== "object") return { albums: [], hero: null };
    return {
      albums: Array.isArray(data.albums) ? data.albums : [],
      hero: data.hero != null ? data.hero : null
    };
  }

  function getFunctionsBaseUrl() {
    var cfg = window.SNH_CONFIG || {};
    if (cfg.functionsBaseUrl) return String(cfg.functionsBaseUrl).replace(/\/+$/, "");
    var supabaseUrl = String(cfg.supabaseUrl || "").replace(/\/+$/, "");
    if (!supabaseUrl) return "";
    return supabaseUrl + "/functions/v1";
  }

  async function callPhotoFunction(name, body) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var sessionResult = await client.auth.getSession();
    var token = sessionResult && sessionResult.data && sessionResult.data.session
      ? sessionResult.data.session.access_token
      : "";
    if (!token) throw new Error("Not signed in.");
    var base = getFunctionsBaseUrl();
    if (!base) throw new Error("Supabase functions URL not configured.");
    var resp = await fetch(base + "/" + name, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token
      },
      body: JSON.stringify(body || {})
    });
    var payload = null;
    try {
      payload = await resp.json();
    } catch (_e) {
      payload = null;
    }
    if (!resp.ok || !payload || payload.ok === false) {
      var msg = (payload && payload.error) || ("HTTP " + resp.status);
      var err = new Error(msg);
      err.status = resp.status;
      err.payload = payload;
      throw err;
    }
    return payload;
  }

  async function photoUploadIntent(albumId, contentType, byteSize, originalFilename, existingAssetId) {
    return callPhotoFunction("photo-upload-intent", {
      albumId: albumId,
      contentType: contentType,
      byteSize: byteSize,
      originalFilename: originalFilename || null,
      existingAssetId: existingAssetId || null
    });
  }

  async function photoPublishAsset(assetId, opts) {
    return callPhotoFunction("photo-publish", {
      assetId: assetId,
      publish: opts && opts.publish === false ? false : true
    });
  }

  async function photoPurgeAsset(assetId, action) {
    return callPhotoFunction("photo-purge", {
      assetId: assetId,
      action: action === "delete" ? "delete" : "unpublish"
    });
  }

  async function uploadDerivativeToSignedUrl(intent, fileBlob, contentType, onProgress) {
    onProgress = onProgress || function () {};
    if (typeof XMLHttpRequest === "function" && intent.signedUrl) {
      await new Promise(function (resolve, reject) {
        var request = new XMLHttpRequest();
        request.open("PUT", intent.signedUrl);
        request.setRequestHeader("Content-Type", contentType || "application/octet-stream");
        request.timeout = 120000;
        request.upload.onprogress = function (event) {
          if (event.lengthComputable && event.total) onProgress(event.loaded / event.total);
        };
        request.onload = function () {
          if (request.status >= 200 && request.status < 300) { onProgress(1); resolve(); return; }
          var message = "Upload failed (HTTP " + request.status + ")";
          try { var body = JSON.parse(request.responseText); message = body.message || body.error || message; } catch (_) {}
          reject(new Error(message));
        };
        request.onerror = function () { reject(new Error("Connection interrupted. Retry this photo.")); };
        request.ontimeout = function () { reject(new Error("Upload timed out. Retry this photo.")); };
        request.send(fileBlob);
      });
      return;
    }
    var client = getClient();
    if (client && intent && intent.objectKey && intent.token && intent.bucket) {
      var bucketRef = client.storage.from(intent.bucket);
      if (bucketRef && typeof bucketRef.uploadToSignedUrl === "function") {
        var result = await bucketRef.uploadToSignedUrl(intent.objectKey, intent.token, fileBlob, {
          contentType: contentType || "application/octet-stream",
          upsert: false
        });
        if (result && result.error) {
          throw new Error("Upload failed: " + (result.error.message || "unknown"));
        }
        return;
      }
    }
    var resp = await fetch(intent.signedUrl, {
      method: "PUT",
      headers: { "Content-Type": contentType || "application/octet-stream" },
      body: fileBlob
    });
    if (!resp.ok) {
      throw new Error("Upload failed (HTTP " + resp.status + ")");
    }
  }

  async function photoUploadAndRegister(albumId, file, job) {
    job = job || {};
    var progress = job.onProgress || function () {};
    // Percentages combine conversion stages with actual derivative upload bytes.
    // Keep the reservation in the queue item so retry never duplicates a completed photo.
    if (!job.variants) job.variants = await window.SNHPhotoConversion.convert(file, progress);
    progress("Preparing upload", 20);
    if (!job.intent) job.intent = await photoUploadIntent(albumId, "image/webp", job.variants[0].blob.size, file.name, job.existingAssetId);
    if (Date.parse(job.intent.expiresAt) < Date.now()) {
      job.intent = null; job.sent = {};
      throw new Error("Upload expired. Retry to start a fresh upload.");
    }
    job.sent = job.sent || {};
    for (var i = 0; i < job.intent.uploads.length; i += 1) {
      var target = job.intent.uploads[i];
      if (job.sent[target.variant]) continue;
      var start = target.variant === "web" ? 20 : 75;
      var weight = target.variant === "web" ? 55 : 20;
      var label = target.variant === "web" ? "Uploading photo" : "Uploading preview";
      progress(label, start);
      var variant = job.variants.find(function (item) { return item.variant === target.variant; });
      try { await uploadDerivativeToSignedUrl(target, variant.blob, "image/webp", function (fraction) { progress(label, start + fraction * weight); }); }
      catch (error) {
        // Signed URLs use insert-only semantics. A lost upload response may report an existing object.
        if (!/already exists|duplicate|resource already/i.test(error.message || "")) throw error;
      }
      job.sent[target.variant] = true;
    }
    progress("Checking upload", 95);
    await callPhotoFunction("photo-finalize", { assetId: job.intent.assetId, uploadToken: job.intent.uploadToken });
    progress("Ready to publish", 100);
    job.variants = null;
    return { assetId: job.intent.assetId };
  }

  async function photoPreview(assetId) { return (await callPhotoFunction("photo-finalize",{assetId:assetId,action:"preview"})).url; }
  async function photoConvertLegacy(albumId,assetId,job) {
    job=job || {};job.existingAssetId=assetId;
    if(!job.file) {
      var source=await callPhotoFunction("photo-publish",{assetId:assetId,action:"source"});
      var response=await fetch(source.url);if(!response.ok) throw new Error("Could not read retained original.");
      job.file=new File([await response.blob()],source.filename || "Legacy photo",{type:source.contentType});
    }
    return photoUploadAndRegister(albumId,job.file,job);
  }
  async function photoSetEventPromo(eventId, assetId) {
    var result = await getClient().rpc("snh_photo_event_promo_set", { p_event_id: eventId, p_asset_id: assetId });
    if (result.error) throw result.error;
  }
  async function photoDeleteAlbumAndCleanup(albumId) {
    return callPhotoFunction("photo-purge", { albumId: albumId, action: "album-delete" });
  }
  async function photoCleanup() { return callPhotoFunction("photo-purge", { action: "cleanup" }); }

  async function publicPhotoAlbums() {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_public_photo_albums");
    if (result.error) throw result.error;
    return parseRpcJson(result.data) || [];
  }

  function buildPublicPhotoUrl(objectKey) {
    if (!objectKey) return "";
    var cfg = window.SNH_CONFIG || {};
    var supabaseUrl = String(cfg.supabaseUrl || "").replace(/\/+$/, "");
    if (!supabaseUrl) return "";
    return supabaseUrl + "/storage/v1/object/public/photos-public/" + encodeStoragePath(objectKey);
  }

  function encodeStoragePath(path) {
    return String(path)
      .split("/")
      .map(function (part) { return encodeURIComponent(part); })
      .join("/");
  }

  async function gamesSetPartyLink(gameId, partyId, relationshipPublic, hideOwnerPublic) {
    var client = getClient();
    if (!client) throw new Error("Supabase is not available.");
    var result = await client.rpc("snh_games_set_party_link", {
      p_game_id: gameId,
      p_party_id: partyId != null ? partyId : null,
      p_party_relationship_public: relationshipPublic != null && relationshipPublic !== "" ? relationshipPublic : null,
      p_hide_owner_public: hideOwnerPublic != null ? hideOwnerPublic : null
    });
    if (result.error) throw result.error;
  }

  window.SNHMemberPortal = {
    getFriendlyAuthErrorMessage: getFriendlyAuthErrorMessage,
    getSession: getSession,
    signOut: signOut,
    updatePassword: updatePassword,
    updatePasswordWithCurrentPassword: updatePasswordWithCurrentPassword,
    requireAuth: requireAuth,
    applyAuthChrome: applyAuthChrome,
    fetchProfile: fetchProfile,
    upsertProfile: upsertProfile,
    fetchMembership: fetchMembership,
    fetchMemberRoles: fetchMemberRoles,
    memberHasAnyRole: memberHasAnyRole,
    ROLE_GROUPS: ROLE_GROUPS,
    rolesToCsv: rolesToCsv,
    ASSIGNABLE_MEMBER_ROLES: ASSIGNABLE_MEMBER_ROLES,
    fetchMemberAdminStats: fetchMemberAdminStats,
    listMembersForAdmin: listMembersForAdmin,
    adminMemberName: adminMemberName,
    listAuditHistoryForAdmin: listAuditHistoryForAdmin,
    saveMemberRoles: saveMemberRoles,
    grantMemberRole: grantMemberRole,
    revokeMemberRole: revokeMemberRole,
    setMemberMembership: setMemberMembership,
    fetchDoorCode: fetchDoorCode,
    setDoorCode: setDoorCode,
    listEventsForAdmin: listEventsForAdmin,
    reviewMatchplayTournament: reviewMatchplayTournament,
    discoverMatchplayTournaments: discoverMatchplayTournaments,
    scanMatchplayEvents: scanMatchplayEvents,
    reconcileMatchplayEvents: reconcileMatchplayEvents,
    saveEventForAdmin: saveEventForAdmin,
    updateEventFieldForAdmin: updateEventFieldForAdmin,
    deleteEventForAdmin: deleteEventForAdmin,
    gamesEditorLoad: gamesEditorLoad,
    pinballmapIngestStatus: pinballmapIngestStatus,
    pinballmapIngestInvoke: pinballmapIngestInvoke,
    pintipsImportInvoke: pintipsImportInvoke,
    gamesCreate: gamesCreate,
    gamesUpsert: gamesUpsert,
    gameImageUpsert: gameImageUpsert,
    gameImageSetPrimary: gameImageSetPrimary,
    gameImageUpload: gameImageUpload,
    gameImageDeleteUploaded: gameImageDeleteUploaded,
    opdbGameImageSync: opdbGameImageSync,
    gamesUpsertStint: gamesUpsertStint,
    gamesDeleteStint: gamesDeleteStint,
    gamesSoftDelete: gamesSoftDelete,
    gamesRestore: gamesRestore,
    gamesSetManualAtClub: gamesSetManualAtClub,
    gamesClearManualAtClub: gamesClearManualAtClub,
    gamesGetSaleListing: gamesGetSaleListing,
    gamesSetSaleListing: gamesSetSaleListing,
    aiGameEnrichPropose: aiGameEnrichPropose,
    gameHighScoresList: gameHighScoresList,
    gameHighScoresUpsert: gameHighScoresUpsert,
    gameHighScoresDelete: gameHighScoresDelete,
    pingolfTargetsListEditor: pingolfTargetsListEditor,
    pingolfTargetUpsert: pingolfTargetUpsert,
    pingolfTargetDelete: pingolfTargetDelete,
    gameCustomModsList: gameCustomModsList,
    gameCustomModsUpsert: gameCustomModsUpsert,
    gameCustomModsDelete: gameCustomModsDelete,
    clubIssuesList: clubIssuesList,
    clubIssuesUpsert: clubIssuesUpsert,
    clubIssuesGameOptions: clubIssuesGameOptions,
    ownerPartiesList: ownerPartiesList,
    ownerPartiesUpsert: ownerPartiesUpsert,
    ownerPartiesDelete: ownerPartiesDelete,
    gamesSetPartyLink: gamesSetPartyLink,
    publicGameMoreInfo: publicGameMoreInfo,
    photoAlbumsListEditor: photoAlbumsListEditor,
    photoAlbumUpsert: photoAlbumUpsert,
    photoAlbumOrderSettings: photoAlbumOrderSettings,
    photoAlbumOrderSave: photoAlbumOrderSave,
    photoAlbumDelete: photoAlbumDelete,
    photoAssetsListEditor: photoAssetsListEditor,
    photoAssetSetMetadata: photoAssetSetMetadata,
    photoAssetOrderSave: photoAssetOrderSave,
    photoEventsListForPhotoLink: photoEventsListForPhotoLink,
    publicEventPromoAsset: publicEventPromoAsset,
    eventPhotoDigestForEditor: eventPhotoDigestForEditor,
    photoUploadAndRegister: photoUploadAndRegister,
    photoSetEventPromo: photoSetEventPromo,
    photoDeleteAlbumAndCleanup: photoDeleteAlbumAndCleanup,
    photoCleanup: photoCleanup,
    photoPreview: photoPreview,
    photoConvertLegacy: photoConvertLegacy,
    photoPublishAsset: photoPublishAsset,
    photoPurgeAsset: photoPurgeAsset,
    publicPhotoAlbums: publicPhotoAlbums,
    buildPublicPhotoUrl: buildPublicPhotoUrl,
    buildIfpaPlayerProfileUrl: buildIfpaPlayerProfileUrl,
    buildMatchplayPlayerProfileUrl: buildMatchplayPlayerProfileUrl,
    formatMembershipStatusLabel: formatMembershipStatusLabel,
    formatDate: formatDate,
    isPasswordRecoveryIntentActive: isPasswordRecoveryIntentActive,
    clearPasswordRecoveryIntent: clearPasswordRecoveryIntent,
    capturePasswordRecoveryIntentFromLocation: capturePasswordRecoveryIntentFromLocation
  };

  capturePasswordRecoveryIntentFromLocation();
  attachPasswordRecoveryListener();
})();
