# Email (Resend + Supabase Auth)

Transactional email for the club site runs through **Resend**, with **Supabase Auth** as the primary sender for member-facing auth mail (password reset, signup confirmation, etc.).

Public contact address on the website: **support@snhpinballclub.com**.

## Architecture

```
Browser (signin.html, etc.)
   ↓ Supabase Auth API
Supabase Auth (custom SMTP)
   ↓ smtp.resend.com
Resend
   ↓
Member inbox

Optional: local/Edge Function scripts
   ↓ Resend HTTP API (RESEND_API_KEY)
Resend
```

Two separate integration paths share the same Resend account and API key:

| Path | Purpose | Where configured |
|------|---------|------------------|
| **Supabase Auth SMTP** | Password reset, signup confirm, magic links | Supabase Dashboard → Authentication → Email → SMTP Settings |
| **Resend API** | One-off or app-triggered mail (scripts and deployed Edge Functions) | `.env` locally; `supabase secrets set` for hosted functions |

## App notifications

`20260924130000_notification_foundation.sql` adds a private-to-clients outbox.
`20260925020000_queue_notifications_from_auth_signup.sql` connects it to the
Auth account-creation function, which creates a member before a signed-in session
exists. New Auth accounts (including accounts created through Auth administration)
and signed-in users creating their first profile queue one signup alert
for each existing account with `membership_editor`, `membership_admin`, or
`club_admin`. Profile edits and direct member-table imports do not queue alerts.
The migration does not backfill accounts created before it was applied; test with
a fresh account after deployment. At least one existing eligible recipient must
have a valid email address.
Duplicate role assignments do not create duplicate alerts. The notice describes
the website account and does not imply paid membership.

The `notification-dispatch` Edge Function reads the outbox and sends through
Resend. It requires an independent `NOTIFICATION_DISPATCH_SECRET` header. Its
default mode is `preview`, which reports a safe summary of the
oldest pending message (kind, subject, queued time, and whether it is currently
eligible for live delivery). It does not expose the message body or recipient
in job history and does not consume the queue. `test` sends a synthetic test
message only to `NOTIFICATION_TEST_EMAIL`; it does not read or change the
outbox. Each test run sends another copy to that test destination. Staging test
messages use a `[STAGING TEST]` subject prefix and a visible staging note in
the body; live delivery is rejected in staging before any queued message is
claimed. Production test messages use `[TEST]`.
`live` is selected with `NOTIFICATION_DELIVERY_MODE=live`. Claims are
serialized in Postgres and reserve capacity for in-flight sends, enforcing a
maximum of ten messages per run and 100 per rolling 24-hour window across
repeated or concurrent runs. Operations shows remaining capacity and
pending/expired counts. Staging rejects live mode. Live sends go to the queued
recipient and record the provider ID or a safe error summary. Recipient
authorization occurs only at enqueue, using the canonical effective Membership
Editor role. Removing a qualifying role afterward does not suppress already
queued mail; removing it before the next signup prevents new mail for that
recipient. Both sending limits leave unclaimed messages pending. Queued app
messages can wait for their first attempt across capacity delays. The first
claim starts a 24-hour retry window and subsequent attempts keep the same
deadline and Resend idempotency key. A job with an active lease can record its
in-flight result after the deadline. Pending retries whose deadline has passed
become visible failures during queued dispatch, even when the rolling budget is exhausted.

Confirmation reminders become eligible 24 hours after signup and can wait for
their first attempt across capacity delays. Before sending, the dispatcher
cancels the reminder if Supabase Auth shows the email is confirmed. The first
claim starts the same 24-hour retry window as for other queued notifications.
The migration removes the old deadline from never-attempted pending reminders.
Previously attempted messages retain their deadlines, and failed and canceled
rows retain their status. Supabase Auth SMTP delivery is separate.

### Member account onboarding

Two one-time member emails use the private outbox and Resend templates:

- `member_confirmation_reminder` is queued when a new Auth account is created,
  for delivery after 24 hours. Immediately before sending, the dispatcher checks
  Auth again and cancels the reminder if the email has been confirmed.
- `member_welcome` is queued only on a verified account's first sign-in, using
  the Auth user's first `last_sign_in_at` update. Existing accounts are not
  backfilled and repeat sign-ins do not queue another welcome.

