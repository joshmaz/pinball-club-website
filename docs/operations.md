# Operations

Operations is a club-admin-only section of My Account, with Overview, Integrations,
AI Usage, Cache, Messaging, Jobs, and Audit. Legacy Audit links redirect into Operations. Section and message-status
links survive refreshes and can be shared. Ordinary member
management remains in Member Tools; self-delete remains in My Account.

## Implemented

- Overview summarizes current integration health, AI usage, cache row counts, expired/search-cleanup counts, queue issues, and jobs whose latest run failed, finished with a warning, or has an unknown completion. It also links to Discord publishing, Store management, Website analytics, and environment-specific Supabase usage/error views.
- Integrations shows current server configuration booleans, per-resource attempt,
  success, error and latency, and a conservative provider summary. Match Play has
  Test Connection using its uncached profile endpoint; the response is discarded.
  Integrations counts unresolved request errors, lists affected providers first,
  and flags failed connection tests separately. Historical errors remain visible after recovery. “Last request succeeded” does
  not claim that a provider is currently healthy. IFPA is not connected; Pinball
  Map ingestion now records authorized attempts, completions, committed changes,
  manual actors, safe failures and image warnings. Its configured state reflects
  the required provider token, not a live connectivity test.
- OPDB reference sync records weekly/manual runs in `operations_job_runs`, stores
  immutable validated V2 archives in the private `game-reference-archives`
  bucket, and promotes the crosswalk only after the complete archive is indexed.
  Its Operations Run Now action is club-admin-only. Kineticist game responses are
  cached by exact OPDB ID for 24 hours; the evidence panel visibly attributes any
  displayed data to Kineticist.
- IPDB reference sync checks the upstream JSON ETag monthly and downloads the
  22 MB archive only when it changes. It stores validated snapshots and all
  normalized IPDB records in the same private archive bucket. Jobs reports the
  exporter `LastRefreshDateUtc` separately from the local check/import time.
  The date is context about the source archive; it does not trigger an age
  warning or block the use of validated records.
- Cache edits persist in `external_api_cache_policies`. Only known provider/policy
  pairs and integer seconds from 1 to 604800 are accepted. Reset deletes an override.
  The additive migration removes seeded values equal to the original defaults,
  preserving customized values. `private.snh_cache_defaults()` defines the displayed
  defaults, matching adapter fallback values documented in `external-api-caching.md`.
  Future changes must update both and keep the agreement tests passing.
- Each provider has a `force_refresh_minimum` policy (default 30 seconds), read by
  the shared cache helper on forced requests. This is a successful-fetch freshness
  guard, not a distributed refresh lock. TTL edits affect future fetches only.
  IFPA, standings and Pinball Map policies are reserved until those adapters exist.
- Cleanup removes only search rows expired more than seven days ago, retaining
  recent stale fallback data and all event/results rows. The confirmation names
  that scope. Cache runs the logged cleanup. Jobs shows the latest outcome and links to the Cache control.
- Overview Messaging shows the queued count and flags active backlog, stale
  dispatcher runs, expired pending messages, and failures. Outbound Messaging
  holds queue diagnostics and the latest backlog incident. A dispatcher is stale
  after 30 minutes without a successful run. Scheduled test-mode calls record a
  heartbeat without sending test mail.
- The provisional backlog threshold is 30 minutes since a still-eligible
  message became available. Eligible work also counts as backlogged as soon as
  the rolling sending allowance is exhausted. A full ten-message batch alone
  is normal. Future-scheduled work and expired rows do not trigger an incident.
  Queue health uses a current snapshot. The worker samples incidents before and
  after each run and retains the last detection and clearance times and the
  highest observed pending count for the latest incident, including after
  recovery. Preview-mode staging can show a backlog because it holds the queue.
