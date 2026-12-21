import {open} from "node:fs/promises";
import {dirname} from "node:path";

/**
 * Appends text and flushes the file and its directory entry before returning, so a record written
 * next can depend on it. The entry is flushed on every append, so one that failed earlier is
 * confirmed by the next. A failure can leave a torn tail, which the next load reports as corruption.
 */
export async function appendSynced(
  filePath: string,
  text: string,
  syncDirectory: (directory: string) => Promise<void> = syncDirectoryEntry,
): Promise<void> {
  const handle = await open(filePath, "a");
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(dirname(filePath));
}

/** Flushes an existing log and its directory entry, so a line read back from it is durable. */
export async function syncLog(
  filePath: string,
  syncDirectory: (directory: string) => Promise<void> = syncDirectoryEntry,
): Promise<void> {
  const handle = await open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(dirname(filePath));
}

// Node cannot open a directory handle to flush on Windows.
async function syncDirectoryEntry(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