The reminder links back to sign-in and gives an explicit **Resend Confirmation
Email** action. It also explains how to reset a password after confirming.
The welcome message is the same for everyone; it links to the Games and Events
pages, acknowledges people who have been active in the club before joining
online, and includes the conditional Full Access information. It does not branch
on membership history or send marketing announcements.

The dispatcher runs every 10 minutes through pg_cron. Scheduler calls use a dedicated
header and matching Vault secret `snh_notification_dispatch_scheduler_secret`;
the Edge Function secret remains `NOTIFICATION_DISPATCH_SECRET`. Scheduled
calls do not send synthetic messages when delivery mode is `test`.

`queue_test` runs only on staging, both on the 10-minute schedule and when an
administrator chooses **Run queue test** in Operations → Jobs. It processes
real staging outbox rows through the same delivery lifecycle as `live`.
The dispatcher requires a single valid `NOTIFICATION_TEST_EMAIL` address before
processing the queue and sends every queued email solely to that address.
Original recipients remain on the outbox for eligibility and administrator
review. Resend retries use an idempotency key derived from the job ID with a
staging prefix. Operations records the run as `queue_test` and counts successful
sends toward the staging budget. Production rejects `queue_test`, and staging
rejects `live`.

New Note creation notices use the `club_note_created` queue kind and the
`snhpc-club-note-created-v1` Resend template. A Note submitted through the site
queues one message per distinct email held by a member with any effective
website volunteer role. A Pinball Map import groups all newly imported Notes
from that run into one message per recipient; previously imported submissions
are skipped, so repeat imports do not repeat Note alerts. Changes to existing
Notes do not send another notice. The template tester includes a grouped,
fictional two-Note example.


### Role and Full Access changes

The `20261120180000_member_role_membership_change_notifications.sql`
migration queues four transactional notices for the affected member:

- `member_role_granted` and `member_role_revoked` fire only when an explicitly
  assigned role is added, removed, or changed. Messages describe the assigned
  role and its responsibilities; inherited role capabilities and derived
  Website Volunteer status do not create separate messages. Role questions go
  to the Webmaster at `webmaster@snhpinballclub.com`.
- `full_access_activated` and `full_access_deactivated` fire only when a
  member's latest membership record crosses the `active` boundary (using the same latest-record rule as Full Access authorization). A no-op status update does
  not queue mail. These notices do not change or imply any website role.
  Membership questions go to `support@snhpinballclub.com`.

Only future database changes are queued; there is no backfill. A valid email on
the affected member profile is required. The messages use the Resend templates
`snhpc-member-role-granted-v1`, `snhpc-member-role-revoked-v1`,
`snhpc-full-access-activated-v1`, and
`snhpc-full-access-deactivated-v1`. They are registered in the Email template
tester and follow the dispatcher delivery safeguards.

Member Management uses `snh_save_member_roles` from
`20261229232205_batch_member_roles.sql`. Each save with effective changes
queues one plain-text `member_roles_changed` summary through the dispatcher.
The event key ends with the same UUID stored in `audit_log.metadata.role_save_id`
on each grant and revocation. An invalid recipient or queue failure rolls back
the entire save. Individual writes outside this RPC retain the notices above.

## Activation

1. Apply the migration and deploy `notification-dispatch` with its configured
   `verify_jwt = false` setting. Until the dispatcher is deployed and called,
   the migration only queues messages.
2. Publish the `snhpc-member-signup-alert-v1`,
   `snhpc-account-confirmation-reminder-v1`, `snhpc-member-welcome-v1`,
   `snhpc-member-role-granted-v1`, `snhpc-member-role-revoked-v1`,
   `snhpc-full-access-activated-v1`, and
   `snhpc-full-access-deactivated-v1` templates in Resend. Confirm the API key
   configured for each project can access them.
