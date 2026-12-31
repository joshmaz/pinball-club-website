import { AwsClient } from "npm:aws4fetch@1.0.20";

const headers = { "x-amz-expected-bucket-owner": "049145893448" };
const modes = ["database-first", "json-first"];

export async function saveSnapshotSource(environment: "staging" | "production", mode: string, revision: string) {
  const url = `https://snhpc-${environment}-snapshots-049145893448-us-east-1.s3.us-east-1.amazonaws.com/snapshots/read-source.json`;
  const prefix = environment.toUpperCase() + "_SNAPSHOT_AWS_";
  const accessKeyId = Deno.env.get(prefix + "ACCESS_KEY_ID");
  const secretAccessKey = Deno.env.get(prefix + "SECRET_ACCESS_KEY");
  if (!accessKeyId || !secretAccessKey) return { status: 503, error: "Snapshot credentials are unavailable." };
  const aws = new AwsClient({ accessKeyId, secretAccessKey, region: "us-east-1", service: "s3", retries: 0 });
  const current = await aws.fetch(url, { headers, signal: AbortSignal.timeout(7000) });
  const etag = current.headers.get("ETag");
  if (!current.ok || !etag) return { status: 503, error: "Could not read the source setting." };
  const preference = await current.json();
  if (preference.schemaVersion !== 1 || !modes.includes(preference.mode)) {
    return { status: 503, error: "The source setting is invalid." };
  }
  if (preference.revision !== revision) return { status: 409, error: "Reload the source setting and try again." };
  if (preference.mode === mode) return { status: 200, preference };
  const updated = { schemaVersion: 1, mode, revision: crypto.randomUUID() };
  const saved = await aws.fetch(url, {
    method: "PUT",
    headers: {
      ...headers, "If-Match": etag, "Content-Type": "application/json",
      "Cache-Control": "public, max-age=0, s-maxage=1",
    },
    body: JSON.stringify(updated) + "\n",
    signal: AbortSignal.timeout(7000),
  });
  if (saved.status === 412 || saved.status === 409) return { status: 409, error: "The source setting changed. Reload and try again." };
  if (!saved.ok) return { status: 503, error: "Could not publish the source setting." };
  return { status: 200, preference: updated };
}
