import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { inspectReviewHistory, requireWritableHistory, ReviewHistoryError } from "./history-path.ts";
import { provisionReceiptTable, requireReceiptSchema } from "./receipts.ts";
import { REVISION_FIVE_SCHEMA } from "./revision-five-schema.ts";
import { verifyWriterSchema } from "./writer-schema.ts";

/** Creates an empty review store. An existing file is left untouched. */
export function createReviewHistory(databasePath: string): void {
  if (existsSync(databasePath)) return;
  const folder = dirname(databasePath);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(folder, ".reviews-"));
  try {
    const staged = join(staging, "reviews.db");
    const database = new DatabaseSync(staged);
    try {
      chmodSync(staged, 0o600);
      database.exec("BEGIN");
      database.exec(REVISION_FIVE_SCHEMA);
      provisionReceiptTable(database);
      database.exec("COMMIT");
    } finally { database.close(); }
    renameSync(staged, databasePath);
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

/** Throws unless this build can write to the store. It changes nothing. */
export function checkReviewHistory(databasePath: string): void {
  const uri = pathToFileURL(databasePath);
  try { inspectReviewHistory({ databasePath, environment: {} }); }
  catch (error) {
    if (!(error instanceof ReviewHistoryError) || error.code !== "cold-wal") throw error;
    // A cleanly closed WAL store has all its data in this file; immutable reads it without creating sidecars.
    uri.searchParams.set("immutable", "1");
  }
  requireWritableHistory(databasePath);
  const database = new DatabaseSync(uri.href, { readOnly: true, timeout: 5_000 });
  try { verifyWriterSchema(database); requireReceiptSchema(database); } finally { database.close(); }
}
