import { snapshotPublisher } from "../_shared/snapshot-publisher.ts";

Deno.serve(snapshotPublisher({
  project: "https://eptbdrwmcwogxcjleudv.supabase.co",
  bucket: "https://snhpc-staging-snapshots-049145893448-us-east-1.s3.us-east-1.amazonaws.com",
  account: "049145893448",
  region: "us-east-1",
  prefix: "STAGING_SNAPSHOT",
  leaseRpc: "snh_staging_snapshot_lease",
}));
