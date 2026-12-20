import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { SourceSnapshot } from "@cairn/contract/tracked-work";
import type { MembershipRead } from "../../src/tracked-work-drivers.ts";
import { TrackedWorkStore } from "../../src/tracked-work-store.ts";

/** Every handle a test opened, closed before its directory goes, since Windows cannot delete an open SQLite file. */
export type OpenedHandles = Readonly<{ stores: TrackedWorkStore[]; holders: DatabaseSync[] }>;

/** What the fixed Linear read returns: the project it names and when it was read. */
export type BusyStoreRead = Readonly<{ project: SourceSnapshot<"project">; readAt: string }>;

/**
 * A store on `path` with no busy wait, a second connection to the same file whose lock makes the store's writes busy at
 * once, and a Linear read of `fixture.project` with no members. Both handles are added to `opened`.
 */
export function busyStoreSetup(path: string, fixture: BusyStoreRead, opened: OpenedHandles) {
  const result = TrackedWorkStore.open(path, { busyTimeoutMs: 0 });
  if (result.kind !== "opened") return assert.fail("store did not open");
  const holder = new DatabaseSync(path);
  opened.stores.push(result.store);
  opened.holders.push(holder);
  const { project, readAt } = fixture;
  const read = (): MembershipRead => ({
    project: { outcome: "read", snapshot: project, readAt, sourceChangedAt: null },
    membership: { outcome: "read", snapshot: { members: [] }, readAt, sourceChangedAt: null },
    cost: { requests: 0, points: 0 },
  });
  return { store: result.store, holder, read };
}

/** An open read transaction, as a sqlite3 session leaves one: under the rollback journal the store still begins but cannot commit. */
export function holdReadTransaction(holder: DatabaseSync): void {
  holder.exec("BEGIN");
  holder.prepare("SELECT count(*) FROM tracked_items").get();
}
