# Option B staging rehearsal

This is a frozen comparison through December 28, 2026 at 3:17 PM Eastern.
Only the private staging schema `dues_trial_2026` was populated. There is no switch in the website, scheduled write, delivery, change to access, or retirement step.

The review uses a private production baseline with anonymous member keys. Keep the detailed comparison and all provider responses outside the public repository.

## How the trial works

1. Use `readReport(env)` from `rebuild.mjs` for the fixed 2026 window. Use the three read-only results from `sources.sql` for decisions, saved contacts and the comparison baseline. The two aggregate queries return arrays in their items field. Never commit customer data or matching hashes.
2. In memory call `rebuild(feed, decisions, links, before)`. It joins the sources to PayPal, prioritizes direct transaction matches over overlapping manual records, and assigns snapshot-local numeric identifiers. The comparison baseline is separate from the output allocations. The three-person family allocation is specific to the verified equal shares in this snapshot. Preserve a separate review for other splits.
3. For a fresh masked staging instance only, `loadTrial(data, ddl, checks)` produces a single SQL transaction using `schema.sql` and `checks.sql`. It refuses to replace an existing schema. Only the numeric trial data and controlled payment fields enter staging. Run `compare.sql` for repeatable read-only inspection. Offline tests use `node --test scripts/dues-ledger-trial/rebuild.test.mjs`.
4. The trial intentionally uses temporary identities. A deployable ledger still needs persistent transaction keys, ongoing import and manual-entry workflows, correction and reversal handling, and an authorized UI. No source can be retired on the basis of this snapshot alone.
