import { DatabaseSync } from "node:sqlite";
import { TrackedWorkStore, type TrackedWorkStoreOptions } from "../../src/tracked-work-store.ts";

/**
 * A real store file whose writes do not wait for the disk. The product's setting makes every small write wait, and on a
 * slow Windows disk test files then run out of time. Not for a test of what survives a power loss.
 */
export function openFastStore(path: string, options: Omit<TrackedWorkStoreOptions, "databaseFactory"> = {}): ReturnType<typeof TrackedWorkStore.open> {
  let database: DatabaseSync | undefined;
  const opened = TrackedWorkStore.open(path, { platform: process.platform === "darwin" ? "linux" : process.platform, ...options, databaseFactory: (file) => database = new DatabaseSync(file) });
  // Only after the open: the store sets its own value there and refuses another one. As "linux", macOS skips its full flush.
  if (opened.kind === "opened") database?.exec("PRAGMA synchronous = OFF");
  return opened;
}
