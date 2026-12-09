import { isFeatureEnabled } from './feature-flags.mjs';

(function () {
  "use strict";

  const byId = id => document.getElementById(id);
  const form = byId("offer-form");
  const status = byId("offer-status");
  const catalog = form.elements.game_id;
  const auth = window.SNHSiteAuth;
  const client = window.snhSupabase;
  const offerFields = [
    ["condition", "Condition"], ["availability", "Availability"],
    ["loan_terms", "Loan duration"], ["transport", "Transportation"]
  ];
  let editingId = null;
  let eligible = false;
  let canReview = false;
  let canCorrect = false;
  let canReadReview = false;
  let reviewOffers = [];
  let rotationPlans = [];
  let currentLineup = [];
  let showLineupActions;
  let offerPlanControls;

  function showStatus(message, tone = "") {
    status.textContent = message;
    status.dataset.tone = tone;
  }

  function node(tag, text) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    return element;
  }

  function button(label, action) {
    const element = node("button", label);
    element.type = "button";
    if (action) element.addEventListener("click", action);
    return element;
  }

  async function result(request) {
    const response = await request;
    if (response.error) throw response.error;
    return response.data;
  }

  function rpc(name, args) {
    return result(client.rpc(name, args));
  }

  async function mutate(control, action, message, after) {
    control.disabled = true;
    try {
      await action();
      if (after) after();
      showStatus(message, "success");
      try {
        await refresh();
      } catch {
        showStatus(message + " The lists could not refresh. Reload the page to see the change.", "error");
      }
    } catch {
      showStatus("The change could not be saved. Check your access or reload the page and try again.", "error");
    } finally {
      control.disabled = false;
    }
  }

  function card(title) {
    const article = node("article");
    article.className = "membership-card";
    article.append(node("h3", title));
    return article;
  }

  function details(offer, fields) {
    const list = node("dl");
    for (const [key, label] of fields) {
      if (offer[key]) list.append(node("dt", label), node("dd", offer[key]));
    }
    return list;
  }

  function fillList(id, offers, render, empty) {
    byId(id).replaceChildren(...(offers.length ? offers.map(render) : [node("p", empty)]));
  }

  function link(label, href) {
    const anchor = node("a", label);
    anchor.href = href;
    return anchor;
  }

  function revealPlacementHistory() {
    const hash = window.location.hash;
    if (hash === "#placement-history" || hash.startsWith("#placement-")) {
      byId("placement-history").open = true;
      document.getElementById(hash.slice(1))?.scrollIntoView();
    }
  }

  function renderAttention() {
    const offers = reviewOffers.filter(offer => !offer.close_reason && !offer.published_title);
    const moves = rotationPlans.filter(plan => !plan.canceled_at && (
      (plan.incoming_cabinet_id && !plan.arrival_placement_id) ||
      (plan.outgoing_cabinet_id && !plan.departure_placement_id)
    ));
    const items = [];
    for (const [count, singular, plural, href] of [
      [offers.length, "offer awaiting review", "offers awaiting review", "#offer-review"],
      [moves.length, "plan awaiting confirmation", "plans awaiting confirmation", "#rotation-plans"],
      [currentLineup.filter(placement => placement.return_follow_up).length,
        "loan flagged for return follow-up", "loans flagged for return follow-up", "#current-lineup"]
    ]) {
      if (!count) continue;
      const item = node("li");
      item.append(link(count + " " + (count === 1 ? singular : plural), href));
      items.push(item);
    }
    byId("rotation-attention-list").replaceChildren(...items);
    byId("rotation-attention-empty").hidden = items.length > 0 || byId("map-observations").childElementCount > 0;
  }

  function resetForm() {
    editingId = null;
    form.reset();
    byId("offer-form-title").textContent = "Offer a game";
    form.querySelector('button[type="submit"]').textContent = "Submit offer";
    byId("cancel-offer-edit").hidden = true;
  }

  function editOffer(offer) {
    editingId = offer.id;
    if (offer.game_id && !Array.from(catalog.options).some(option => option.value === offer.game_id)) {
      catalog.add(new Option(offer.title, offer.game_id));
    }
    catalog.value = offer.game_id || "";
    form.elements.title.value = offer.title;
    for (const [key] of offerFields) form.elements[key].value = offer[key] || "";
    byId("offer-form-title").textContent = "Edit offer";
    form.querySelector('button[type="submit"]').textContent = "Save changes";
    byId("cancel-offer-edit").hidden = false;
    form.elements.title.focus();
  }

  function offerStatus(offer) {
    const closed = { withdrawn: "Withdrawn", declined: "Declined", account_deleted: "Closed" };
    return closed[offer.close_reason] || (offer.published || offer.published_title ? "Published for feedback" : "Awaiting review");
  }

  function ownOffer(offer) {
    const article = card(offer.title);
    article.append(node("p", offerStatus(offer)), details(offer, offerFields));
    if (!offer.close_reason) {
      const actions = node("div");
      actions.className = "offer-actions members-profile-form";
      const edit = button("Edit offer", () => editOffer(offer));
      const withdraw = button("Withdraw", () => {
        if (!window.confirm("Withdraw this offer and remove it from published candidates?")) return;
        mutate(withdraw, () => rpc("snh_withdraw_game_offer", { p_id: offer.id }), "Offer withdrawn.", () => {
          if (editingId === offer.id) resetForm();
        });
      });
      actions.append(edit, withdraw);
      article.append(actions);
    }
    return article;
  }

  function publishedOffer(offer) {
    const article = card(offer.title);
    const actions = node("div");
    actions.className = "members-profile-form";
    const interest = button("I’d play this!", () => mutate(interest, () => rpc("snh_set_game_offer_interest", {
      p_id: offer.id, p_interested: !offer.interested
    }), offer.interested ? "Interest removed." : "Interest saved."));
    interest.setAttribute("aria-pressed", String(offer.interested));
    actions.append(interest);
    article.append(node("p", offer.summary), actions);
    return article;
  }

  function reviewField(labelText, field, value, maxLength) {
    field.value = value;
    field.maxLength = maxLength;
    const label = node("label", labelText);
    label.className = "club-field";
    label.append(field);
    return label;
  }

  function reviewOffer(offer) {
    const article = card(offer.title);
    article.append(node("p", offerStatus(offer)), details(offer, [...offerFields, ["coordinator_note", "Private note"]]));
    if (offer.published_title) {
      article.append(node("h4", "Published to members"), node("p", offer.published_title), node("p", offer.published_summary));
    }

    if (offer.published_title) article.append(node("p", (offer.interest_count || 0) + " members would play this"));
    if (offerPlanControls && canReview && !offer.closed_at) article.append(offerPlanControls(offer));
    if (!canReview || offer.closed_at) return article;
    const editor = node("form");
    editor.className = "members-profile-form";
    const title = node("input");
    const summary = node("textarea");
    const note = node("textarea");
    title.required = true;
    summary.required = true;
    editor.append(
      reviewField("Member-facing title", title, offer.published_title || offer.title, 160),
      reviewField("Member-facing summary", summary, offer.published_summary || "", 1000),
      reviewField("Private coordinator note", note, offer.coordinator_note || "", 4000),
      node("p", "Check the title and summary for identifying or private details before publishing.")
    );

    const preview = node("details");
    const previewTitle = node("h4");
    const previewSummary = node("p");
    function updatePreview() {
      previewTitle.textContent = title.value.trim() || "Candidate title";
      previewSummary.textContent = summary.value.trim() || "Enter a member-facing summary to preview it here.";
    }
    updatePreview();
    title.addEventListener("input", updatePreview);
    summary.addEventListener("input", updatePreview);
    preview.append(node("summary", "Preview member-facing candidate"), previewTitle, previewSummary);
    editor.append(preview);

    const actions = node("div");
    actions.className = "offer-actions";
    const publish = node("button", offer.published_title ? "Update publication" : "Publish for feedback");
    publish.type = "submit";
    const review = (control, action, message) => {
      const controls = [...actions.querySelectorAll("button")];
      controls.forEach(element => { element.disabled = true; });
      mutate(control, () => rpc("snh_review_game_offer", {
        p_id: offer.id, p_action: action, p_title: title.value.trim() || null,
        p_summary: summary.value.trim() || null, p_note: note.value.trim() || null
      }), message).finally(() => controls.forEach(element => { element.disabled = false; }));
    };
    editor.addEventListener("submit", event => {
      event.preventDefault();
      if (!title.value.trim() || !summary.value.trim()) {
        showStatus("Enter a member-facing title and summary before publishing.", "error");
        return;
      }
      review(publish, "publish", "Candidate published for feedback.");
    });
    actions.append(publish);
    if (offer.published_title) {
      const unpublish = button("Unpublish", () => review(unpublish, "unpublish", "Candidate unpublished."));
      actions.append(unpublish);
    }
    const decline = button("Decline", () => {
      if (window.confirm("Decline and close this offer?")) review(decline, "decline", "Offer declined.");
    });
    actions.append(decline);
    editor.append(actions);
    const disclosure = node("details");
    disclosure.append(node("summary", "Review offer"), editor);
    article.append(disclosure);
    return article;
  }

  async function refresh() {
    await Promise.all([
      eligible && rpc("snh_my_game_offers").then(offers => fillList("own-offer-list", offers, ownOffer, "You have no offers yet.")),
      eligible && rpc("snh_published_game_offers").then(offers => fillList("published-offer-list", offers, publishedOffer, "No candidates are published yet.")),
      canReadReview && rpc("snh_rotation_game_offers").then(offers => {
        reviewOffers = offers;
        fillList("review-offer-list", offers, reviewOffer, "There are no offers to review.");
        renderAttention();
      })
    ]);
  }

  catalog.addEventListener("change", () => {
    if (catalog.value) form.elements.title.value = catalog.selectedOptions[0].textContent;
  });
  byId("cancel-offer-edit").addEventListener("click", resetForm);
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!form.elements.title.value.trim()) {
      showStatus("Enter a game title.", "error");
      form.elements.title.focus();
      return;
    }
    const args = { p_id: editingId, p_game_id: catalog.value || null };
    for (const name of ["title", ...offerFields.map(([key]) => key)]) {
      args["p_" + name] = form.elements[name].value.trim() || null;
    }
    mutate(event.submitter || form.querySelector('button[type="submit"]'),
      () => rpc("snh_save_game_offer", args),
      editingId ? "Offer updated and returned to review." : "Offer submitted for review.", resetForm);
  });

  async function refreshPlacements() {
    let placements;
    try {
      placements = await rpc("snh_cabinet_placement_history");
    } catch (error) {
      if (error.code === "PGRST202") return null;
      throw error;
    }
    byId("placement-history").hidden = false;
    byId("placement-history-link").hidden = false;
    fillList("placement-list", placements, placement => {
      const article = card(placement.title + " · " + placement.label);
      article.id = "placement-" + placement.id;
      article.append(node("p", placement.departure_confirmed_at ? "Departed" : "Currently placed"),
        details(placement, [["location", "Location"], ["arrived_on", "Arrival date"], ["departed_on", "Departure date"]]));
      if (!canCorrect) return article;
      const disclosure = node("details");
      const editor = node("form");
      editor.className = "members-profile-form";
      const location = node("input");
      const arrival = node("input");
      const departure = node("input");
      const reason = node("input");
      location.required = true;
      reason.required = true;
      arrival.type = "date";
      departure.type = "date";
      departure.disabled = !placement.departure_confirmed_at;
      editor.append(reviewField("Location", location, placement.location, 160),
        reviewField("Arrival date", arrival, placement.arrived_on || "", 10),
        reviewField("Departure date", departure, placement.departed_on || "", 10),
        reviewField("Correction reason", reason, "", 250));
      const submit = node("button", "Save correction");
      editor.append(submit);
      editor.addEventListener("submit", async event => {
        event.preventDefault();
        const status = byId("placement-status");
        submit.disabled = true;
        try {
          await rpc("snh_correct_cabinet_placement", {
            p_id: placement.id, p_location: location.value.trim(),
            p_arrived_on: arrival.value || null, p_departed_on: departure.value || null,
            p_reason: reason.value.trim()
          });
          status.textContent = "Placement corrected.";
          status.dataset.tone = "success";
          await refreshPlacements();
        } catch {
          status.textContent = "Could not save or refresh the correction. Verify the dates and reload before retrying.";
          status.dataset.tone = "error";
        } finally {
          submit.disabled = false;
        }
      });
      disclosure.append(node("summary", "Correct placement"), editor);
      article.append(disclosure);
      return article;
    }, "No cabinet placements have been confirmed.");
    if (canReadReview) {
      let lineup;
      try {
        lineup = await rpc("snh_rotation_current_lineup");
      } catch (error) {
        if (error.code !== "PGRST202") throw error;
        lineup = placements.filter(placement => !placement.departure_confirmed_at);
      }
      byId("current-lineup").hidden = false;
      byId("current-lineup-link").hidden = false;
      const cabinetIds = new Map(placements.map(row => [row.id, row.cabinet_id]));
      currentLineup = lineup.map(row => ({ ...row, cabinet_id: cabinetIds.get(row.id) }));
      renderAttention();
      fillList("current-lineup-list", currentLineup, placement => {
        const article = card(placement.title + " · " + placement.label);
        article.append(details(placement, [
          ["location", "Location"], ["arrived_on", "Arrival date"],
          ["owner_name", "Owner"], ["lender_name", "Lender"], ["loan_terms", "Loan terms"]
        ]));
        if (placement.arrived_on) {
          const start = new Date(placement.arrived_on + "T00:00:00Z");
          const today = new Date();
          const months = (today.getUTCFullYear() - start.getUTCFullYear()) * 12 +
            today.getUTCMonth() - start.getUTCMonth() - Number(today.getUTCDate() < start.getUTCDate());
          article.append(node("p", months < 1 ? "On the floor less than a month" :
            "On the floor " + months + (months === 1 ? " month" : " months")));
        }
        if (placement.return_follow_up) article.append(node("p", "Return follow-up needed."));
        if (placement.loan_history?.length) {
          const history = node("details");
          history.append(node("summary", "Loan history"));
          const loans = node("ul");
          for (const loan of placement.loan_history) {
            const entry = node("li", loan.closed ? "Closed loan" : "Open loan");
            entry.append(details(loan, [
              ["lender_name", "Lender"], ["started_on", "Start date"], ["returned_on", "Return date"]
            ]));
            loans.append(entry);
          }
          history.append(loans);
          article.append(history);
        }
        const actions = node("div");
        actions.className = "offer-actions";
        if (placement.game_id) actions.append(link("Game record", "games.html?game=" + encodeURIComponent(placement.game_id)));
        if (canReview && showLineupActions) showLineupActions(actions, placement);
        actions.append(link("Placement record", "#placement-" + placement.id));
        article.append(actions);
        return article;
      }, "No cabinets are currently placed.");
    }
    revealPlacementHistory();
    return placements;
  }

  function startRotationPlanner(games) {
    const cabinetForm = byId("cabinet-form");
    const cabinetEditor = byId("cabinet-editor");
    const cabinetStatus = byId("cabinet-status");
    const recordEditor = byId("record-existing-editor");
    const recordForm = byId("record-existing-form");
    const recordRegistration = byId("record-existing-registration");
    const recordStints = byId("record-existing-stints");
    const planForm = byId("rotation-plan-form");
    const planEditor = byId("plan-editor");
    const planArrivalStints = byId("plan-arrival-stints");
    const planStatus = byId("rotation-status");
    const controls = byId("rotation-controls");
    const cancelEdit = byId("cancel-plan-edit");
    const cabinetGame = cabinetForm.elements.game_id;
    const cabinetLabel = cabinetForm.elements.label;
    const cabinetHint = byId("cabinet-label-hint");
    const defaultCabinetHint = cabinetHint.textContent;
    let usedCabinetLabels = new Set();
    let suggestedLabel = "";
    let planId = null;

    function suggestCabinetLabel() {
      const title = cabinetGame.value ? cabinetGame.selectedOptions[0].textContent.trim() : "";
      const alreadyUsed = title && usedCabinetLabels.has(title.toLowerCase());
      const next = !alreadyUsed && title.length <= cabinetLabel.maxLength ? title : "";
      if (!cabinetLabel.value.trim() || cabinetLabel.value === suggestedLabel) {
        cabinetLabel.value = next;
      }
      suggestedLabel = next;
      cabinetHint.textContent = alreadyUsed
        ? "That title is already used as a cabinet label. Enter a distinct label for a different machine."
        : defaultCabinetHint;
    }

    function feedback(message, tone = "", status = planStatus) {
      status.textContent = message;
      status.dataset.tone = tone;
    }

    function clearPlan() {
      planId = null;
      planForm.reset();
      for (const name of ["incoming", "arrival", "outgoing", "departure"]) planForm.elements[name].disabled = false;
      updatePlanArrivalStints();
      byId("rotation-form-title").textContent = "New plan";
      cancelEdit.hidden = true;
      if (planEditor.open) {
        planEditor.open = false;
        byId("rotation-form-title").focus();
      }
    }

    function editPlan(plan) {
      planId = plan.id;
      planForm.elements.incoming.value = plan.incoming_cabinet_id || "";
      planForm.elements.outgoing.value = plan.outgoing_cabinet_id || "";
      planForm.elements.arrival.value = plan.arrival_on || "";
      planForm.elements.departure.value = plan.departure_on || "";
      planForm.elements.note.value = plan.note || "";
      planForm.elements.incoming.disabled = planForm.elements.arrival.disabled = Boolean(plan.arrival_placement_id);
      planForm.elements.outgoing.disabled = planForm.elements.departure.disabled = Boolean(plan.departure_placement_id);
      updatePlanArrivalStints();
      byId("rotation-form-title").textContent = "Edit plan";
      cancelEdit.hidden = false;
      planEditor.open = true;
      (planForm.elements.incoming.disabled ? planForm.elements.outgoing : planForm.elements.incoming).focus();
    }

    async function refreshPlans() {
      const [{ cabinets, plans }, placements] = await Promise.all([
        rpc("snh_rotation_workspace"), refreshPlacements()
      ]);
      if (!placements && canReview) {
        byId("current-lineup").hidden = false;
        byId("current-lineup-link").hidden = false;
        byId("current-lineup-list").textContent = "Confirmed placements are unavailable until the placement migration is applied.";
      }
      await refreshMapObservations(placements || []);
      rotationPlans = plans;
      renderAttention();
      usedCabinetLabels = new Set(cabinets.map(cabinet => cabinet.label.trim().toLowerCase()));
      suggestCabinetLabel();
      const open = new Map((placements || []).filter(placement => !placement.departure_confirmed_at)
        .map(placement => [placement.cabinet_id, placement]));
      const labels = new Map(cabinets.map(cabinet => [cabinet.id, cabinet.title + " · " + cabinet.label]));
      offerPlanControls = offer => {
        const panel = node("details");
        const editor = node("form");
        editor.className = "members-profile-form";
        const incoming = node("select");
        incoming.add(new Option("New cabinet", ""));
        for (const cabinet of cabinets.filter(c => !open.has(c.id) && (!offer.game_id || c.game_id === offer.game_id))) {
          incoming.add(new Option(labels.get(cabinet.id), cabinet.id));
        }
        const label = node("input");
        const labelField = reviewField("New cabinet label", label, offer.title, 120);
        incoming.onchange = () => { labelField.hidden = Boolean(incoming.value); };
        const outgoing = node("select");
        outgoing.add(new Option("Arrival only", ""));
        for (const id of open.keys()) outgoing.add(new Option(labels.get(id), id));
        const submit = node("button", "Save move");
        const field = (text, select) => { const el = node("label", text); el.append(select); return el; };
        editor.append(field("Incoming cabinet", incoming), labelField, field("Outgoing cabinet", outgoing), submit);
        editor.onsubmit = event => {
          event.preventDefault();
          save(submit, () => rpc("snh_plan_offer", { p_offer: offer.id, p_outgoing: outgoing.value || null,
            p_cabinet: incoming.value || null, p_label: label.value }), "Move planned.", () => {
              window.location.hash = "rotation-plans";
            });
        };
        panel.append(node("summary", "Plan this arrival"), editor);
        return panel;
      };
      fillList("review-offer-list", reviewOffers, reviewOffer, "There are no offers to review.");
      const recordCabinet = recordForm.elements.cabinet;
      const selectedCabinet = recordCabinet.value;
      recordCabinet.replaceChildren(...Array.from(recordCabinet.options).slice(0, 2),
        ...cabinets.filter(cabinet => !open.has(cabinet.id)).map(cabinet => new Option(
          cabinet.title === cabinet.label ? cabinet.title : labels.get(cabinet.id), cabinet.id
        )));
      recordCabinet.value = Array.from(recordCabinet.options).some(option => option.value === selectedCabinet)
        ? selectedCabinet : "";
      if (recordCabinet.value !== selectedCabinet) updateRecordFields();
      byId("registered-cabinets").hidden = false;
      byId("registered-cabinets-title").textContent = "Registered cabinets (" + cabinets.length + ")";
      byId("registered-cabinets-empty").hidden = cabinets.length > 0;
      byId("registered-cabinet-list").replaceChildren(...cabinets.map(cabinet => {
        const label = cabinet.title === cabinet.label ? cabinet.title : labels.get(cabinet.id);
        const placementStatus = !placements ? ""
          : open.has(cabinet.id) ? " · In current lineup" : " · No confirmed placement";
        const item = node("li", label + placementStatus);
        if (canReview && cabinet.game_id === null) {
          const select = node("select");
          select.setAttribute("aria-label", "Catalog title for " + label);
          select.add(new Option("Choose catalog title", ""));
          for (const game of games) select.add(new Option(game.title, game.id));
          const apply = button("Link catalog title", () => {
            if (select.value) save(apply, () => rpc("snh_link_rotation_catalog", {
              p_cabinet: cabinet.id, p_game: select.value
            }), "Cabinet linked to catalog.");
          });
          item.append(select, apply);
        }
        return item;
      }));
      for (const field of [planForm.elements.incoming, planForm.elements.outgoing]) {
        const previous = field.value;
        field.replaceChildren(field.options[0], ...Array.from(labels, ([id, label]) => new Option(label, id)));
        field.value = labels.has(previous) ? previous : "";
      }
      fillList("rotation-plan-list", plans, plan => {
        const pendingArrival = plan.incoming_cabinet_id && !plan.arrival_placement_id;
        const pendingDeparture = plan.outgoing_cabinet_id && !plan.departure_placement_id;
        const pending = pendingArrival || pendingDeparture;
        const article = card(plan.canceled_at ? "Canceled plan" : pending ? "Tentative move" : "Confirmed move");
        const parts = [
          [plan.incoming_cabinet_id, plan.arrival_on, "arrival", plan.arrival_placement_id],
          [plan.outgoing_cabinet_id, plan.departure_on, "departure", plan.departure_placement_id]
        ];
        for (const [id, date, direction, confirmed] of parts) {
          if (!id) continue;
          const title = direction === "arrival" ? "Arrival" : "Departure";
          article.append(node("p", title + " · " + labels.get(id)
            + (confirmed ? " · Confirmed" : date ? " · " + date : " · Date open")));
          if (canReview && placements && !plan.canceled_at && !confirmed) {
            article.append(confirmationForm(plan, direction, id, labels.get(id), open.get(id)));
          }
        }
        if (plan.note) article.append(details(plan, [["note", "Private note"]]));
        if (canReview && pending && !plan.canceled_at) {
          const actions = node("div");
          actions.className = "offer-actions members-profile-form";
          const cancel = button("Cancel plan", () => {
            if (!window.confirm("Cancel this tentative rotation plan?")) return;
            save(cancel, () => rpc("snh_cancel_rotation_plan", { p_id: plan.id }), "Plan canceled.", () => {
              if (plan && planId === plan.id) clearPlan();
            });
          });
          actions.append(button("Edit plan", () => editPlan(plan)), cancel);
          article.append(actions);
        }
        return article;
      }, "There are no rotation plans yet.");
    }

    async function refreshMapObservations(placements) {
      const queue = byId("map-observations");
      let observations;
      try {
        observations = await rpc("snh_rotation_map_queue");
      } catch (error) {
        if (error.code === "PGRST202") return;
        throw error;
      }
      queue.replaceChildren();
      for (const observation of observations) {
        const article = card(observation.title + " � Reported " + observation.direction);
        article.append(node("p", observation.address + " � " + (observation.reported_on || "Date unknown")));
        queue.append(article);
        if (!canReview) continue;
        const editor = node("form");
        editor.className = "members-profile-form";
        const select = node("select");
        select.required = true;
        select.add(new Option("Choose a cabinet or placement", ""));
        const options = [];
        function addChoice(text, choice) {
          select.add(new Option(text, String(options.push(choice))));
        }
        for (const cabinet of observation.cabinets) {
          const stays = placements.filter(row => row.cabinet_id === cabinet.id &&
            row.location.trim().toLowerCase() === observation.address.trim().toLowerCase());
          for (const stay of stays) {
            addChoice(cabinet.label + " � " + (stay.arrived_on || "Unknown arrival") +
              (stay.departure_confirmed_at ? " � Departed" : " � On floor"),
              { cabinet: cabinet.id, placement: stay.id });
          }
          if (observation.direction === "arrival" && !placements.some(row =>
            row.cabinet_id === cabinet.id && !row.departure_confirmed_at)) {
            addChoice("Record arrival � " + cabinet.label, { cabinet: cabinet.id });
          }
        }
        if (observation.direction === "arrival") addChoice("Register a new cabinet", { register: true });
        const label = node("input");
        const labelField = reviewField("Cabinet label", label, observation.title, 120);
        labelField.hidden = true;
        select.onchange = () => {
          label.required = Boolean(options[Number(select.value) - 1]?.register);
          labelField.hidden = !label.required;
        };
        const date = node("input");
        date.type = "date";
        const submit = node("button", "Confirm " + observation.direction);
        function resolve(control, ignore) {
          const choice = options[Number(select.value) - 1] || {};
          save(control, () => rpc("snh_resolve_rotation_observation", {
            p_stint: observation.stint_id, p_direction: observation.direction,
            p_cabinet: choice.cabinet || null, p_placement: choice.placement || null,
            p_label: choice.register ? label.value : null, p_date: date.value || null, p_ignore: ignore
          }), "Map report reviewed.", null, byId("map-status"));
        }
        const ignore = button("No cabinet move", () => resolve(ignore, true));
        const cabinetField = node("label", "Cabinet or placement");
        cabinetField.append(select);
        editor.append(cabinetField, labelField, reviewField("Actual date (optional)", date, observation.reported_on || "", 10), submit, ignore);
        editor.onsubmit = event => { event.preventDefault(); resolve(submit, false); };
        article.append(editor);
      }
    }

    showLineupActions = (actions, placement) => {
      actions.append(button("Plan a move", () => {
        clearPlan();
        planForm.elements.outgoing.value = placement.cabinet_id;
        planEditor.open = true;
        planForm.elements.incoming.focus();
      }));
      actions.append(confirmationForm(null, "departure", placement.cabinet_id, placement.label, placement));
    };

    function confirmationForm(plan, direction, cabinet, cabinetLabel, placement) {
      if (direction === "departure" && !placement) {
        return node("p", "Confirm an arrival for this cabinet before recording its departure.");
      }
      const disclosure = node("details");
      const editor = node("form");
      editor.className = "members-profile-form";
      editor.append(node("p", direction === "arrival"
        ? "Record a confirmed placement for " + cabinetLabel + " at the location below."
        : "Close the placement for " + cabinetLabel + " at " + placement.location + "."));
      editor.append(node("p", "Loan terms and public lineup updates are handled separately."));
      const date = node("input");
      date.type = "date";
      const location = node("input");
      if (direction === "arrival") {
        location.required = true;
      }
      editor.append(reviewField("Observed date (optional)", date, "", 10));
      if (direction === "arrival") editor.append(reviewField("Placement location", location, "", 160));
      const submit = node("button", direction === "arrival" ? "Record arrival" : "Record departure");
      editor.append(submit);
      editor.addEventListener("submit", event => {
        event.preventDefault();
        save(submit, () => plan ? rpc("snh_confirm_rotation_move", {
          p_plan: plan.id, p_direction: direction, p_observed_on: date.value || null,
          p_location: location.value.trim() || null, p_expected_cabinet: cabinet,
          p_expected_placement: direction === "departure" ? placement.id : null
        }) : rpc("snh_record_cabinet_departure", {
          p_placement: placement.id, p_observed_on: date.value || null
        }), direction === "arrival" ? "Arrival confirmed." : "Departure confirmed.", () => {
          if (plan && planId === plan.id) clearPlan();
        });
      });
      disclosure.append(node("summary", direction === "arrival" ? "Confirm arrival" : "Confirm departure"), editor);
      return disclosure;
    }

    function updatePlanArrivalStints() {
      const { incoming, arrival } = planForm.elements;
      const available = Boolean(incoming.value) && !arrival.disabled;
      planArrivalStints.hidden = !available;
      planArrivalStints.replaceChildren(...(available ? [arrivalStintShortcut(
        () => rpc("snh_rotation_arrival_stints", { p_cabinet: incoming.value }), arrival
      )] : []));
    }

    function updateRecordFields() {
      const { cabinet, game, arrival, location } = recordForm.elements;
      const isNew = cabinet.value === "new";
      recordRegistration.hidden = recordRegistration.disabled = !isNew;
      recordStints.hidden = isNew ? !game.value : !cabinet.value;
      const loadStints = isNew ? async () => {
        const row = await result(client.from("games_catalog_v1")
          .select("stints:game->locationStints").eq("game->>id", game.value).maybeSingle());
        return (row?.stints || []).filter(stint => !stint.leftClubDate && stint.address).map((stint, index) => ({
          id: String(index), address: stint.address,
          joined_club_date: stint.dateUnknown ? null : stint.joinedClubDate
        }));
      } : () => rpc("snh_rotation_arrival_stints", { p_cabinet: cabinet.value });
      recordStints.replaceChildren(...(recordStints.hidden ? [] : [arrivalStintShortcut(loadStints, arrival, location)]));
    }

    function arrivalStintShortcut(loadStints, date, location) {
      const panel = node("div");
      const status = node("p");
      status.setAttribute("role", "status");
      const load = button("Find open catalog stints", async () => {
        load.disabled = true;
        status.textContent = "Looking up catalog stints…";
        try {
          const rows = await loadStints();
          if (!panel.isConnected) return;
          const stints = location ? rows : rows.filter(stint => stint.joined_club_date);
          if (!stints.length) {
            status.textContent = location ? "There are no open catalog stints for this game."
              : "There are no open catalog stints with a start date for this game.";
            return;
          }
          const picker = node("select");
          picker.add(new Option("Choose a stint", ""));
          for (const stint of stints) {
            picker.add(new Option(stint.address + " · " + (stint.joined_club_date || "Date unknown"), stint.id));
          }
          picker.addEventListener("change", () => {
            const stint = stints.find(item => item.id === picker.value);
            if (!stint) return;
            date.value = stint.joined_club_date || "";
            if (location) location.value = stint.address.trim();
            status.textContent = location ? "Review the location and date before recording this cabinet."
              : "Stint start date copied to Tentative arrival.";
          });
          const label = node("label", location ? "Use location and date from a catalog stint" : "Use start date from a catalog stint");
          label.className = "club-field";
          label.append(picker);
          load.replaceWith(label);
          status.textContent = "";
          picker.focus();
        } catch {
          status.textContent = "Catalog stints are unavailable. You can fill in the form directly.";
        } finally {
          load.disabled = false;
        }
      });
      panel.append(load, status);
      return panel;
    }

    async function save(control, action, message, after, status = planStatus) {
      control.disabled = true;
      try {
        await action();
        after?.();
        feedback(message, "success", status);
        try {
          await refreshPlans();
        } catch {
          feedback(message + " Reload the page to refresh Game Rotation.", "error", status);
        }
      } catch (error) {
        feedback(error.code === "23505"
          ? "That cabinet already has an active plan or placement that conflicts with this change."
          : "The change could not be saved. Check your access and try again.", "error", status);
      } finally {
        control.disabled = false;
      }
    }

    for (const game of games) cabinetGame.add(new Option(game.title, game.id));
    for (const game of games) recordForm.elements.game.add(new Option(game.title, game.id));
    recordForm.elements.cabinet.addEventListener("change", updateRecordFields);
    recordForm.elements.game.addEventListener("change", updateRecordFields);
    recordForm.addEventListener("submit", event => {
      event.preventDefault();
      const { cabinet, game, label, location, arrival } = recordForm.elements;
      const isNew = cabinet.value === "new";
      save(event.submitter || recordForm.querySelector('button[type="submit"]'), () => rpc("snh_record_existing_cabinet", {
        p_cabinet: isNew ? null : cabinet.value, p_game: isNew ? game.value : null,
        p_label: isNew ? label.value.trim() : null, p_location: location.value.trim(),
        p_arrived_on: arrival.value || null
      }), "Cabinet recorded in the current lineup.", () => {
        recordForm.reset();
        updateRecordFields();
        recordEditor.open = false;
        recordEditor.querySelector("summary").focus();
      }, cabinetStatus);
    });
    cabinetGame.addEventListener("change", suggestCabinetLabel);
    cabinetForm.addEventListener("submit", event => {
      event.preventDefault();
      const label = cabinetForm.elements.label.value.trim();
      if (!label) {
        feedback("Enter a cabinet label.", "error", cabinetStatus);
        return;
      }
      save(event.submitter || cabinetForm.querySelector('button[type="submit"]'),
        () => rpc("snh_register_game_cabinet", { p_game_id: cabinetForm.elements.game_id.value, p_label: label }),
        "Cabinet registered. You can select it when creating a rotation plan.", () => {
          cabinetForm.reset();
          suggestCabinetLabel();
          cabinetEditor.open = false;
          byId("registered-cabinets").open = true;
          byId("registered-cabinets-title").focus();
        }, cabinetStatus);
    });
    cancelEdit.addEventListener("click", clearPlan);
    planForm.elements.incoming.addEventListener("change", updatePlanArrivalStints);
    planForm.addEventListener("submit", event => {
      event.preventDefault();
      const { incoming, outgoing, arrival, departure, note } = planForm.elements;
      if ((!incoming.value && !outgoing.value) || (incoming.value && incoming.value === outgoing.value)
        || (arrival.value && !incoming.value) || (departure.value && !outgoing.value)) {
        feedback("Choose at least one cabinet, use different cabinets for a swap, and enter dates only for selected moves.", "error");
        return;
      }
      save(event.submitter || planForm.querySelector('button[type="submit"]'), () => rpc("snh_save_rotation_plan", {
        p_id: planId, p_incoming: incoming.value || null, p_outgoing: outgoing.value || null,
        p_arrival: arrival.value || null, p_departure: departure.value || null, p_note: note.value.trim() || null
      }), "Rotation plan saved.", clearPlan);
    });

    byId("rotation-plans").hidden = false;
    byId("rotation-plans-link").hidden = false;
    refreshPlans().then(() => {
      controls.hidden = !canReview;
      cabinetEditor.hidden = !canReview;
      recordEditor.hidden = !canReview;
      if (canReview && !games.length) {
        feedback("The catalog is unavailable. Existing cabinets can still be used in plans.", "", cabinetStatus);
      }
    }).catch(error => feedback(error.code === "PGRST202"
      ? "Rotation planning is unavailable until the planning migration is applied."
      : "Rotation plans could not load. Reload the page to try again.", "error"));
  }

  async function init() {
    if (!client || !auth) throw new Error("Account service unavailable");
    if (!await isFeatureEnabled(client, "bring_a_game")) {
      showStatus("Bring a Game is not available yet.");
      return;
    }
    const session = await auth.requireAuth({ redirectToSignin: true, next: "bring-a-game.html" + location.search + location.hash });
    if (!session) return;
    auth.onAuthStateChange((_event, next) => {
      if (next?.user?.id !== session.user.id) window.location.reload();
    });

    const [allowed, roles, membership] = await Promise.all([
      rpc("snh_game_offer_eligible"),
      auth.loadMemberRoles(session.user.id),
      result(client.from("members").select("club_designation").eq("user_id", session.user.id).maybeSingle())
    ]);
    eligible = allowed === true;
    canReview = auth.memberHasAnyRole(roles, "game_coordinator");
    canCorrect = auth.memberHasAnyRole(roles, "games_admin");
    canReadReview = canReview || membership?.club_designation === "board";
    byId("offer-review-mode").textContent = canReview
      ? "Review private submissions and choose what to publish for member feedback."
      : "You can review private offers and notes with read-only Board access.";

    const rotation = (canReadReview || canCorrect) && (
      new URLSearchParams(location.search).get("view") === "rotation" ||
      /^#(rotation|placement|current-lineup|offer-review)/.test(location.hash) || !eligible
    );
    await refresh();
    document.body.classList.toggle("rotation-view", rotation);
    if (rotation) {
      const title = canReadReview && !canReview ? "Rotation overview" : "Game Rotation";
      document.querySelector("h1").textContent = title;
      document.title = "SNHPC - " + title;
      document.querySelector(".club-lead").textContent = canReview
        ? "Review offers, choose the next rotation and record moves."
        : "Review the lineup, upcoming moves and club records.";
      document.body.classList.toggle("board-overview", canReadReview && !canReview);
    }
    byId("open-member").hidden = !rotation || !eligible;
    byId("open-rotation").hidden = rotation || !(canReadReview || canCorrect);
    byId("member-offers").hidden = !eligible || rotation;
    byId("offer-nav").hidden = !eligible && !canReadReview && !canCorrect;
    byId("offer-review-link").hidden = !canReadReview;
    byId("offer-review").hidden = !canReadReview;
    byId("rotation-workspace").hidden = !rotation;
    byId("rotation-attention").hidden = !canReadReview;
    byId("rotation-attention-link").hidden = !canReadReview;
    showStatus(eligible ? "" : "An active, email-confirmed website account is required to submit or browse offers.");

    let games = [];
    if (eligible || canReview) {
      try {
        const rows = await result(client.from("games_catalog_v1").select("id:game->>id,title:game->>title").order("slug"));
        games = rows.filter(game => game.id && game.title).sort((a, b) => a.title.localeCompare(b.title));
        for (const game of games) {
          const existing = Array.from(catalog.options).find(option => option.value === game.id);
          if (existing) existing.textContent = game.title;
          else catalog.add(new Option(game.title, game.id));
        }
      } catch {
        catalog.options[0].textContent = "Catalog unavailable · enter a title manually";
      }
    }
    if (rotation && canReadReview) startRotationPlanner(games);
    else if (rotation && canCorrect) await refreshPlacements();
  }

  window.addEventListener("hashchange", revealPlacementHistory);
  init().catch(() => showStatus("Game offers could not load. Reload the page to try again.", "error"));
})();
