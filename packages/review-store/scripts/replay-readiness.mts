#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { readinessReplayManifest } from "@cairn/contract/review-history-tools";
import { replayReadiness } from "../src/risk/replay-readiness.ts";

const [copy, manifest] = process.argv.slice(2);
if (copy === undefined || manifest === undefined || process.argv.length !== 4) {
  throw new Error("Usage: replay-readiness.mts <review-history SQLite copy> <50 merged pull requests in JSON>");
}
const { merges, requiredCompanies } = readinessReplayManifest.parse(JSON.parse(readFileSync(manifest, "utf8")));
if (new Set(merges.map(({ repository, number }) => `${repository.toLowerCase()}#${number}`)).size !== merges.length) {
  throw new Error("The merge list contains duplicate pull requests");
}
const database = new DatabaseSync(copy, { readOnly: true });
try {
  const rows = replayReadiness(database, merges, requiredCompanies);
  const grouped = Map.groupBy(rows, ({ bucket }) => bucket);
  const counts = Object.fromEntries(["exact", "oversized", "undersized", "no-data"].map((bucket) => [bucket, grouped.get(bucket)?.length ?? 0]));
  process.stdout.write(`${JSON.stringify({ counts, rows }, null, 2)}\n`);
} finally {
  database.close();
}
