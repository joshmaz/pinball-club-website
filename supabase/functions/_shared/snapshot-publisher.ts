import { AwsClient } from "npm:aws4fetch@1.0.20";
import { fetchSnapshot, publicData } from "./public-snapshot-export.mjs";
import { publishQueuedChanges, reconcilePublishedSnapshot } from "./public-snapshot-changes.mjs";

const datasets = ["games", "events"] as const;
type Dataset = typeof datasets[number];
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

async function authorized(supplied: string | null, expected: string | undefined) {
  if (!expected || !supplied || supplied.length !== expected.length) return false;
  const encoder = new TextEncoder();
  const digest = async (value: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
  const [left, right] = await Promise.all([digest(expected), digest(supplied)]);
  return left.reduce((difference, byte, index) => difference | (byte ^ right[index]), 0) === 0;
}

type Publisher = { project: string; bucket: string; account: string; region: string; prefix: string; leaseRpc: string; allowReconciliation?: boolean };

export function snapshotPublisher({ project, bucket, account, region, prefix, leaseRpc, allowReconciliation = false }: Publisher) {
  return async (request: Request) => {
    if (request.method !== "POST") return json({ error: "POST required" }, 405);
    if (Deno.env.get("SUPABASE_URL")?.replace(/\/$/, "") !== project) {
      return json({ error: "Publisher is unavailable for this project." }, 403);
    }
    const reconcile = request.headers.has("x-snapshot-reconcile-secret");
    const header = reconcile ? "x-snapshot-reconcile-secret" : "x-snapshot-wake-secret";
    const secret = Deno.env.get(prefix + (reconcile ? "_RECONCILE_SECRET" : "_WAKE_SECRET"));
    if ((reconcile && !allowReconciliation) || !await authorized(request.headers.get(header), secret)) {
      return json({ error: "Not authorized" }, 401);
    }
    const publicKey = Deno.env.get("SUPABASE_ANON_KEY");
    const internalKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const accessKeyId = Deno.env.get(prefix + "_AWS_ACCESS_KEY_ID");
    const secretAccessKey = Deno.env.get(prefix + "_AWS_SECRET_ACCESS_KEY");
    if (!publicKey || !internalKey || !accessKeyId || !secretAccessKey) {
      return json({ error: "Snapshot publisher credentials are incomplete." }, 503);
    }
    const aws = new AwsClient({ accessKeyId, secretAccessKey, region, service: "s3", retries: 0 });
    const internalHeaders = { apikey: internalKey, Authorization: `Bearer ${internalKey}` };
    const snapshotHeaders = { "x-amz-expected-bucket-owner": account };
    const leaseId = crypto.randomUUID();
    async function lease(release: boolean) {
      const response = await fetch(`${project}/rest/v1/rpc/${leaseRpc}`, {
        method: "POST",
        headers: { ...internalHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ p_lease_id: leaseId, p_release: release }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`Worker lease failed (HTTP ${response.status}).`);
      return await response.json() === true;
    }

    async function readQueue(dataset: Dataset, limit: number) {
      const url = new URL("/rest/v1/public_snapshot_changes", project);
      url.search = new URLSearchParams({
        dataset: `eq.${dataset}`, select: "record_id,revision", order: "queued_at.asc,record_id.asc", limit: String(limit),
      }).toString();
      const response = await fetch(url, { headers: internalHeaders, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`Queue read failed (HTTP ${response.status}).`);
      return response.json();
    }

    async function acknowledge(dataset: Dataset, revisions: string[]) {
      const url = new URL("/rest/v1/public_snapshot_changes", project);
      url.search = new URLSearchParams({ dataset: `eq.${dataset}`, revision: `in.(${revisions.join(",")})` }).toString();
      const response = await fetch(url, { method: "DELETE", headers: internalHeaders, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`Queue acknowledgment failed (HTTP ${response.status}).`);
    }

    async function receipt(dataset: Dataset, fields: Record<string, unknown>) {
      const response = await fetch(`${project}/rest/v1/rpc/snh_write_snapshot_publish_receipt`, {
        method: "POST",
        headers: { ...internalHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ p_lease_id: leaseId, p_dataset: dataset, ...fields }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`Snapshot receipt could not be recorded (HTTP ${response.status}).`);
      return await response.json();
    }

    async function readPublished(dataset: Dataset) {
      const response = await aws.fetch(`${bucket}/snapshots/${dataset}.json`, {
        headers: snapshotHeaders, signal: AbortSignal.timeout(20000),
      });
      const etag = response.headers.get("ETag");
      if (!response.ok || !etag) throw new Error(`Snapshot read failed (HTTP ${response.status}); reconcile if missing.`);
      const pendingReceipt = response.headers.get("x-amz-meta-publish-receipt");
      if (pendingReceipt) await receipt(dataset, {
        p_id: pendingReceipt, p_version: response.headers.get("x-amz-version-id"),
        p_published_at: response.headers.get("Last-Modified"),
      });
      const object = await response.text();
      try {
        const { data } = publicData.validateSnapshot(dataset, JSON.parse(object), { requireMetadata: true });
        return { etag, data };
      } catch {
        return { etag, problem: "invalid snapshot" };
      }
    }

    async function writePublished(dataset: Dataset, published: { etag: string }, records: unknown[], changes: unknown[], revisions: string[], origin = "queued edit") {
      const payload = publicData.createSnapshot(dataset, records);
      const id = await receipt(dataset, { p_origin: origin, p_changes: changes, p_revisions: revisions });
      const response = await aws.fetch(`${bucket}/snapshots/${dataset}.json`, {
        method: "PUT",
        headers: {
          ...snapshotHeaders, "If-Match": published.etag, "Content-Type": "application/json",
          "Cache-Control": "public, max-age=0, s-maxage=30",
          "x-amz-meta-publish-receipt": id,
        },
        body: JSON.stringify(payload, null, 2) + "\n",
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new Error(`Snapshot write failed (HTTP ${response.status}); changes remain queued.`);
      const version = response.headers.get("x-amz-version-id");
      await receipt(dataset, { p_id: id, p_version: version, p_published_at: response.headers.get("Date") || new Date().toISOString() });
      return { VersionId: version, receiptId: id };
    }

    try {
      if (!await lease(false)) return json({ ok: true, outcome: "busy" });
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Worker lease failed.");
      return json({ ok: false, outcome: "lease_failed" }, 503);
    }
    try {
      const env = { SUPABASE_URL: project, SUPABASE_ANON_KEY: publicKey };
      const results = await Promise.allSettled(datasets.map(dataset => reconcile
        ? reconcilePublishedSnapshot(dataset, {
          readQueue, readPublished,
          exportAll: async (name: Dataset) => (await fetchSnapshot(name, { env }))[name],
          writeRepair: (name: Dataset, published: { etag: string }, records: unknown[], changes: unknown[]) =>
            writePublished(name, published, records, changes, [], "reconciliation"),
          reportDrift: (name: Dataset, counts: unknown, problem?: string) =>
            console.warn(JSON.stringify({ dataset: name, outcome: "drift detected before repair", counts, problem })),
        })
        : publishQueuedChanges(dataset, {
          readQueue, acknowledge, readPublished, writePublished,
          exportRecords: async (name: Dataset, recordIds: string[]) =>
            (await fetchSnapshot(name, { env, recordIds }))[name],
        })));
      const outcomes = Object.fromEntries(results.map((result, index) => [
        datasets[index], result.status === "fulfilled"
          ? result.value
          : { outcome: "failed", error: result.reason instanceof Error ? result.reason.message : "Unexpected publisher error." },
      ]));
      const ok = results.every(result => result.status === "fulfilled");
      if (!ok) console.error(JSON.stringify(outcomes));
      else console.log(JSON.stringify(outcomes));
      return json({ ok, outcomes }, ok ? 200 : 503);
    } finally {
      try {
        if (!await lease(true)) console.error("Snapshot publisher lease was already released.");
      } catch {
        console.error("Snapshot publisher lease could not be released; it will expire.");
      }
    }
  };
}