3. Configure project-specific Edge Function secrets:
   `NOTIFICATION_DISPATCH_SECRET` (a unique, random high-entropy value per
   project), `RESEND_API_KEY` (Sending access, restricted to the verified
   sending domain), `NOTIFICATION_FROM` (a sender on the verified domain),
   and `NOTIFICATION_TEST_EMAIL` (a single controlled test mailbox).
   For the scheduled caller, store the exact `NOTIFICATION_DISPATCH_SECRET`
   value in Vault as `snh_notification_dispatch_scheduler_secret`; use the
   existing project URL and anon-key Vault entries for transport headers.
4. In Operations → Messaging, inspect queued content and use **Send preview**
   on a staging item to receive the rendered template at the configured test
   inbox. The item remains pending and its intended recipient is not contacted.
   Use **Send test email** separately to verify the dispatcher with a synthetic
   message. Repeated test runs send additional copies to the test destination.
5. Keep delivery mode at `preview` by default. Activate staging `queue_test`
   separately after review. Enable production `live` only after staging queue
   testing and production configuration review are complete. Scheduled
   dispatch runs every 10 minutes; `test` mode skips synthetic sends. The deployed staging cron job is currently named `notification-dispatch-hourly` despite its ten-minute schedule. Keep dispatch secrets out of browser code and public build variables.

### Queue review and staging cleanup

Operations → Messaging can expand **Preview message** to show the queued text and recipient. This content can include member names and email addresses, so it is available only to Club Administrators. Pending messages can be canceled individually. In staging, **Clear staging pending queue** cancels all pending messages in that project; it does not send them or affect messages already being sent. These actions leave canceled records visible in history and write an Operations audit entry.

Club Administrators can also send a copy of a pending staging message to `NOTIFICATION_TEST_EMAIL`. The subject is prefixed with `[STAGING PREVIEW]` and the body identifies it as a test copy. This action is staging-only, leaves the queue item pending, does not contact its intended recipient, and records an Operations audit entry. It requires the staging test address, Resend API key, and sender to be configured.

The Pinball Map game-change notice uses the published Resend template alias
`snhpc-pinballmap-game-changes-v1`. On each completed Pinball Map import, the
database compares the imported club-location status with the prior game state.
A transition to listed at the club or away from the club queues one grouped
notice for members with effective `games_editor` access or higher. Repeated,
unchanged imports do not queue another notice. Removed games remain in the
website catalog and history. The notice gives editors the Games Management link
and asks them to verify metadata, add or confirm third-party links, and generate
the club description for additions. Queueing is tied to import-run completion,
including a run that committed catalog changes before a later stage failed.

Auth account creation queues a durable `member_signup` alert even if the user never finishes a profile. Both ordinary signups and Auth admin inserts (including preconfirmed accounts) use the same insert hook. Later confirmation does not queue another alert. New notices wait at least 30 minutes before the existing dispatcher can claim them.

The initial preview reflects the enqueue snapshot. The first claim refreshes the profile inside the queue transaction. All new signup alerts use `snhpc-member-signup-alert-v1` with escaped HTML variables. When a name is absent or looks like an email, the branded template shows “Not yet provided”. Both versions distinguish website signup from paid membership. Subsequent attempts reuse the saved payload and outbox ID.

Before production, test on staging with delivery restricted to the test inbox. Create an unconfirmed account, add a name during the delay, then confirm. Also create a preconfirmed account without a name. Verify one alert per eligible coordinator per account, no early claims, and the correct name or “Not yet provided” on the first queued delivery. A staging preview sends only to `NOTIFICATION_TEST_EMAIL` and leaves the queue pending.

The Resend template must be published and available to the API key configured for each project before template delivery can succeed. Editing and publishing a new version changes future sends without a code change, so inspect a staging preview after template edits before enabling production delivery.

### Template tester

Operations → Messaging → Templates lists the automated website emails registered
in the `email-template-tester` Edge Function. The inventory describes the
implemented triggers and audiences. Delivery depends on the environment's
configuration. The same registry supplies the tester's options and example fields.
The tester offers editable example values and optional
LLM-generated fictional values, then sends the rendered Resend template only to
`NOTIFICATION_TEST_EMAIL`. It does not create or consume an outbox item and is
available independently of notification delivery mode. Test subjects and a
visible banner identify the email as a template test. The send request is
audited without storing the sample values.

