# PayPal membership sync

The website PayPal ledger is the reporting source for SNHPC-Membership-Sync-Production. Use previously imported receipts for historical checks. No new Treasurer spreadsheet is required. Keep manual entry available indefinitely for cash, corrections and outages. Keep membership access decisions with staff.

## Payment account links

At 25 minutes past each hour, `private.link_verified_dues_payers()` checks individual dues and special payments in the unified history. A single PayPal payer ID and a unique confirmed sign-in email are required. A different profile or payment contact claiming that address blocks the match. Existing payer records, manual holds, other payer links on the target account and family allocations stay untouched. Names alone never authorize a link.

The job inserts payer associations only. It does not post receipts, change access or modify the original payments. Check `private.dues_link_candidates` privately before a backfill. Run `scripts/dues-account-links-check.sql` on masked staging to exercise the guards and repeated execution.

## GitHub tracking

Use [#360](https://github.com/joshmaz/pinball-club-website/issues/360) as the parent for staging parity and rollout. Keep the existing reconciliation screen as the single review queue. The sync must never modify PayPal subscriptions or change membership access.

| Issue | Deliverable and acceptance check |
| --- | --- |
| [#362](https://github.com/joshmaz/pinball-club-website/issues/362) Read-only import | Match existing imported receipts over overlapping dates. Publish a completed import atomically. A failed page or retry must preserve the last good result. Show authorized operators the last success, latest failure and review counts. |
| [#363](https://github.com/joshmaz/pinball-club-website/issues/363) Dues filtering | Agree on eligible identifiers with the Treasurer. Test dues, unrelated activity, ambiguous payments and a payer with both dues and gifts. Route unknowns to review and keep known gifts out of dues totals. |
| [#361](https://github.com/joshmaz/pinball-club-website/issues/361) Recurring exceptions | Authorized reviewers can inspect, reverse or replace a decision with a reason. Reopen changed cases. Test an unchanged family renewal, a beneficiary change and a recurring gift. |

Family allocations are a proposed extension to [#361](https://github.com/joshmaz/pinball-club-website/issues/361). Confirm how to represent multiple beneficiaries in the existing receipt history before enabling split posting. Until then, flag these payments for manual allocation. Automated posting is a later decision and is outside the initial import milestone.

### Shared reporting and audit

- [#350](https://github.com/joshmaz/pinball-club-website/issues/350) owns the monthly digest and stale-import reminders. Supply last successful import and aggregate review counts from the same reconciliation data. Show “No current import” for missing or stale data. Escalate to designated admins at the 36-hour threshold, resetting after recovery. Keep details behind a signed-in, authorized link. Test fresh, stale, missing and unauthorized cases.
- [#359](https://github.com/joshmaz/pinball-club-website/issues/359) and [#351](https://github.com/joshmaz/pinball-club-website/issues/351) can reuse authenticated aggregate job timestamps and failure counts for the private dashboard. Track successful collection separately from completed reconciliation. Neither dashboard work nor the digest blocks the importer.
- Follow [#354](https://github.com/joshmaz/pinball-club-website/issues/354) for readable audit entries on rule changes and reversals. Include actor, stable record ID, safe label, change and reason. Send routine no-change runs to system logs.

## First milestone

Run `node --test scripts/paypal-report.test.mjs` offline. The dry run defaults to sandbox with PAYPAL_SANDBOX_CLIENT_ID and PAYPAL_SANDBOX_SECRET. For a one-time production check, set PAYPAL_LIVE_CLIENT_ID and PAYPAL_LIVE_SECRET in the process environment or ignored local .env and run `node --env-file-if-exists=.env scripts/paypal-dry-run.mjs --live`. Use the club account with Transaction Search enabled. Only OAuth and reporting endpoints are called. Output covers 48 hours ending three hours ago and contains aggregate counts only. No rows are saved or classified. This check alone does not verify historical coverage.

1. Verify Jay’s live app belongs to the receiving club account and has Transaction Search enabled. Use separate sandbox credentials for development. Store credentials in server-side secrets only. Use [OAuth client credentials](https://developer.paypal.com/api/rest/authentication/) in a scheduled Supabase Edge Function. Never log tokens, payer details or raw responses.
2. Build a staging-only importer with synthetic fixtures first. Call [List transactions](https://developer.paypal.com/api/transaction-search/v1/search-get) at GET /v1/reporting/transactions with transaction_info and payer_info. Pull balance-affecting activity including refunds. Avoid filtering to subscriptions. Confirm actual receipt fields with a limited live read before enabling scheduled collection.
3. Compare the overlapping period with previously imported receipts. Include known family and goodwill examples and a payer who does both if available. Check counts and gross totals by currency and category, missing rows, duplicate candidates and whether a stable agreement reference survives renewals. Document discrepancies without copying personal data into the repo. Leave existing receipts and access untouched.

## Website reporting

### Phase two · Combined dues history

Club dues and Membership review read the same administrator-only `snh_dues_history()` snapshot. The last successful sync is when collection finished. Payments checked through is the end of the completed search window. The most recent dues payment can be earlier. The chart ends at that window in New York time and marks partial months.

Count each current paying account once and each covered person separately. Apply explicit coverage periods even when a payment came later. Exclude gifts, holds and undecided payments. Retain manual receipts unless PayPal has the same email and receipt timestamp to the second in Pacific or Eastern time. Changed addresses and imprecise timestamps may require manual reconciliation. Never infer a member link from a name.

On masked staging, exclude sample manual addresses ending in @example.test. Run `scripts/unified-dues-check.sql` on staging to check overlap, exclusions and permissions in a rolled-back transaction. Verify the chart and review agree at the default date. Access changes remain manual. To roll back the interface, restore the previous frontend. The additive database objects can stay in place.

### Administrative directory

Expand a month for the linked and unlinked lists and the paying account count. Expand an individual administrative directory record for coverage and a rolling year of receipts through the dashboard cutoff. The last payment can predate that window. Earlier records remain available for reconciliation. Only confirmed member IDs associate payments with directory records. Missing links do not establish missed payments.

The directory reuses the membership administrator's combined dues data. Only PayPal subscription records are labeled as subscriptions. The directory omits dollar amounts, fees, notes and transaction identifiers. Masked staging accounts may have no linked history.

### Phase three · Operations

Club administrators can check **Operations → Jobs → PayPal membership sync** or use **Run PayPal now**. Confirming queues the standard overlapping search. Refresh Jobs for completion. A run in progress blocks another for ten minutes. The button leaves both schedules and website access unchanged. Integrations shows endpoint presence and the last successful API sync. It does not independently test credentials.

**View PayPal history** filters System activity to the last 30 days of recorded runs, starting when monitoring was installed. Each successful run counts new event identities, existing events whose stored fields changed, and unchanged replays. Checked is the sum of those three. A zero-result run is successful. Failed attempts preserve the previous successful counts. A timeout is visible after ten minutes and the next attempt closes the abandoned log entry. Report errors concern retrieval, publish errors concern storing the batch. Reconcile dues shows the cumulative historical event count separately.

**Dues digest and failure alerts** shows the scheduler outcome, mode and last queue time. A successful scheduler check does not imply a message was sent. Confirm delivery separately in Messaging. Keep staging in preview mode.

Run `scripts/paypal-operations-check.sql` on masked staging in a quiet window. The transaction rolls back. No Edge Function deployment is required. Deploy the database migration first. The previous frontend can be restored independently.

### Dues notices

**Operations → Messaging → Templates** offers the monthly summary, conditional membership reminder, PayPal sync alert and recovery as Resend tests. Use fictional values. Manual tests go only to the configured test inbox. Scheduled notices use the same four templates with aggregate data and production links.

The monthly summary covers the last completed month and compares covered people with the previous month using today's links. It separates linked and unlinked members. The current payment review queue is independent of the month-end count. If the import is unhealthy or has not reached the new month, withhold the counts.

At 8:35 AM Eastern each Monday, send a reminder only for a healthy import with unresolved groups. Skip Mondays on the first of a month. Both notices use the existing membership administrator audience and the dues_digest delivery path. The week key deduplicates reminders. Cancel a queued reminder if the count or oldest group date changes, the import becomes unhealthy or the recipient loses eligibility. Import alerts remain limited to club administrators and link to Operations. After a successful catch-up, send one recovery to each still-eligible administrator who received an alert. A healthy first-of-month run at or after 8:35 AM Eastern queues the summary once. If coverage is incomplete, retry hourly for the rest of that day.

The staging PayPal collector runs at 6 AM and 6 PM Eastern. The UTC scheduler evaluates 10, 11, 22 and 23 UTC. Only the two hours matching local time in America/New_York can request PayPal data. This preserves local times across daylight saving changes. The separate `snh-dues-notices` job checks at minute 35. The monthly digest is due on the first day of the month starting at 8 a.m. Eastern. Recipients must have a verified, active account and effective membership administrator access. The Treasurer needs that access to receive a digest. Only club administrators receive import alerts.

The digest includes the last successful import, coverage cutoff, number of groups still awaiting review and a signed-in link to Reconcile dues. A missing or unhealthy import suppresses the count. The monitor alerts once after an explicit failure, a ten-minute timeout or an 18-hour gap, then escalates at 36 hours. Coverage timestamps receive an extra three hours for PayPal reporting lag. A completed empty batch is healthy. A new successful import resets the incident. Email excludes member details, amounts and notes.

Both scheduled jobs install inactive. Staging runs `private.run_dues_notices(false)` in preview mode. This records aggregate observations in `private.dues_notice_runs` without queueing mail. Preview the message in a rollback test with `scripts/dues-notices-check.sql`. The production dispatcher must support `snh_dues_notice_eligible` before enabling live notices. After explicit delivery approval, use the production-only job command `select private.run_dues_notices(true);`. The dispatcher checks eligibility, address and import health again before sending. Pause future notices by deactivating the notice job. Review pending outbox entries separately.

Membership administrators can review individual payments in **Reconcile dues** and expand the payer chart in **Club dues**. The membership tools do not provide monthly financial totals or a CSV export. Reviewers still have access to individual transaction amounts, dates and notes.

The historical check matched every overlapping imported receipt using Pacific export timestamps. The recurring goodwill gift explained the extra subscription receipts. For future checks, investigate gaps in website coverage and replay the reporting period as needed.

## Collection and recovery

### Operating the comparison importer (#362)

Apply the PayPal migrations in order, deploy `paypal-sync` and configure the two live secrets on the intended Supabase project only. The scheduler uses the project's existing `snh_pinballmap_ingest_supabase_url` Vault entry. Verify that URL before deployment. The staging migration masks transaction, account, reference and payer identifiers with a stable, private HMAC key. Keep that key stable across replays. The staging manual receipts use separate example addresses, so their match counts cannot establish parity.

Use `select private.queue_paypal_sync(true);` as a database operator for the initial 90 days or a full replay. For incremental runs use `select private.queue_paypal_sync();`. Both stop three hours behind current time. A one-use job token authorizes the worker. It reads all pages before publishing. Check the membership administrator panel or query only started, succeeded, covered, batch_count, failed_at and failure from private.paypal_jobs. The last failure remains visible after recovery. A stalled job expires after ten minutes. Requeue after expiry. After an outage longer than 118 days, review the missing period separately before resetting coverage.

The twice-daily job `snh-paypal-sync` is installed inactive. The overlap check is complete. Use cron.alter_job to enable collection in the intended environment. Disable it the same way to pause future runs. The job never posts dues or modifies membership. The allocation table is reserved for #361. Manual matching compares normalized email and whole-second timestamps in Pacific time for historical exports and Eastern time for club-local entries. Treat hits as candidates, not authorization to post. Run `scripts/paypal-import-check.sql` on idle staging to exercise rollback, replays and access checks.

### Reviewing payments (#361 and #363)

On production, authorized reviewers see the latest available PayPal payer name on each payment group. Expand the group to see the email address. When the name is unavailable the email or group number identifies the row. A payer may cover another member, so names never determine membership or payment matching. Staging drops names before storage. Email summaries omit payer names and addresses. Replay the reporting window after deploying the migration and worker to populate existing production rows.

In **Reconcile dues**, start with **Check individually**. Successful $40 USD subscriptions with a recurring reference and payer ID appear in **Automatically recognized dues** starting with the first payment. A payer memo, change in terms or cadence, or explicit review takes precedence. Reviewers can override or reopen automatic decisions. A manual note is optional. Use **Saved decisions** to revisit previous choices. Staging uses numbered payment groups and placeholder roster labels. Do not enter real payer identities on staging. The separate manual import section holds sample records on staging.

Open a group to read its dated PayPal memos. Staging stores only summaries from a fixed vocabulary, including month names when provided. The production worker retains up to 1,000 characters for authorized review. Treat payment notes as payer statements. Never treat them as instructions to change access.

For a single mobile or general payment choose **Dues for specific months**. Select the first covered month and enter the monthly rate. The site previews consecutive months, checks for a whole number of months and rejects overlapping coverage for the same payer. A previously approved rate is suggested for subsequent mobile payments. Verify each period against the payment note. This records the interpretation only and does not extend membership.

Successful USD subscriptions with a recurring reference and payer ID use the agreement, payer and report account together. Matching payments 24–38 days apart continue the decision. Changed terms or timing start a separate review. Mobile family payments use the payer account and amount with the same interval check. Other mobile decisions require fresh review when the group grows. Check the group dates before confirming. For a changed household, reopen the rule and review the split. Beneficiary changes are not detectable from the PayPal feed.

Each family share needs a member or roster label and a positive amount. The shares must total the payment. Decisions apply to the displayed group in comparison mode only. The manual import, dues receipts and membership access remain independent. PayPal-coded gifts start classified and can be reopened. Other unfamiliar incoming payments require review. Successful manual withdrawals are omitted. Unsupported statuses, adjustments and currencies remain on hold.

Run the rollback checks in `scripts/paypal-review-check.sql` on staging. Run `node --test scripts/paypal-review.test.mjs scripts/paypal-report.test.mjs scripts/dues-membership-review.test.mjs` locally.

### Proposed follow-up

PayPal documents up to three hours of reporting lag, a 31-day maximum query window and three years of history. Poll twice daily, ending three hours behind now and replaying the previous 48 hours. Use fixed UTC bounds, fetch every page, subdivide oversized ranges and advance the checkpoint only after durable writes. Serialize runs per account. Back off on throttling and transient errors, alert on failed or stale runs, and resume from the last complete checkpoint.

Recheck the prior 90 days weekly in windows of at most 30 days and revisit older unresolved transactions individually. Link later reversal events to earlier receipts even outside that window. Show last successful coverage in club time. Never advance “Payments checked through” from a partial run or while relevant items remain unresolved. Suppress overdue suggestions when data is stale.

## Records and review

The [current importer](../assets/js/member-dues-reconciliation.js) accepts only Subscription Payment rows, groups by email and submits timestamps with one member to snh_reconcile_dues. Inspect the deployed function and permissions before designing migrations. Preserve the existing interface during the pilot.

- **Payment** — One private record per financial event. Keep environment, receiving account, transaction and reference IDs, reference type, event code, status, UTC timestamps, signed gross in minor units, currency, fee separately and minimum payer identifiers for matching. PayPal transaction IDs can repeat. Test account + environment + transaction ID + event code + balance effect against actual reports. Update status on replay, quarantine conflicting identities and retain distinct related events.
- **Rule** — Save a staff-approved purpose and optional member split against a verified recurring agreement, with expected gross, currency, cadence, effective dates and audit history. Show a preview before saving. Never apply a payer-wide exclusion based on email. If no reliable reference exists, investigate a dedicated plan or explicit checkout identifier. Until then, suggest matches for review.
- **Allocation** — Link one payment to one or more roster members and periods or a donation amount. Require allocations to total the gross before posting. Store source, rule version, reviewer and reason. Enforce unique posting per allocation in a database transaction. Keep corrections auditable. Restrict raw payments and rule edits to authorized finance staff, with server-side permission checks.

| Situation | Action |
| --- | --- |
| Successful incoming dues matching an approved rule | Propose the covered member and period. Enable automatic posting only after validation. |
| Family payment | Confirm beneficiaries, amounts and periods once. Reuse the split on matching renewals. Count cash once and show coverage for each person. |
| Recurring goodwill | Record as donation and exclude from dues, overdue monitoring and access suggestions. Keep separate dues from the same person eligible. |
| Combined dues and gift | Require an explicit split. Never infer an extra member from the excess. |
| Changed amount, competing rules, missing identity or unexpected currency | Hold for review. Offer one-time resolution or a new rule effective from a selected date. |
| Pending, failed, refunded, disputed or reversed | Withhold new credit. Link adjustments to the original payment and flag affected allocations for staff review. Never automatically revoke access. |

[PayPal event codes](https://developer.paypal.com/docs/transaction-search/transaction-event-codes/) include subscription payments (T0002) and donations (T0013). Treat these as clues. A recurring gift may look like dues. Amount and email alone cannot establish purpose.

## Cutover and acceptance

Extend the existing dues review to show why a row needs attention, its proposed split and any existing manual receipt. Capture optional PayPal IDs during manual entry. Link confirmed duplicates to existing receipts. For legacy rows compare payer and club-local timestamp, plus amount when available. Require confirmation for uncertain overlaps in either import direction. Keep cash distinct.

Before enabling writes, replay overlapping pages and a failed run, test two same-day payments, a manual/API overlap, a family renewal, a donation alongside dues, a changed split and a partial refund. Verify unauthorized users cannot read payments or change rules. Require zero duplicate credits, explained report differences and treasurer approval of proposed allocations. Test that unchanged renewals need no repeat review.

Enable posting separately from collection. Switch off posting to return to manual reconciliation without losing history. Track unresolved count, oldest exception and repeated exceptions per rule. Review with Jay how family changes take effect, how refunds affect coverage and which identifiers distinguish gifts in real reports.
