#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { mergeReviewsInput } from "@cairn/contract/review-history-tools";
import { replayReadiness } from "../src/risk/replay-readiness.ts";

const mergesSchema = z.array(mergeReviewsInput.shape.pullRequests.element.extend({ mergedAt: z.iso.datetime() })).length(50);
const [copy, manifest] = process.argv.slice(2);
if (copy === undefined || manifest === undefined || process.argv.length !== 4) {
  throw new Error("Usage: replay-readiness.mts <review-history SQLite copy> <50 merged pull requests in JSON>");
}
const merges = mergesSchema.parse(JSON.parse(readFileSync(manifest, "utf8")));
if (new Set(merges.map(({ repository, number }) => `${repository.toLowerCase()}#${number}`)).size !== merges.length) {
  throw new Error("The merge list contains duplicate pull requests");
}
const database = new DatabaseSync(copy, { readOnly: true });
try {
  const rows = replayReadiness(database, merges);
  const grouped = Map.groupBy(rows, ({ bucket }) => bucket);
  const counts = Object.fromEntries(["exact", "oversized", "undersized", "no-data"].map((bucket) => [bucket, grouped.get(bucket)?.length ?? 0]));
  process.stdout.write(`${JSON.stringify({ counts, rows }, null, 2)}\n`);
} finally {
  database.close();
}
