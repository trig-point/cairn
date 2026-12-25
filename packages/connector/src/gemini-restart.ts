import { GEMINI_GATEWAY_REFUSALS } from "@cairn/contract/fleet";
import { GATEWAY_UNREACHABLE_REASON, type GeminiWaitingReason } from "@cairn/contract";

import type { GeminiMovedWhy, StartAttempts } from "./actions/start-attempts.ts";
import { readHeldConversations, type GeminiLockOptions } from "./gemini-lock.ts";
import { agentProcessId, harnessArgv, programName } from "./launch-readback.ts";
import { markedProcess } from "./managed-pane-launch.ts";

/** Why a listed conversation may not be resumed as its agent's own. */
export const MOVED_REASONS = {
  unsaved: "cleared, nothing said since",
  refused: "conversation refused",
  pending: "conversation not yet known",
} as const satisfies Record<GeminiMovedWhy, string>;

/** Refusals that pass by themselves, by the sentence the start was refused with, and what the list says meanwhile. */
const PASSING: ReadonlyMap<string, GeminiWaitingReason> = new Map([
  [GEMINI_GATEWAY_REFUSALS["gateway-unreachable"], GATEWAY_UNREACHABLE_REASON],
  [GEMINI_GATEWAY_REFUSALS["port-not-ready"], "gateway port not ready"],
  [GEMINI_GATEWAY_REFUSALS["record-pending"], "mode change pending"],
  [GEMINI_GATEWAY_REFUSALS["herdr-config-unverified"], "Herdr config unchecked"],
]);
const SENTENCES: ReadonlySet<string> = new Set(Object.values(GEMINI_GATEWAY_REFUSALS));

export type GeminiSentence = (typeof GEMINI_GATEWAY_REFUSALS)[keyof typeof GEMINI_GATEWAY_REFUSALS];
export type GeminiRefusalVerdict =
  | Readonly<{ retry: true; reason: GeminiWaitingReason }>
  | Readonly<{ retry: false; reason: GeminiSentence }>;

/** Undefined for a refusal that is not Gemini's own, which is judged as every other kind's is. */
export function geminiRefusalVerdict(code: string, cause: string | undefined): GeminiRefusalVerdict | undefined {
  if (code === "reader-unavailable") return { retry: true, reason: "agy reader unavailable" };
  if (cause === undefined || !SENTENCES.has(cause)) return undefined;
  const waiting = PASSING.get(cause);
  return waiting === undefined ? { retry: false, reason: cause as GeminiSentence } : { retry: true, reason: waiting };
}

export type GeminiBackOptions = Readonly<{
  attempts: Pick<StartAttempts, "geminiConversationRoute" | "geminiTerminalLane"> | undefined;
  daemonIdentity(): string | undefined;
  lock?: GeminiLockOptions;
}>;

/**
 * Whether the pane's agy holds exactly this conversation's lock, and is the marked launch where the
 * conversation is a gateway one. The command line still names the old conversation after /clear.
 */
export async function geminiIsBack(
  options: GeminiBackOptions, pane: Readonly<{ paneId: string; terminalId: string }>, info: unknown, conversation: string,
): Promise<boolean> {
  const pid = programName(harnessArgv(info)?.[0] ?? "") === "agy" ? agentProcessId(info) : undefined;
  if (pid === undefined) return false;
  const held = (await readHeldConversations([pid], options.lock)).get(pid);
  if (typeof held !== "object" || held.conversation !== conversation) return false;
  const { attempts } = options;
  // With no start store nothing here runs on the gateway.
  if (attempts === undefined || attempts.geminiConversationRoute(conversation, pane.paneId) === "own-login") return true;
  const identity = options.daemonIdentity();
  const lane = identity === undefined ? undefined : attempts.geminiTerminalLane(pane.terminalId, identity);
  return lane !== undefined && markedProcess(info, lane.marker) === pid;
}
