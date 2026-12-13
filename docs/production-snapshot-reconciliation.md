# Production snapshot reconciliation

GitHub Actions runs **Reconcile production public snapshots** daily at 09:17
UTC and supports manual runs from `main`. The workflow uses a dedicated
reconciliation secret to invoke the production publisher. AWS and Supabase
service credentials stay inside the production Edge environment.

The worker holds the production publisher lease while comparing public
Supabase data to the existing S3 objects. It defers while queued changes
could account for differences. It reports drift before a conditional repair
and records the repaired S3 version in a publication receipt. No-drift runs
do not write an object or receipt. An unreadable or missing S3 object fails
the check so an operator can investigate or restore a version.

Configure `PRODUCTION_SNAPSHOT_RECONCILE_SECRET` in the repository's Actions
secrets and in the production Edge environment. This credential authorizes
reconciliation only. Production's normal read-source preference is separate
from the reconciliation job.
