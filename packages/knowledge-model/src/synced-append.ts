import {open, stat} from "node:fs/promises";
import {dirname} from "node:path";

/**
 * Appends text and flushes it before returning, so a record written next can depend on it. When the
 * append creates the file, its directory entry is flushed too. A failure can leave a torn tail, which
 * the next load reports as corruption.
 */
export async function appendSynced(filePath: string, text: string): Promise<void> {
  const created = await stat(filePath).then(() => false, () => true);
  const handle = await open(filePath, "a");
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (created) await syncDirectoryEntry(dirname(filePath));
}

// Node cannot open a directory handle for flushing on Windows, where NTFS journals the new entry.
async function syncDirectoryEntry(directory: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
