import { createClient } from "https://esm.sh/@supabase/supabase-js@2.56.1";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
};
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
function serviceKey() {
  try {
    const key = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}").default;
    if (typeof key === "string" && key) return key;
  } catch { /* legacy configuration */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
}
type TemplateField = {
  key: string;
  label: string;
  description: string;
  sample: string;
  htmlKey?: string;
  listHtml?: boolean;
  exampleEmail?: boolean;
};
type TemplateDefinition = {
  alias: string;
  name: string;
  description: string;
  trigger: string;
  audience: string;
  actionPanel?: string;
  fields: TemplateField[];
};
const TEMPLATE_TESTS: Record<string, TemplateDefinition> = {
  "snhpc-membership-monthly-summary-v1": {
    alias: "snhpc-membership-monthly-summary-v1",
    name: "Monthly membership summary",
    description: "Another month of pinball is in the books! Here's a look at how our membership is shaping up. Thank you for everything you do to keep our club growing and our community thriving.",
    trigger: "Preview only · First of each month",
    audience: "Membership administrators (six currently)",
    actionPanel: "member-admin",
    fields: [
      { key: "MONTH", label: "Reporting month", description: "Reporting month for this example", sample: "December 2026" },
      { key: "MEMBERS", label: "Members covered", description: "Members covered for this example", sample: "31" },
      { key: "PREVIOUS", label: "Previous month", description: "Previous month for this example", sample: "31" },
      { key: "CHANGE", label: "Net change", description: "Net change for this example", sample: "0" },
      { key: "LINKED", label: "Linked website accounts", description: "Linked website accounts for this example", sample: "11" },
      { key: "UNLINKED", label: "Members without a website link", description: "Members without a website link for this example", sample: "20" },
      { key: "PENDING", label: "Payment groups awaiting review", description: "Payment groups awaiting review for this example", sample: "0" },
      { key: "CHECKED_THROUGH", label: "Payments checked through", description: "Payments checked through for this example", sample: "Jan 1, 2027 at 3:00 AM ET" },
    ],
  },
  "snhpc-membership-review-reminder-v1": {
    alias: "snhpc-membership-review-reminder-v1",
    name: "Membership review reminder",
    description: "A few PayPal payments couldn't be automatically categorized and could use a little human assistance. Please take a moment to review them and help us make sure they're recorded correctly. Thanks for lending a hand!",
    trigger: "Preview only · Mondays with unresolved groups, except the first of the month",
    audience: "Membership administrators",
    actionPanel: "member-admin&tab=dues",
    fields: [
      { key: "PENDING", label: "Payment groups awaiting review", description: "Payment groups awaiting review for this example", sample: "2" },
      { key: "OLDEST", label: "Oldest group", description: "Oldest group for this example", sample: "Jan 3, 2027" },
    ],
  },
  "snhpc-paypal-sync-alert-v1": {
    alias: "snhpc-paypal-sync-alert-v1",
    name: "PayPal sync alert",
    description: "Check the latest run in Operations before making membership decisions. A gap in payment data can make a current member look overdue.",
    trigger: "Preview only · When the sync fails or falls behind, including escalation",
    audience: "Club administrators",
    actionPanel: "operations&section=jobs",
    fields: [
      { key: "STATUS", label: "Sync status", description: "Sync status for this example", sample: "Delayed" },
      { key: "REASON", label: "What happened", description: "What happened for this example", sample: "PayPal timed out during the scheduled import." },
      { key: "LAST_SUCCESS", label: "Last successful import", description: "Last successful import for this example", sample: "Jan 1, 2027 at 6:00 AM ET" },
      { key: "CHECKED_THROUGH", label: "Payments checked through", description: "Payments checked through for this example", sample: "Jan 1, 2027 at 3:00 AM ET" },
    ],
  },
  "snhpc-paypal-sync-recovered-v1": {
    alias: "snhpc-paypal-sync-recovered-v1",
    name: "PayPal sync recovery",
    description: "The latest import completed successfully. You can resume reviewing dues using the updated payment history.",
    trigger: "Preview only · After a sync alert, once coverage is current again",
    audience: "Club administrators",
    actionPanel: "operations&section=jobs",
    fields: [
      { key: "RECOVERED", label: "Successful import", description: "Successful import for this example", sample: "Jan 2, 2027 at 6:00 AM ET" },
      { key: "CHECKED_THROUGH", label: "Payments checked through", description: "Payments checked through for this example", sample: "Jan 2, 2027 at 3:00 AM ET" },
      { key: "ADDED", label: "New transactions", description: "New transactions for this example", sample: "1" },
      { key: "UPDATED", label: "Updated transactions", description: "Updated transactions for this example", sample: "0" },
    ],
  },
  "snhpc-club-inbox-alert-v1": {
    alias: "snhpc-club-inbox-alert-v1",
    name: "Club Inbox alert",
    description: "A notice that a message is ready to review in Club Inbox.",
    trigger: "A new human message or reply is classified and needs review.",
    audience: "Eligible members assigned to the receiving Club Inbox mailboxes.",
    fields: [
      { key: "MAILBOX_NAMES", htmlKey: "MAILBOX_NAMES", label: "Mailbox", description: "Use Info, Support, or Webmaster. Use a comma-separated list for a message routed to multiple mailboxes.", sample: "Support" },
    ],
  },
  "snhpc-member-signup-alert-v1": {
    alias: "snhpc-member-signup-alert-v1",
    name: "New website account notice",
    description: "Informational notice for membership managers when a website account is created.",
    trigger: "A website account is created or a signed-in user creates their first profile.",
    audience: "Membership Editors, Membership Admins, and Club Administrators.",
    fields: [
      { key: "NEW_USER_NAME", htmlKey: "NEW_USER_NAME_HTML", label: "Fake user name",
        description: "A fictional display name.", sample: "Mina Arcadewell" },
      { key: "NEW_USER_EMAIL", htmlKey: "NEW_USER_EMAIL_HTML", exampleEmail: true, label: "Fake user email",
        description: "A fictional email address ending in @example.com.", sample: "mina.arcadewell@example.com" },
    ],
  },
  "snhpc-account-confirmation-reminder-v1": {
    alias: "snhpc-account-confirmation-reminder-v1",
    name: "Email confirmation reminder",
    description: "One-time reminder for a newly created account that still needs email confirmation.",
    trigger: "Eligible 24 hours after signup if the email address is still unconfirmed.",
    audience: "The new account holder.",
    fields: [],
  },
  "snhpc-member-welcome-v1": {
    alias: "snhpc-member-welcome-v1",
    name: "New member welcome",
    description: "One-time welcome after a member first signs in with a confirmed email address.",
    trigger: "The first sign-in for a verified account.",
    audience: "The new account holder.",
    fields: [],
  },
  "snhpc-member-role-granted-v1": {
    alias: "snhpc-member-role-granted-v1",
    name: "Website role granted",
    description: "Notify a member that a website role was assigned and explain its responsibilities and question contact.",
    trigger: "An explicit website role assignment is added, including as part of a role change.",
    audience: "The member granted the role.",
    fields: [
      { key: "ROLE_NAME", htmlKey: "ROLE_NAME_HTML", label: "Assigned role",
        description: "A current assignable website role name.", sample: "Games Editor" },
      { key: "ROLE_DESCRIPTION", htmlKey: "ROLE_DESCRIPTION_HTML", label: "Role responsibilities",
        description: "A concise, factual description of the role's responsibilities.", sample: "Maintain games, game images, metadata, data tools, and Pingolf targets." },
      { key: "ROLE_ACCESS_NOTE", htmlKey: "ROLE_ACCESS_NOTE_HTML", label: "Access note",
        description: "A concise note about inherited or reserved capabilities.", sample: "Normal Games upkeep; permanent deletion is reserved for Games Admin." },
    ],
  },
  "snhpc-member-role-revoked-v1": {
    alias: "snhpc-member-role-revoked-v1",
    name: "Website role revoked",
    description: "Notify a member that a website role was removed and explain how to ask the Webmaster questions.",
    trigger: "An explicit website role assignment is removed, including as part of a role change.",
    audience: "The member whose role was removed.",
    fields: [
      { key: "ROLE_NAME", htmlKey: "ROLE_NAME_HTML", label: "Removed role",
        description: "A current assignable website role name.", sample: "Games Editor" },
      { key: "ROLE_DESCRIPTION", htmlKey: "ROLE_DESCRIPTION_HTML", label: "Role responsibilities",
        description: "A concise, factual description of the role's responsibilities.", sample: "Maintain games, game images, metadata, data tools, and Pingolf targets." },
      { key: "ROLE_ACCESS_NOTE", htmlKey: "ROLE_ACCESS_NOTE_HTML", label: "Access note",
        description: "A concise note about inherited or reserved capabilities.", sample: "Normal Games upkeep; permanent deletion is reserved for Games Admin." },
    ],
  },
  "snhpc-full-access-activated-v1": {
    alias: "snhpc-full-access-activated-v1",
    name: "Full Access membership activated",
    description: "Notify a member that their Full Access membership is active, separately from website roles.",
    trigger: "The member gains active Full Access status according to their latest membership record.",
    audience: "The member whose status changed.",
    fields: [],
  },
  "snhpc-full-access-deactivated-v1": {
    alias: "snhpc-full-access-deactivated-v1",
    name: "Full Access membership deactivated",
    description: "Notify a member that their Full Access membership is inactive without implying account or role removal.",
    trigger: "The member loses active Full Access status according to their latest membership record.",
    audience: "The member whose status changed.",
    fields: [],
  },

  "snhpc-pinballmap-game-changes-v1": {
    alias: "snhpc-pinballmap-game-changes-v1",
    name: "Pinball Map game changes",
    description: "Informational notice to Games Editors and higher about games added to or removed from the club's Pinball Map location. Additions ask editors to verify metadata, add third-party links, and generate a club description.",
    trigger: "A Pinball Map import finishes with game additions or removals at the club location.",
    audience: "Website accounts with effective Games Editor access.",
    fields: [
      { key: "ADDED_GAMES", htmlKey: "ADDED_GAMES_HTML", listHtml: true, label: "Games added at the club",
        description: "A short semicolon-separated list of fictional pinball game titles.", sample: "Moonlight Rally; Orbit Wizard" },
      { key: "REMOVED_GAMES", htmlKey: "REMOVED_GAMES_HTML", listHtml: true, label: "Games removed from the club",
        description: "A short semicolon-separated list of fictional pinball game titles.", sample: "Galaxy Quest" },
    ],
  },
  "snhpc-club-note-created-v1": {
    alias: "snhpc-club-note-created-v1",
    name: "New club Note",
    description: "Informational notice grouping Notes created on the website or during one Pinball Map import.",
    trigger: "A new Note is submitted on the website or new Notes arrive in a Pinball Map import.",
    audience: "Members with an effective website volunteer role.",
    fields: [
      { key: "SOURCE_LABEL", label: "Note source", description: "The source of these fictional Notes, such as Member website or Pinball Map.", sample: "Pinball Map" },
      { key: "NOTE_1_TITLE", label: "Fake Note 1 title", description: "A fictional title for the first Note.", sample: "Right flipper sticks during multiball" },
      { key: "NOTE_1_GAME", label: "Fake Note 1 game", description: "A fictional pinball machine title.", sample: "Moonlight Rally" },
      { key: "NOTE_1_DETAILS", label: "Fake Note 1 details", description: "Short fictional details for the first Note.", sample: "The right flipper hesitates after the ball drains." },
      { key: "NOTE_2_TITLE", label: "Fake Note 2 title", description: "A second fictional Note title, showing how an import can group multiple Notes.", sample: "Start button sometimes needs a second press" },
      { key: "NOTE_2_GAME", label: "Fake Note 2 game", description: "A second fictional pinball machine title.", sample: "Orbit Wizard" },
      { key: "NOTE_2_DETAILS", label: "Fake Note 2 details", description: "Short fictional details for the second Note.", sample: "The game starts normally after a brief pause." },
      { key: "SUBMITTED_BY", label: "Fake submitter", description: "A fictional submitter label or Pinball Map.", sample: "Pinball Map" },
    ],
  },
};
const AI_MODEL = "gpt-4o-mini";
function escapeHtml(value: string): string {
  const entities: Record<string, string> = {
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
  };
  return value.replace(/[&<>"']/g, (ch) => entities[ch] || ch);
}
function isExampleEmail(value: string): boolean {
  return /^[^\s@]+@example\.com$/i.test(value);
}
function buildTemplate(definition: TemplateDefinition, values: Record<string, string>, isStaging: boolean) {
  const siteRoot = isStaging ? "https://staging.snhpinballclub.com" : "https://snhpinballclub.com";
  const variables: Record<string, string | number> = {
    SUBJECT_PREFIX: isStaging ? "[STAGING TEMPLATE TEST] " : "[TEMPLATE TEST] ",
    PREVIEW_BANNER: (isStaging ? "STAGING TEMPLATE TEST" : "TEMPLATE TEST") +
      " — sent only to the configured test inbox with fictional sample data. No member was contacted.",
    SIGNIN_URL: siteRoot + "/signin.html",
    GAMES_URL: siteRoot + "/games.html?view=all",
    EVENTS_URL: siteRoot + "/events.html",
    WEBMASTER_EMAIL: "webmaster@snhpinballclub.com",
    SUPPORT_EMAIL: "support@snhpinballclub.com",
  };
  for (const field of definition.fields) {
    variables[field.key] = values[field.key];
    if (field.htmlKey) {
      if (field.listHtml) {
        const items = values[field.key].split(/[;\n]+/).map((item) => item.trim()).filter(Boolean);
        variables[field.htmlKey] = items.length ? items.map(escapeHtml).join("<br>") : "None.";
      } else variables[field.htmlKey] = escapeHtml(values[field.key]);
    }
  }
  if (definition.actionPanel) {
    const sample: Record<string, string | number> = {
      SUBJECT_PREFIX: variables.SUBJECT_PREFIX,
      PREVIEW_BANNER: variables.PREVIEW_BANNER,
      ACTION_URL: siteRoot + "/members.html?panel=" + definition.actionPanel,
    };
    for (const field of definition.fields) sample[field.key] = escapeHtml(values[field.key]);
    return { id: definition.alias, variables: sample };
  }
  if (definition.alias === "snhpc-club-inbox-alert-v1") {
    return { id: definition.alias, variables: {
      SUBJECT_PREFIX: variables.SUBJECT_PREFIX,
      PREVIEW_BANNER: variables.PREVIEW_BANNER,
      MAILBOX_NAMES: variables.MAILBOX_NAMES,
      CLUB_INBOX_URL: siteRoot + "/members.html?panel=inbox",
    } };
  }
  if (definition.alias === "snhpc-club-note-created-v1") {
    const source = values.SOURCE_LABEL.trim();
    const submittedBy = values.SUBMITTED_BY.trim();
    const notes = [
      { title: values.NOTE_1_TITLE, game_title: values.NOTE_1_GAME, body: values.NOTE_1_DETAILS },
      { title: values.NOTE_2_TITLE, game_title: values.NOTE_2_GAME, body: values.NOTE_2_DETAILS },
    ].filter((note) => note.title || note.game_title || note.body).map((note) => ({
      ...note, submitted_by: submittedBy || "Fictional member",
      status: "Open", submitted_at: "November 18, 2026",
    }));
    variables.SOURCE_LABEL = escapeHtml(source || "Member website");
    variables.NOTE_COUNT = notes.length;
    variables.UPDATE_HEADING = notes.length === 1 ? "A new Note was added" : notes.length + " new Notes were added";
    variables.SOURCE_SUMMARY = "Source: " + escapeHtml(source || "Member website");
    variables.NOTES_HTML = notes.map((note) =>
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #d9dee7;margin-top:16px;"><tr><td style="padding:14px 16px;font-family:Arial,Helvetica,sans-serif;font-size:17px;line-height:24px;color:#14243a;font-weight:bold;">' + escapeHtml(note.title || "Untitled Note") + '</td></tr><tr><td style="padding:0 16px 14px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:21px;color:#14243a;"><strong>Game:</strong> ' + escapeHtml(note.game_title || "Club or facility") + '<br><strong>Details:</strong> ' + escapeHtml(note.body || "No details provided").replace(/\r?\n/g, "<br>") + '<br><strong>Submitted by:</strong> ' + escapeHtml(note.submitted_by) + '<br><strong>Status:</strong> Open<br><strong>Submitted:</strong> November 18, 2026</td></tr></table>'
    ).join("");
    variables.NOTES_TEXT = notes.map((note) =>
      [note.title || "Untitled Note", "Game: " + (note.game_title || "Club or facility"),
        "Details: " + (note.body || "No details provided"), "Submitted by: " + note.submitted_by,
        "Status: Open", "Submitted: November 18, 2026"].join("\n")
    ).join("\n\n");
  }
  return { id: definition.alias, variables };
}
type SampleResult = { values?: Record<string, string>; error?: string; status?: number };
async function generateSample(db: ReturnType<typeof createClient>, alias: string): Promise<SampleResult> {
  const definition = TEMPLATE_TESTS[alias];
  if (!definition) return { error: "Choose a supported email template.", status: 400 };
  const apiKey = Deno.env.get("OPENAI_PLATFORM_KEY") || "";
  if (!apiKey) return { error: "AI sample generation is not configured.", status: 409 };
  const requestedFields = definition.fields.map((field) => ({ key: field.key, description: field.description }));
  const prompt = "Make fictional sample values for this email-template test. Return one JSON object with exactly these keys and string values: " +
    JSON.stringify(requestedFields) + ". Never use real people or real contact details. Any email address must use the reserved example.com domain. " +
    "Keep examples plausible and friendly. Template context: " + definition.description;
  const inputTokens = Math.ceil((prompt.length + 220) / 3);
  const maxOutputTokens = Math.max(160, definition.fields.length * 80);
  const reservedCost = (((inputTokens * 0.15) + (maxOutputTokens * 0.60)) / 1_000_000) * 1.5;
  const { data: reservationData, error: reserveError } = await db.rpc("snh_ai_usage_reserve", {
    p_feature: "email_template_test_data", p_model: AI_MODEL, p_reserved_usd: reservedCost,
  });
  if (reserveError) return { error: "AI budget check is unavailable. Sample generation was blocked.", status: 503 };
  const reservation = typeof reservationData === "string" ? JSON.parse(reservationData) : reservationData;
  if (!reservation?.allowed) {
    return { error: "The monthly AI budget limit blocks this sample. Use the example values or contact an administrator.", status: 429 };
  }
  const settle = async (usage: { prompt_tokens?: number; completion_tokens?: number } | null, succeeded: boolean, chargeReservation = false) => {
    const actualInput = Number.isInteger(usage?.prompt_tokens) ? Number(usage?.prompt_tokens) : inputTokens;
    const actualOutput = Number.isInteger(usage?.completion_tokens) ? Number(usage?.completion_tokens) : maxOutputTokens;
    const actualCost = usage
      ? (((actualInput * 0.15) + (actualOutput * 0.60)) / 1_000_000)
      : chargeReservation ? reservedCost : 0;
    const { error } = await db.rpc("snh_ai_usage_settle", {
      p_call_id: reservation.id, p_cost_usd: actualCost,
      p_input_tokens: usage ? actualInput : 0, p_output_tokens: usage ? actualOutput : 0,
      p_succeeded: succeeded,
    });
    if (error) throw new Error("AI usage could not be recorded. Sample generation was stopped.");
  };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  let settled = false;
  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST", signal: controller.signal,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
      body: JSON.stringify({
        model: AI_MODEL,
        messages: [
          { role: "system", content: "Generate clearly fictional test data only. Return valid JSON and follow the requested field descriptions exactly." },
          { role: "user", content: prompt },
        ],
        response_format: { type: "json_object" },
        max_tokens: maxOutputTokens,
        temperature: 0.8,
      }),
    });
    const result = await response.json().catch(() => ({}));
    const usage = result?.usage || null;
    if (!response.ok) {
      await settle(usage, false, !usage && response.status >= 500);
      settled = true;
      return {
        error: response.status === 429 ? "OpenAI rate or account limit reached. Use the example values or try again later."
          : response.status === 401 || response.status === 403 ? "OpenAI authentication failed. Check server configuration."
          : "Could not generate sample data. Use the example values or try again.",
        status: 502,
      };
    }
    const raw = result?.choices?.[0]?.message?.content;
    const parsed = typeof raw === "string" ? JSON.parse(raw) : null;
    const values: Record<string, string> = {};
    for (const field of definition.fields) {
      const value = parsed?.[field.key];
      if (typeof value !== "string" || !value.trim() || value.length > 100) {
        await settle(usage, false, !usage); settled = true;
        return { error: "The sample generator returned unusable data. Use the example values or try again.", status: 502 };
      }
      values[field.key] = value.trim();
    }
    if (definition.fields.some((field) => field.exampleEmail && !isExampleEmail(values[field.key] || ""))) {
      await settle(usage, false, !usage); settled = true;
      return { error: "The sample generator returned an email outside the reserved example.com domain. Use the example values or try again.", status: 502 };
    }
    await settle(usage, true, !usage); settled = true;
    return { values };
  } catch {
    if (!settled) {
      try { await settle(null, false, true); } catch { /* Keep an unsettled reservation counted. */ }
    }
    return { error: controller.signal.aborted ? "Sample generation timed out. Use the example values or try again." : "Could not generate sample data. Use the example values or try again.", status: 502 };
  } finally { clearTimeout(timeout); }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return json({ error: "POST required" }, 405);
  try {
    const bearer = req.headers.get("Authorization") || "";
    if (!bearer.startsWith("Bearer ")) return json({ error: "Sign in required" }, 401);
    const url = Deno.env.get("SUPABASE_URL") || "";
    const key = serviceKey();
    if (!url || !key) return json({ error: "Template tester is not configured." }, 503);
    const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: auth, error: authError } = await db.auth.getUser(bearer.slice(7));
    if (authError || !auth.user) return json({ error: "Invalid session" }, 401);
    const roles = await db.from("members").select("id,member_roles!inner(role_slug)")
      .eq("user_id", auth.user.id).eq("member_roles.role_slug", "club_admin").limit(1);
    if (roles.error || !roles.data?.length) return json({ error: "Club administrator access required" }, 403);
    const body = await req.json();
    const action = body && typeof body.action === "string" ? body.action : "";
    const testEmail = (Deno.env.get("NOTIFICATION_TEST_EMAIL") || "").trim();
    if (action === "configuration") {
      return json({
        configured: Boolean(testEmail && Deno.env.get("RESEND_API_KEY") && Deno.env.get("NOTIFICATION_FROM")?.trim()),
        test_email: testEmail || null,
        ai_sample_configured: Boolean(Deno.env.get("OPENAI_PLATFORM_KEY")),
        templates: Object.values(TEMPLATE_TESTS).map((item) => ({
          alias: item.alias, name: item.name, description: item.description,
          trigger: item.trigger, audience: item.audience,
          fields: item.fields.map(({ key, label, description, sample }) => ({ key, label, description, sample })),
        })),
      });
    }
    if (action === "generate_sample") {
      const alias = typeof body.alias === "string" ? body.alias : "";
      const result = await generateSample(db, alias);
      if (result.error) return json({ error: result.error }, result.status || 502);
      return json({ values: result.values });
    }
    if (action === "send_test") {
      const alias = typeof body.alias === "string" ? body.alias : "";
      const definition = TEMPLATE_TESTS[alias];
      if (!definition) return json({ error: "Choose a supported email template." }, 400);
      const resendKey = Deno.env.get("RESEND_API_KEY") || "";
      const from = (Deno.env.get("NOTIFICATION_FROM") || "").trim();
      if (!testEmail || !resendKey || !from) return json({ error: "Template testing is unavailable until the test inbox, sender, and Resend key are configured." }, 409);
      const incoming = body.variables && typeof body.variables === "object" && !Array.isArray(body.variables)
        ? body.variables as Record<string, unknown> : {};
      const values: Record<string, string> = {};
      for (const field of definition.fields) {
        const raw = incoming[field.key];
        const value = typeof raw === "string" ? raw.trim() : "";
        if (!value || value.length > 100) return json({ error: "Enter a value of 1 to 100 characters for " + field.label + "." }, 400);
        if (field.exampleEmail && !isExampleEmail(value)) return json({ error: "Sample email values must use the reserved example.com domain." }, 400);
        values[field.key] = value;
      }
      const userDb = createClient(url, key, {
        global: { headers: { Authorization: bearer } }, auth: { persistSession: false, autoRefreshToken: false },
      });
      const audit = await userDb.rpc("snh_begin_email_template_test", {
        p_alias: alias, p_name: definition.name, p_ai_sample_used: body.aiSampleUsed === true,
      });
      if (audit.error || !audit.data) return json({ error: "Could not record the email test request." }, 503);
      const isStaging = new URL(url).hostname === "eptbdrwmcwogxcjleudv.supabase.co";
      const template = buildTemplate(definition, values, isStaging);
      const subject = alias === "snhpc-club-inbox-alert-v1"
        ? template.variables.SUBJECT_PREFIX + "Club " + values.MAILBOX_NAMES + ": Question about visiting the club"
        : undefined;
      let outcome: "submitted" | "rejected" | "unknown" = "unknown";
      let providerId: string | null = null;
      try {
        const response = await fetch("https://api.resend.com/emails", {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
          headers: {
            Authorization: "Bearer " + resendKey,
            "Content-Type": "application/json",
            "Idempotency-Key": "template-test-" + audit.data,
          },
          body: JSON.stringify({ from, to: [testEmail], reply_to: "support@snhpinballclub.com", subject, template }),
        });
        if (response.ok) {
          outcome = "submitted";
          const receipt = await response.json().catch(() => null);
          if (typeof receipt?.id === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(receipt.id)) {
            providerId = receipt.id;
          }
        } else if (response.status >= 400 && response.status < 500) {
          outcome = "rejected";
        }
      } catch {
        // A network failure does not establish whether Resend accepted the request.
      }

      const result = await db.rpc("snh_finish_email_template_test", {
        p_id: audit.data, p_outcome: outcome, p_provider_id: providerId,
      });
      if (outcome === "submitted") {
        const message = result.error || result.data !== true
          ? "Resend accepted the test, but the audit outcome could not be recorded."
          : "Resend accepted the test for the configured test inbox.";
        return json({ ok: true, message });
      }
      if (outcome === "rejected") {
        return json({ error: "Resend rejected the template test. Check the template and sender configuration." }, 502);
      }
      return json({ error: "The submission outcome is unknown. Check Resend logs before retrying." }, 503);
    }
    return json({ error: "Unknown template tester action." }, 400);
  } catch {
    return json({ error: "Template tester could not complete the request." }, 500);
  }
});
