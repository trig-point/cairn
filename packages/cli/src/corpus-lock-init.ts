import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NodeCorpusWriteLock, resolveCorpusWriteLockPath } from "@cairn/corpus-core/backup-inputs";
import { writeCorpusPending, type CorpusPending, type LocalCorpusPending } from "./corpus-pending.ts";
import type { CorpusInputs, LocalCorpusInputs } from "./corpus-preflight.ts";
import { corpusSite, type CorpusInitContext } from "./corpus-context.ts";
import { installHome, recordInstallWrite, recordNewFolders } from "./install-receipt-writes.ts";

export async function initializeCorpusWriteLock(record: CorpusPending | LocalCorpusPending, inputs: CorpusInputs | LocalCorpusInputs, context: CorpusInitContext, verifyBeforeCommit?: () => Promise<void>): Promise<void> {
  const path = await recordMissingWriteLock(context, record.writeLockInitialized !== true);
  if (record.version !== 1 && record.writeLockInitialized) {
    // A writable connection lets SQLite remove its WAL side files when validation closes.
    const database = new DatabaseSync(path, { readOnly: record.version !== 3 });
    try {
      if (record.version === 3) database.exec("PRAGMA query_only=ON");
      database.prepare("SELECT slot, resource, holder, acquired_at_ms FROM corpus_write_lock LIMIT 0").all();
      const rows = database.prepare("PRAGMA integrity_check").all();
      if (rows.length !== 1 || Object.values(rows[0]!)[0] !== "ok") throw new Error("CORPUS_WRITE_LOCK_INVALID");
    } finally { database.close(); }
    return;
  }
  // The first backup needs the lock database before any document write.
  await new NodeCorpusWriteLock({ env: context.environment }).initialize(async () => {
    await verifyBeforeCommit?.();
    if (record.version !== 3) record.version = 2;
    record.writeLockInitialized = true;
    await writeCorpusPending(inputs.paths.corpusBootstrapPath, record, true, context.writeOperations);
  });
}

/** The lock's path, with its receipt written first when the lock is not there yet; throws when a required lock is missing. */
export async function recordMissingWriteLock(context: CorpusInitContext, mayBeAbsent = true): Promise<string> {
  const path = resolveCorpusWriteLockPath(context.environment);
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("CORPUS_WRITE_LOCK_UNSAFE");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !mayBeAbsent) throw error;
    await recordWriteLock(path, context);
  }
  return path;
}

/**
 * The lock sits under $HOME, which need not be under the state folder install recorded (CAI-3288). Uninstall keeps it beside a
 * kept checkout, so it and any folder made for it are shared and the receipt replay never deletes them.
 */
async function recordWriteLock(path: string, context: CorpusInitContext): Promise<void> {
  await recordNewFolders(corpusSite(context), dirname(path), installHome(context.environment, context.platform), "shared");
  for (const file of [path, `${path}-wal`, `${path}-shm`]) await recordInstallWrite(corpusSite(context), { kind: "file", path: file }, "shared");
}
