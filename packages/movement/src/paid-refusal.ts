import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { paidConversationsPath, readPaidConversations } from "@cairn/connector/paid-conversations";
import { ConfigResolutionError, loadConfig } from "@cairn/contract/config";

/** A moved conversation leaves this machine's paid list behind, so it would resume on the subscriptions. */
export async function refusePaidMove(sessionId: string, environment: NodeJS.ProcessEnv): Promise<void> {
  let stateRoot: string | undefined;
  try {
    stateRoot = (await loadConfig({ environment })).connector?.paths.stateRoot;
  } catch (error: unknown) {
    // No config is a machine with no connector, which holds no paid conversation.
    if (error instanceof ConfigResolutionError && error.failure === "missing") return;
    throw error;
  }
  if (stateRoot === undefined) return;
  const list = readPaidConversations(paidConversationsPath(stateRoot));
  if (list.kind === "unreadable") throw new Error(`The paid conversation list is unreadable: ${list.reason}`);
  if (list.keys.has(sessionId)) throw new Error("This conversation runs on a paid key and cannot be moved.");
}

export async function bundleSessionId(bundle: string): Promise<string> {
  const manifest = JSON.parse(await readFile(join(bundle, "manifest.json"), "utf8")) as { sessionId?: unknown };
  if (typeof manifest.sessionId !== "string") throw new Error("The bundle names no session.");
  return manifest.sessionId;
}
