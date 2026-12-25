import { recordedPaidKey, paidConversationsPath } from "@cairn/connector/paid-conversations";
import { ConfigResolutionError, loadConfig } from "@cairn/contract/config";
import { readManifest } from "./movement.ts";

/** Throws when this machine's list cannot be read. */
async function isPaidConversation(sessionId: string, environment: NodeJS.ProcessEnv): Promise<boolean> {
  let stateRoot: string | undefined;
  try {
    stateRoot = (await loadConfig({ environment })).connector?.paths.stateRoot;
  } catch (error: unknown) {
    // No config is a machine with no connector, which holds no paid conversation.
    if (error instanceof ConfigResolutionError && error.failure === "missing") return false;
    throw error;
  }
  return stateRoot !== undefined && recordedPaidKey(paidConversationsPath(stateRoot), sessionId) !== null;
}

/** A moved conversation leaves this machine's paid list behind, so it would resume on the subscriptions. */
export async function refusePaidMove(sessionId: string, environment: NodeJS.ProcessEnv): Promise<void> {
  if (await isPaidConversation(sessionId, environment)) throw new Error("Paid conversation: resume it in Cairn Web.");
}

/** The stored resume line of a moved session; a paid one gets none, as it would bill the subscriptions. */
export async function statusResumeLine(sessionId: string, command: string, environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    return await isPaidConversation(sessionId, environment) ? undefined : `Resume command: ${command}`;
  } catch (error: unknown) {
    return `Paid list cannot be read: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function bundleSessionId(bundle: string): Promise<string> {
  return (await readManifest(bundle)).sessionId;
}
