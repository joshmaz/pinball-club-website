(function () {
  var section, tableBody, status, moduleSelect, automatedCheckbox, olderButton;
  var flagInput, clearFlag, flagKey = "", queuedRefresh = false;
  var cursor = null;

  function validKey(value) {
    return /^[a-z][a-z0-9_]{0,79}$/.test(value || "") ? value : "";
  }

  function setFlag(value) {
    flagKey = validKey(value);
    if (flagInput) flagInput.value = flagKey;
    if (clearFlag) clearFlag.hidden = !flagKey;
    if (flagKey && moduleSelect) moduleSelect.value = "operations";
    if (!window.location) return;
    var url = new URL(window.location.href);
    if (flagKey) url.searchParams.set("flagKey", flagKey);
    else url.searchParams.delete("flagKey");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }
  var initialized = false;
  var allowed = false;
  var loading = false;
  var pageSize = 50;
  var nextDetailId = 0;

  function object(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }

  function same(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
    var aKeys = Object.keys(a), bKeys = Object.keys(b);
    return aKeys.length === bKeys.length && aKeys.every(function (key) {
      return Object.prototype.hasOwnProperty.call(b, key) && same(a[key], b[key]);
    });
  }

  function label(key) {
    var special = { id: "ID", url: "URL", external_url: "External URL", matchplay_url: "Match Play URL",
      website_roadmap_feature: "Website roadmap feature" };
    return Object.prototype.hasOwnProperty.call(special, key) ? special[key] :
      String(key).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ")
      .replace(/\b(id|url|uuid)\b/gi, function (word) { return word.toUpperCase(); })
      .replace(/^./, function (letter) { return letter.toUpperCase(); });
  }

  function valueText(value, key) {
    if (value === undefined || value === null || value === "") return "—";
    if (typeof value === "boolean") return value ? "Yes" : "No";
    if (Array.isArray(value)) return value.length ? value.map(function (item) { return valueText(item, key); }).join(", ") : "—";
    if (typeof value === "object") return JSON.stringify(value, null, 2);
    if (typeof value === "string" && /(?:^|_)(?:date|at)$/.test(key || "") && /^\d{4}-\d\d-\d\d(?:$|T)/.test(value)) {
      var date = new Date(value.length === 10 ? value + "T12:00:00" : value);
      if (!Number.isNaN(date.getTime())) return value.length === 10
        ? date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
        : date.toLocaleString("en-US", { timeZone: "America/New_York" });
    }
    return String(value);
  }

  function gameFieldLabel(key) {
    return { partyId: "Owner", hideOwnerPublic: "Hide owner on public site",
      partyRelationshipPublic: "Public owner relationship", asking_price_cents: "Asking price",
      manual_at_club_override: "Club location override", manual_at_club_note: "Location override note" }[key] || label(key);
  }

  function gameFieldValue(entry, key, side, value) {
    if (key === "partyId") return object(entry.owner_labels)[side] || value;
    if (key === "hideOwnerPublic" && (value === "true" || value === "false")) return value === "true";
    if (key === "asking_price_cents" && typeof value === "number") {
      return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(value / 100);
    }
    if (key === "manual_at_club_override") {
      if (value === null) return "Follow Pinball Map";
      if (typeof value === "boolean") return value ? "Force at club" : "Force away from club";
    }
    return value;
  }

  function changes(entry) {
    var before = object(entry.old_data), after = object(entry.new_data);
    var action = String(entry.action || "").toLowerCase();
    var mode = action === "create" || action === "grant" ? "after" :
      action === "delete" || action === "revoke" ? "before" : "compare";
    var keys = Array.from(new Set(Object.keys(before).concat(Object.keys(after))));
    if (entry.module === "games") keys = keys.filter(function (key) { return key !== "updated_at"; });
    if (mode === "compare") keys = keys.filter(function (key) {
      if (entry.module === "games" && key === "hideOwnerPublic") return String(before[key]) !== String(after[key]);
      var previous = Object.prototype.hasOwnProperty.call(before, key) ? before[key] : null;
      var current = Object.prototype.hasOwnProperty.call(after, key) ? after[key] : null;
      return !same(previous, current);
    });
    return { mode: mode, fields: keys.map(function (key) {
      return entry.module === "games"
        ? { key: key, before: gameFieldValue(entry, key, "before", before[key]), after: gameFieldValue(entry, key, "after", after[key]) }
        : { key: key, before: before[key], after: after[key] };
    }) };
  }

  function recordName(entry) {
    var after = object(entry.new_data), before = object(entry.old_data), context = object(entry.metadata);
    if (entry.entity_type === "feature_flag" && entry.entity_id) return entry.entity_id;
    var name = [context.record_label, after.title, before.title, entry.record_label, after.name, before.name]
      .find(function (value) { return typeof value === "string" && value.trim(); });
    return name || "";
  }

  function changeSummary(entry, change) {
    if (change.mode !== "compare") return "";
    if (!change.fields.length) {
      var listed = object(entry.metadata).changed_fields;
      return Array.isArray(listed) ? listed.map(label).join(", ") : "";
    }
    var preview = change.fields.slice(0, 2).map(function (field) {
      var name = entry.module === "games" ? gameFieldLabel(field.key) : label(field.key);
      if ((field.before && typeof field.before === "object") || (field.after && typeof field.after === "object")) return name;
      var before = valueText(field.before, field.key), after = valueText(field.after, field.key);
      return before.length <= 40 && after.length <= 40 && before !== after
        ? name + " · " + before + " → " + after : name;
    });
    if (change.fields.length > preview.length) preview.push("+" + (change.fields.length - preview.length) + " more");
    return preview.join("; ");
  }

  function addCell(row, value) {
    var cell = document.createElement("td");
    cell.textContent = value == null ? "" : String(value);
    row.appendChild(cell);
    return cell;
  }

  function addValue(parent, value, key) {
    var text = valueText(value, key);
    var span = document.createElement("span");
    span.className = "member-audit-value";
    if (text.length > 300) {
      var short = document.createElement("span");
      short.textContent = text.slice(0, 300) + "…";
      var full = document.createElement("span");
      full.textContent = text;
      full.hidden = true;
      var button = document.createElement("button");
      button.type = "button";
      button.className = "member-audit-more";
      button.textContent = "Show more";
      button.addEventListener("click", function () {
        full.hidden = !full.hidden;
        short.hidden = !full.hidden;
        button.textContent = full.hidden ? "Show more" : "Show less";
      });
      span.append(short, full, button);
    } else span.textContent = text;
    parent.appendChild(span);
  }

  function renderDetails(cell, entry, change, recordType, name) {
    if (name || entry.entity_id) {
      var record = document.createElement("p");
      record.className = "member-audit-record-name";
      record.textContent = recordType + ": " + (name || entry.entity_id);
      cell.appendChild(record);
    }
    var fields = change.fields;
    if (fields.length) {
      var grid = document.createElement("div");
      grid.className = "member-audit-changes" + (change.mode === "compare" ? " is-comparison" : "");
      fields.forEach(function (field) {
        var item = document.createElement("div");
        item.className = "member-audit-change";
        var name = document.createElement("strong");
        name.className = "member-audit-field";
        name.textContent = entry.module === "games" ? gameFieldLabel(field.key) : label(field.key);
        item.appendChild(name);
        if (change.mode === "compare") {
          ["before", "after"].forEach(function (side) {
            var part = document.createElement("div");
            part.className = "member-audit-side";
            var heading = document.createElement("span");
            heading.className = "member-audit-side-label";
            heading.textContent = side === "before" ? "Before" : "After";
            part.appendChild(heading);
            addValue(part, field[side], field.key);
            item.appendChild(part);
          });
        } else addValue(item, field[change.mode], field.key);
        grid.appendChild(item);
      });
      cell.appendChild(grid);
    } else {
      var note = document.createElement("p");
      note.className = "member-form-hint";
      var listed = object(entry.metadata).changed_fields;
      note.textContent = Array.isArray(listed) && listed.length
        ? "Changed fields: " + listed.map(label).join(", ") + ". Values are not stored for this record."
        : entry.module === "games" && change.mode === "compare"
          ? "No game field changes shown. See raw data for the recorded values."
          : "No field values were recorded for this change.";
      cell.appendChild(note);
    }
    var reason = object(entry.metadata).reason;
    if (typeof reason === "string" && reason.trim()) {
      var reasonLine = document.createElement("p");
      reasonLine.className = "member-audit-reason";
      reasonLine.textContent = "Reason: " + reason;
      cell.appendChild(reasonLine);
    }
    var raw = document.createElement("details");
    raw.className = "member-audit-raw";
    var summary = document.createElement("summary");
    summary.textContent = "Raw data";
    var pre = document.createElement("pre");
    pre.className = "member-audit-details";
    try {
      pre.textContent = JSON.stringify({ record_id: entry.entity_id, before: entry.old_data, after: entry.new_data, context: entry.metadata }, null, 2) || "{}";
    } catch (_) { pre.textContent = "Raw data could not be displayed."; }
    raw.append(summary, pre);
    cell.appendChild(raw);
    var reference = document.createElement("p");
    reference.className = "member-audit-reference";
    reference.textContent = "Audit entry ID: " + entry.id;
    cell.appendChild(reference);
  }

  function showRow(entry) {
    var row = document.createElement("tr");
    row.className = "member-audit-row";
    row.tabIndex = 0;
    var date = new Date(entry.created_at);
    addCell(row, Number.isNaN(date.getTime()) ? "Unknown" :
      date.toLocaleString("en-US", { timeZone: "America/New_York" }));
    addCell(row, entry.actor_label || "System");
    addCell(row, label(entry.module || ""));
    var change = changes(entry);
    var actionCell = addCell(row, label(entry.action || ""));
    var summary = changeSummary(entry, change);
    if (summary) {
      var preview = document.createElement("span");
      preview.className = "member-audit-row-note";
      preview.textContent = summary;
      actionCell.appendChild(preview);
    }
    var gameTypes = { game_party_link: "Owner link", game_sale_listing: "Sale listing" };
    var recordType = (entry.module === "games" && gameTypes[entry.entity_type]) || label(entry.entity_type || "record");
    var name = recordName(entry);
    var recordCell = addCell(row, name || recordType);
    recordCell.className = "member-audit-record-cell";
    if (name) {
      var type = document.createElement("span");
      type.className = "member-audit-row-note";
      type.textContent = recordType;
      recordCell.appendChild(type);
    } else if (entry.entity_id) {
      var id = String(entry.entity_id);
      var identifier = document.createElement("span");
      identifier.textContent = " · " + (id.length > 12 ? id.slice(0, 8) + "…" : id);
      identifier.title = id;
      recordCell.appendChild(identifier);
    }
    var controlCell = document.createElement("td");
    var button = document.createElement("button");
    button.type = "button";
    button.className = "member-audit-toggle";
    button.textContent = "View ▾";
    var detailsId = "member-audit-detail-" + (++nextDetailId);
    button.setAttribute("aria-controls", detailsId);
    button.setAttribute("aria-expanded", "false");
    controlCell.appendChild(button);
    row.appendChild(controlCell);
    tableBody.appendChild(row);
    var detailRow = document.createElement("tr");
    detailRow.id = detailsId;
    detailRow.className = "member-audit-detail-row";
    detailRow.hidden = true;
    var detailCell = document.createElement("td");
    detailCell.colSpan = 6;
    renderDetails(detailCell, entry, change, recordType, name);
    detailRow.appendChild(detailCell);
    tableBody.appendChild(detailRow);
    function toggle() {
      detailRow.hidden = !detailRow.hidden;
      var open = !detailRow.hidden;
      button.setAttribute("aria-expanded", String(open));
      button.textContent = open ? "Hide ▴" : "View ▾";
      row.classList.toggle("is-expanded", open);
    }
    button.addEventListener("click", function (event) { event.stopPropagation(); toggle(); });
    row.addEventListener("click", function (event) {
      if (!event.target.closest("button, a, input, select, textarea, summary")) toggle();
    });
    row.addEventListener("keydown", function (event) {
      if (event.target !== row || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      toggle();
    });
  }

  async function load(older) {
    if (!allowed || !initialized || !window.SNHMemberPortal) return;
    if (loading) {
      if (!older) queuedRefresh = true;
      return;
    }
    loading = true;
    if (!older) {
      cursor = null;
      tableBody.replaceChildren();
      olderButton.hidden = true;
    }
    status.textContent = "Loading change history…";
    moduleSelect.disabled = true;
    automatedCheckbox.disabled = true;
    if (olderButton) olderButton.disabled = true;
    var requestedFlag = flagKey;
    try {
      var rows = await window.SNHMemberPortal.listAuditHistoryForAdmin({
        module: moduleSelect.value,
        flagKey: requestedFlag,
        showAutomated: automatedCheckbox.checked,
        beforeCreatedAt: older && cursor ? cursor.created_at : null,
        beforeId: older && cursor ? cursor.id : null
      });
      if (requestedFlag !== flagKey) return;
      rows.forEach(function (entry) { try { showRow(entry || {}); } catch (_) { /* Keep other records visible. */ } });
      if (rows.length) cursor = rows[rows.length - 1];
      else if (!older) cursor = null;
      olderButton.hidden = rows.length < pageSize;
      status.textContent = tableBody.children.length
        ? "Showing " + (tableBody.children.length / 2) + " recent change(s)."
        : flagKey ? "No changes recorded for " + flagKey + "." : "No changes recorded yet.";
    } catch (error) {
      status.textContent = "Could not load change history: " +
        (error && error.message ? error.message : "Please try again.");
    } finally {
      loading = false;
      moduleSelect.disabled = Boolean(flagKey);
      automatedCheckbox.disabled = Boolean(flagKey);
      olderButton.disabled = false;
      if (queuedRefresh) {
        queuedRefresh = false;
        void load(false);
      }
    }
  }

  function init(roles) {
    if (initialized) return;
    initialized = true;
    allowed = Array.isArray(roles) && roles.indexOf("club_admin") !== -1;
    section = document.getElementById("member-audit-section");
    if (!section || !allowed) return;
    section.hidden = false;
    tableBody = document.getElementById("member-audit-table-body");
    status = document.getElementById("member-audit-status");
    moduleSelect = document.getElementById("member-audit-module");
    automatedCheckbox = document.getElementById("member-audit-automated");
    olderButton = document.getElementById("member-audit-older");
    flagInput = document.getElementById("member-audit-flag-key");
    if (flagInput) {
      var params = new URLSearchParams(window.location.search);
      if (params.get("section") === "audit") flagKey = validKey(params.get("flagKey"));
      clearFlag = document.getElementById("member-audit-flag-clear");
      flagInput.value = flagKey;
      clearFlag.hidden = !flagKey;
      if (flagKey) moduleSelect.value = "operations";
      clearFlag.addEventListener("click", function () {
        setFlag("");
        void load(false);
      });
      document.getElementById("member-audit-flag-form").addEventListener("submit", function (event) {
        event.preventDefault();
        setFlag(flagInput.value.trim());
        void load(false);
      });
    }
    document.getElementById("member-audit-refresh").addEventListener("click", function () { void load(false); });
    moduleSelect.addEventListener("change", function () { void load(false); });
    automatedCheckbox.addEventListener("change", function () { void load(false); });
    olderButton.addEventListener("click", function () { void load(true); });
  }

  window.SNHMemberAuditPanel = { init: init, load: load, setFlag: setFlag, changes: changes, valueText: valueText, label: label };
})();
