import { mkdirSync } from "node:fs";
import { join } from "node:path";


export function withProfilePublication<TResult>(directory: string, operation: () => TResult, busyTimeoutMilliseconds = 5000): TResult {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (sqlite === undefined) throw new Error("SQLite is required for agent profile publication.");
  const lock = new sqlite.DatabaseSync(join(directory, "publication.lock"));
  try {
    lock.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMilliseconds))}`);
    lock.exec("BEGIN IMMEDIATE");
    return operation();
  } finally {
    lock.close();
  }
}
