(function () {
  "use strict";

  const headers = ["date", "time", "name", "type", "from email address"];
  const paymentType = "subscription payment";
  const unlinked = "unlinked";

  function parse(text) {
    if (text.length > 500000) throw new Error("Paste at most 500 KB at a time.");
    const lines = text.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
    const columns = lines.shift().split("\t").map(value => value.trim().toLowerCase());
    const indexes = headers.map(header => columns.indexOf(header));
    if (indexes.includes(-1)) throw new Error("Copy the five column headers and payment rows from the spreadsheet.");
    if (lines.length > 10000) throw new Error("Paste at most 10,000 rows at a time.");

    const groups = new Map();
    let skipped = 0;
    lines.forEach((line, index) => {
      if (!line.trim()) return;
      const values = line.split("\t");
      if (values.length !== columns.length) throw new Error("Check the columns on row " + (index + 2) + ".");
      const [date, time, name, type, rawEmail] = indexes.map(i => values[i].trim());
      if (type.toLowerCase() !== paymentType) {
        skipped++;
        return;
      }
      const email = rawEmail.toLowerCase();
      if (!/^[^@\s]+@[^@\s]+$/.test(email) || email.length > 254) {
        throw new Error("Check the payer email on row " + (index + 2) + ".");
      }
      const dateParts = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(date);
      const timeParts = /^(\d{1,2}):(\d{2}):(\d{2})(?:\s*(AM|PM))?$/i.exec(time);
      if (!dateParts || !timeParts) throw new Error("Check the date and time on row " + (index + 2) + ".");
      const [, month, day, year] = dateParts;
      const isoDate = [year, month.padStart(2, "0"), day.padStart(2, "0")].join("-");
      const parsedDate = new Date(isoDate + "T00:00:00Z");
      let hour = Number(timeParts[1]);
      const [, , minute, second, meridiem] = timeParts;
      if (!Number.isFinite(+parsedDate) || parsedDate.toISOString().slice(0, 10) !== isoDate
          || +minute > 59 || +second > 59 || (meridiem ? hour < 1 || hour > 12 : hour > 23)) {
        throw new Error("Check the date and time on row " + (index + 2) + ".");
      }
      if (meridiem) hour = hour % 12 + (meridiem.toUpperCase() === "PM" ? 12 : 0);
      const received = isoDate + "T" + [String(hour).padStart(2, "0"), minute, second].join(":");
      if (!groups.has(email)) groups.set(email, { email, name, dates: new Set(), duplicates: 0 });
      const group = groups.get(email);
      if (group.dates.has(received)) group.duplicates++;
      group.dates.add(received);
    });
    return { groups, skipped };
  }

  function formatPayerName(name) {
    if (name !== name.toLowerCase()) return name;
    return name.replace(/(^|[\s\p{Pd}'’])(\p{Ll})/gu, (_, prefix, letter) => prefix + letter.toUpperCase());
  }

  function element(parent, tag, value) {
    const node = document.createElement(tag);
    if (value !== undefined) node.textContent = value;
    parent.append(node);
    return node;
  }

  function field(parent, title, tag, type) {
    const label = element(parent, "label", title + " ");
    if (type !== "checkbox") label.className = "member-dues-field";
    const input = element(label, tag);
    if (type) input.type = type;
    return input;
  }

  function action(parent, title, handler, feedback, buttonClass = "members-sidebar-link") {
    const button = element(parent, "button", title);
    button.type = "button";
    button.className = buttonClass;
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await handler();
      } catch (error) {
        feedback.textContent = error.message || "The change could not be saved.";
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }

  async function request(actionName, args = {}) {
    const { data, error } = await window.snhSupabase.rpc("snh_reconcile_dues", {
      p_action: actionName, ...args
    });
    if (error?.code === "PGRST202") {
      throw new Error("Dues reconciliation is unavailable until its database migration is applied to this environment.");
    }
    if (error) throw new Error(error.message);
    return data;
  }

  function shiftMonths(date, months, days = 0) {
    const shifted = new Date(date.slice(0, 10) + "T00:00:00Z");
    const day = shifted.getUTCDate();
    shifted.setUTCDate(1);
    shifted.setUTCMonth(shifted.getUTCMonth() + months);
    const monthEnd = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 0)).getUTCDate();
    shifted.setUTCDate(Math.min(day, monthEnd) + days);
    return shifted.toISOString().slice(0, 10);
  }

  function overdue(payer) {
    return payer.member_id && payer.review_enabled && payer.last_received && payer.coverage_through
      && payer.coverage_through >= shiftMonths(payer.last_received, 1, 7);
  }

  function paymentActivity(history, dates) {
    if (!dates.length) return "";
    if (!history.length) return "New payer";
    let previous = history.at(-1);
    let activity = "Previously seen payer";
    for (const date of dates) {
      if (date <= previous) continue;
      if (date.slice(0, 10) >= shiftMonths(previous, 3)) {
        return "Returning payer · Previous payment " + previous.slice(0, 10);
      }
      previous = date;
      activity = "Regular payer";
    }
    return activity;
  }

  function membershipPaymentStatus(receipts, monitored, pending, asOf) {
    const last = receipts.at(-1);
    if (!last) return pending ? "pending" : "unknown";
    const due = shiftMonths(last, 1);
    if (asOf < due) return "current";
    if (pending) return "pending";
    const previous = receipts.at(-2);
    const monthly = monitored
      || (previous && last >= shiftMonths(previous, 1, -7) && last <= shiftMonths(previous, 1, 7));
    if (!monthly) return "unknown";
    return asOf < shiftMonths(last, 1, 7) ? "grace" : "late";
  }

  function membershipAccessSuggestion(active, payment, confirmedReport, newerRecorded) {
    if (!active && payment === "current") return "Consider Full Access";
    if (active && payment === "late" && confirmedReport && !newerRecorded) {
      return "Verify PayPal before considering Basic";
    }
    return "";
  }

  function canRecordRoutine({ group, payer, review }, checkedPayPalEmails) {
    return review.activity === "Regular payer" && !group.duplicates
      && Boolean(payer?.member_id || (checkedPayPalEmails && payer?.roster_name && !review.matches.length));
  }

  function clubDate() {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York" }).format(new Date());
  }

  function renderPayer(parent, group, state, payer, review, reload) {
    const { saved, dates, matches, status, activity } = review;
    const section = element(parent, "details");
    const linkedMember = payer?.member_id ? state.members.find(member => member.id === payer.member_id) : null;
    const linkLabel = linkedMember?.name
      ? "Linked to " + linkedMember.name
      : payer?.member_id ? "Linked member" : "";
    const dateRange = dates.length
      ? [...new Set([dates[0].slice(0, 10), dates.at(-1).slice(0, 10)])].join(" to ")
      : "";
    const renewalStatus = overdue(payer || {}) ? "Payment overdue for review" : "";
    const suggestion = payer?.member_id ? "" : matches.length === 1
      ? "Possible link to " + matches[0].name : matches.length > 1 ? "Multiple possible member links" : "";
    if (suggestion || activity.startsWith("New") || activity.startsWith("Returning")) section.classList.add("dues-payer-highlight");
    element(section, "summary", [activity, group.name, group.email, linkLabel, suggestion, status, dateRange, renewalStatus]
      .filter(Boolean).join(" · "));
    const history = [...saved].sort();
    if (history.length) element(section, "p", "Recorded payments: " + history.map(date => date.slice(0, 10)).join(", "));
    if (group.duplicates) element(section, "p", group.duplicates + " repeated timestamp rows grouped as duplicates. Check these against PayPal.");
    if (matches.length === 1 && !payer?.member_id) {
      const source = matches[0].verifiedEmail === group.email ? "verified website email" : "member-provided PayPal email";
      element(section, "p", "Suggested by " + source + ": " + matches[0].name);
    }
    if (matches.length > 1 && !payer?.member_id) {
      element(section, "p", "Multiple members match this email. Verify the correct member before linking.");
    }

    const feedback = element(section, "p");
    feedback.setAttribute("role", "status");

    async function applyPayments(datesToApply, memberId, rosterName = null) {
      await request("apply", {
        p_email: group.email, p_dates: datesToApply, p_member: memberId, p_name: rosterName
      });
      await reload(datesToApply.length === 1 ? "Payment recorded." : "Payments recorded.", undefined, { row: section });
    }

    function memberPicker(container, label, allowUnlinked) {
      const select = field(container, label, "select");
      element(select, "option", "Choose a member").value = "";
      if (allowUnlinked) {
        element(select, "option", "Save payments without linking a member").value = unlinked;
      }
      for (const entry of state.members) {
        const otherPayers = otherPayerEmails(entry.id);
        const existing = otherPayers.length ? " · Already linked to " + otherPayers.join(", ") : "";
        const emailLabel = entry.verifiedEmail && entry.verifiedEmail.toLowerCase() !== entry.name.toLowerCase()
          ? " (" + entry.verifiedEmail + ")" : "";
        element(select, "option", entry.name + emailLabel + existing).value = entry.id;
      }
      select.value = payer?.member_id || (matches.length === 1 && matches[0].verifiedEmail === group.email ? matches[0].id : "");
      return select;
    }

    function otherPayerEmails(memberId) {
      return (state.payerEmailsByMember.get(memberId) || []).filter(email => email !== group.email);
    }

    function confirmAdditionalLink(memberId) {
      const otherPayers = otherPayerEmails(memberId);
      return !otherPayers.length || window.confirm("This website member is already linked to " + otherPayers.join(", ")
        + ". Link " + group.email + " as an additional PayPal payer?");
    }

    if (dates.length) {
      const member = memberPicker(section, "Member for this payer", !payer?.member_id);
      if (!member.value && payer?.roster_name) member.value = unlinked;
      member.disabled = Boolean(payer?.member_id);
      element(section, "p", "Select which new payments to record. Choosing a member links this payer’s full saved history.");
      const unlinkedFields = element(section, "div");
      const name = field(unlinkedFields, "Member name to help identify these payments later", "input", "text");
      name.maxLength = 150;
      name.value = payer?.roster_name || formatPayerName(group.name || "");
      name.readOnly = Boolean(payer?.roster_name);
      element(unlinkedFields, "p", "Payments are saved for later linking. No website account or invitation is created.");
      const updateUnlinkedFields = () => { unlinkedFields.hidden = member.value !== unlinked; };
      member.addEventListener("change", updateUnlinkedFields);
      updateUnlinkedFields();
      const list = element(section, "ul");
      const choices = dates.map(date => [date, field(element(list, "li"), date.replace("T", " "), "input", "checkbox")]);
      action(section, "Select all payments for this payer", () => {
        for (const [, input] of choices) input.checked = true;
      }, feedback);
      const applyFeedback = element(section, "p");
      applyFeedback.setAttribute("role", "status");
      action(section, "Apply selected payments", async () => {
        applyFeedback.textContent = "";
        const selected = choices.filter(([, input]) => input.checked).map(([date]) => date);
        if (!selected.length) throw new Error("Select the payments to apply.");
        if (!member.value) throw new Error("Choose a website member, or select “Save payments without linking a member” above.");
        if (member.value === unlinked && !name.value.trim()) throw new Error("Enter the member’s name so you can identify the payments later.");
        if (member.value !== unlinked && !payer?.member_id && !confirmAdditionalLink(member.value)) return;
        await applyPayments(selected, member.value === unlinked ? null : member.value,
          member.value === unlinked ? name.value.trim() : null);
      }, applyFeedback);
      section.append(applyFeedback);
    }

    if (payer) {
      if (payer.roster_name) element(section, "p", "Unlinked payments for " + payer.roster_name + ".");
      if (payer.last_received) element(section, "p", "Last confirmed payment: " + payer.last_received);
      const linking = element(section, "details");
      element(linking, "summary", payer.member_id ? "Correct member link" : "Link payments to a member");
      const target = memberPicker(linking, "Member for all saved payments", false);
      action(linking, "Save member link", async () => {
        if (!target.value) throw new Error("Choose the correct website member.");
        if (target.value === payer.member_id) throw new Error("Choose a different website member.");
        const prompt = payer.member_id
          ? "Move this payer’s entire recorded history to the selected member?"
          : "Link this payer’s entire recorded history to the selected member?";
        if (!window.confirm(prompt)) return;
        if (!confirmAdditionalLink(target.value)) return;
        await request("relink", { p_email: group.email, p_member: target.value });
        await reload("Member link saved.", undefined, { row: section });
      }, feedback);
    }

    if (payer?.member_id) {
      const settings = element(section, "details");
      element(settings, "summary", "Renewal review settings");
      element(settings, "p", "Enter the last date covered by a complete payment review. Monitoring only flags overdue payments here.");
      const enabled = field(settings, "Monitor monthly renewal", "input", "checkbox");
      enabled.checked = payer.review_enabled;
      const coverage = field(settings, "Payments checked through", "input", "date");
      coverage.value = payer.coverage_through || "";
      action(settings, "Save renewal review settings", async () => {
        await request("review_setting", {
          p_email: group.email, p_review_enabled: enabled.checked, p_coverage: coverage.value || null
        });
        await reload("Renewal review settings saved.");
      }, feedback);
    }
    return section;
  }

  async function loadDuesHistory() {
    const { data, error } = await window.snhSupabase.rpc("snh_dues_history");
    if (error || !Array.isArray(data?.credits)) throw new Error("Could not load combined payment history.");
    return data;
  }

  function reviewDate(state, today) {
    const latest = state.credits.reduce((d, row) => row.received <= today && row.received > d ? row.received : d, "");
    return state.cutoff ? (state.cutoff < today ? state.cutoff : today) : latest;
  }

  // Coverage can be retroactive or prepaid. Keep actual payment dates separate.
  function coverageSnapshot(credits, asOf) {
    const people = new Map();
    const accounts = new Set();
    for (const row of credits) {
      const key = row.member_id ? "member:" + row.member_id : row.roster_key;
      const person = people.get(key) || { id: row.member_id, name: row.label, rows: [], dates: [], monitored: false };
      people.set(key, person);
      person.rows.push(row);
      const start = row.coverage_start || row.received;
      if (start > asOf) continue;
      const end = shiftMonths(start, row.months_paid || 1);
      if (!person.until || end > person.until) person.until = end;
      if (!person.last || row.received > person.last) {
        person.last = row.received;
        person.name = row.label || person.name;
        person.email = row.email;
      }
      person.monitored ||= row.monitored;
      person.dates.push(start);
      if (asOf < end) accounts.add(row.payer_key);
    }
    const linked = [], unlinked = [];
    let grace = 0;
    for (const person of people.values()) {
      const dates = [...new Set(person.dates)].sort();
      person.status = membershipPaymentStatus(dates, person.monitored, false, asOf);
      if (person.until && asOf < person.until) person.status = "current";
      else if (person.until && person.monitored)
        person.status = asOf < shiftMonths(person.until, 0, 7) ? "grace" : "late";
      if (person.status === "grace") grace++;
      if (person.status !== "current") continue;
      if (person.id) linked.push(person.id);
      else unlinked.push(person);
    }
    return { date: asOf, people, linked, unlinked, grace, total: accounts.size,
      covered: linked.length + unlinked.length };
  }

  function duesHistory(state, today) {
    const credits = state.credits.filter(row => row.received <= today);
    const latest = reviewDate(state, today);
    if (!latest || !credits.length) return [];
    const first = credits.reduce((d, row) => {
      const start = row.coverage_start || row.received;
      return start < d ? start : d;
    }, latest);
    const history = [];
    const start = shiftMonths(latest.slice(0, 7) + "-01", -11);
    for (let month = first > start ? first.slice(0, 7) + "-01" : start;
      month <= latest; month = shiftMonths(month, 1)) {
      const end = shiftMonths(month, 1, -1);
      const date = end > latest ? latest : end;
      const point = coverageSnapshot(credits, date);
      point.partial = date < end;
      history.push(point);
    }
    return history;
  }

  function showCoverageStatus(root, state) {
    const stamp = value => new Date(value).toLocaleString("en-US", {
      timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short"
    }) + " ET";
    const healthy = state.health === "current";
    element(root, "strong", state.health === "stale" ? "PayPal sync stale · 36-hour threshold reached" :
      !healthy ? "PayPal sync needs attention" :
      state.scheduled ? "PayPal sync · 6 AM and 6 PM Eastern" : "PayPal schedule paused");
    if (state.success) element(root, "p", "Last successful sync · " + stamp(state.success)
      + "  |  Payments checked through · " + stamp(state.through));
    else element(root, "p", "No completed PayPal sync. Showing recorded manual payments only.");
    if (state.masked) element(root, "p", "Staging uses masked payments and sample account links. You can match a payer to a staging account under Reconcile dues.");
    if (state.pending) element(root, "p", state.pending + " PayPal groups need review. Unresolved payments are excluded.");
  }

  function drawOverview(root, state, rows) {
    const history = duesHistory(state, clubDate());
    const latest = history.at(-1);
    updateMemberPayments({ latest, health: state.health, pending: state.pending });
    root.replaceChildren();
    element(root, "h4", "Club dues");
    showCoverageStatus(root, state);
    if (!latest) {
      element(root, "p", "No recorded dues receipts yet.");
      return;
    }
    const active = new Set(rows.filter(row => row.membership_status === "active").map(row => row.member_id));
    const full = latest.linked.filter(id => active.has(id)).length;
    const today = clubDate();
    const last = state.credits.reduce((d, row) => row.received <= today && row.received > d ? row.received : d, "");
    element(root, "p", "Most recent dues payment · " + last);
    const cards = element(root, "div");
    cards.className = "members-admin-stats";
    for (const [label, value] of [
      ["Current payers", latest.total], ["People covered", latest.covered],
      ["Linked accounts", latest.linked.length], ["Unlinked people", latest.unlinked.length],
      ["In grace", latest.grace], ["Groups to review", state.pending]
    ]) {
      const card = element(cards, "p");
      card.className = "members-admin-stat";
      element(card, "strong", value);
      element(card, "span", label);
    }
    element(root, "p", "As of " + latest.date + " · " + full + " linked members have Full Access now. People in grace are excluded from coverage.");
    if (latest.unlinked.length) {
      const details = element(root, "details");
      element(details, "summary", "View " + latest.unlinked.length + " covered people without a website link");
      const list = element(details, "ul");
      for (const payer of latest.unlinked) element(list, "li", (payer.name || "Unnamed payer") + " · last paid " + payer.last);
    }
    drawCoverageChart(root, history, rows);
  }

  function drawCoverageChart(root, history, rows) {
    const latest = history.at(-1);
    const names = new Map(rows.map(row => [row.member_id, window.SNHMemberPortal.adminMemberName(row)]));
    element(root, "h4", "Current members by month");
    element(root, "p", "Open a month to see people covered by dues at month end. Each family member counts separately. Prepaid months count when covered.");
    const chart = element(root, "div");
    chart.className = "dues-history";
    const peak = Math.max(1, ...history.map(point => point.covered));
    for (const point of history) {
      const month = element(chart, "details");
      const row = element(month, "summary");
      const label = new Date(point.date + "T00:00:00Z").toLocaleDateString("en-US", {
        month: "short", year: "numeric", timeZone: "UTC"
      });
      const heading = element(row, "span", point.partial ? label + " *" : label);
      heading.className = "dues-month";
      const track = element(row, "span");
      track.setAttribute("aria-hidden", "true");
      for (const group of [point.linked, point.unlinked]) {
        element(track, "i").style.width = (100 * group.length / peak) + "%";
      }
      const total = element(row, "strong", point.covered);
      total.setAttribute("aria-label", point.covered + " members");
      element(month, "p", point.linked.length + " linked · " + point.unlinked.length + " unlinked · " +
        point.total + (point.total === 1 ? " paying account" : " paying accounts"));
      const lists = element(month, "div");
      lists.className = "dues-rosters";
      const linkedNames = point.linked.map(id => names.get(id) || point.people.get("member:" + id)?.name || "Linked member");
      const unlinkedNames = point.unlinked.map(person => person.name || "Unnamed member");
      for (const [title, labels] of [["Linked", linkedNames], ["Unlinked", unlinkedNames]]) {
        const group = element(lists, "div");
        element(group, "strong", title + " (" + labels.length + ")");
        if (!labels.length) continue;
        const list = element(group, "ul");
        for (const name of labels.sort((a,b) => a.localeCompare(b))) element(list, "li", name);
      }
    }
    if (latest.partial) element(root, "small", "* Partial month through " + latest.date);
    const legend = element(root, "p");
    legend.className = "dues-legend";
    element(legend, "span", "Teal = linked");
    element(legend, "span", "Gold = unlinked");
    element(legend, "span", "All months use today’s website account matches.");
  }


  function paymentArrangement(row) {
    if (row.kind === "family") return "Family membership";
    if (row.months_paid > 1) return "Prepaid dues";
    if (row.subscription) return "Monthly subscription";
    if (row.kind === "manual") return "Manual receipt";
    return "Individual payment";
  }

  function drawMemberPayments(root, memberId, snapshot, reviewMatching) {
    root.replaceChildren();
    element(root, "h4", "Membership payments");
    if (!snapshot) {
      element(root, "p", snapshot === null ? "Payment history unavailable. Try Refresh data." : "Loading payments…");
      return;
    }
    const { latest, health, pending } = snapshot;
    const person = latest?.people.get("member:" + memberId);
    if (!person) {
      element(root, "p", "No linked payment history.");
      const button = element(root, "button", "Review payment matching");
      button.type = "button";
      button.className = "members-sidebar-link";
      button.addEventListener("click", reviewMatching);
      return;
    }
    const date = day => new Date(day + "T00:00:00Z").toLocaleDateString("en-US",
      {month:"short", day:"numeric", year:"numeric", timeZone:"UTC"});
    const rows = [...person.rows].sort((a,b) => b.received.localeCompare(a.received));
    const through = row => shiftMonths(row.coverage_start || row.received, row.months_paid || 1, -1);
    const covering = rows.find(row => (row.coverage_start || row.received) <= latest.date && through(row) >= latest.date);
    const status = {current:"Current", grace:"In grace period", late:"Check renewal", unknown:"Coverage unconfirmed"};
    element(root, "strong", (status[person.status] || "Coverage unconfirmed") + " as of " + date(latest.date));
    if (health !== "current" || pending) element(root, "p", "Check reconciliation for missing or unresolved payments.");
    element(root, "p", "Last payment · " + date(rows[0].received) + " · " + paymentArrangement(covering || rows[0]));
    if (person.until) element(root, "p", "Coverage through " + date(shiftMonths(person.until, 0, -1)));
    if (!person.until && rows[0].coverage_start) element(root, "p", "Coverage starts " + date(rows[0].coverage_start));
    const start = shiftMonths(latest.date, -12);
    const recent = rows.filter(row => row.received > start && row.received <= latest.date);
    if (!recent.length) {
      element(root, "p", "No payments recorded in the last 12 months.");
      return;
    }
    const history = element(root, "details");
    element(history, "summary", "Payment history · " + recent.length +
      (recent.length === 1 ? " payment" : " payments") + " in the last 12 months");
    const list = element(history, "ul");
    for (const row of recent) {
      const item = element(list, "li");
      const source = row.kind === "manual" ? "Manual import" : row.kind === "family" ? "PayPal family payment" : "PayPal";
      element(item, "strong", date(row.received) + " · " + source);
      element(item, "div", "Coverage · " + date(row.coverage_start || row.received) + " – " + date(through(row)));
    }
  }

  // Only one administrative directory record can be expanded at a time.
  let directorySnapshot;
  function updateMemberPayments(snapshot) {
    directorySnapshot = snapshot;
    const root = directory.querySelector("[data-member-payments]");
    if (root && authorized) drawMemberPayments(root, root.dataset.memberPayments, snapshot, openMatching);
  }

  function openMatching() {
    if (!authorized) return;
    selectTab(duesTab);
    duesTab.focus();
  }

  function renderMemberPayments(box, memberId) {
    if (!authorized || !memberId) return;
    const root = element(box, "section");
    root.dataset.memberPayments = memberId;
    drawMemberPayments(root, memberId, directorySnapshot, openMatching);
  }

  let overviewGeneration = 0;
  let overviewRows;
  async function refreshOverview(rows) {
    if (!authorized || !overview) return;
    overviewRows = rows;
    updateMemberPayments(undefined);
    const token = ++overviewGeneration;
    overview.hidden = false;
    overview.textContent = "Loading dues…";
    try {
      const state = await loadDuesHistory();
      if (authorized && token === overviewGeneration) drawOverview(overview, state, rows);
    } catch {
      if (token === overviewGeneration && authorized) {
        updateMemberPayments(null);
        overview.textContent = "Combined dues history unavailable. Try Refresh data.";
      }
    }
  }

  const panel = document.getElementById("member-dues-reconciliation");
  if (!panel) return;

  const input = panel.querySelector("textarea");
  const status = panel.querySelector("[data-dues-status]");
  const results = panel.querySelector("[data-dues-results]");
  const paypalImport = panel.querySelector("[data-paypal-import]");
  const staging = (window.SNH_CONFIG?.supabaseUrl || window.snhSupabase?.supabaseUrl || "")
    .startsWith("https://eptbdrwmcwogxcjleudv.supabase.co");
  if (staging) panel.querySelector(".dues-manual > summary").textContent =
    "Sample records and manual spreadsheet import · separate from PayPal";
  const preview = panel.querySelector("[data-dues-preview]");
  let groups = new Map();
  let generation = 0;
  const overview = document.getElementById("dues-overview");
  let authorized = false;
  let loaded = false;
  const directoryTab = document.getElementById("member-directory-tab");
  const duesTab = document.getElementById("member-dues-tab");
  const directory = document.getElementById("member-directory-panel");
  const reviewTab = document.getElementById("member-membership-review-tab");
  const reviewPanel = document.getElementById("member-membership-review");
  const reviewResults = reviewPanel.querySelector("[data-membership-review-results]");
  const reviewStatus = reviewPanel.querySelector("[data-membership-review-status]");
  const reviewCutoff = reviewPanel.querySelector("[data-membership-cutoff]");
  const reportForm = reviewPanel.querySelector("[data-membership-report]");
  const tabs = directoryTab.parentElement;
  const tabPanels = new Map([[directoryTab, directory], [duesTab, panel], [reviewTab, reviewPanel]]);
  const tabButtons = [...tabPanels.keys()];
  const duesRoute = new URLSearchParams(window.location.search);
  let openDues = duesRoute.get("panel") === "member-admin" && duesRoute.get("tab") === "dues";
  let reviewGeneration = 0;
  let reportThrough = "";
  const bulkFeedback = new Map();

  function selectTab(tab) {
    const active = authorized ? tab : directoryTab;
    for (const [button, tabPanel] of tabPanels) {
      const selected = button === active;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
      tabPanel.hidden = !selected;
    }
    if (active === duesTab && !loaded) render().catch(error => {
      if (authorized && !panel.hidden) status.textContent = error.message;
    });
    if (active === reviewTab) void renderMembershipReview();
  }

  for (const tab of tabButtons) {
    tab.addEventListener("click", () => selectTab(tab));
    tab.addEventListener("keydown", event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const index = tabButtons.indexOf(tab);
      const direction = event.key === "ArrowLeft" ? -1 : 1;
      const next = event.key === "Home" ? tabButtons[0] : event.key === "End" ? tabButtons.at(-1)
        : tabButtons[(index + direction + tabButtons.length) % tabButtons.length];
      selectTab(next);
      next.focus();
    });
  }

  document.getElementById("member-admin-refresh").addEventListener("click", () => {
    if (authorized && !reviewPanel.hidden) void renderMembershipReview();
  });

  reportForm.querySelector("[data-use-sync]").addEventListener("click", () => {
    reportForm.reset();
    reportThrough = "";
    void renderMembershipReview();
  });

  reportForm.addEventListener("submit", event => {
    event.preventDefault();
    const through = reportForm.elements.through.value;
    if (through > clubDate()) {
      reviewStatus.textContent = "Choose a report end date on or before today.";
      return;
    }
    reportThrough = through;
    void renderMembershipReview();
  });

  async function renderMembershipReview() {
    const current = ++reviewGeneration;
    reviewResults.replaceChildren();
    reviewCutoff.textContent = "PayPal report cutoff";
    reviewStatus.textContent = "Loading membership review…";
    try {
      const [state, directoryRows] = await Promise.all([
        loadDuesHistory(),
        window.SNHMemberPortal.listMembersForAdmin()
      ]);
      if (current !== reviewGeneration || !authorized || reviewPanel.hidden) return;
      if (directoryRows == null) throw new Error("Could not load website membership status.");
      const today = clubDate();
      const cutoff = reviewDate(state, today);
      if (!cutoff) {
        reviewStatus.textContent = "No completed PayPal sync or manual receipts yet.";
        return;
      }
      if (reportThrough && reportThrough > cutoff) {
        reviewStatus.textContent = "Choose a date on or before " + cutoff + ", the latest available cutoff.";
        return;
      }
      const asOf = reportThrough || cutoff;
      const snapshot = coverageSnapshot(state.credits.filter(row => row.received <= today), asOf);
      const reliable = state.health === "current" && !!state.cutoff && !state.masked && !state.pending && !groups.size;
      const reportDate = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" })
        .format(new Date(asOf + "T00:00:00Z"));
      reviewCutoff.textContent = "Reviewing dues through " + reportDate;
      showCoverageStatus(reviewResults, state);
      element(reviewResults, "p", snapshot.total + " paying accounts · " + snapshot.covered +
        " people covered · " + snapshot.grace + " in grace");
      if (!reliable) element(reviewResults, "p", "Access suggestions paused. Check the import, unresolved payments and member links.");
      if (overviewRows) {
        overviewGeneration++;
        overviewRows = directoryRows;
        drawOverview(overview, state, directoryRows);
      }
      const candidates = [];
      const otherMembers = [];
      const paymentLabels = {
        current: "Current",
        grace: "Renewal due · grace period",
        late: "Possible missed renewal",
        pending: "Newer payment awaiting reconciliation",
        unknown: "Payment status unknown"
      };
      for (const member of directoryRows) {
        const memberId = member.member_id;
        const person = snapshot.people.get("member:" + memberId);
        const active = member.membership_status === "active";
        if (!active && !person) continue;
        const last = person?.last;
        const newer = person?.rows.some(row => row.received > asOf);
        const payment = person?.status || "unknown";
        const suggestAccess = fullAccess => reliable && !newer && asOf === cutoff
          ? membershipAccessSuggestion(fullAccess, payment, Boolean(reportThrough), newer) : "";
        const suggestion = suggestAccess(active);
        const name = window.SNHMemberPortal.adminMemberName(member);
        const paymentLabel = !person ? "No linked dues history"
          : paymentLabels[payment] + (payment === "current" ? " through " + shiftMonths(person.until, 0, -1) : "")
            + (newer ? " · Later payment on file" : "");
        (suggestion ? candidates : otherMembers).push({ memberId, name, active, emailVerified: member.email_verified === true, last, paymentLabel, suggestAccess });
      }

      function showComparison(parent, entries, caption, showAction) {
        const scroll = element(parent, "div");
        scroll.className = "membership-review-table";
        const table = element(scroll, "table");
        element(table, "caption", caption);
        const header = element(element(table, "thead"), "tr");
        const columns = ["Member", "Website access", "PayPal dues", "Last recorded payment"];
        columns.push(showAction ? "Suggested review" : "Membership details");
        for (const column of columns) element(header, "th", column).scope = "col";
        const body = element(table, "tbody");
        for (const { memberId, name, active, emailVerified, last, paymentLabel, suggestAccess } of entries.sort((a, b) => a.name.localeCompare(b.name))) {
          const row = element(body, "tr");
          element(row, "th", name).scope = "row";
          const accessCell = element(row, "td");
          const form = element(accessCell, "form");
          form.className = "members-admin-editor-form";
          const choice = element(form, "select");
          choice.setAttribute("aria-label", "Website access for " + name);
          element(choice, "option", "Basic Access").value = "basic";
          const fullOption = element(choice, "option", "Full Access");
          fullOption.value = "full";
          fullOption.disabled = !emailVerified && !active;
          let savedAccess = active ? "full" : "basic";
          choice.value = savedAccess;
          const save = element(form, "button", "Save");
          save.type = "submit";
          save.hidden = true;
          save.setAttribute("aria-label", "Save website access for " + name);
          const feedback = element(form, "div");
          feedback.setAttribute("role", "status");
          if (!emailVerified && !active) feedback.textContent = "Email verification required for Full Access.";
          element(row, "td", paymentLabel);
          element(row, "td", last || "—");
          const cell = element(row, "td");
          const suggestion = element(cell, "div", suggestAccess(active) || "");
          choice.addEventListener("change", () => {
            save.hidden = choice.value === savedAccess;
            feedback.textContent = "";
          });
          form.addEventListener("submit", async event => {
            event.preventDefault();
            const requestedAccess = choice.value;
            const fullAccess = requestedAccess === "full";
            if (choice.disabled || requestedAccess === savedAccess || (fullAccess && !emailVerified)) return;
            choice.disabled = save.disabled = true;
            feedback.textContent = "Saving…";
            try {
              await window.SNHMemberPortal.setMemberMembership(memberId, { fullAccess });
              savedAccess = requestedAccess;
              fullOption.disabled = !emailVerified && !fullAccess;
              suggestion.textContent = suggestAccess(fullAccess) || "";
              feedback.textContent = (fullAccess ? "Full Access" : "Basic Access") + " saved for " + name + ".";
            } catch (error) {
              feedback.textContent = window.SNHMemberPortal.getFriendlyAuthErrorMessage(error);
            } finally {
              choice.disabled = save.disabled = false;
              if (choice.value === savedAccess && document.activeElement === save) choice.focus();
              save.hidden = choice.value === savedAccess;
            }
          });
          const button = action(cell, "Open membership", async () => {
            if (await window.snhOpenMembershipEditor(memberId)) {
              selectTab(directoryTab);
              directory.querySelector('[data-member-focus="' + memberId + '"]')?.focus();
            }
          }, reviewStatus);
          button.setAttribute("aria-label", "Open membership for " + name);
        }
      }
      if (candidates.length) showComparison(reviewResults, candidates, "Possible access changes", true);
      if (otherMembers.length) {
        const details = element(reviewResults, "details");
        element(details, "summary", "Other website members in this comparison (" + otherMembers.length + ")");
        showComparison(details, otherMembers, "Website access and recorded dues", false);
      }
      const unlinked = [...snapshot.people.values()].filter(person => !person.id && person.last);
      if (unlinked.length) {
        const details = element(reviewResults, "details");
        element(details, "summary", "People without a website link (" + unlinked.length + ")");
        const list = element(details, "ul");
        for (const person of unlinked.sort((a, b) => b.last.localeCompare(a.last))) {
          element(list, "li", [person.name, person.email, paymentLabels[person.status],
            "Last payment " + person.last].filter(Boolean).join(" · "));
        }
      }
      reviewStatus.textContent = (reportThrough ? "Selected date." : state.cutoff ? "Using PayPal sync coverage." : "Manual history only.")
        + (reliable && asOf === cutoff ? " " + candidates.length + " possible access changes." : "");
    } catch (error) {
      if (current === reviewGeneration && authorized && !reviewPanel.hidden) {
        reviewStatus.textContent = error.message || "Could not load membership review.";
      }
    }
  }

  const paypalKinds = {
    review: "Needs review", hold: "Check status or currency", dues: "Standard dues",
    special: "Approved rate", period: "Dues for specific months", family: "Family dues", gift: "Donation", other: "Other payment",
    reopen: "Reopened"
  };

  function paypalShares(parent, members, initial) {
    const inputs = new Set();
    const rows = element(parent, "div");
    const feedback = element(parent, "p");
    function add(share = {}) {
      const row = element(rows, "fieldset");
      const picker = field(row, "Beneficiary", "select");
      picker.parentElement.hidden = !members.length;
      element(picker, "option", "Use a roster name").value = "";
      for (const member of members) element(picker, "option", member.name).value = member.id;
      picker.value = share.member || "";
      const name = field(row, "Roster name", "input", "text");
      name.maxLength = 80;
      name.value = share.roster || "";
      const update = () => { name.parentElement.hidden = Boolean(picker.value); };
      picker.addEventListener("change", update);
      update();
      const amount = field(row, "Share in USD", "input", "number");
      amount.min = "0.01";
      amount.step = "0.01";
      amount.value = share.amount || "";
      const read = () => ({ amount: amount.value, ...(picker.value
        ? { member: picker.value } : { roster: name.value.trim() }) });
      inputs.add(read);
      action(row, "Remove beneficiary", () => { inputs.delete(read); row.remove(); }, feedback);
    }
    (initial?.length ? initial : [{}, {}]).forEach(add);
    action(parent, "Add beneficiary", () => add(), feedback);
    return () => Array.from(inputs, read => read());
  }

  function paypalImportState(data, now = Date.now()) {
    const success = Date.parse(data.success);
    const through = Date.parse(data.through);
    const hour = 3600000;
    if (!Number.isFinite(success) || !Number.isFinite(through)) return "missing";
    const age = now - Math.min(success, through + 3 * hour);
    if (age >= 36 * hour) return "stale";
    if (data.running) return "running";
    if (data.timeout || Date.parse(data.lastFailure) > success) return "failed";
    if (age >= 18 * hour) return "delayed";
    return "current";
  }

  async function showPayPalReview(container, members, current, targets) {
    const panel = element(container, "section");
    panel.className = "paypal-payment-review";
    const title = element(panel, "h3", "Review PayPal payments");
    const feedback = element(panel, "p");
    feedback.setAttribute("role", "status");
    const body = element(panel, "div");
    const date = value => new Date(value).toLocaleDateString("en-US", { timeZone: "America/New_York" });
    const shares = list => (list || []).map(item =>
      (item.roster || members.find(m => m.id === item.member)?.name || "Unavailable member")
      + " $" + item.amount).join(", ");

    function coverage(start, months, rate) {
      if (!start || !months || !rate) return "";
      const month = offset => {
        const d = new Date(start + "T00:00:00Z");
        d.setUTCMonth(d.getUTCMonth() + offset);
        return d.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
      };
      return month(0) + (months > 1 ? " – " + month(months - 1) : "") + " · $" + rate + " per month";
    }

    async function refresh(args, rpc = "snh_paypal_review") {
      const { data, error } = await window.snhSupabase.rpc(rpc, args || {});
      if (error) throw new Error(error.message);
      if (!authorized || !panel.isConnected) return;
      if (args && targets) return render("Decision saved. Coverage refreshed.", null,
        { ledger: targets.get(String(args.p_anchor))?.dataset.payerId });
      if (args && overviewRows) void refreshOverview(overviewRows);
      const expanded = new Set(Array.from(body.children).filter(section => section.open).map(section => section.id));
      const first = !body.children.length;
      body.replaceChildren();
      const pending = data.filter(row => row.missing_renewal || ["review", "hold"].includes(row.classification));
      const routine = pending.filter(row => row.source === "subscription" && row.gross === 40 &&
        row.currency === "USD" && row.classification === "review" && row.segment === 1 && !row.history.length && !row.notes?.length);
      const unusual = pending.filter(row => !routine.includes(row));
      const automatic = data.filter(row => row.classification === "dues" && !row.decision && row.source === "subscription");
      const done = data.filter(row => !pending.includes(row) && !automatic.includes(row));
      title.textContent = !current ? "Previous import · " + pending.length + " groups awaiting review"
        : pending.length ? "Choose how to count these payments" : "No decisions needed for this import";
      feedback.textContent = !args ? "" : args.p_kind === "reopen"
        ? "Reopened under Check individually." : "Saved. You can change this under Saved decisions. No dues posted.";
      for (const [key, label, entries, help] of [
        ["questions", "Check individually", unusual, "Check what each payment covers. Open a row to choose its purpose."],
        ["routine", "Likely standard dues", routine, "Each row is one $40 subscription. Confirm it once for the payments shown and matching monthly renewals."],
        ["automatic", "Automatically recognized dues", automatic, "These $40 recurring subscriptions need no action. Open one to change or reopen it."],
        ["saved", "Saved decisions", done, "No action needed. Open a row to see the decision or change it. This includes donations identified by PayPal."]
      ]) {
        if (!entries.length) continue;
        const section = element(body, "details");
        section.id = "paypal-" + key;
        element(section, "summary", label + " (" + entries.length + ")");
        element(section, "p", help);
        section.open = first ? entries === (unusual.length ? unusual : routine) : expanded.has(section.id);
        for (const row of entries) {
          const target = targets?.get(String(row.anchor));
          const line = element(target || section, "div");
          line.className = "paypal-choice";
          const item = element(line, "details");
          const amount = new Intl.NumberFormat("en-US", { style: "currency", currency: row.currency }).format(row.gross);
          const method = row.source === "subscription" ? "Subscription" : row.source === "mobile" ? "Mobile payment" : "Payment";
          const hidden = staging || row.payer?.startsWith("Masked payer ");
          const name = hidden ? "" : row.payer_name;
          const email = hidden ? "" : row.payer;
          const recurring = row.source === "subscription" && !row.coverage_start &&
            (key === "automatic" || row.n > 1 && ["dues", "special"].includes(row.classification));
          const caption = [name || email || method + " #" + row.anchor,
            recurring ? amount + "/month" : amount,
            row.missing_renewal ? "Missing renewal" : key === "automatic" ? "Automatic dues" :
              row.classification === "review" ? "" : paypalKinds[row.classification],
            (row.n > 1 || recurring ? "Last payment " : "") + date(row.dates.at(-1))]
            .filter(Boolean).join(" · ");
          element(item, "summary", target ? "Review classification · " + caption : caption);
          if (name && email) element(item, "p", "PayPal email · " + email);
          if (row.coverage_start) element(item, "strong", coverage(row.coverage_start, row.months_paid, row.monthly_rate));
          if (row.notes?.length) {
            const memos = element(item, "div");
            memos.className = "paypal-memos";
            element(memos, "strong", staging ? "PayPal note summaries · names hidden" : "PayPal payment notes");
            for (const memo of row.notes) element(memos, "p", date(memo.date) + " · " + memo.text);
          }
          const payments = element(item, "details");
          if (target) payments.hidden = true;
          element(payments, "summary", "Payment history (" + row.n + ")");
          const list = element(payments, "ul");
          const matches = new Set(row.manual_event_ids || []);
          for (let i = row.dates.length - 1; i >= 0; i--) {
            const matched = matches.has(row.event_ids?.[i]);
            element(list, "li", date(row.dates[i]) + " · " + method + " · " + amount +
              (matched ? " · Also in manual history · No duplicate credit" : ""));
          }
          if (key === "routine") {
            const message = element(line, "p");
            message.setAttribute("role", "alert");
            action(line, "Confirm standard dues", () => refresh({
              p_anchor: row.anchor, p_revision: row.revision, p_kind: "dues", p_split: [],
              p_reason: "Confirmed standard monthly dues"
            }), message, "club-button");
          }
          if (row.segment > 1) element(item, "p", "Payment details or timing changed. Review separately.");
          if (row.missing_renewal) element(item, "p", "No matching family payment within 38 days. Check coverage.");
          if (row.source === "subscription" && row.classification === "review" && row.gross === 40)
            element(item, "p", "Matches the standard rate. Confirm the purpose before saving.");
          if (row.split?.length) element(item, "p", shares(row.split));
          if (row.history.length) {
            const history = element(item, "details");
            element(history, "summary", "Decision history");
            for (const h of row.history) element(history, "p", [date(h.at), paypalKinds[h.kind], coverage(h.start, h.months, h.rate),
              h.reason, shares(h.split), h.actor === "00000000-0000-0000-0000-000000000000"
                ? "Staging setup" : h.actor].filter(Boolean).join(" · "));
          }
          if (row.classification === "hold") {
            element(item, "p", "Check this transaction in PayPal before taking action.");
            continue;
          }
          item.addEventListener("toggle", function init() {
            if (!item.open) return;
            item.removeEventListener("toggle", init);
            element(item, "p", row.source === "subscription"
              ? "Applies to this subscription and matching monthly renewals."
              : row.source === "mobile"
                ? "Only a family split repeats for monthly mobile payments from this payer at this amount."
                : "Applies to this payment only.");
            const choice = field(item, "Decision", "select");
            element(choice, "option", "Choose a decision").value = "";
            const options = ["dues", "special", "family", "gift", "other"];
            if (row.n === 1 && ["T0011", "T0000"].includes(row.code)) options.splice(1, 0, "period");
            if (row.classification !== "review") options.push("reopen");
            for (const key of options) element(choice, "option",
              key === "reopen" ? "Reopen for review" : paypalKinds[key]).value = key;
            const family = element(item, "div");
            const period = element(item, "div");
            period.hidden = true;
            const start = field(period, "First month covered", "input", "month");
            start.value = row.coverage_start?.slice(0, 7) || "";
            const rate = field(period, "Monthly rate in USD", "input", "number");
            rate.min = rate.step = "0.01";
            rate.value = row.monthly_rate || row.suggested_rate || "";
            const preview = element(period, "p");
            function showPeriod() {
              const months = Math.round(row.gross * 100) / Math.round(Number(rate.value) * 100);
              preview.textContent = start.value && Number.isInteger(months) && months >= 1 && months <= 36
                ? coverage(start.value + "-01", months, rate.value) : "";
            }
            start.addEventListener("input", showPeriod);
            rate.addEventListener("input", showPeriod);
            showPeriod();
            let read;
            choice.addEventListener("change", () => {
              period.hidden = choice.value !== "period";
              family.hidden = choice.value !== "family";
              if (!family.hidden) read ||= paypalShares(family, members, row.split);
            });
            const reason = field(item, "Note (optional)", "input", "text");
            reason.maxLength = 240;
            const status = element(item, "p");
            status.setAttribute("role", "alert");
            action(item, "Save decision", async () => {
              if (!choice.value) throw new Error("Choose a decision.");
              if (choice.value === "period") {
                showPeriod();
                if (!preview.textContent) throw new Error("Choose a starting month and a rate that covers whole months.");
                if (!window.confirm([caption, preview.textContent].join("\n"))) return;
                await refresh({ p_anchor: row.anchor, p_revision: row.revision, p_start: start.value + "-01",
                  p_rate: Number(rate.value), p_reason: reason.value.trim() }, "snh_paypal_period");
                return;
              }
              const split = choice.value === "family" ? read() : [];
              if (choice.value === "family") {
                if (split.length < 2 || split.some(s => !(s.roster || s.member) || !(Number(s.amount) > 0)))
                  throw new Error("Enter at least two beneficiaries and a positive share for each.");
                if (split.reduce((sum, s) => sum + Math.round(Number(s.amount) * 100), 0) !== Math.round(row.gross * 100))
                  throw new Error("The shares must add up to " + amount + ".");
              }
              if ((split.length || row.classification !== "review") &&
                !window.confirm([caption, paypalKinds[choice.value], shares(split), reason.value.trim()]
                .filter(Boolean).join("\n"))) return;
              await refresh({ p_anchor: row.anchor, p_revision: row.revision, p_kind: choice.value,
                p_split: split, p_reason: reason.value.trim() || "Selected " + paypalKinds[choice.value] });
            }, status, "club-button");
          });
        }
      }
    }
    try {
      await refresh();
      if (targets && !body.querySelector(".paypal-choice")) panel.hidden = true;
    }
    catch { feedback.textContent = "PayPal review unavailable. Reload to retry."; }
  }

  async function showPayPalStatus(container, members, targets) {
    try {
      const { data, error } = await window.snhSupabase.rpc("snh_paypal_status");
      if (error || !data) throw new Error();
      const date = value => new Date(value).toLocaleString("en-US", { timeZone: "America/New_York" });
      element(container, "h3", targets ? "Import status" : staging ? "PayPal preview · real payments, names hidden" : "PayPal payments");
      if (!targets) element(container, "p", (staging
        ? "Numbers identify payment groups, not members. Family names are placeholders. " : "") +
        "Saving a decision does not post dues or change access.");
      const state = paypalImportState(data);
      if (state === "missing" || state === "stale") {
        element(container, "strong", "No current import");
        element(container, "p", state === "missing" ? "No complete PayPal report is available yet."
          : "The 36-hour sync threshold has been reached. Check for newer payments before changing access.");
      }
      if (state === "delayed") element(container, "strong", "PayPal sync delayed · 18-hour threshold reached. Check Operations before changing access.");
      if (state !== "missing") element(container, "p", "Payments through " + date(data.through) + " ET.");
      if (data.running) element(container, "p", "Import in progress.");
      if (data.timeout) element(container, "p", "Import timed out. Previous results retained.");
      if (data.lastFailure && (!data.success || Date.parse(data.lastFailure) > Date.parse(data.success)))
        element(container, "p", "Last failure during " + data.failure + " on " + date(data.lastFailure) + " ET.");
      if (state !== "missing") {
        const info = element(container, "details");
        element(info, "summary", "Import details");
        element(info, "p", "Last successful import " + date(data.success) + " ET");
        if (data.checked != null) {
          const counts = data.counts;
          element(info, "p", data.checked + " transactions checked" + (counts
            ? " · " + counts.added + " new · " + counts.changed + " updated · " + counts.unchanged + " unchanged"
            : " · Breakdown unavailable for this run"));
        }
        element(info, "p", data.total + " historical events stored across all imports.");
        if (!staging && !targets) element(info, "p", data.matched + " possible manual matches.");
        await showPayPalReview(container, staging ? [] : members, state === "current", targets);
      }
    } catch {
      element(container, "p", "PayPal status unavailable. Manual review is still available.");
    }
  }

  function ledgerGroups(entries) {
    const groups = new Map();
    for (const row of entries) {
      if (!groups.has(row.payer)) groups.set(row.payer, { id: row.payer, rows: [], people: new Map(), pending: false });
      const group = groups.get(row.payer);
      group.rows.push(row);
      for (const person of row.people) group.people.set(person.key, person);
      group.pending ||= ["review", "hold"].includes(row.kind) || row.missing;
    }
    return [...groups.values()].sort((a,b) => Number(!!b.pending) - Number(!!a.pending));
  }

  async function renderLedger(root, members, current, message, reopen) {
    const ledgerRpc = staging ? "snh_stage_ledger" : "snh_payment_ledger";
    const { data, error } = await window.snhSupabase.rpc(ledgerRpc);
    if (current !== generation || !authorized) return;
    if (error || !Array.isArray(data)) throw new Error(error?.message || "Payment ledger unavailable.");
    const payers = ledgerGroups(data);
    const names = new Map(members.map(m => [m.id,m.name]));
    const money = cents => (cents / 100).toLocaleString("en-US",{style:"currency",currency:"USD"});
    const targets = new Map();
    const feedback = element(root, "p", message || "");
    feedback.setAttribute("role", "status");
    const label = person => names.get(person.member) || person.name;
    const payerName = g => staging ? g.id : g.rows.find(row=>row.name)?.name
      || g.rows.find(row=>row.email)?.email || label(g.people.get(g.id) || {})
      || "Manual payer " + g.rows.at(-1).id;
    async function save(actionName, payload, id) {
      const { error } = await window.snhSupabase.rpc(ledgerRpc, {
        p_action: actionName, p_data: { ...payload, request: crypto.randomUUID() }
      });
      if (error) throw new Error(error.message);
      await render("Payment history updated.", null, { ledger: id });
    }
    function options(select) {
      for (const m of members) element(select, "option", m.name).value = m.id;
    }
    const add = element(root, "details");
    element(add, "summary", "Record a manual payment");
    const payer = field(add, "Payer", "select");
    element(payer, "option", "Choose a website member below").value = "";
    element(payer, "option", "New unlinked payer · assign a number").value = "new";
    for (const g of payers) {
      const p = g.people.get(g.id);
      if (p && g.people.size===1) element(payer, "option", [...new Set([payerName(g),label(p)])].join(" · ")).value=g.id;
    }
    const member = field(add, "Website member", "select");
    element(member, "option", "Select member").value = "";
    options(member);
    payer.addEventListener("change", () => { member.parentElement.hidden = !!payer.value; });
    const source = field(add, "Method", "select");
    for (const method of ["Cash","Check","Other"]) element(source, "option", method).value=method.toLowerCase();
    const paid = field(add, "Received", "input", "date");
    paid.value = paid.max = clubDate();
    const amount = field(add, "Amount ($)", "input", "number");
    amount.min = "0.01"; amount.step = "0.01"; amount.value = "40";
    const months = field(add, "Months covered", "input", "number");
    months.min = "1"; months.max = "24"; months.value = "1";
    const notice = element(add, "p");
    notice.setAttribute("role","alert");
    action(add, "Record payment", async () => {
      if (!payer.value && !member.value) throw new Error("Choose a payer or member.");
      if (![paid,amount,months].every(n => n.value && n.checkValidity())) throw new Error("Check the date, amount and months.");
      const cents=Math.round(Number(amount.value)*100);
      const name=payer.value ? payer.selectedOptions[0].textContent : names.get(member.value);
      if (window.confirm("Record " + money(cents) + " for " + name + " on " + paid.value + "?"))
        await save("manual",{payer:payer.value==="new"?null:payer.value, unlinked:payer.value==="new"?"yes":"no",
          member:payer.value?null:member.value, origin:source.value,
          date:paid.value,cents,months:Number(months.value)},payer.value);
    },notice,"club-button");

    const filter = field(root,"Find payer or member","input","search");
    const mode = field(root,"Show","select");
    for (const [key,name] of [["all","All payers"],["pending","Needs review"],["unlinked","Without a website link"]])
      element(mode,"option",name).value=key;
    const count = element(root,"p");
    count.setAttribute("role","status");
    const list=element(root,"div");
    const rows=[];
    for (const g of payers) {
      const line=element(list,"details");
      line.className="ledger-payer"; line.dataset.payerId=g.id;
      const people=[...g.people.values()];
      const latest=g.rows.find(r=>r.kind!=="void") || g.rows[0];
      const display=payerName(g);
      const addresses=staging ? [] : [...new Set(g.rows.map(r=>r.email).filter(Boolean))];
      const heading=[display,...people.map(label).filter(n=>n!==display && n!=="Payer "+g.id),
        g.pending?"Needs review":people.some(p=>!p.member)?"Unlinked":people.length?"Linked":"No dues",
        latest.date,money(latest.cents)].join(" · ");
      element(line,"summary",heading);
      if (addresses.length) element(line,"p","PayPal email · "+addresses.join(", "));
      rows.push({line,g,heading:[heading,...addresses].join(" "),unlinked:people.some(p=>!p.member)});
      for(const p of people) {
        const box=element(line,"details");
        element(box,"summary",label(p)+" · "+(p.member?"Correct member link":"Link to a website member"));
        const select=field(box,"Member for this payment history","select");
        element(select,"option","Choose member").value="";
        options(select);
        if (p.member) element(select,"option","Remove link").value="remove";
        const msg=element(box,"p");
        msg.setAttribute("role","alert");
        action(box,"Save link",async()=>{
          if (!select.value || select.value===p.member) throw new Error("Choose a different member.");
          const target=select.value==="remove"?null:select.value;
          const change=target?"Link all payments for "+label(p)+" to "+names.get(target):"Remove the website link for "+label(p);
          if(window.confirm(change+"? Website access stays unchanged."))
            await save("link",{person:p.key,member:target,previous:p.member},g.id);
        },msg,"club-button");
      }
      element(line,"h4","Payment history ("+g.rows.length+")");
      const history=element(line,"ul");
      for(const r of g.rows) {
        const item=element(history,"li");
        const method=r.origin==="paypal"?"PayPal":r.origin;
        const purpose=({outside:"Outside membership history",void:"Voided",review:"Needs review"})[r.kind] || paypalKinds[r.kind] || r.kind;
        element(item,"strong",[r.date,money(r.cents),method,purpose].join(" · "));
        if(r.extra) element(item,"span"," · Includes "+r.extra);
        for (const p of r.people) element(item,"div",label(p)+" · "+p.start+" – "+shiftMonths(p.start,p.months,-1));
        if (r.historical && r.kind!=="family") {
          const box=element(item,"details");
          element(box,"summary",r.revision?"Edit correction":"Correct historical payment");
          const kind=field(box,"Count payment as","select");
          element(kind,"option","Choose a correction").value="";
          for (const key of ["dues","gift","other"]) element(kind,"option",paypalKinds[key]).value=key;
          if (r.revision) element(kind,"option","Restore original decision").value="restore";
          const period=element(box,"div");
          const start=field(period,"Coverage starts","input","date");
          start.value=r.people[0]?.start || r.date;
          const span=field(period,"Months","input","number");
          span.value=r.people[0]?.months || 1; span.min="1"; span.max="24";
          period.hidden=true;
          kind.addEventListener("change",()=>{ period.hidden=kind.value!=="dues"; });
          const msg=element(box,"p");
          msg.setAttribute("role","alert");
          action(box,"Save correction",async()=>{
            if (!kind.value) throw new Error("Choose a correction.");
            if (!period.hidden && (!start.value || !span.value || !span.checkValidity()))
              throw new Error("Check the coverage period.");
            if (window.confirm("Update coverage for this payment only? The original decision is retained."))
              await save("adjust",{id:r.id,revision:r.revision,kind:kind.value,
                start:period.hidden?null:start.value,months:period.hidden?null:Number(span.value)},g.id);
          },msg,"club-button");
        }
        if(r.origin!=="paypal" && r.kind!=="void") {
          const msg=element(item,"span");
          action(item,"Void payment",async()=>{
            if(window.confirm("Void this manual payment? The original stays in the history."))
              await save("void",{id:r.id},g.id);
          },msg);
        }
        if(r.anchor) targets.set(String(r.anchor),line);
      }
      if(g.id===reopen) { line.open=true; line.querySelector("summary").focus(); }
    }
    function applyFilter(){
      let shown=0;
      for(const r of rows){
        r.line.hidden=!r.heading.toLowerCase().includes(filter.value.trim().toLowerCase())
          || (mode.value==="pending" && !r.g.pending) || (mode.value==="unlinked" && !r.unlinked);
        if(!r.line.hidden) shown++;
      }
      count.textContent=shown+" of "+rows.length+" payers · "+payers.filter(g=>g.pending).length+" need review";
    }
    filter.addEventListener("input",applyFilter); mode.addEventListener("change",applyFilter); applyFilter();
    const info=element(root,"div");
    await showPayPalStatus(info,members,targets);
  }

  async function render(message, previewImport, focusTarget) {
    const current = ++generation;
    if (staging || (window.SNH_CONFIG?.supabaseUrl || window.snhSupabase?.supabaseUrl || "")
      .startsWith("https://dawypferbucqanrkcdkj.supabase.co")) {
      panel.querySelector(".dues-manual").hidden = true;
      paypalImport.replaceChildren();
      element(paypalImport,"h3","Payment ledger");
      element(paypalImport,"p",staging
        ? "Staging · Payer numbers and sample links protect member identities. Changes here affect staging only."
        : "Review payments, match members or record cash and checks. Changes to dues leave website access unchanged.");
      const notice=element(paypalImport,"p","Loading payment history…");
      try {
        const rows=await window.SNHMemberPortal.listMembersForAdmin();
        if (current!==generation || !authorized) return;
        const members=rows.map(row=>({id:row.member_id,name:window.SNHMemberPortal.adminMemberName(row)}))
          .sort((a,b)=>a.name.localeCompare(b.name));
        void refreshOverview(rows);
        await renderLedger(paypalImport,members,current,message,focusTarget?.ledger);
        notice.remove();
        loaded=current===generation;
      } catch (e) { notice.textContent=e.message || "Refresh to retry."; loaded=false; }
      return;
    }
    const open = results.querySelector("details[data-payer][open]");
    const previousFocus = document.activeElement;
    const restoreFocus = focusTarget && (previousFocus === document.body || results.contains(previousFocus));
    const previousSection = focusTarget?.row?.closest("[data-dues-section]")?.dataset.duesSection;
    const payerToFocus = focusTarget?.row?.dataset.payer;
    const nextPayer = focusTarget?.row?.nextElementSibling?.dataset.payer;
    const [state, paymentEmails, directoryRows] = await Promise.all([
      request("load"),
      window.snhSupabase.rpc("snh_dues_payment_email_suggestions"),
      window.SNHMemberPortal.listMembersForAdmin()
    ]);
    if (current !== generation || !authorized) return;
    loaded = true;
    if (directoryRows) void refreshOverview(directoryRows);
    const names = new Map((directoryRows || []).map(row => [
      row.member_id, window.SNHMemberPortal.adminMemberName(row)
    ]));
    state.members = state.members.map(member => ({ ...member, name: names.get(member.id) || member.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    state.payerEmailsByMember = new Map();
    for (const payer of state.payers) {
      if (!payer.member_id) continue;
      const emails = state.payerEmailsByMember.get(payer.member_id) || [];
      emails.push(payer.email);
      state.payerEmailsByMember.set(payer.member_id, emails);
    }
    const payers = new Map(state.payers.map(payer => [payer.email, payer]));
    const visible = new Map(groups);
    for (const email of payers.keys()) {
      const payer = payers.get(email);
      if (!visible.has(email)) visible.set(email, { email, name: payer?.roster_name, dates: [] });
    }
    const queue = [];
    const linkedRoutine = [];
    const unlinkedRoutine = [];
    const waiting = [];
    const completed = [];
    const membersByEmail = new Map();
    for (const member of state.members) {
      const emails = new Set([member.verifiedEmail, paymentEmails.data?.[member.id]]);
      for (const email of emails) {
        if (!email) continue;
        const matches = membersByEmail.get(email) || [];
        matches.push(member);
        membersByEmail.set(email, matches);
      }
    }

    let newPayments = 0;
    for (const group of visible.values()) {
      const payer = payers.get(group.email);
      const saved = new Set(state.receipts[group.email] || []);
      const dates = [...group.dates].sort().filter(date => !saved.has(date));
      const matches = membersByEmail.get(group.email) || [];
      if (previewImport?.groups.has(group.email)) newPayments += dates.length;
      const review = { saved, dates, matches, activity: paymentActivity([...saved].sort(), dates) };
      const entry = { group, payer, review };
      if (dates.length) {
        if (canRecordRoutine(entry, !paymentEmails.error)) {
          review.status = dates.length + " to record";
          (payer.member_id ? linkedRoutine : unlinkedRoutine).push(entry);
        } else {
          review.status = dates.length + " to review";
          queue.push(entry);
        }
      } else if (payer && !payer.member_id && matches.length) {
        review.status = "Needs member link";
        queue.push(entry);
      } else if (payer && !payer.member_id) {
        review.status = "Waiting for member link";
        waiting.push(entry);
      } else {
        review.status = "Recorded";
        completed.push(entry);
      }
    }

    const openSections = new Set([...results.querySelectorAll("details[data-dues-section][open]")]
      .map(section => section.dataset.duesSection));
    results.replaceChildren();
    if (!paypalImport.children.length) void showPayPalStatus(element(paypalImport, "section"), state.members);

    function showEntries(container, entries) {
      for (const { group, payer, review } of entries) {
        const section = renderPayer(container, group, state, payer, review, render);
        section.dataset.payer = group.email;
        section.setAttribute("name", "dues-payers");
        section.open = open?.dataset.payer === group.email
          && open.closest("[data-dues-section]").dataset.duesSection === container.dataset.duesSection;
      }
    }

    function showSection(key, title, entries, parent = results) {
      if (!entries.length) return;
      const section = element(parent, "details");
      section.dataset.duesSection = key;
      section.open = openSections.has(key);
      element(section, "summary", title + " (" + entries.length + ")");
      showEntries(section, entries);
    }

    function showRoutine(key, title, routine, linked) {
      if (!routine.length && !bulkFeedback.has(key)) return;
      const paymentCount = routine.reduce((count, entry) => count + entry.review.dates.length, 0);
      const section = element(results, "section");
      section.dataset.duesSection = key;
      element(section, "h3", title);
      const feedback = element(section, "p", bulkFeedback.get(key));
      feedback.setAttribute("role", "status");
      feedback.dataset.bulkFeedback = key;
      feedback.tabIndex = -1;
      if (!routine.length) return;
      const actions = element(section, "div");
      actions.className = "member-dues-actions";
      section.insertBefore(actions, feedback);
      element(actions, "span", routine.length + (routine.length === 1 ? " payer · " : " payers · ")
        + paymentCount + (paymentCount === 1 ? " payment" : " payments"));
      action(actions, linked ? "Record all linked payments" : "Record all without linking", async () => {
        if (!window.confirm("Record " + paymentCount + (paymentCount === 1 ? " payment" : " payments")
          + (linked ? " for linked payers?" : " without linking them to website members?"))) return;
        const batch = groups;
        feedback.textContent = "Recording payments…";
        let recorded = 0;
        const failures = [];
        for (const { group, payer, review } of routine) {
          try {
            const result = await request("apply", {
              p_email: group.email, p_dates: review.dates, p_member: payer.member_id, p_name: payer.roster_name
            });
            recorded += result.added;
          } catch (error) {
            failures.push(group.email + " (" + error.message + ")");
          }
        }
        const outcome = recorded + (recorded === 1 ? " payment recorded." : " payments recorded.");
        if (batch !== groups || !authorized) return;
        const message = outcome + (failures.length ? " Could not record payments for " + failures.join("; ") + "." : "");
        feedback.textContent = message;
        bulkFeedback.set(key, message);
        await render(undefined, undefined, { bulk: key });
      }, feedback, "club-button");
      showSection(key, "Show payers", routine, section);
    }

    if (visible.size) {
      const active = element(results, "section");
      active.dataset.duesSection = "active";
      element(active, "h3", "Needs review (" + queue.length + ")");
      if (!queue.length) element(active, "p", "No payers need review right now.");
      if (paymentEmails.error) {
        element(active, "p", "PayPal profile email matches could not be checked. Reload before bulk recording unlinked payments.");
      }
      showEntries(active, queue);
      showRoutine("routine-linked", "Regular linked payers", linkedRoutine, true);
      showRoutine("routine-unlinked", "Regular unlinked payers", unlinkedRoutine, false);
      showSection("waiting", "Waiting", waiting);
      showSection("completed", "Completed", completed);
    }
    if (previewImport) {
      const payerCount = previewImport.groups.size;
      const skipped = previewImport.skipped;
      const outcome = !payerCount ? "No subscription payments found in the pasted data."
        : !newPayments ? "All subscription payments in the pasted data are already recorded."
        : newPayments + (newPayments === 1 ? " new payment to review." : " new payments to review.");
      status.textContent = outcome + " " + payerCount + (payerCount === 1 ? " payer group." : " payer groups.")
        + " " + skipped + (skipped === 1 ? " non-subscription row skipped." : " non-subscription rows skipped.");
    } else {
      status.textContent = message || (visible.size ? "" : "No saved reconciliation records.");
    }
    if (restoreFocus && panel.getClientRects().length
      && (document.activeElement === document.body || document.activeElement === previousFocus)) {
      let target;
      if (focusTarget.bulk) {
        target = results.querySelector('[data-bulk-feedback="' + focusTarget.bulk + '"]');
      } else {
        const container = [...results.querySelectorAll("[data-dues-section]")].reverse()
          .find(section => section.dataset.duesSection === previousSection);
        const rows = [...(container?.querySelectorAll("details[data-payer]") || [])];
        const row = rows.find(entry => entry.dataset.payer === payerToFocus)
          || rows.find(entry => entry.dataset.payer === nextPayer);
        target = row?.querySelector("summary") || container?.querySelector(":scope > h3, :scope > summary")
          || results.querySelector('section[data-dues-section="active"] > h3');
      }
      if (target) {
        if (target.tagName === "H3") target.tabIndex = -1;
        target.focus();
      }
    }
  }

  function clear() {
    paypalImport.replaceChildren();
    generation++;
    groups = new Map();
    bulkFeedback.clear();
    input.value = "";
    results.replaceChildren();
    status.textContent = "";
  }

  preview.addEventListener("click", async () => {
    preview.disabled = true;
    try {
      const parsed = parse(input.value);
      groups = parsed.groups;
      bulkFeedback.clear();
      await render(undefined, parsed);
      input.value = "";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      preview.disabled = false;
    }
  });
  panel.querySelector("[data-dues-clear]").addEventListener("click", () => {
    clear();
    render("Pasted data cleared.").catch(error => { status.textContent = error.message; });
  });
  window.SNHDuesReconciliation = {
    renderMemberPayments,
    refreshOverview,
    setRoles(roles) {
      authorized = roles.some(role => ["membership_admin", "club_admin"].includes(role));
      tabs.hidden = !authorized;
      if (authorized) {
        directory.setAttribute("role", "tabpanel");
        directory.setAttribute("aria-labelledby", directoryTab.id);
        directory.tabIndex = 0;
        if (openDues) {
          openDues = false;
          selectTab(duesTab);
        }
      } else {
        overviewGeneration++;
        overviewRows = null;
        directorySnapshot = undefined;
        directory.querySelector("[data-member-payments]")?.remove();
        if (overview) {
          overview.hidden = true;
          overview.replaceChildren();
        }
        directory.removeAttribute("role");
        directory.removeAttribute("aria-labelledby");
        directory.removeAttribute("tabindex");
        selectTab(directoryTab);
        loaded = false;
        reviewGeneration++;
        reportThrough = "";
        reportForm.reset();
        reviewCutoff.textContent = "PayPal report cutoff";
        reviewResults.replaceChildren();
        reviewStatus.textContent = "";
        clear();
      }
    }
  };
})();
