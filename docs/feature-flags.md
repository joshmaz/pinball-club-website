# Feature management

Use a flag when a feature needs to ship before it opens to the club or when operators need a Boolean pause control between deployments. Consider the need during development. Ordinary configuration belongs with its subsystem. Keep role grants, RLS, publishing state, credentials, scheduler cadence, and messaging delivery mode in their existing controls.

## Existing controls

| Mechanism | How it relates to flags |
| --- | --- |
| Generated site configuration and Edge Function environment | Continue to select the Supabase project and supply deployment settings. Keep server credentials in Edge secrets and scheduler credentials in Vault. |
| Notification dispatch modes and publishing states | Keep preview, test, staging queue test, and live delivery safeguards, recipient authorization, and draft/published state in their existing domains. |
| pg_cron, job runs, and integration settings | Keep schedules, manual run authorization, provider configuration and health, and provider-specific cache policies in place. Cache policies already distinguish registered defaults from runtime overrides. |
| AI enrichment | Keep proposal approval, provider configuration, and budget enforcement in the enrichment flow. |
| Website Administrator and Operations | Reuse the canonical `club_admin` effective-role check. Reuse Operations Audit for admin changes and the job-run ledger for future scheduled outcomes. Operations navigation is the entry point for the follow-up UI. |

See [Operations](operations.md), [email](email.md), [external API caching](external-api-caching.md), [AI enrichment](games-ai-assistant.md), and the [authorization policy](website-roles-and-authorization-policy.md).

## Define and register

Use a descriptive lowercase snake_case key, at most 80 characters, that names the capability, such as `weekly_email_digest`. Keep each key for its entire lifecycle. The owning team maintains the definition and reviews the flag.

- **Release** flags start disabled. Set the initial review for 30 days after planned deployment and remove the flag once the release and rollback window are over. Document any different interval with the definition.
- **Operational** flags have an explicit initial value and documented behavior for disabled state and lookup failure. Review quarterly unless the definition documents a different interval.
- Set a calendar review date. Review dates are reminders. They have no effect on evaluation.
- Keep browser visibility off by default. Enable it only when the value itself is suitable for public access. Plan authenticated presentation separately if the value needs a narrower audience.

Definitions live in forward SQL migrations and include the name, purpose, category, initial value, owner, first review, visibility, and optional issue or PR reference. Use this registration shape in the migration for the actual feature. The foundation installs an empty registry.

```sql
-- Example only. Register with the feature's first migration.
with definition as (
  select 'weekly_email_digest' as key, false as initial_value
)
insert into private.feature_flags
  (key, name, description, category, default_enabled, enabled, owner, review_on)
select key, 'Weekly email digest', 'Controls scheduled digest generation.',
  'release', initial_value, initial_value, 'Website', current_date + 30
from definition
on conflict (key) do nothing;
```

The database records creation time. `enabled`, `updated_at`, and `updated_by` describe the live value and identify the latest administrative update or review. The actor reference clears on account deletion, following the audit convention. Retain the registered default for reference. Use explicit forward migrations to correct definition metadata or retire a key. Leave the live value out of definition updates. The first review date comes from the definition. Subsequent reviews set a new date in Operations.

## Evaluate and enforce

| Caller | Interface | Missing or retired | Lookup failure |
| --- | --- | --- | --- |
| Browser | `isFeatureEnabled(client, key)` in `assets/js/feature-flags.mjs` | Off. Server-only keys also appear missing. | Off. |
| Edge Function | `isFeatureEnabled(client, key)` in `supabase/functions/_shared/feature-flags.mjs` | Off. | Off by default. An operational consumer may explicitly opt in to `{ onUnavailable: true }` if continuing during a lookup failure is safe and documented. |
| Trusted SQL | `private.snh_feature_flag_value(key)` inside a trusted database function or scheduled operation | Returns SQL `NULL`. Use `IS TRUE` for a fail-closed condition. | Database errors propagate. The caller's normal transaction or job error handling applies. |

Each evaluation makes one keyed lookup. Read once per browser view, Edge request, or scheduled run and reuse that value within the operation. There is no shared cache, polling, or per-evaluation audit. A committed change is visible to the next lookup under normal read-committed isolation. An already-rendered view needs a reload or explicit re-evaluation, and running operations retain their decision. Give irreversible workflows an appropriate fresh check before beginning side effects.

```js
// Browser module. Use the site's existing configured Supabase client.
import { isFeatureEnabled } from '/assets/js/feature-flags.mjs';
const showFeature = await isFeatureEnabled(client, 'weekly_email_digest');
```

The example browser check would remain off unless the flag's definition explicitly allowed browser visibility.

```js
// Edge Function. First authorize the user or scheduled caller.
import { isFeatureEnabled } from '../_shared/feature-flags.mjs';
const shouldRun = await isFeatureEnabled(serviceClient, 'weekly_email_digest');
```

```sql
-- In a trusted database function after the operation's usual access checks.
if private.snh_feature_flag_value('weekly_email_digest') is true then
  -- Perform the enabled work.
end if;
```

Enforce consequential behavior where the side effect happens. Continue to check permissions, user identity, and RLS independently. Direct table privileges are revoked and RLS is enabled. Browser RPCs only reveal a Boolean for a requested active, browser-visible key. The service-role RPC returns the Boolean for any requested active key. Keep service credentials in server code. The admin list and mutation require a signed-in Website Administrator, including when called outside the UI.

## Deploy, release, and roll back

