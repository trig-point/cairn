import { mkdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { paidKeyName } from "@cairn/contract";

import { writeStore } from "./agent-identities.ts";
import { acquireRosterKernelLock } from "./dispatch-roster-kernel-lock.ts";

/** Which account a launch bills: a paid key's name, or null for the subscriptions. */
export type LaunchAccount = string | null;

export const PAID_CONVERSATIONS_FILE_NAME = "paid-conversations.json";

export function paidConversationsPath(stateRoot: string): string {
  return join(stateRoot, PAID_CONVERSATIONS_FILE_NAME);
}

export type PaidConversationsRead =
  | Readonly<{ kind: "ok"; keys: ReadonlyMap<string, string> }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

export function readPaidConversations(path: string): PaidConversationsRead {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; conversations?: unknown } | null;
    const entries = typeof parsed?.conversations === "object" && parsed.conversations !== null ? Object.entries(parsed.conversations) : undefined;
    if (parsed?.version !== 1 || entries === undefined || entries.some(([, name]) => !paidKeyName.safeParse(name).success)) {
      return { kind: "unreadable", reason: "not a paid conversation list" };
    }
    return { kind: "ok", keys: new Map(entries as [string, string][]) };
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "ok", keys: new Map() };
    return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * The one answer to which account a conversation bills. An unreadable list answers the subscriptions,
 * so a damaged file never stops a resume.
 */
export function paidAccount(path: string | undefined, sessionId: string, onDiagnostic?: (message: string) => void): LaunchAccount {
  if (path === undefined) return null;
  const read = readPaidConversations(path);
  if (read.kind === "ok") return read.keys.get(sessionId) ?? null;
  onDiagnostic?.(`paid conversations unreadable (${read.reason}); ${sessionId} goes on with the subscriptions`);
  return null;
}

/** Adds one conversation and removes none. False when it is not on disk. */
export async function recordPaidConversation(path: string, sessionId: string, name: string,
  onDiagnostic: (message: string, error?: unknown) => void): Promise<boolean> {
  try {
    await mkdir(dirname(path), { recursive: true });
    const lock = await acquireRosterKernelLock(`${path}.lock`);
    try {
      const read = readPaidConversations(path);
      if (read.kind === "unreadable") throw new Error(read.reason);
      if (read.keys.get(sessionId) === name) return true;
      const conversations = Object.fromEntries([...read.keys, [sessionId, name]]);
      await writeStore(path, `${JSON.stringify({ version: 1, conversations }, null, 2)}\n`, {});
      return true;
    } finally {
      await lock.release();
    }
  } catch (error: unknown) {
    onDiagnostic("could not record a paid conversation", error);
    return false;
  }
}
