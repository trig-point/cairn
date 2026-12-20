import { closeSync, fsyncSync, openSync } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";

type DurabilityDatabase = Pick<DatabaseSync, "exec"> & {
  prepare(sql: string): Pick<StatementSync, "get">;
};

export function configureDurability(database: DurabilityDatabase, platform: NodeJS.Platform): void {
  database.exec("PRAGMA synchronous=EXTRA");
  if (platform === "darwin") database.exec("PRAGMA fullfsync=ON");
  if (database.prepare("PRAGMA synchronous").get()?.synchronous !== 3) throw new Error("SQLite synchronous pragma did not take: EXTRA is required");
  const fullfsync = database.prepare("PRAGMA fullfsync").get()?.fullfsync;
  if (platform === "darwin" && fullfsync !== 1) throw new Error("SQLite fullfsync pragma did not take: ON is required on macOS");
}

export function syncDirectory(path: string, platform: NodeJS.Platform): void {
  if (platform === "win32") return;
  const descriptor = openSync(path, "r");
  try { fsyncSync(descriptor); }
  finally { closeSync(descriptor); }
}
