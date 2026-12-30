# Southern NH Pinball Club | Pinball Map 8908

Collected via a temporary staging reader on December 30, 2026 UTC. The API reported 347 submissions. Six pages of 50 plus 47 on page seven yielded 347 distinct IDs. Page one matched on replay. No personal details or free text retained.

All 314 April archive IDs matched on retained fields after comparing instants. The feed uses Pacific offsets and the archive used Eastern offsets. The 33 additions include 22 arrivals, two removals, eight condition reports and one location confirmation. The latest event is a Venom (Premium) condition report on December 25.

The 310 movements produce 145 pairs and 20 still open by machine ID. A movement is a report, not proof of physical copy identity. Both premises share the same location ID. Verify premises against the club move dates before assigning stints. The API cannot establish unreported or permanently deleted history.

feed.json preserves sanitized source timestamps and retrieval metadata. Generated activity.json contains the same rows. Generated movements.json adds club dates. audit.json lists the differences and open arrivals. The data directory contains the sanitized April baseline.

The club owner confirmed that Star Wars (Pro) and Star Wars (Premium) were distinct physical machines. Keep arrivals 670074 and 679030 separate. Removal 679031 belongs to Pro.

Reproduce from this folder with Node 22 or later.

    node scripts/audit-pinballmap.mjs feed.json replay