AI sample generation uses `OPENAI_PLATFORM_KEY` and the existing monthly AI
spending cap. Its usage is tracked as `email_template_test_data` in Operations
→ AI Usage. Sample email fields are restricted to the reserved `example.com`
domain. When adding a template, register its alias, purpose, trigger, audience, variable descriptions and
safe example values in `supabase/functions/email-template-tester/index.ts`; include the
`SUBJECT_PREFIX` and `PREVIEW_BANNER` variables so the test copy is clearly
labeled, and map any HTML-specific escaped variables. The tester only sends
templates from this allowlist.

Deploy the updated `email-template-tester` function to staging for preview
review when inventory metadata changes. A frontend Deploy Preview uses the
deployed staging function.

Use `preview` and **Send preview** to verify individual queued messages without consuming them. Review the staging queue and verify ownership of the configured test inbox before separately activating `queue_test`. Scheduled runs can start consuming the staging queue as soon as the mode is active.

Inspect queue totals in the Supabase SQL editor:

```sql
select kind, status, count(*) from public.notification_outbox
group by kind, status order by kind, status;
```

No addresses are hardcoded in the notification code. The queue is inaccessible
to `anon` and `authenticated` clients. Operational notifications currently target designated membership volunteers or the member whose role/access changed; these are not marketing campaigns. Any optional member-wide game or note alerts need per-member opt-ins before they are queued. Wider member email campaigns need a separate consent and audience workflow.

Never put `RESEND_API_KEY` in browser code or `assets/js/config.js`.

## Supabase Auth SMTP (live)

Configured and tested for password reset. Standard Resend SMTP values:

| Field | Value |
|-------|--------|
| Host | `smtp.resend.com` |
| Port | `465` |
| Username | `resend` |
| Password | Resend API key (`re_…`) |
| Sender email | Address on the verified Resend domain (e.g. `support@snhpinballclub.com`) |
| Sender name | e.g. `SNH Pinball Club` |

