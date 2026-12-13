import { snapshotPublisher } from "../_shared/snapshot-publisher.ts";

const account = Deno.env.get("PRODUCTION_SNAPSHOT_AWS_ACCOUNT_ID") ?? "";
const region = Deno.env.get("PRODUCTION_SNAPSHOT_AWS_REGION") ?? "";

if (!/^\d{12}$/.test(account) || !/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region)) {
  Deno.serve(() => Response.json({ error: "Production snapshot destination is unconfigured." }, { status: 503 }));
} else {
  Deno.serve(snapshotPublisher({
    project: "https://dawypferbucqanrkcdkj.supabase.co",
    bucket: `https://snhpc-production-snapshots-${account}-${region}.s3.${region}.amazonaws.com`,
    account,
    region,
    prefix: "PRODUCTION_SNAPSHOT",
    leaseRpc: "snh_production_snapshot_lease",
    allowReconciliation: true,
  }));
}
