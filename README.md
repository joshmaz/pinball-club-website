# Pinball Club Website

Official site for the Southern New Hampshire Pinball Club, including public pages and the member portal.

## What is live now

- Public club pages (`index.html`, `events.html`, `games.html`, `about.html`, etc.), including the searchable Pingolf Targets library and printable nine-machine practice scorecard (`pingolf-targets.html`).
- Home page "Right now" messaging (new venue lease update + Discord as the club's day-to-day chat)
- Our games links the current lineup (`games.html`), Club timeline (`club-timeline.html`), Pingolf Targets (`pingolf-targets.html`) and Time on Tilt (`on-the-floor.html`). The timeline opens on today’s lineup and includes:
  - timeline slider from today to earlier lineups
  - date jump input for custom snapshots
  - show-all mode for full historical lineup
  - between-locations messaging when no current lineup exists
  - per-machine PinTips links to Match Play Events when available
- Supabase-backed sign up and sign in
- Member dashboard (`members.html`) with:
  - role-gated Operations Overview for Club Administrators, including integrations, AI usage, cache, messaging, jobs and audit; deployment-specific details are in `docs/operations.md`
  - Website Publishing tools for authorized editors and administrators
  - profile editing grouped into Account (name basics + avatar URL), Pinball profiles (IFPA, Stern Insider, MatchPlay player ID), privacy information, and Password
  - live IFPA profile link preview based on entered IFPA player number
  - current membership status display (status, tier, renews/ends) plus a phase-0 writeup of how membership works today (treasurer-tracked, $40/month or $480/year, pay via cash or PayPal at [paypal.me/snhpinball](https://paypal.me/snhpinball))
  - role-gated **Member Tools** panel (member directory with membership status fields, stats, role grants/revokes, and manual membership updates) backed by Supabase RPCs
  - role-gated Events, Photos, and Games panels for designated helpers (Photos panel ships full upload/caption/publish/regenerate/unpublish/delete via Supabase Storage; see `docs/photos-foundation.md`)
  - shared Club & machine notes panel: every signed-in member can read and add notes (submitter is recorded; Pinball Map imports are labeled separately); members with any portal helper role can edit notes and change status (Incoming / In progress / Resolved)
  - password change for signed-in users
- Password recovery from `signin.html` ("Forgot Password" email flow via Supabase Auth + Resend SMTP)

## Membership state

Supabase Auth handles website identity and sessions. Membership status and role
assignments are maintained by club staff through the member tools. The website
does not currently process dues, manage subscriptions, or receive payment
provider webhooks. The [PayPal reporting workflow](docs/paypal-membership-sync.md)
collects payment history on staging for comparison, monthly reports and review.
It cannot change subscriptions or grant membership access.
See [account deletion and membership trends](docs/account-deletion-and-membership-trends.md)
for the documented boundary around future billing integrations.

## Project layout

- `assets/css/styles.css` - shared site styles
- `assets/js/supabase-init.js` - creates Supabase client from runtime config
- `assets/js/games.js` - games catalog rendering, timeline/date travel, and enrichment link behavior
- `assets/js/site-auth.js` - shared session, user-role, and capability helpers for Member Tools and progressive public-page enhancements
- `assets/js/site-account.js` - progressive public-site account menu with dashboard and sign-out actions
- `assets/js/member-routes.js` - validated Member Tools panel/item routes, including direct game and event editor links
- `assets/js/member-portal.js` - profile/membership helpers and member-tool RPC/API helpers (with compatibility exports for shared auth helpers)
- `signin.html` - sign up/sign in experience
- `members.html` - authenticated account page

## Supabase notes (current implementation)

- `public.members` stores `first_name`, `last_name`, `display_name`, and `avatar_url` for each member, keyed by `user_id` (the Supabase Auth UID).
- External pinball-platform identifiers live in `public.external_accounts`, one row per (`member_id`, `provider_slug`):
  - `ifpa` for an IFPA player number (also stores the `ifpapinball.com` profile URL in `account_url`)
  - `stern_insider` for a Stern Insider username
  - `matchplay_events` for a MatchPlay player ID
  - The portal reads these via the `snh_get_my_external_accounts` RPC and writes them with `upsert`/`delete` on the table; clearing a field deletes the matching row.
- Ordinary member upkeep uses security-definer RPCs gated by effective Membership Editor access. Role grant/revoke RPCs additionally enforce delegation: Membership Editor cannot delegate; Membership Admin can manage Membership Editor and Events/Photos/Games/Publishing roles; Website Administrator can manage all eleven assignable roles after the Publishing migration subject to self/last-admin safeguards.
- Manual membership updates in Member Tools use `snh_set_member_membership` with allowlisted status values (`active`, `past_due`, `expired`, `canceled`, `inactive`) and a latest-record update pattern in `public.memberships` (fallback insert when no membership row exists yet).

## Role-gated UI sections

The member dashboard sidebar uses effective capabilities; the table lists assignments that confer access. `club_admin` displays as **Website Administrator**. Admin inherits its corresponding Editor, and Website Administrator inherits all domain Admin/Editor capabilities. Exactly eleven roles are persisted and assignable after the Publishing migration; `website_volunteer` is derived from any recognized assignment. See the [canonical authorization policy](docs/website-roles-and-authorization-policy.md). UI gating is **not** a security boundary; the same role checks must exist in RLS policies and `SECURITY DEFINER` RPCs.

| Sidebar label  | Panel heading            | Roles that grant access                                       | Notes                                                                                  |
|----------------|--------------------------|---------------------------------------------------------------|----------------------------------------------------------------------------------------|
| Profile        | Profile                  | Any signed-in member                                          | Always shown.                                                                          |
| Membership     | Membership               | Any signed-in member                                          | Always shown.                                                                          |
| Notes          | Club & machine notes     | Any signed-in member can read and add notes                   | Editing and status workflow require any portal helper role (events, photos, games, or membership). |
| Member Tools   | Member Tools             | `membership_editor`, `membership_admin`, `club_admin`         | Listed in code as `ROLE_GROUPS.MEMBERSHIP_MANAGE_ACCESS`; includes manual membership status/tier/end-date updates plus role grants/revokes only for authorized Admins. |
| Events         | Events                   | `events_editor`, `events_admin`, `club_admin`                 | `ROLE_GROUPS.EVENTS_MANAGE_ACCESS`. Delete also requires `events_admin` or `club_admin` (`ROLE_GROUPS.EVENTS_DELETE_ACCESS`). |
| Photos         | Photos                   | `photos_editor`, `photos_admin`, `club_admin`                 | `ROLE_GROUPS.PHOTOS_ACCESS`. Album/asset editor: upload, caption, publish, regenerate, unpublish. Delete (album/asset) requires `photos_admin` or `club_admin`. See `docs/photos-foundation.md`. |
| Games          | Games                    | `games_editor`, `games_admin`, `club_admin`                   | `ROLE_GROUPS.GAMES_ACCESS`; permanent uploaded-image and Pingolf target deletion require effective Games Admin. |

Publishing Editor/Admin form a separate homepage-content domain. Authorized
editors manage announcements and featured activities through the Website
Publishing panel. See [Publishing operations and deployment](docs/publishing-domain.md).

Role groups are defined in `assets/js/site-auth.js` as `SNHSiteAuth.ROLE_GROUPS` and re-exported for compatibility as `SNHMemberPortal.ROLE_GROUPS`. The browser catalog and canonical SQL effective-role helpers define inheritance. Keep browser capabilities in sync with the RLS/RPC checks in `supabase/migrations/`. See `CLAUDE.md` for the full `member_roles` model and bootstrap instructions.

## Games catalog (relational)

After applying migrations, bulk-load from the repo JSON (requires **service role** in `.env` as `SUPABASE_SERVICE_ROLE_KEY`; local only, never in CI for public builds):

```bash
node --env-file=.env scripts/import-games-json.mjs
```

To refresh both public Games and Events snapshots from Supabase (requires
`SUPABASE_URL` and `SUPABASE_ANON_KEY`, never the service-role key):

```bash
node --env-file=.env scripts/snapshots.mjs refresh
node scripts/snapshots.mjs check
```

Both files include schema version, source, generation time, record count, and
stable IDs. Games, the homepage game gallery, and Events share a validated loader;
a successful empty database result stays empty. Database failures can use saved
JSON, with freshness shown on the Games and Events pages. See
[public snapshots](docs/public-snapshots.md) for the contract, age checks, and the
separate roles of curated Highlights and static Resources.

### Pinball Map (ingest, status, attribution)

Location activity from [Pinball Map](https://pinballmap.com/) is merged into the relational games catalog by the Edge Function `supabase/functions/pinballmap-ingest`. Full operator notes live in `docs/games-relational-migration-plan.md`.

**Hosted schedule**

- Migration `supabase/migrations/20260523120000_pinballmap_ingest_pg_cron.sql` registers **pg_cron** job `pinballmap-ingest-every-6h` (every six hours, UTC) that POSTs to the Edge Function using **pg_net**.
- The forward migration `supabase/migrations/20260928190000_pinballmap_ingest_scheduler_auth.sql` replaces the caller without changing the six-hour schedule. It requires Vault entries `snh_pinballmap_ingest_supabase_url`, `snh_pinballmap_ingest_anon_key` (transport only), and `snh_pinballmap_ingest_scheduler_secret`.
- Store the same dedicated random scheduler credential in Vault as `snh_pinballmap_ingest_scheduler_secret` and in Edge secrets as `PINBALLMAP_INGEST_SCHEDULER_SECRET`. Cron sends it in **`x-pinballmap-scheduler-secret`**, never in the URL or body. Missing configuration skips the HTTP call with a non-secret warning.
- The Edge Function still uses hosted `SUPABASE_URL` and elevated keys for database work, plus the required `PINBALLMAP_API_TOKEN`. See [deployment and rotation instructions](docs/games-relational-migration-plan.md#ingestion-authentication-deployment-and-rotation).

**Database**

- Each successful ingest writes an `audit_log` row (`module` = `games`, `action` = `import`, `entity_type` = `pinballmap_ingest`) with a timestamp and a small summary (`updates_count`, `creates_count`, `location_id` in `new_data`).
- Authenticated games editors can read that timestamp through the RPC `snh_pinballmap_ingest_status()` (returns JSON: `last_ingest_at`, `location_id`, `ingest_summary`). Defined in `supabase/migrations/20260523110000_pinballmap_ingest_status_rpc.sql`; callers must pass the usual games-role gate inside the function (`snh_member_has_games_access()`).

**Member portal**

- In `members.html` under **Games**, the catalog editor shows a short **Pinball Map** credit line, the **last catalog sync** time from `snh_pinballmap_ingest_status` (via `SNHMemberPortal.pinballmapIngestStatus()`), and a **Run Pinball Map ingest now** control that invokes the same Edge Function the scheduler uses (`SNHMemberPortal.pinballmapIngestInvoke()` in `assets/js/member-portal.js`). If the migration is not applied yet, the status line falls back to a short explanation instead of failing the panel.
- **Club & machine notes** copy explains that some rows are imported from Pinball Map submissions and others are created in the portal.

**Public site**

- `games.html` includes a footnote that credits Pinball Map and links to their site for the API-backed stint history copy.

**Operator note**

- `verify_jwt = false` allows the handler to support both authentication paths. A present `x-pinballmap-scheduler-secret` header selects scheduler authentication and must match the configured secret; failure never falls back to user authentication. Without that header, a verified user JWT and `games_editor`, `games_admin`, or `club_admin` are required. Public keys and matching `Authorization`/`apikey` headers grant no ingestion authority. Only POST ingests; OPTIONS is side-effect-free.
- Manual calls retain the verified user actor. Scheduled calls retain System attribution. Request bodies cannot supply an actor or select authentication mode.

## Deployment

The site deploys to AWS S3 and CloudFront from both long-lived branches.
Feature work starts from `staging`, merges to `staging` for review, then reaches
`main` through a separate release PR. Netlify Deploy Previews are used for PRs
targeting `staging`. Before saving data in a preview, verify which Supabase
project its generated public configuration selects.

The static workflow builds and publishes the site. It does not apply database
migrations or deploy Edge Functions. Review those backend changes separately,
apply them to staging, and verify their deployed behavior before promoting a
release. See [staging, migrations, and release workflow](docs/netlify-previews.md)
for environment settings, migration-history cautions, and release checks.

The Wix-era museum is hosted independently at [archive.snhpinballclub.com](https://archive.snhpinballclub.com/) from [joshmaz/snhpc-website-archive](https://github.com/joshmaz/snhpc-website-archive). Its S3/CloudFront deployment, HTTPS, navigation, images, redirects and 404 behavior were verified before removing the duplicate here. `wix_archive/` now contains only small HTML redirects for the 12 historical page URLs; keep these in production and preview builds so bookmarks continue working. These are browser redirects (JavaScript preserves query strings and fragments, with a meta-refresh and clickable-link fallback), not HTTP 301 responses. Archived assets and mirror tooling are no longer deployed from this repository. Maintain museum content and image restoration in the archive repository.

## Email (Resend)

Auth and transactional email use **Resend**. Supabase Auth sends password reset and other auth mail through Resend SMTP (configured in the Supabase dashboard). Public contact address on the site: **support@snhpinballclub.com** (inbound currently forwarded via Cloudflare Email Routing).

Full setup, secrets, and the branded-template roadmap: **`docs/email.md`**.

Local Resend API smoke test:

```bash
cd scripts/resend && npm install
node --env-file=../../.env send-test-email.mjs
```

## Architecture notes

- Staging, hosted migration history, release, and recovery: `docs/netlify-previews.md`
- Audit logging design: `docs/audit-logging-design.md`
- Email (Resend, Supabase SMTP, support address): `docs/email.md`
- Website task agents planning: `docs/website-task-agents.md`
- Games catalog (Supabase + optional DB-backed public page): `docs/games-relational-migration-plan.md`
- Games AI enrichment assistant (member editor, Edge Function, rollback): `docs/games-ai-assistant.md`
- Multi-tenant guardrails while building single-tenant features: `docs/multi-tenant-notes.md`
- Dynamic photos foundation (schema, RPCs, Edge Functions, threat model, test plan): `docs/photos-foundation.md`

## Lightweight PR checklist (tenant-safe by default)

Before merging, quickly confirm:

- Ownership is explicit for new/changed data (who owns each record?).
- Read/write access rules are clear (who can read, create, update, delete?).
- Authorization is enforced server-side (RLS/RPC), not only in UI.
- Queries are scoped (avoid broad reads filtered in client code).
- New schema/API work has a clear future path to `tenant_id`.

## Secrets and local configuration

Supabase URL and anon key are not committed. They are generated into `assets/js/config.js` by `scripts/write-config.mjs`.

1. Configure the repository Actions values described in
   [staging, migrations, and release workflow](docs/netlify-previews.md).
   Staging and production use separate public Supabase URL/key pairs.
2. A push to `staging` or `main` builds the site with that branch's public
   Supabase configuration. AWS staging settings are scoped in the workflow.
3. For local development, copy `.env.example` to `.env`, set the same values, then run:
  ```bash
   node --env-file=.env scripts/write-config.mjs
  ```

`assets/js/config.js` is gitignored. If missing, Supabase-backed pages will show unavailable auth behavior.

### Resend (email)

- **Local scripts:** add `RESEND_API_KEY` to `.env` (see `.env.example`).
- **Supabase Auth SMTP:** same API key as the SMTP password (Authentication → Email → SMTP Settings); not read from `.env`.
- **Edge Functions:** when a function sends mail via the API, run `supabase secrets set RESEND_API_KEY=re_…` after local `.env` changes.
- Rotate the key in Resend, then update `.env`, Supabase SMTP, and any Edge Function secrets together.

See `docs/email.md` for SMTP field values and the branded auth-template checklist.

## Security notes

- The Supabase anon key is expected to be public in browser code.
- Protect sensitive data with Row Level Security policies.
- Never expose the Supabase service role key in frontend code or GitHub Actions secrets.

### Imported PinTips

Game cards include a read-only Tips tab backed by the official daily PinTips export. Games Admins can refresh it in Member Tools; Operations shows refresh health and matching counts. See [PinTips imports and deployment](docs/pintips.md) for matching limitations, migrations, secrets, scheduling, and validation.

## Account deletion and membership trends

The account deletion policy, billing boundary, membership trend definitions, and environment-specific deployment checks are documented in [account deletion and membership trends](docs/account-deletion-and-membership-trends.md). The current staging baseline has the `account-delete` function and receipt-cleanup job; the daily membership snapshot job is not registered there, so trend capture must be verified before relying on new points.

New website roles and Full Access grants require a verified Auth email after applying `20261016120000_require_verified_access_grants.sql`. Verified Basic Members can volunteer. Authorized removal and deactivation remain available for unverified accounts. See the [read-only verification inventory and deployment order](docs/account-deletion-and-membership-trends.md#verification-prerequisite-for-access-grants).
