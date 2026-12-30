(function () {
  var section, tableBody, status, moduleSelect, automatedCheckbox, olderButton;
  var flagInput, clearFlag, flagKey = "", flagSearch = false, queuedRefresh = false;
  var cursor = null;
  var importRunId = "", importFilter, importRunLabel;

  function validKey(value) {
    return /^[a-z][a-z0-9_]{0,79}$/.test(value || "") ? value : "";
  }

  function updateImportRun(value) {
    importRunId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value || "") ? value.toLowerCase() : "";
    if (importFilter) importFilter.hidden = !importRunId;
    if (importRunLabel) importRunLabel.textContent = importRunId ? "Import run " + importRunId : "";
  }

  function setFlag(value, partial) {
    updateImportRun("");
    flagSearch = partial === true;
    flagKey = flagSearch ? String(value || "").trim().slice(0, 80) : validKey(value);
    if (flagInput) flagInput.value = flagKey;
    if (clearFlag) clearFlag.hidden = !flagKey;
    if (flagKey && moduleSelect) moduleSelect.value = "operations";
    if (!window.location) return;
    var url = new URL(window.location.href);
    url.searchParams.delete("auditRun");
    url.searchParams.delete("flagKey");
    url.searchParams.delete("flagSearch");
    if (flagKey) url.searchParams.set(flagSearch ? "flagSearch" : "flagKey", flagKey);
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
      website_roadmap_feature: "Website roadmap feature", club_issue: "Club ticket", pintips_import: "PinTips import" };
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

  function auditFormat(entry) {
    if (object(entry.metadata).audit_format === "field_changes_v1") return "field_changes_v1";
    if (entry.entity_type === "club_issue" && entry.action === "update" &&
        entry.entity_id && object(entry.old_data).id === entry.entity_id &&
        !Object.prototype.hasOwnProperty.call(object(entry.new_data), "id")) return "submitted_fields";
    if (entry.entity_type === "club_issue" && entry.action === "insert" &&
        object(entry.new_data).submission_origin === "member_portal") return "legacy_ticket_creation";
    return "";
  }

  function fieldName(entry, key) {
    if (entry.entity_type === "club_issue") {
      if (key === "body") return "Ticket text";
      if (key === "game_title") return "Game";
    }
    return entry.module === "games" ? gameFieldLabel(key) : label(key);
  }

  function fieldValue(entry, key, side, value) {
    if (entry.entity_type === "club_issue" && key === "status") {
      if (value === "open") return "Incoming";
      if (value === "in_progress") return "In progress";
      if (value === "resolved") return "Resolved";
    }
    return entry.module === "games" ? gameFieldValue(entry, key, side, value) : value;
  }

  function changes(entry) {
    var before = object(entry.old_data), after = object(entry.new_data);
    var format = auditFormat(entry);
    if (format === "submitted_fields") {
      return { mode: "after", fields: Object.keys(after).map(function (key) {
        return { key: key, after: fieldValue(entry, key, "after", after[key]) };
      }) };
    }
    var action = String(entry.action || "").toLowerCase();
    var mode = action === "create" || action === "grant" || format === "legacy_ticket_creation" ? "after" :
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
      return { key: key, before: fieldValue(entry, key, "before", before[key]),
        after: format === "field_changes_v1" && mode === "compare" && after[key] === null
          ? "Cleared" : fieldValue(entry, key, "after", after[key]) };
    }) };
  }

  function isAliasSave(entry) {
    return entry.entity_type === "email_alias" && entry.action === "alias_saved";
  }

  function aliasAction(entry) {
    var actions = { assigned: "Alias assigned", reassigned: "Alias reassigned",
      unassigned: "Alias unassigned", enabled: "Alias enabled", disabled: "Alias disabled", deleted: "Alias deleted" };
    return actions[object(entry.metadata).alias_event] || "Alias saved";
  }

  function aliasDestination(data, name) {
    if (data.external === true) return "External address";
    if (data.member_id) return name || "Member name unavailable";
    return "No forwarding destination";
  }

  function isTemplateTest(entry) {
    return entry.entity_type === "email_template" && entry.action === "template_test_requested";
  }

  function templateOutcome(entry) {
    var outcomes = { submitted: "Accepted by Resend", rejected: "Rejected by Resend",
      unknown: "Submission outcome unknown", requested: "Requested · Awaiting outcome" };
    return outcomes[object(entry.metadata).outcome] || "Requested · Outcome not recorded";
  }

  function recordName(entry) {
    var after = object(entry.new_data), before = object(entry.old_data), context = object(entry.metadata);
    if (isAliasSave(entry)) return entry.entity_id;
    if (isTemplateTest(entry)) {
      return context.record_label || label(String(entry.entity_id || "").replace(/^snhpc-|-v\d+$/g, ""));
    }
    if (entry.entity_type === "feature_flag" && entry.entity_id) return entry.entity_id;
    if (entry.entity_type === "pintips_import" && entry.action === "import") return "";
    var historicalTitle = auditFormat(entry) === "submitted_fields" ? before.title : after.title;
    var name = [context.record_label, historicalTitle, before.title, entry.record_label, after.name, before.name]
      .find(function (value) { return typeof value === "string" && value.trim(); });
    return name || "";
  }

  function withheldFields(entry) {
    var keys = object(entry.metadata).withheld_fields;
    return Array.isArray(keys) ? keys.map(function (key) { return fieldName(entry, key); }) : [];
  }

  function pinTipsCounts(counts) {
    var updated = counts.edited == null ? counts.changed - (counts.vote_only || 0) : counts.edited;
    return [
      counts.added > 0 && counts.added + " added",
      updated > 0 && updated + " updated",
      counts.vote_only > 0 && counts.vote_only + " vote-only",
      counts.removed > 0 && counts.removed + " removed"
    ].filter(Boolean).join(" · ");
  }

  function pinballMapSummary(metadata) {
    var events = {
      added: metadata.map_at_club ? "Added to club via Pinball Map" : "Added to catalog via Pinball Map",
      arrived: "Arrived at club via Pinball Map",
      departed: "Removed from club via Pinball Map",
      location_corrected: "Location history corrected",
      catalog_updated: "Catalog updated via Pinball Map"
    };
    var summary = events[metadata.catalog_event];
    if (!summary) return "";
    if (metadata.catalog_event === "departed") {
      return summary + " · " + (metadata.departure_date
        ? valueText(metadata.departure_date, "left_club_date") : "Departure date unknown");
    }
    var images = (metadata.images || []).filter(function (image) { return !image.before && image.after; }).length;
    if ((metadata.catalog_event === "added" || metadata.catalog_event === "arrived") &&
        (metadata.stints || []).some(function (stint) { return !stint.before && stint.after; })) {
      summary += " · Location stint recorded";
    }
    return images ? summary + " · " + images + (images === 1 ? " image imported" : " images imported") : summary;
  }

  function changeSummary(entry, change) {
    if (isAliasSave(entry)) return "";
    if (isTemplateTest(entry)) {
      var outcomes = { submitted: "Accepted", rejected: "Rejected", unknown: "Unconfirmed" };
      return outcomes[object(entry.metadata).outcome] || "Requested";
    }
    var catalogSummary = pinballMapSummary(object(entry.metadata));
    if (catalogSummary) return catalogSummary;
    if (entry.entity_type === "pintips_import" && entry.action === "import") {
      return pinTipsCounts(object(entry.new_data));
    }
    if (auditFormat(entry) === "submitted_fields") return "Legacy entry · submitted fields";
    if (change.mode !== "compare") return "";
    if (!change.fields.length) {
      var withheld = withheldFields(entry);
      if (withheld.length) return withheld.join(", ") + " changed";
      var listed = object(entry.metadata).changed_fields;
      return Array.isArray(listed) ? listed.map(label).join(", ") : "";
    }
    var preview = change.fields.slice(0, 2).map(function (field) {
      var name = fieldName(entry, field.key);
      if (entry.entity_type === "club_issue" && field.key === "title") return name;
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

  function renderFields(cell, entry, change) {
    var grid = document.createElement("div");
    grid.className = "member-audit-changes" + (change.mode === "compare" ? " is-comparison" : "");
    change.fields.forEach(function (field) {
      var item = document.createElement("div");
      item.className = "member-audit-change";
      var name = document.createElement("strong");
      name.className = "member-audit-field";
      name.textContent = fieldName(entry, field.key);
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
  }

  function addAuditHeading(cell, title) {
    var heading = document.createElement("h4");
    heading.textContent = title;
    cell.appendChild(heading);
  }

  function renderPinTipsDetails(cell, entry) {
    addAuditHeading(cell, "Import totals");
    var totals = document.createElement("p");
    totals.textContent = pinTipsCounts(object(entry.new_data)) || "No change counts were recorded.";
    cell.appendChild(totals);

    var groups = object(entry.metadata).game_changes;
    if (!Array.isArray(groups)) {
      var note = document.createElement("p");
      note.className = "member-form-hint";
      note.textContent = "This import recorded totals only. Updates may include vote changes.";
      cell.appendChild(note);
      return;
    }

    addAuditHeading(cell, "Changes by game");
    var list = document.createElement("ul");
    groups.forEach(function (group) {
      var item = document.createElement("li");
      var games = group.games;
      var name = document.createElement("strong");
      name.textContent = games.length ? games.map(function (game) {
        return game.title || "Untitled game";
      }).join(" / ") : "No catalog match for " + group.opdb_group;
      item.appendChild(name);
      var summary = document.createElement("span");
      summary.className = "member-audit-row-note";
      summary.textContent = pinTipsCounts(group);
      item.appendChild(summary);
      games.forEach(function (game) {
        var id = document.createElement("span");
        id.className = "member-audit-row-note";
        id.textContent = (game.title || "Untitled game") + " · Game ID " + game.id;
        item.appendChild(id);
      });
      list.appendChild(item);
    });
    cell.appendChild(list);
  }

  function renderPinballMapDetails(cell, entry) {
    var metadata = entry.metadata;
    addAuditHeading(cell, pinballMapSummary(metadata));
    var game = changes(entry.action === "insert" ? Object.assign({}, entry, { action: "create" }) : entry);
    if (game.fields.length) {
      addAuditHeading(cell, entry.action === "insert" ? "Game at import" : "Game changes");
      renderFields(cell, entry, game);
    }
    [["Location stints", metadata.stints], ["Images", metadata.images]].forEach(function (group) {
      if (!group[1].length) return;
      addAuditHeading(cell, group[0]);
      group[1].forEach(function (item) {
        var state = item.before ? (item.after ? "update" : "delete") : "create";
        var record = { module: entry.module, action: state, old_data: item.before, new_data: item.after };
        var reference = document.createElement("p");
        reference.className = "member-audit-reference";
        reference.textContent = (group[0] === "Images" ? "Image ID " : "Stint ID ") + item.id;
        cell.appendChild(reference);
        renderFields(cell, entry, changes(record));
      });
    });
    var reference = document.createElement("p");
    reference.className = "member-audit-reference";
    reference.textContent = "Game ID " + entry.entity_id + (metadata.run_id ? " · Import run ID " + metadata.run_id : "");
    cell.appendChild(reference);
  }

  function renderAliasDetails(cell, entry) {
    var data = object(entry.new_data), before = object(entry.old_data);
    var metadata = object(entry.metadata), names = object(metadata.alias_destination_labels);
    if (metadata.alias_event === "deleted") {
      appendAliasDetail(cell, "Previous destination: " + aliasDestination(before, names.before));
      return;
    }
    var destination = aliasDestination(data, metadata.alias_event ? names.after : entry.current_destination_label);
    if (!metadata.alias_event && entry.current_destination_label) destination += " (current member name)";
    var lead = "Forwarding destination: " + destination;
    if (metadata.alias_event === "reassigned" || metadata.alias_event === "unassigned") {
      lead = before.external && data.external ? "External forwarding address changed" :
        aliasDestination(before, names.before) + " → " + destination;
    }
    appendAliasDetail(cell, lead);
    if (typeof data.enabled === "boolean") appendAliasDetail(cell, data.enabled ? "Forwarding enabled" : "Forwarding disabled");
    if (data.external && typeof data.confirmed === "boolean") {
      appendAliasDetail(cell, data.confirmed ? "External destination confirmed" : "External destination not confirmed");
    }
  }

  function appendAliasDetail(cell, text) {
    var status = document.createElement("p");
    status.textContent = text;
    cell.appendChild(status);
  }

  function renderDetails(cell, entry, change, recordType, name) {
    if (name || (entry.entity_id && entry.entity_type !== "pintips_import")) {
      var record = document.createElement("p");
      record.className = "member-audit-record-name";
      record.textContent = recordType + ": " + (name || entry.entity_id);
      cell.appendChild(record);
    }
    var format = auditFormat(entry);
    if (format === "legacy_ticket_creation") {
      var creationNote = document.createElement("p");
      creationNote.className = "member-audit-reference";
      creationNote.textContent = "Legacy creation entry · Game reference: " + entry.entity_id + ". Ticket ID was not recorded.";
      cell.appendChild(creationNote);
    }
    if (format === "submitted_fields") {
      addAuditHeading(cell, "Submitted fields");
      var legacyNote = document.createElement("p");
      legacyNote.className = "member-form-hint";
      legacyNote.textContent = "This entry stored the form submission. The saved values were not captured.";
      cell.appendChild(legacyNote);
    }
    if (isAliasSave(entry)) {
      renderAliasDetails(cell, entry);
    } else if (isTemplateTest(entry)) {
      addAuditHeading(cell, templateOutcome(entry));
      var result = object(entry.metadata);
      var testData = object(entry.new_data);
      var fields = { template_alias: entry.entity_id, destination: "Configured test inbox",
        ai_sample_used: testData.ai_sample_used };
      if (result.finished_at) fields.finished_at = result.finished_at;
      if (result.provider_id) fields.provider_id = result.provider_id;
      renderFields(cell, entry, { mode: "after", fields: Object.keys(fields).map(function (key) {
        return { key: key, after: fields[key] };
      }) });
    } else if (object(entry.metadata).catalog_event) {
      renderPinballMapDetails(cell, entry);
    } else if (entry.entity_type === "pintips_import" && entry.action === "import") {
      renderPinTipsDetails(cell, entry);
    } else if (change.fields.length) {
      if (format === "field_changes_v1") addAuditHeading(cell, "Saved changes");
      renderFields(cell, entry, change);
    } else if (!format) {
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
    var withheld = withheldFields(entry);
    if (withheld.length) {
      var withheldNote = document.createElement("p");
      withheldNote.className = "member-form-hint";
      withheldNote.textContent = withheld.join(", ") + " changed. Values were withheld.";
      cell.appendChild(withheldNote);
    }
    var snapshot = format === "submitted_fields" ? object(entry.old_data) : object(object(entry.metadata).record_snapshot);
    if (Object.keys(snapshot).length) {
      var snapshotTitle = { insert: "Record at creation", create: "Record at creation", delete: "Record before removal" };
      addAuditHeading(cell, snapshotTitle[entry.action] || "Record before the edit");
      renderFields(cell, entry, { mode: "before", fields: Object.keys(snapshot).map(function (key) {
        return { key: key, before: fieldValue(entry, key, "before", snapshot[key]) };
      }) });
      var recordId = document.createElement("p");
      recordId.className = "member-audit-reference";
      recordId.textContent = "Record ID: " + entry.entity_id;
      cell.appendChild(recordId);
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
      var payload = { record_id: entry.entity_id, before: entry.old_data, context: entry.metadata };
      if (format === "legacy_ticket_creation") {
        delete payload.record_id;
        payload.logged_reference = entry.entity_id;
      }
      if (format === "submitted_fields") payload.submitted_fields = entry.new_data;
      else payload.after = entry.new_data;
      pre.textContent = JSON.stringify(payload, null, 2) || "{}";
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
    var isPinTips = entry.entity_type === "pintips_import" && entry.action === "import";
    var actionCell = addCell(row, isAliasSave(entry) ? aliasAction(entry) : isTemplateTest(entry) ? "Template test" :
      isPinTips ? "PinTips updated" : label(entry.action || ""));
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
    var isTicket = entry.entity_type === "club_issue";
    var shortLabel = isTicket || isAliasSave(entry);
    var recordCell = addCell(row, shortLabel ? "" : name || recordType);
    recordCell.className = "member-audit-record-cell";
    if (shortLabel) {
      var shortName = isTicket ? object(object(entry.metadata).record_snapshot).game_title : name;
      var shortRecord = document.createElement("span");
      shortRecord.className = "member-audit-short-label";
      shortRecord.textContent = shortName || recordType;
      if (shortName) shortRecord.title = shortName;
      recordCell.appendChild(shortRecord);
    } else if (name) {
      var type = document.createElement("span");
      type.className = "member-audit-row-note";
      type.textContent = recordType;
      recordCell.appendChild(type);
    } else if (entry.entity_id && entry.entity_type !== "pintips_import") {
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
    var requestedFlag = flagKey, requestedSearch = flagSearch;
    var requestedRun = importRunId;
    try {
      var rows = await window.SNHMemberPortal.listAuditHistoryForAdmin({
        module: moduleSelect.value,
        flagKey: requestedFlag,
        flagSearch: requestedSearch,
        importRunId: requestedRun,
        showAutomated: automatedCheckbox.checked,
        beforeCreatedAt: older && cursor ? cursor.created_at : null,
        beforeId: older && cursor ? cursor.id : null
      });
      if (requestedFlag !== flagKey || requestedSearch !== flagSearch || requestedRun !== importRunId) return;
      rows.forEach(function (entry) { try { showRow(entry || {}); } catch (_) { /* Keep other records visible. */ } });
      if (rows.length) cursor = rows[rows.length - 1];
      else if (!older) cursor = null;
      olderButton.hidden = rows.length < pageSize;
      status.textContent = tableBody.children.length
        ? "Showing " + (tableBody.children.length / 2) + " recent change(s)."
        : importRunId ? "No Audit changes recorded for this import run."
        : flagKey ? (flagSearch ? 'No flag changes match "' + flagKey + '".' :
          "No changes recorded for " + flagKey + ".") : "No changes recorded yet.";
    } catch (error) {
      status.textContent = "Could not load change history: " +
        (error && error.message ? error.message : "Please try again.");
    } finally {
      loading = false;
      moduleSelect.disabled = Boolean(flagKey || importRunId);
      automatedCheckbox.disabled = Boolean(flagKey || importRunId);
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
    importFilter = document.getElementById("member-audit-import-filter");
    importRunLabel = document.getElementById("member-audit-import-run");
    var params = window.location && new URLSearchParams(window.location.search);
    if (params?.get("section") === "audit") {
      updateImportRun(params.get("auditRun"));
      if (!importRunId) {
        flagKey = validKey(params.get("flagKey"));
        if (!flagKey) {
          flagKey = String(params.get("flagSearch") || "").trim().slice(0, 80);
          flagSearch = Boolean(flagKey);
        }
      }
    }
    document.getElementById("member-audit-import-clear")?.addEventListener("click", function () {
      setFlag("");
      void load(false);
    });
    if (flagInput) {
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
        setFlag(flagInput.value, true);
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
