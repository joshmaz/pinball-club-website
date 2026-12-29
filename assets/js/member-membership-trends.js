(function () {
  "use strict";
  const metrics = [
    ["account_count", "Registered accounts", "●", "blue", "none"],
    ["basic_count", "Basic Members", "■", "gold", "7 3"],
    ["full_access_count", "Full Access Members", "▲", "green", "none"],
    ["volunteer_count", "Website Volunteers", "◆", "purple", "3 3"],
    ["unverified_count", "Unverified accounts without Full Access", "✚", "red", "8 3 2 3"]
  ];
  const day = 86400000;
  const time = row => Date.parse(row.snapshot_date + "T00:00:00Z");
  const week = row => time(row) - (new Date(time(row)).getUTCDay() + 6) % 7 * day;
  const present = value => value != null && Number.isFinite(Number(value));
  function today() {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", year: "numeric", month: "numeric", day: "numeric"
    }).formatToParts(new Date());
    const get = type => Number(parts.find(p => p.type === type).value);
    return Date.UTC(get("year"), get("month") - 1, get("day"));
  }
  function add(tag, text, parent, css) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (css) node.className = css;
    return parent.appendChild(node);
  }
  function svg(parent, tag, attrs, text) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (text != null) node.textContent = text;
    return parent.appendChild(node);
  }

  // One authorized request per overview refresh. The chart shares it with the cards.
  let request;
  // Preview the controls on empty staging without writing mock snapshots.
  // The disclosure can open before the account cards load, or on a retry.
  // A subsequent overview refresh regenerates the sample from staging counts.
  function sampleHistory(stats = { account_count: 24, basic_count: 14, full_access_count: 9, volunteer_count: 5 }) {
    const end = today();
    const lastSunday = end - new Date(end).getUTCDay() * day;
    const rows = [];
    for (let i = 48; i >= 0; i--) {
      if (i === 17) continue; // Exercise a missing week.
      const date = i ? lastSunday - (i - 1) * 7 * day : end;
      if (date === end && i === 1) continue;
      const basic = Math.max(0, Number(stats.basic_count) + Math.round(2 * Math.sin(i / 4)));
      const full = Math.max(0, Number(stats.full_access_count) - Math.ceil(i / 16));
      const unverified = i ? Math.floor(i / 5) % 3 : Math.max(0, stats.account_count - basic - full);
      const total = basic + full + unverified;
      rows.push({
        snapshot_date: new Date(date).toISOString().slice(0, 10),
        account_count: total, basic_count: basic, full_access_count: full,
        volunteer_count: Math.min(total, Math.max(0, stats.volunteer_count - Math.floor(i / 20))),
        unverified_count: unverified
      });
    }
    return rows;
  }

  async function fetchRows(stats) {
    const result = await window.snhSupabase.rpc("snh_get_membership_trends");
    if (result.error || !Array.isArray(result.data)) throw new Error("History unavailable");
    const staging = (window.SNH_CONFIG?.supabaseUrl || window.snhSupabase.supabaseUrl || "")
      .startsWith("https://eptbdrwmcwogxcjleudv.supabase.co");
    if (staging && !result.data.length) return { rows: sampleHistory(stats), sample: true };
    return { rows: result.data, sample: false };
  }
  async function refresh(cards, stats, root, expanded) {
    request = fetchRows(stats);
    const current = request;
    if (expanded) void render(root);
    else root.replaceChildren();
    try {
      const { rows, sample } = await current;
      if (current !== request) return;
      const target = today() - 30 * day;
      const distance = row => Math.abs(time(row) - target);
      const prior = rows.filter(row => distance(row) <= 3 * day).sort((a,b) => distance(a) - distance(b))[0];
      if (!prior) return;
      const date = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(time(prior));
      metrics.slice(0, 4).forEach(([key], i) => {
        if (!cards.children[i] || !present(stats[key]) || !present(prior[key])) return;
        const delta = stats[key] - prior[key];
        const change = delta === 0 ? "No change" : (delta > 0 ? "+" : "−") + Math.abs(delta);
        add("small", (sample ? "Sample · " : "") + change + " since " + date, cards.children[i], "trend-change");
      });
    } catch {
      if (request === current) request = null;
    }
  }

  function chart(root, rows) {
    const controls = add("fieldset", "", root, "trend-controls");
    add("legend", "Compare website accounts", controls);
    const boxes = metrics.map(([, name, symbol, color], i) => {
      const label = add("label", "", controls);
      const box = add("input", "", label);
      box.type = "checkbox";
      box.checked = i < 3;
      add("span", symbol, label, "trend-" + color).setAttribute("aria-hidden", "true");
      add("span", name, label);
      box.addEventListener("change", draw);
      return box;
    });
    const all = add("button", "Show all", controls, "club-button");
    all.type = "button";
    all.addEventListener("click", () => {
      boxes.forEach(box => { box.checked = true; });
      draw();
    });
    const pane = add("div", "", root, "trend-plot");
    const detail = add("div", "", root, "trend-detail");
    const label = add("label", "Snapshot ", detail);
    const select = add("select", "", label);
    rows.forEach((row, i) => { add("option", row.snapshot_date, select).value = String(i); });
    const readout = add("div", "", detail, "trend-values");
    readout.setAttribute("role", "status");
    let index = rows.length - 1;
    let visible, cursor;
    const date = new Date(today());
    const boundary = i => Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 11 + i, 1);
    const x = ms => 48 + 648 * (ms - boundary(0)) / (boundary(12) - boundary(0));
    function show(i) {
      index = i;
      select.value = String(i);
      cursor.setAttribute("x", x(time(rows[i])) - 4);
      readout.replaceChildren();
      for (const [key, name, symbol, color] of visible) {
        const item = add("span", "", readout);
        add("span", symbol, item, "trend-" + color).setAttribute("aria-hidden", "true");
        add("span", " " + name + " " + (rows[i][key] ?? "—"), item);
      }
    }
    select.addEventListener("change", () => show(Number(select.value)));
    function draw() {
      pane.replaceChildren();
      visible = metrics.filter((_, i) => boxes[i].checked);
      detail.hidden = !visible.length;
      if (!visible.length) {
        add("p", "Choose at least one metric or select Show all.", pane);
        return;
      }
      const max = Math.max(1, ...visible.flatMap(([key]) => rows.map(r => r[key]).filter(present)));
      const y = n => 190 - 162 * n / max;
      const plot = svg(pane, "svg", {
        viewBox: "0 0 720 230", width: "100%", role: "img",
        "aria-label": visible.map(m => m[1]).join(", ") +
          ". X axis: date with monthly divisions. Y axis: number of accounts. Choose a snapshot below for exact counts."
      });
      for (const n of new Set([0, Math.ceil(max / 2), max])) {
        svg(plot, "text", { x: 38, y: y(n) + 4, "text-anchor": "end", fill: "currentColor" }, n);
      }
      const month = new Intl.DateTimeFormat("en", { month: "short", year: "2-digit", timeZone: "UTC" });
      for (let m = 0; m <= 12; m++) {
        const pos = x(boundary(m));
        svg(plot, "line", { x1: pos, x2: pos, y1: 20, y2: 195, stroke: "currentColor", opacity: .18 });
        if (m < 12) svg(plot, "text", { x: pos + 27, y: 216, "text-anchor": "middle", fill: "currentColor" }, month.format(boundary(m)));
      }
      cursor = svg(plot, "rect", { width: 8, height: 180, y: 18, fill: "currentColor", opacity: .14 });
      for (const [key, name, symbol, color, dash] of visible) {
        const group = svg(plot, "g", { class: "trend-" + color });
        rows.forEach((row, i) => {
          if (!present(row[key])) return;
          const px = x(time(row)), py = y(row[key]), prev = rows[i - 1];
          if (prev && present(prev[key]) && week(row) - week(prev) === 7 * day) {
            svg(group, "path", {
              d: "M" + x(time(prev)) + " " + y(prev[key]) + " L" + px + " " + py,
              stroke: "currentColor", "stroke-width": 2, "stroke-dasharray": dash, fill: "none"
            });
          }
          const marker = svg(group, "text", { x: px, y: py, "text-anchor": "middle",
            "dominant-baseline": "central", fill: "currentColor", class: "trend-marker" }, symbol);
          svg(marker, "title", {}, row.snapshot_date + " · " + name + " " + row[key]);
        });
      }
      rows.forEach((row, i) => {
        const hit = svg(plot, "rect", { x: x(time(row) - 3.5 * day), y: 15, height: 185,
          width: x(time(row) + 3.5 * day) - x(time(row) - 3.5 * day), fill: "transparent" });
        hit.addEventListener("pointerenter", () => show(i));
        hit.addEventListener("click", () => show(i));
      });
      show(index);
      pane.scrollLeft = pane.scrollWidth;
    }
    draw();
  }

  async function render(root) {
    root.replaceChildren();
    add("p", "Loading membership history…", root);
    const current = request ||= fetchRows();
    try {
      const { rows, sample } = await current;
      if (current !== request) return;
      root.replaceChildren();
      if (!rows.length) {
        add("p", "History will begin with the next daily snapshot at 4 a.m. Eastern. Earlier membership totals are not available.", root);
        return;
      }
      if (sample) add("p", "Staging preview · Weekly counts and comparisons use sample history. The account totals above are live staging counts.", root);
      chart(root, rows);
      add("p", (sample ? "Latest sample " : "Latest snapshot ") + rows.at(-1).snapshot_date +
        ". Each week uses the last available 4 a.m. Eastern snapshot from Monday through Sunday. The current week and month are partial. Gaps indicate missing weeks. Volunteers can also be members.", root, "trend-note");
      const details = add("details", "", root);
      add("summary", "View weekly counts", details);
      const table = add("table", "", add("div", "", details, "trend-table"), "members-admin-table");
      add("caption", "Weekly membership counts", table);
      const head = add("tr", "", add("thead", "", table));
      for (const title of ["Snapshot date", ...metrics.map(m => m[1])]) add("th", title, head).scope = "col";
      const body = add("tbody", "", table);
      for (const row of rows) {
        const tr = add("tr", "", body);
        add("th", row.snapshot_date, tr).scope = "row";
        for (const [key] of metrics) add("td", String(row[key] ?? "—"), tr);
      }
    } catch {
      if (request && current !== request) return;
      request = null;
      root.replaceChildren();
      add("p", "Membership history could not be loaded. Close and reopen this section to retry.", root);
    }
  }
  window.SNHMembershipTrends = { render, refresh };
})();
