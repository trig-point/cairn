import { randomUUID } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { REVIEW_RESERVATION_LOCK_PREFIX } from "@cairn/contract/host-state-list";

export type ReservationLock = Readonly<{ name: string; release(): void }>;

const sqlite = () => createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

// A handle nothing refers to is collected and closed, which would free the lock under a running review.
const held = new Set<object>();

const reportedUnreadable = new Set<string>();

/** Held until release or until this process ends, however it ends. */
export function takeReservationLock(directory: string): ReservationLock {
  const name = `${REVIEW_RESERVATION_LOCK_PREFIX}${randomUUID()}.lock`;
  const database = new (sqlite().DatabaseSync)(join(directory, name));
  try {
    // Exclusive, because a read cannot see a lock that only refuses other writers.
    database.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=OFF; BEGIN EXCLUSIVE");
  } catch (error) {
    database.close();
    removeReservationFile(directory, name);
    throw error;
  }
  held.add(database);
  return { name, release() {
    held.delete(database);
    try { database.close(); }
    finally { removeReservationFile(directory, name); }
  } };
}

/** Only `lstat` and SQLite may touch a lock file: a plain open and close drops this process's own lock on macOS. */
export function reservationLockHeld(directory: string, name: string): boolean {
  const path = join(directory, name);
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })) return false;
    const reader = new (sqlite().DatabaseSync)(path, { readOnly: true });
    try {
      reader.exec("PRAGMA busy_timeout=0; PRAGMA schema_version");
      return false;
    } finally { reader.close(); }
  } catch (error) {
    // Busy is the held lock. Any other failure also holds the place, up to the row's end time.
    if ((((error as { errcode?: number }).errcode ?? 0) & 0xff) !== 5 && !reportedUnreadable.has(path)) {
      reportedUnreadable.add(path);
      process.stderr.write(`Review lock unreadable: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    return true;
  }
}

export function removeReservationFile(directory: string, name: string): void {
  try { unlinkSync(join(directory, name)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      process.stderr.write(`Review lock file not removed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}
