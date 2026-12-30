# Pinball Map visit comparison · #449

Read-only snapshots taken December 30, 2026 UTC. Staging and production agree on model, premises and recorded intervals after address normalization.

## What needs review

Of 165 reported visits, each catalog has 67 unique exact matches, 63 inside compressed rows, 31 with date differences and four with overlapping candidates. No visit lacks any overlapping row. The 31 date-only discrepancies are one-day shifts on arrival, departure or both. Verify them before changing dates.

The two Lord of the Rings records cover the same three visits. Alien Poker has two overlapping Bridge Street rows. Keep Rush and The Bally Game Show same-day movements for human review. Rush LE to Premium may represent a correction. The owner confirmed Star Wars Pro and Premium were separate cabinets.

Keep all 19 unlinked entries, including 18 with unknown dates and Play Boy with recorded dates. Production has a manual false override on Flight 2000. KISS uses different titles and slugs for model 2353.

## Deployment check

The #448 movement planner proposes no game creations or updates on either snapshot. Verified aliases eliminated 10 staging and 47 production review flags. Each environment retains 57 review items. Both runs match the independently normalized inputs and preserve stored addresses. This offline simulation excludes machine-details enrichment, conditions, images, deleted games and live RPC calls.

[Visit-by-visit exceptions](exceptions.md) are matched by location, machine ID and premises using inclusive New Hampshire dates. A listing identifies a model, not a physical cabinet. The April 24, 2026 move separates Haines from Bridge Street. No historical changes were applied.