- Messaging → Inbound shows the Needs attention count, recent received mail, inbox shortcuts, and on-demand plain-text previews. Club Administrators can mark mail reviewed. See [Inbound email](email.md#inbound-email) for provisioning.
- Messaging → Outbound shows counts and pages of 50 records, filterable by status, including
  recipient, kind, subject, created/available/sent times, attempts and safe errors.
  Pagination uses `(created_at,id)`. Club Administrators can expand **Preview message** to inspect queued message text and recipient; provider response payloads and credentials remain omitted.
- Retry locks the failed row, retains ID/content/recipient/attempt count and the
  original creation time, and grants one claim beyond the automatic attempt cap.
  Only failed rows still within their delivery deadline, without a provider ID
  or active lease, qualify. Ordinary messages get a deadline on first claim,
  and confirmation reminders also have a relevance deadline. The worker enforces the deadline,
  provider idempotency key, and enqueue-time recipient authorization. A second concurrent retry
  fails because the first changes the state. Expired exhausted leases become failed
  rather than permanently stuck in sending. Old messages are never re-created.
- AI usage records estimated OpenAI token usage by feature without storing prompts or generated text. The AI Edge Function reserves estimated request cost before each call; a service-role-only database ledger serializes reservations against the club's monthly cap. The club-admin-only Operations card shows current spend, the 80% warning level, feature/model breakdowns, and pauses new paid AI calls once the cap is reached. Model rates are estimates and the edge pricing map must be reviewed whenever configured models or provider prices change.
- Jobs uses a generic `operations_job_runs` ledger. The dispatcher records start,
  completion, counts and a fixed safe failure summary in every delivery mode.
  Cleanup records both successful and failed runs. A nested transaction rolls back
  deletions on failure, retaining a safe error in the run. Its existing bigint
  API returns a nonnegative removal count on success and -1 on failure; scheduler
  callers must treat -1 as failure. Failures that prevent recording the run
  itself still fail the whole transaction. Unfinished worker runs remain
  explicitly “running”, with a warning that completion is unknown.
- Manual dispatch audits the administrator before invoking the worker with the
  server-side dispatcher secret. **Preview queue** reports metadata without
  claiming mail. **Send test email** sends a synthetic message. **Run queue
  test** processes staging rows and sends only to the configured test inbox.
  **Run live dispatch** processes production rows and sends to the queued
  recipients. Both queue-processing modes handle up to ten jobs per run.
  Operations Overview shows the staging queue-test destination policy, the
  last successful mode, and backlog detection and clearance. The manual
  response omits the preview body. After an HTTP timeout, inspect Jobs to
  determine the run outcome before retrying.

All browser RPCs check `club_admin` server-side with a fixed empty search path.
The Operations Edge Function independently validates the session and club-admin
membership before configuration or provider access. Administrative mutations write
`module = operations` audit entries; database changes and their audit records are
atomic. Connection tests record integration status without creating audit noise.
Raw cache data, credentials and dispatch secrets are not exposed. Queued message text and recipient are available only through the Club Admin messaging preview.

## Deployment and migration safety

The current staging implementation includes migration-backed AI usage tracking, the `ai-game-enrich-propose` budget guard, and the Operations UI. Tracking begins when the usage migration is present; earlier OpenAI usage is not backfilled. Current email notifications and Operations Messaging are implemented; delivery mode and scheduler configuration remain environment-specific and must be checked in the owning Supabase project before release. Static builds do not apply migrations or deploy Edge Functions. Use the reviewed migration workflow in [staging, migrations, and release workflow](netlify-previews.md) and the notification setup in [email](email.md).

## Deliberately deferred

Tournament standings, IFPA adapters, arbitrary
cache purges/refreshes, scheduler editing/next-run reporting, provider delivery
webhooks, job-run history pagination, and richer cache hit/miss metrics. The generic job ledger accepts future server-side job names;
unknown jobs appear without a manual action.

## Verification

`operations-db.test.mjs` executes both foundation migrations and the new migration
in PostgreSQL/PGlite. It tests anonymous and non-admin denial, override preservation,
validation/reset, atomic audit rollback, retry eligibility/leases, and cleanup scope.
`operations-edge.test.mjs` tests authorization before provider access, secret-safe
configuration, safe connection errors, audit-before-dispatch and preview-mode run
recording. `operations-panel.test.mjs` exercises section changes, policy save/reset,
retry confirmation and disabled-state recovery. The cache suite checks the tunable
forced-refresh boundary. Run the full preview build and Deno check before release.

## Finishing pass

`20260928170000_operations_cleanup_failures.sql` adds failure tracking without editing
an applied migration. Apply it before using the updated cleanup result messages.
Deploy the updated `operations` function for mode-specific dispatcher results.
Cache policies show readable durations, unused-policy labels, and Save/Reset buttons
that are disabled when unchanged. Overview shortcuts open failures, cache, jobs, and
integrations. Audit retains its filters, pagination, automated toggle and access rules.

Acceptance verified on the signed-in PR preview: an unused IFPA event policy was
saved and reset to its original default, both audit records appeared under Operations,
legacy `panel=audit-log` redirected to `panel=operations&section=audit`, Match Play
Test Connection succeeded, and the failed-message filter survived reload. A 390px
viewport showed no page-level horizontal overflow. No messages were dispatched.
The cleanup-failure migration and updated Operations function have been deployed.

## Membership snapshots

The compact Membership snapshots entry under Jobs shows the intended daily 04:00 Eastern cadence, last recorded outcome/time, and registered account, Full Access and volunteer counts. There is no manual run control. It uses the Operations job ledger and snapshot RPC. The current staging project has the reporting migration but no registered `snh-membership-snapshot-daily` cron job, so a daily capture must not be assumed to be running. Before relying on new points, verify or register the scheduler through a reviewed database change. Before the first capture it says Awaiting first run. Failures report no new captured counts. Snapshot retries preserve the first saved daily count.

A new saved snapshot writes a correlated audit entry. Duplicate captures and
failures appear only in the run ledger.

## System activity and audit history

Operations → Overview → Recent system activity shows the newest 20 runs
across the past 30 days. Use the Source dropdown to show the latest 20 runs for any recorded job. It reads operations_job_runs, the same ledger used by
Jobs and existing health checks. A run has an ID, timestamps, status, severity,
and safe aggregate results where available. A successful run may have no changes.
The feed is limited to Club Administrators and omits raw errors, payloads,
credentials, and personal information.

- Pinball Map records executions and warnings in the run ledger. Committed games,
  floor history, notes, and image changes are audited per record with the run ID
  and the initiating administrator when available. A later stage failure retains
  audit records for earlier committed stages. Games editors see only the last
  successful sync time, location and change count.
- PinTips records each run and audits changes to the imported tips snapshot.
  Standalone OPDB image imports audit actual changes only.
- Membership snapshot retries and failures, cache maintenance, and Discord delivery
  attempts and failures use the run ledger. Discord's publishing view still shows
  delivery state. Confirmed publication and administrator actions such as Discord
  reconciliation and dispatch requests remain audited.
- Notification dispatch, OPDB/IPDB reference checks, inbound mail, and connection
  tests already use job, integration, delivery, or provider records. Existing
  administrative and security audit records remain in place.

The existing daily snh-audit-retention-daily job at 03:15 UTC removes job runs
older than 30 days and up to 5,000 audit entries older than 12 months. This window
also applies to the job history shown under Jobs. Audit rows can retain run IDs
after the corresponding runs expire. The migration itself leaves history intact.
Verify the named cron job in each environment after applying the migration.

Supabase Logs remains available for Edge Function invocations, console output,
and database errors. Its retention depends on the project plan. The run ledger
provides the site's 30-day job history independently of platform log retention.

Apply the reviewed logging migration before deploying the updated pinballmap-ingest
Edge Function. Netlify Deploy Previews use the configured staging backend and
deploy the frontend only.

### Historical delivery failures

In Operations → Messaging → Outbound, use Acknowledge to clear a reviewed failure from Website Health. The failed message remains in Outbound history. If it is retried and fails again, it appears as a new warning.

Outbound reports website-generated notifications. Use Cloudflare Email Routing’s Activity Log for alias forwarding outcomes. Pinside’s club profile is link-only in Public Presence.
