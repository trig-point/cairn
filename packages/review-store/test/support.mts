import type { DatabaseSync } from "node:sqlite";

// One commit for the whole load: outside a transaction, every statement commits and waits for the disk.
// Do not pass a script with its own transaction or `PRAGMA foreign_keys`.
export function loadSql(database: DatabaseSync, ...scripts: string[]): void {
  database.exec("BEGIN");
  for (const script of scripts) database.exec(script);
  database.exec("COMMIT");
}