Reference: [Resend — Send with Supabase SMTP](https://resend.com/docs/send-with-supabase-smtp).

Auth email templates are edited in Supabase Dashboard → Authentication → Email Templates. A few templates already reference `support@snhpinballclub.com` for help copy.

## Inbound email

Resend receives mail for the club's custom domain. The former Cloudflare Email Routing forward from support to the operator inbox was temporary and has been removed.

Members with the **Inbox** role and Club Administrators can use **Club Inbox** in the signed-in navigation to review mail for Info, Support, Webmaster and other addresses handled by Resend. Club Administrators grant the Inbox role through Member Management and manage recipient assignments under **Club Inbox → Alert settings**. Each of Info, Support and Webmaster starts with **None**. Assign an eligible verified Inbox member or Club Administrator to receive alerts for that address. Inbox members can see the current assignments.

For new human messages and replies, classification queues an alert that uses the Resend template `snhpc-club-inbox-alert-v1`. It names the assigned mailbox or mailboxes and links to Club Inbox. Older queued alerts retain their plain-text message. Club Inbox links to Info, Support and Webmaster in Resend, where authorized staff can respond. New alerts use the assigned mailbox names and up to 120 characters of the original subject, for example `Club Support: Question about visiting the club`. For a blank subject, they show `New message (no subject)`. The alert omits the sender and message body. Previously queued alerts keep their original subjects. A person covering more than one address gets one alert for the same message. Before sending, the dispatcher checks that the message still needs review and the same recipient remains eligible and assigned. Alerts use the existing dispatcher delivery mode. The staging synthetic sample targets Support so you can exercise this flow using staging `queue_test`. Outbound queue details stay in Club Administrator Operations.

The original **Operations → Messaging → Inbound** view also links to Club Inbox. The webhook stores metadata, the scheduled worker classifies messages, and Preview fetches the plain-text body from Resend on demand. Provider retention limits preview availability. Marking mail reviewed records the reviewer and time in Supabase. The view displays the Needs attention count.

### Provisioning and verification

1. Apply the inbound email migration and deploy the `inbound-email` and `operations` Edge Functions to the intended Supabase project before publishing the updated dashboard.
2. Set `RESEND_INBOUND_WEBHOOK_SECRET` to the signing secret for the Resend webhook and `RESEND_INBOUND_API_KEY` to a server-side key that can retrieve received emails. Set `INBOUND_EMAIL_WORKER_SECRET` in Edge Function secrets and the same value as `snh_inbound_email_worker_secret` in Vault. The five-minute scheduled worker uses the existing `snh_pinballmap_ingest_supabase_url` Vault entry for the project URL.
3. Subscribe the production endpoint (`/functions/v1/inbound-email`) to `email.received`. Use an isolated receiving setup and separate webhook credentials in staging to keep production correspondence out of staging.
4. Verify delivery to Info, Support, Webmaster, and another club address. Check that a retried webhook produces a single row, the worker classifies new rows, a Club Administrator can preview and mark a message reviewed, and other users cannot access the data.

### Forwarding aliases

Use **Club Inbox → Address Directory** to see active forwarding aliases and the
three locked Resend inbox addresses. Website Administrators can manage verified member aliases and external club mailboxes. Save an external
destination with **Enabled** checked. For a new destination the club sends an introduction
and Cloudflare emails a verification link. Forwarding starts automatically after
verification and the club confirms activation. Already verified destinations skip
verification. No manual receipt check is needed.
Disable an alias to stop forwarding while keeping its settings. To remove it permanently,
choose **(delete)** and confirm the address. The directory checks that its managed rule
is gone before removing the entry. Verified destinations and audit history are retained.
Shared inboxes cannot be deleted here.

Members with an active alias see the subject-line access notice in My Account.
Give external mailbox owners the same notice when setting up their alias.

The worker uses the original Resend receiving ID. It sends the text and HTML
parts and the original attachments with their content IDs to one resolved
destination. Replies use the original Reply-To when supplied, otherwise the
original sender. Destinations on the club domain, its subdomains, and Resend
inbound domains are blocked. The worker also blocks re-forwarding mail with
the club forwarding marker or the configured forwarding From address. Check
that a legacy external mailbox has no rule that routes mail back to the club domain.

**Operations → Messaging → Outbound** shows provider-accepted forwards over
30 days and includes them in the displayed outbound total. Bounces and failed
attempts with a final failure have separate counts. Resend's account limits
still apply. The existing live notification dispatcher has its own limit of
100 per rolling day and 10 per run. Shared inbox notifications and forwarding
failure alerts use that queue. Failure alerts go to the Webmaster's verified
external account address, avoiding another trip through Club Inbox. Forward jobs use the inbound worker and Resend
idempotency, with a five-attempt limit and a cutoff inside Resend's 24-hour
idempotency window.

In **Operations → Overview → Recent system activity**, select **Email forwards**
or **Unassigned email**. The admin-only log includes recipient address, subject,
arrival time and outcome for up to 30 days. Forwarded content and attachments
stay in Resend and in memory during forwarding.

**Club Inbox → Unassigned** lists visible messages whose recipients have no
shared mailbox or alias route. A Website Administrator can confirm one external destination
and forward a message while Resend retains the original. The original stays in
Club Inbox with a Forwarded marker after provider acceptance. Audit history records
the operator and outcome. If acceptance is unconfirmed, retry with the same
destination within 23 hours. In staging, choose **Operations → Messaging → Inbound → Unassigned**
in the sample generator, then find the sample in **Club Inbox → Unassigned**.
Forwarding the sample records a simulated result.

For staging verification, apply the alias migration and use the staging
versions of the two existing Edge Functions. Set `EMAIL_FORWARD_WEBMASTER_USER_ID`
to the Auth user ID of the Webmaster's club admin account in that project.
That account needs a verified external email for the failure alerts.
Set `EMAIL_FORWARD_FROM` to a verified club address in the test Resend account.
Use receiving read access through `RESEND_INBOUND_API_KEY` and sending access
through `RESEND_API_KEY`. The existing staging inbound sample path records
fixture outcomes without contacting Resend. Staging simulates alias changes. For bounce tracking,
subscribe the same signed endpoint to `email.bounced` in the isolated provider
setup and verify acceptance and bounce reporting with synthetic mail. Use an
isolated provider integration check for attachment and Reply-To rendering.

### Production rollout

The production migration ledger records `email_forwarding_aliases` as
`20261205231441` and `rescue_unassigned_mail` as `20261205231455`.
These correspond to repository migrations `20261205155951` and
`20261205223934`. The existing production Resend inbound webhook subscribes
to both `email.received` and `email.bounced`. Before enabling a live alias,
check the production forwarding From address and the Webmaster alert recipient
in Edge Function secrets.

## Secrets checklist

| Secret | Local `.env` | Supabase Edge secrets | Supabase Auth SMTP |
|--------|--------------|----------------------|-------------------|
| `RESEND_API_KEY` | Yes (scripts) | Yes (when an Edge Function sends mail) | Same key as SMTP password |

Local `.env` is **not** synced automatically to hosted Supabase. After adding or rotating the key, update each store that uses it.

Local test script:

```bash
cd scripts/resend
node --env-file=../../.env send-test-email.mjs
```

## Roadmap: branded auth templates

Supabase ships default auth email HTML. Planned follow-up:

- [ ] Branded HTML for all Supabase Auth templates (confirm signup, reset password, magic link, invite, email change)
- [ ] Consistent header/footer, club logo, and tone aligned with site copy
- [ ] Help/contact line using `support@snhpinballclub.com` on every template
- [ ] Optional: move complex templates to Resend + Auth Hooks later if Supabase template limits become a problem

Track template work in repo issues or PRs; keep Supabase Dashboard exports or template source in version control once branding is finalized.

## Operator notes

### Address Directory emails

The production routing sync sends two transactional Resend templates directly, using
`NOTIFICATION_FROM`, `RESEND_API_KEY` and the club Support reply address. Template
sources are in `docs/email-templates`. Both take the public alias as `CLUB_ADDRESS`.

- Resend must accept `snhpc-alias-intro-v1` before a new Cloudflare verification request.
  Already verified or pending recipients skip that step. Inbox delivery order can vary.
- After confirming the enabled rule and verified destination, send `snhpc-alias-active-v1`.
  A failed confirmation leaves forwarding active and retries on the scheduled sync.

The service-only ledger tracks a stable send key per alias revision, destination fingerprint
and notice type. Provider acceptance suppresses subsequent sends. Check Resend for actual
delivery or bounces. A preview, staging save or routine sync of an unchanged active rule
does not send either email. No credential or verification link is included in the templates.

- Verify the sending domain in [Resend Domains](https://resend.com/domains) before changing the SMTP sender address.
- Check delivery in Resend → Emails and Supabase → Authentication → Logs after template or SMTP changes.
- Avoid trailing spaces in the SMTP host field (`smtp.resend.com` only).

### Administrator routing warning (#436)

The production member area checks routing health when a website administrator
opens the page and every ten minutes while it remains open. It shows one
warning above the member panels and sends no mail. Staging simulates routing,
so it does not poll live status. Apply the route_health migration before
releasing the member panel. A new problem starts its timer on the next sync.

- Repeated discrepancies must persist for at least 20 minutes and have a
  subsequent check. A missing check or a check older than 30 minutes is
  reported separately. Ordinary pending verification is quiet while fresh.
- Open Club Inbox → Address Directory and check the affected rows. For a
  stale check, inspect the scheduled inbound-email run and provider access.
  Keep catch-all Drop in place. The warning clears on the next healthy poll.
- The health response contains counts only. The directory remains the place
  to inspect individual rules. No new scheduled job is required.

#### Live acceptance and legacy retirement

On the next approved change, verify that activation delivers exactly once
after verification and that revocation removes only the managed rule. Leave
owner test aliases alone. Use approved external mailboxes for these checks.

| Check | Expected observation |
| --- | --- |
| HTML and small attachment | Formatting and attachment survive delivery. |
| CC and BCC | Intended recipients receive one copy each. BCC stays private. |
| Same-account and external senders | Compare Sent, Inbox, unread state and Club Inbox after refresh. |
| Reply and loop prevention | A reply reaches the intended recipient without a forwarding loop. |
| Shared inbox and unmatched address | Shared mail and notifications still arrive. Unmatched mail drops. |

Record outcomes without message bodies or addresses. After stabilization,
check outstanding forwarding jobs before retiring the alias enqueue branch
of snh_route_inbound_email and drainForwards in inbound-email. Preserve
shared ingestion, notifications, audit records and outbound reporting.
