# Club activity audit for #447

The April 24, 2026 snapshot contains 314 distinct submissions for location 8908, spanning September 8, 2017 through April 23, 2026. All 306 IDs from commit 95fe225 match on retained fields. The eight additional IDs are 616498 through 616505. No missing or changed IDs were found between those snapshots.

The 143 arrivals and 143 departures pair by machine ID. This does not establish physical copy identity or resolve edition corrections. Use the December 30 snapshot for Bridge Street. All 314 archived IDs match after comparing timestamps as instants. Supplied export pagination metadata is reported as recorded.

Run from the worktree root with Node 22 or later. Each run needs a new output directory.

    node --test scripts/audit-pinballmap.test.mjs
    node scripts/audit-pinballmap.mjs --baseline baseline-check
    node scripts/audit-pinballmap.mjs --live live-check
    node scripts/audit-pinballmap.mjs path/to/export.json export-check

Live mode reads PINBALLMAP_API_TOKEN from the environment. Keep the token and raw exports outside Git. Export mode expects user_submissions and optionally meta.submission_count and meta.fetched_at. Only live mode verifies pagination. Check audit.json for coverage, differences against the 314-row baseline and unpaired movements. Open arrivals may be current games. The sanitized activity.json preserves source timestamps and machine names. movements.json adds New Hampshire dates and excludes deleted records. Neither catalog nor the importer is accessed.
