# Pinball Map visit comparison · #449

Read-only snapshots taken December 30, 2026 UTC. Staging and production agree on model, premises and recorded intervals after address normalization.

## What needs review

Of 165 reported visits, each catalog has 67 unique exact matches, 63 inside compressed rows, 31 with date differences and four with overlapping candidates. No visit lacks any overlapping row. The 31 date-only discrepancies are one-day shifts on arrival, departure or both. Verify them before changing dates.

The two Lord of the Rings records cover the same three visits. Alien Poker has two overlapping Bridge Street rows. Keep Rush and The Bally Game Show same-day movements for human review. Rush LE to Premium may represent a correction. The owner confirmed Star Wars Pro and Premium were separate cabinets.

Keep all 19 unlinked entries, including 18 with unknown dates and Play Boy with recorded dates. Production has a manual false override on Flight 2000. KISS uses different titles and slugs for model 2353.

## Deployment check

The #448 movement planner proposes no game creations or updates on either snapshot. Verified aliases eliminated 10 staging and 47 production review flags. Each environment retains 57 review items. Both runs match the independently normalized inputs and preserve stored addresses. This offline simulation excludes machine-details enrichment, conditions, images, deleted games and live RPC calls.

[Visit-by-visit exceptions](exceptions.md) are matched by location, machine ID and premises using inclusive New Hampshire dates. A listing identifies a model, not a physical cabinet. The April 24, 2026 move separates Haines from Bridge Street. No historical changes were applied.

## Confirmed corrections after the audit

Keep the archived feed and the original comparison above as evidence. The visit planner now treats two sequences at location 8908 as continuous when the complete movement IDs, models, directions and Eastern dates match.

- Rush was a Premium throughout April 18–August 29, 2024. Enhanced lighting led to the LE misidentification. The May 2 re-listing and June 24 edition correction were not cabinet changes.
- The Bally Game Show remained at the club on September 26, 2024. Preserve its September 5, 2024–April 13, 2025 visit and both earlier visits.
- Grand Prix arrival 709836 was November 30, 2026 at 10:25 PM Eastern. Use the club date for the open Bridge Street stint. The normal importer already interprets the timestamp correctly.

Catalog cleanup is separate from deploying the importer. On staging, soft-delete the unused Rush LE entry only after checking references and the Premium stint. Retain its linked image and audit history. Correct only the Grand Prix arrival date. No migration or scheduled backfill is included. Verify by replaying the archived feed against the corrected rows without invoking the live import. Leave Flight 2000 untouched.
