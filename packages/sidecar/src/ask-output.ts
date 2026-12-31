import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { UPDATE_OUTPUTS_SCHEMA } from "./machine-update-store.ts";

/** Output can hold secrets, so it has a file of its own that no backup copies. */
export function openAskOutputs(path: string, asks: DatabaseSync, afterOpen: (start: () => void) => void = start => start(), onError: (error: unknown) => void = console.error): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  try {
    // Removed output must not linger in the file's free pages.
    db.exec("PRAGMA secure_delete = ON; CREATE TABLE IF NOT EXISTS outputs (ask_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, output TEXT NOT NULL);"
      + UPDATE_OUTPUTS_SCHEMA);
    // A stop between the two files can leave the output of an ask that was settled.
    afterOpen(() => { try {
      for (const { ask_id: askId } of db.prepare("SELECT ask_id FROM outputs").all()) {
        try { if (!askIsOpen(asks, String(askId))) removeOutput(db, String(askId)); } catch (error) { onError(error); }
      }
    } catch (error) { onError(error); } });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export const askIsOpen = (asks: DatabaseSync, askId: string): boolean =>
  asks.prepare("SELECT 1 FROM asks WHERE id = ? AND json_extract(record, '$.status') = 'open'").get(askId) !== undefined;

export function saveOutput(db: DatabaseSync, askId: string, runId: string, output: string): void {
  db.prepare("INSERT OR REPLACE INTO outputs VALUES (?, ?, ?)").run(askId, runId, output);
}

export function readOutput(db: DatabaseSync, askId: string): Readonly<{ runId: string; output: string }> | undefined {
  const row = db.prepare("SELECT run_id AS runId, output FROM outputs WHERE ask_id = ?").get(askId);
  return row === undefined ? undefined : { runId: String(row.runId), output: String(row.output) };
}

export function removeOutput(db: DatabaseSync, askId: string): void {
  db.prepare("DELETE FROM outputs WHERE ask_id = ?").run(askId);
}
