import { readSync } from "node:fs";
import { isatty } from "node:tty";

/** One line of the ref list git writes to a pre-push hook's stdin. */
export type PushRefUpdate = Readonly<{
  localRef: string;
  localSha: string;
  remoteRef: string;
  remoteSha: string;
}>;

/** Whether the gate runs, and the message the hook prints so no branch is silent. */
export type PushGateDecision = Readonly<{
  runGate: boolean;
  reason: string;
  /** True when the gate runs because the refs could not be understood, rather than because of
   * what they say. */
  degraded: boolean;
}>;

const DELETED_LOCAL_REF = "(delete)";
const REF_LIST_MAX_BYTES = 1_048_576;
const REF_LIST_CHUNK_BYTES = 65_536;
const STDIN_FILE_DESCRIPTOR = 0;

/**
 * Parse git's pre-push ref list, or null when a line does not carry the documented four fields.
 *
 * Git writes `<local ref> SP <local sha> SP <remote ref> SP <remote sha>` once per updated ref.
 * A line in any other shape means this hook does not understand what is being pushed, which is a
 * different answer from "nothing is being pushed" and has to stay distinguishable from it.
 */
export function parsePushRefUpdates(refList: string): readonly PushRefUpdate[] | null {
  const updates: PushRefUpdate[] = [];
  for (const line of refList.split("\n")) {
    if (line.trim().length === 0) {
      continue;
    }
    const fields = line.split(" ");
    const [localRef, localSha, remoteRef, remoteSha] = fields;
    if (
      fields.length !== 4 ||
      localRef === undefined ||
      localSha === undefined ||
      remoteRef === undefined ||
      remoteSha === undefined
    ) {
      return null;
    }
    updates.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return updates;
}

/**
 * Whether this update deletes the remote ref rather than sending commits to it.
 *
 * Git marks a deletion twice over, with the literal ref `(delete)` and an all-zeros local SHA.
 * Both are required here so a branch that happens to be named `(delete)` cannot skip the gate.
 */
export function isRefDeletion(update: PushRefUpdate): boolean {
  return update.localRef === DELETED_LOCAL_REF && /^0+$/.test(update.localSha);
}

/**
 * Decide whether the pre-push gate runs, given git's ref list or null when it could not be read.
 *
 * Every branch but one runs the gate. A deletion sends no commits, so there is nothing for a build
 * to compile or a test to exercise, and that is the only case worth skipping. Unreadable, empty and
 * unparsable input all run the gate: an unknown state must never be treated as an empty push.
 */
export function decidePushGate(refList: string | null): PushGateDecision {
  if (refList === null) {
    return { runGate: true, reason: "the pushed refs could not be read", degraded: true };
  }
  const updates = parsePushRefUpdates(refList);
  if (updates === null) {
    return {
      runGate: true,
      reason: "the pushed refs were not in git's four-field format",
      degraded: true,
    };
  }
  if (updates.length === 0) {
    return { runGate: true, reason: "git named no refs", degraded: true };
  }
  if (!updates.every(isRefDeletion)) {
    return { runGate: true, reason: `${String(updates.length)} ref update(s)`, degraded: false };
  }
  const deletedRefs = updates.map((update) => update.remoteRef).join(", ");
  return {
    runGate: false,
    reason: `deleting ${deletedRefs}, which sends no commits to check`,
    degraded: false,
  };
}

/**
 * Read git's ref list from stdin, or null when it cannot be read within the budget.
 *
 * A terminal is never read: a hand-run hook would block on it until someone typed EOF, which looks
 * exactly like a hung gate. The size bound is enforced during the read, so an oversized list is
 * refused rather than loaded first and rejected second.
 */
export function readPushRefUpdates(
  fileDescriptor: number = STDIN_FILE_DESCRIPTOR,
  isTerminal: (candidate: number) => boolean = isatty,
): string | null {
  if (isTerminal(fileDescriptor)) {
    return null;
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const chunk = Buffer.alloc(REF_LIST_CHUNK_BYTES);
  try {
    for (;;) {
      const bytesRead = readSync(fileDescriptor, chunk, 0, chunk.byteLength, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > REF_LIST_MAX_BYTES) {
        return null;
      }
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString("utf8");
}
