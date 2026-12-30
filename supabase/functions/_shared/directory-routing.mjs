const production = "https://dawypferbucqanrkcdkj.supabase.co";
const rulesPath = "/zones/6416f7358946cbc778fb87020ba75152/email/routing/rules";
const addressesPath = "/accounts/cec661cef5e8825cee6367698fa4b172/email/routing/addresses";
const lower = value => value?.trim().toLowerCase();

export function planRoute(row, rules, destinations) {
  const {address, destination, rule, shared} = row;
  const matches = rules.filter(r => r.matchers.some(m => lower(m.value) === address));
  const current = matches[0];
  const action = current?.actions[0];
  const held = rule && rules.find(r => r.id === rule);
  if (matches.length > 1 || (held && held !== current) || (current &&
    (current.matchers.length !== 1 || current.matchers[0].type !== "literal" ||
     current.matchers[0].field !== "to" || current.actions.length !== 1 ||
     action.type !== "forward" || action.value?.length !== 1))) return "conflict";

  const same = destination && current?.enabled && lower(action.value[0]) === destination;
  const target = destinations.find(d => lower(d.email) === destination);
  if (same && target?.verified) return current.id === rule ? "active" : "adopt";
  // Shared inboxes are monitored only. Never take over a mismatched rule.
  if (shared || (current && current.id !== rule)) return "conflict";
  if (!destination) return current ? "remove" : row.enabled ? "ineligible" : "disabled";
  if (!target?.verified) return current ? "remove" : target ? "pending" : "verify";
  return current ? "update" : "create";
}

export function provider(token, request = fetch) {
  async function call(path, method = "GET", body) {
    const response = await request("https://api.cloudflare.com/client/v4" + path, {
      method, headers: {Authorization: "Bearer " + token, "Content-Type": "application/json"},
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(7000), redirect: "error"
    });
    if (!response.ok) throw Error("Routing provider unavailable");
    const data = await response.json();
    if (!data.success) throw Error("Routing provider rejected request");
    return data;
  }
  async function list(path) {
    const rows = [];
    for (let page = 1; page <= 50; page++) {
      const {result, result_info: info} = await call(path + "?per_page=100&page=" + page);
      if (!Array.isArray(result)) throw Error("Invalid inventory");
      rows.push(...result);
      if (info?.total_count != null ? rows.length >= info.total_count : result.length < 100) return rows;
    }
    throw Error("Incomplete routing inventory");
  }
  return {
    rules: () => list(rulesPath),
    destinations: () => list(addressesPath),
    verify: email => call(addressesPath, "POST", {email}),
    remove: id => call(rulesPath + "/" + encodeURIComponent(id), "DELETE"),
    forward: (id, address, destination) => call(rulesPath + (id ? "/" + encodeURIComponent(id) : ""),
      id ? "PUT" : "POST", {name: "Club " + address.split("@")[0], enabled: true, priority: 0,
        matchers: [{type:"literal", field:"to", value:address}], actions:[{type:"forward", value:[destination]}]})
  };
}

function hasDrop(rules) {
  return rules.some(r => r.enabled && r.matchers.length === 1 && r.matchers[0].type === "all" &&
    r.actions.length === 1 && r.actions[0].type === "drop");
}

// Operate on one alias only. Never reconcile other routes or remove account destinations.
export async function deleteAlias(db, address, revision, actor, env, request = fetch) {
  const url = env.get("SUPABASE_URL");
  const owner = crypto.randomUUID();
  const started = Date.now();
  const rows = await rpc(db, "snapshot", {p_owner:owner});
  let deleted = false;
  try {
    const row = rows.find(r => r.address === address);
    if (!row || row.shared || !revision || row.revision !== revision) throw Error("Alias changed");
    if (url === production) {
      const token = env.get("CF_EMAIL_ROUTING_TOKEN");
      if (!token) throw Error("Missing routing token");
      const api = provider(token, request);
      const disabled = {...row, enabled:false, destination:null};
      let rules = await api.rules();
      if (!hasDrop(rules)) throw Error("Unsafe catch-all");
      if (planRoute(disabled, rules, []) === "remove") {
        if (Date.now() - started > 48000) throw Error("Routing lease expiring");
        await api.remove(row.rule);
        rules = await api.rules();
      }
      if (!hasDrop(rules) || planRoute(disabled, rules, []) !== "disabled") throw Error("Rule conflict");
    } else if (url !== "https://eptbdrwmcwogxcjleudv.supabase.co") {
      throw Error("Unknown environment");
    }
    await rpc(db, "delete_alias", {p_owner:owner, p_address:address, p_revision:revision,
      p_rule:row.rule ?? null, p_actor:actor});
    deleted = true;
  } finally {
    if (!deleted) await rpc(db, "finish", {p_owner:owner, p_results:[]});
  }
}

