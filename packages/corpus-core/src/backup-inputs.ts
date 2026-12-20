/*
 * CAI-2075: what the backup job needs from corpus-core, as one light entry point: where each input
 * lives on this machine (resolved by the same functions its writers use), the strict inbox listing,
 * and the credential scan that staged writes pass.
 */
import {join} from "node:path";
import {INBOX_DIRECTORY_NAME, resolveAidbRoot} from "./aidb-root.ts";

export {resolveAidbRoot} from "./aidb-root.ts";
export {NodeCorpusWriteLock, resolveCorpusWriteLockPath} from "./corpus-write-lock-node.ts";
export {resolveDbPath} from "./db-read.ts";
export {listInboxForBackup, type InboxBackupEntry, type InboxBackupListing} from "./inbox-backup-walk.ts";
export {isStagedEntryFileName, isWalkedDirectoryName, isWriterTemporaryFileName} from "./inbox-entry-names.ts";
export {scanForSecrets, type SecretMatch} from "./secret-scan.ts";

export function resolveInboxPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(resolveAidbRoot(env), INBOX_DIRECTORY_NAME);
}
