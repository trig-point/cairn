import type { DatabaseSync } from "node:sqlite";

export function askTransaction<Result>(db: DatabaseSync, run: () => Result): Result {
  // Part of the transaction that is already open.
  if (db.isTransaction) return run();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}