export async function reconcileRoutes(rows, api, apply, stillCurrent = async () => true, notify) {
  let [rules, destinations] = await Promise.all([api.rules(), api.destinations()]);
  const results = [];
  const drop = hasDrop(rules);
  for (const row of rows) {
    const {address,destination} = row;
    let rule = row.rule;
    let status = planRoute(row, rules, destinations);
    // A previous request may have committed even if the provider response timed out.
    let announce = ["pending", "notice_retry", "error", "revocation", "queued"].includes(row.status);
    try {
      if (!drop) status = "unsafe";
      else if (apply && status === "adopt") {
        rule = rules.find(r => lower(r.matchers[0].value) === address).id;
        status = "active";
      } else if (apply && ["remove","verify","create","update"].includes(status)) {
        if (!await stillCurrent(row)) throw Error("Directory changed");
        if (status === "remove") {
          await api.remove(rule);
          rules = await api.rules();
          if (rules.some(r => r.id === rule)) throw Error("Removal not confirmed");
          rule = null;
          status = planRoute({...row,rule},rules,destinations);
        }
        if (status === "verify") {
          if (notify) {
            try {
              await notify(row, "intro");
            } catch {
              status = "intro_retry";
              throw Error("Introduction not confirmed");
            }
            if (!await stillCurrent(row)) throw Error("Directory changed");
          }
          await api.verify(destination);
          destinations.push({email:destination,verified:null});
          status = "pending";
        } else if (status === "create" || status === "update") {
          const {result} = await api.forward(status === "update" ? rule : null, address, destination);
          rule = result.id;
          rules = await api.rules();
          status = planRoute({...row,rule},rules,destinations);
          if (status !== "active") throw Error("Not confirmed");
          announce = true;
        }
      }
    } catch {
      if (status !== "intro_retry") status = rule && ["remove","update"].includes(status) ? "revocation" : "error";
    }
    if (apply && notify && !row.shared && status === "active" && announce) {
      try {
        await notify(row, "active");
      } catch {
        // Never undo a verified route because Resend is temporarily unavailable.
        status = "notice_retry";
      }
    }
    results.push({address,rule,status, ...(row.revision ? {revision:row.revision} : {})});
  }
  return results;
}

async function rpc(db, name, args) {
  const {data,error} = await db.rpc("snh_routing_" + name,args);
  if (error || !data) throw Error("Routing sync unavailable or already running");
  return data;
}

export async function sendAliasNotice(db, owner, env, row, kind, request = fetch) {
  const key = env.get("RESEND_API_KEY");
  const from = env.get("NOTIFICATION_FROM")?.trim();
  if (!owner || !from || !key || row.shared || !row.enabled || !row.destination ||
      env.get("SUPABASE_URL") !== production || !["intro","active"].includes(kind)) {
    throw Error("Alias notice unavailable");
  }
  const args = {p_owner:owner, p_address:row.address, p_destination:row.destination,
    p_revision:row.revision, p_kind:kind};
  const notice = await rpc(db, "notice", args);
  if (notice.accepted) return;
  const response = await request("https://api.resend.com/emails", {
    method:"POST", redirect:"error", signal:AbortSignal.timeout(7000),
    headers:{Authorization:"Bearer " + key, "Content-Type":"application/json",
      "Idempotency-Key":"club-alias-notice/" + notice.id},
    body:JSON.stringify({from, to:[row.destination], reply_to:"support@snhpinballclub.com",
      template:{id:"snhpc-alias-" + kind + "-v1", variables:{CLUB_ADDRESS:row.address}}})
  });
  const id = response.ok && (await response.json()).id;
  if (!id) throw Error("Resend did not accept notice");
  await rpc(db, "notice", {...args,p_provider:id});
}

export async function syncRoutes(db, apply, env = Deno.env) {
  const token = env.get("CF_EMAIL_ROUTING_TOKEN");
  if (env.get("SUPABASE_URL") !== production || !token) throw Error("Routing is not configured");
  const owner = apply ? crypto.randomUUID() : null;
  const started = Date.now();
  const rows = await rpc(db,"snapshot",{p_owner:owner});
  let results = [];
  try {
    results = await reconcileRoutes(rows, provider(token), apply, async row => {
      if (Date.now() - started > 48000) return false;
      const latest = await rpc(db,"snapshot",{p_owner:null});
      return latest.some(r => r.address === row.address && r.revision === row.revision &&
        r.destination === row.destination && r.enabled === row.enabled);
    }, (row,kind) => sendAliasNotice(db,owner,env,row,kind));
    for (const result of results) {
      if (["unsafe","conflict","error","revocation","intro_retry","notice_retry"].includes(result.status)) {
        console.warn("directory_routing", result.address, result.status);
      }
    }
    return Object.fromEntries(results.map(r => [r.address,r.status]));
  } finally {
    if (owner) await rpc(db,"finish",{p_owner:owner,p_results:results});
  }
}
