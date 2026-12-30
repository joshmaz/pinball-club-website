#!/usr/bin/env node
/**
 * Fails if the supplied export contains duplicate events by (title/name + date).
 * Usage:
 *   node scripts/check-events-duplicates.mjs path/to/events.json
 */
import { readFile } from "node:fs/promises";
const eventsPath = process.argv[2];
if (!eventsPath) throw new Error('Supply the Events JSON path.');

function norm(value) {
  return String(value || "").trim().toLowerCase();
}

function duplicateKey(row) {
  return [norm(row.name || row.title), norm(row.date)].join("|");
}

async function main() {
  const raw = await readFile(eventsPath, "utf8");
  const payload = JSON.parse(raw);
  const rows = Array.isArray(payload) ? payload : payload.events;
  if (!Array.isArray(rows)) {
    throw new Error("the supplied export must contain an events array.");
  }

  const seen = new Map();
  const duplicates = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i] || {};
    const key = duplicateKey(row);
    if (!seen.has(key)) {
      seen.set(key, i);
      continue;
    }
    duplicates.push({
      firstIndex: seen.get(key),
      duplicateIndex: i,
      name: row.name || row.title || "",
      date: row.date || "",
      location: row.location || ""
    });
  }

  if (duplicates.length === 0) {
    console.log(`No duplicate events found in ${eventsPath}.`);
    return;
  }

  console.error(`Found ${duplicates.length} duplicate event row(s) in ${eventsPath}:`);
  for (const d of duplicates) {
    console.error(
      `- "${d.name}" on ${d.date} (rows ${d.firstIndex} and ${d.duplicateIndex})` +
      (d.location ? ` at ${d.location}` : "")
    );
  }
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