Staging and production have separate Supabase projects. Apply the foundation and relevant registration migrations to the intended project before deploying a consumer. Confirm the project and migration parity using the [staging and release workflow](netlify-previews.md). Verify behavior with the flag off, then exercise both states and verify permissions in staging. Promote the code and migrations through the normal release process. Enable a release separately in each environment after verification. A staging change never copies to production.

Leave additive registry migrations in place during an application rollback. Runtime values survive deploys and application rollbacks. Old builds ignore keys they do not reference. A build that still refers to a retired key evaluates it as off, so retire only after supported rollback versions no longer depend on it. Use a forward migration and set `retired_at`. Keep the row as a tombstone and never repurpose its identifier.

## Administration and observability

- `snh_list_feature_flags()` returns the registry to Website Administrators. Clients can use category, review date, and retirement timestamp to derive filters and review status. Display the environment from the configured Supabase project, using the existing staging and production project mapping.
- `snh_set_feature_flag(p_key, p_enabled, p_expected_updated_at, p_reason)` accepts an existing active key, a Boolean, the full timestamp string returned by the list without JavaScript date conversion, and a reason of 1 to 500 characters. Concurrent edits must refresh after a stale timestamp rejection. An unchanged value creates no audit event.
- Each successful change and its audit record commit together. Operations Audit uses `module = operations` and `entity_type = feature_flag`. The record contains the key, actor, shared modification timestamp, old and new Boolean values, and the reason in metadata. Use the existing Audit RPC and retention policy.
- For a future job that intentionally skips work, record a completed `operations_job_runs` entry with `status = 'succeeded'`, `finished_at`, and result fields `outcome = 'skipped'`, `skip_reason = 'feature_flag_disabled'`, and `flag_key`. Jobs and Overview should interpret this as an intentional skip, suppress health warnings attributable solely to the configured pause, and exclude the entry from last successful **work** calculations. Storage lookup failures are distinct from intentional skips and follow the job's documented error policy. When a job needs to distinguish the two, use the Edge helper `readFeatureFlag(client, key)` or the trusted SQL lookup. Only an explicit `false` represents a registered flag intentionally set to off. Existing jobs retain their current behavior.

### Emergency administration

Use the same admin RPC if an authenticated Website Administrator session is available. If the site is unavailable and database access is required, an authorized database operator can use the intended project's SQL Editor to invoke that RPC under their own Website Administrator identity. Verify the project and actor first. Copy the current `updated_at` from `snh_list_feature_flags()` to preserve the concurrent-change check. Use the incident reference in the reason. Never write the runtime column directly.

```sql
begin;
set local role authenticated;
select set_config('request.jwt.claim.sub', '<your Website Administrator auth user UUID>', true);
select public.snh_set_feature_flag(
  '<flag_key>', false, '<exact updated_at from the list>'::timestamptz,
  'Incident reference and reason'
);
commit;
```

Verify the returned value and audit entry. If the Supabase project itself is unavailable, the consumer's documented failure policy applies until service is restored.

## Testing and follow-up

Use test-only fixtures for both values, hidden and absent keys, failures, admin and non-admin sessions, timestamp conflicts, audit rollback, and repeat registration. Future consumers should test both paths through the entry point and verify side effects and authorization independently. Run `node --test scripts/feature-flags*.test.mjs` for the foundation tests.

Use **Operations → Feature Flags** to review the environment and registered values. Runtime changes require confirmation and a reason. Record a lifecycle review with a retention reason and a next date after today in Eastern Time. A review updates the shared modification timestamp and actor, and leaves the runtime value and default intact. Concurrent runtime and review edits use the same timestamp. After a conflict, refresh the record and reconsider the change. Review and runtime history both appear in Operations Audit. The flag's **View audit history** action opens history filtered to that exact key. Overview counts overdue reviews separately from flags due today and treats them as maintenance.

Apply the foundation before the administration migration, then publish the site. The administration migration requires no Edge deployment. For staging's partially reconciled history, deploy only the reviewed file with its canonical version. Use an isolated CLI work directory with empty migration files for the version IDs already confirmed in the hosted ledger, and copy in the one new, reviewed SQL file. Use the explicit staging project ref and `--skip-vault`. Proceed only when the dry run lists exactly the intended file. Verify the canonical version and deployed objects afterward. Keep the temporary version markers out of Git. Record any unrelated ledger drift separately.

## Public Presence (#367)

Keep the server-only release flag `public_presence` off until acceptance. It gates both RPCs and the Executive tab independently of Calendar. Apply the migration before enabling in Operations. Reload after changing the flag. Disabling hides the inventory and rejects writes while retaining records.

Like Executive Overview, this inventory is readable by signed-in accounts, including Basic members. Confirmed Board members and effective Club Admins (Webmasters) can maintain it. Owners are individual names, independent of website permissions. Enter only public observations and member-safe instructions. Never paste credentials or access links. Notes are shared with members too.

Start with approved details, then add confirmed listings. Check social (Facebook, Instagram), maps (Google Business Profile, Apple Maps hours) and pinball directories (Pinball Map, Pinside, Kineticist if listed). The club profile is independent of hard-coded site copy. Update both when details change or they can drift. Only approve verified club numbers. Choose intentionally blank for no official phone.

Record a fresh live capture every six calendar months or when flagged. Empty fields are unknown, explicit blanks are JSON null, and N/A excludes unsupported fields from comparison. Differences are literal, including formatting. Use Unable to verify for failed checks to preserve the last successful capture. For correction requests or a possible Webmaster integration, check Notes before adding a task.

All sources use manual entry. Future read-only collectors should first establish permitted access and available fields per source, normalize into the same common keys plus optional extras, and keep failures separate from successful captures. No external services are contacted by the inventory.
