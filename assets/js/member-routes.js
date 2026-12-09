(function () {
  var PANEL_IDS = Object.freeze([
    "profile", "membership", "club-issues", "website-roadmap", "executive", "member-admin", "inbox", "operations", "audit-log", "publishing", "events", "photos", "games"
  ]);
  var OPERATIONS_SECTIONS = ["overview", "integrations", "cache", "messaging", "jobs", "feature-flags", "audit"];
  function operationsSection(value) { return OPERATIONS_SECTIONS.indexOf(value) !== -1 ? value : "overview"; }
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  function validPanel(value) {
    var panel = String(value || "").trim();
    if (panel === "door") return "membership";
    return PANEL_IDS.indexOf(panel) !== -1 ? panel : "";
  }

  function validUuid(value) {
    var id = String(value || "").trim();
    return UUID_RE.test(id) ? id : "";
  }

  function read(locationLike) {
    var loc = locationLike || window.location;
    var params = new URLSearchParams(loc.search || "");
    var panel = validPanel(params.get("panel"));
    if (!panel && String(loc.hash || "").indexOf("type=recovery") === -1) {
      panel = validPanel(String(loc.hash || "").replace(/^#/, ""));
    }
    panel = panel || "membership";
    var route = {
      panel: panel === "audit-log" ? "operations" : panel,
      gameId: panel === "games" ? validUuid(params.get("game")) : "",
      eventId: panel === "events" ? validUuid(params.get("event")) : ""
    };
    if (panel === "executive" && params.get("section") === "calendar") route.executiveSection = "calendar";
    if (panel === "events" && params.get("event") === "new") route.newEvent = true;
    if (panel === "club-issues") route.issueGameId = validUuid(params.get("issueGame"));
    if (panel === "photos") route.albumId = validUuid(params.get("album"));
    if (route.panel === "operations") {
      route.operationsSection = panel === "audit-log" ? "audit" : operationsSection(params.get("section"));
    }
    return route;
  }

  function build(panelId, options, locationLike) {
    options = options || {};
    var loc = locationLike || window.location;
    var panel = validPanel(panelId) || "membership";
    var params = new URLSearchParams(loc.search || "");

    var legacyAudit = panel === "audit-log" || (panel === "operations" && (params.get("panel") === "audit-log" || loc.hash === "#audit-log"));
    if (panel === "audit-log") panel = "operations";
    if (panel === "operations") params.set("section", legacyAudit ? "audit" : operationsSection(options.section || params.get("section")));
    else { params.delete("section"); params.delete("messageStatus"); params.delete("mail"); }
    if (panel === "executive" && options.section === "calendar") params.set("section", "calendar");
    if (panel !== "operations" || params.get("section") !== "audit") params.delete("flagKey");
    if (panel === "membership") params.delete("panel");
    else params.set("panel", panel);

    if (panel !== "games") {
      params.delete("game");
    } else if (Object.prototype.hasOwnProperty.call(options, "gameId")) {
      var gameId = validUuid(options.gameId);
      if (gameId) params.set("game", gameId);
      else params.delete("game");
    } else if (!validUuid(params.get("game"))) {
      params.delete("game");
    }

    if (panel !== "events") {
      params.delete("event");
    } else if (Object.prototype.hasOwnProperty.call(options, "eventId")) {
      var eventId = validUuid(options.eventId);
      if (eventId) params.set("event", eventId);
      else params.delete("event");
    } else if (!validUuid(params.get("event")) && params.get("event") !== "new") {
      params.delete("event");
    }

    if (panel !== 'club-issues') params.delete('issueGame');
    else if (!validUuid(params.get('issueGame'))) params.delete('issueGame');
    if (panel !== "photos") params.delete("album");
    else if (Object.prototype.hasOwnProperty.call(options, "albumId")) {
      var albumId = validUuid(options.albumId);
      if (albumId) params.set("album", albumId); else params.delete("album");
    } else if (!validUuid(params.get("album"))) params.delete("album");

    var query = params.toString();
    return (loc.pathname || "members.html") + (query ? "?" + query : "");
  }

  function replacePanel(panelId, options) {
    var url = build(panelId, options);
    window.history.replaceState(null, "", url);
    return url;
  }

  function setGame(gameId) {
    return replacePanel("games", { gameId: gameId });
  }

  function setEvent(eventId) {
    return replacePanel("events", { eventId: eventId });
  }

  window.SNHMemberRoutes = {
    PANEL_IDS: PANEL_IDS,
    validPanel: validPanel,
    validUuid: validUuid,
    read: read,
    build: build,
    replacePanel: replacePanel,
    setGame: setGame,
    setEvent: setEvent,
    setAlbum: function (albumId) { return replacePanel("photos", { albumId: albumId }); }
  };
})();
