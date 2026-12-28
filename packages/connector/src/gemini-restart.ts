import { GEMINI_GATEWAY_REFUSALS } from "@cairn/contract/fleet";
import { GATEWAY_UNREACHABLE_REASON, type GeminiWaitingReason } from "@cairn/contract";

import { Deadline, monotonicNowMs } from "@cairn/herdr-client";

import type { StartAttempts } from "./actions/start-attempts.ts";
import { WINDOWS_GEMINI_PROOF_MS } from "./gemini-agent-proof.ts";
import type { GeminiSentence } from "./herdr-run.ts";
import { readHeldConversations, type GeminiLockOptions } from "./gemini-lock.ts";
import { agentProcessId, argvNamesSession, harnessArgv, programName } from "./launch-readback.ts";
import { markedProcess } from "./managed-pane-launch.ts";

/** Refusals that pass by themselves, by the sentence the start was refused with, and what the list says meanwhile. */
const PASSING: ReadonlyMap<string, GeminiWaitingReason> = new Map([
  [GEMINI_GATEWAY_REFUSALS["gateway-unreachable"], GATEWAY_UNREACHABLE_REASON],
  [GEMINI_GATEWAY_REFUSALS["port-not-ready"], "gateway port not ready"],
  [GEMINI_GATEWAY_REFUSALS["record-pending"], "mode change pending"],
  [GEMINI_GATEWAY_REFUSALS["herdr-config-unverified"], "Herdr config unchecked"],
]);
const SENTENCES: ReadonlySet<string> = new Set(Object.values(GEMINI_GATEWAY_REFUSALS));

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
  daemonIdentity(paneId: string): string | undefined | Promise<string | undefined>;
  lock?: GeminiLockOptions;
}>;

/** The executor's reading of which Herdr runs. */
type HerdrReader = Readonly<{
  readGeminiDaemonIdentity(generation: number, paneId: string, deadline: Deadline): Promise<void>;
  geminiDaemonIdentity(generation: number): string | undefined;
}>;

/** Windows names no socket identity for its pipe, so it asks the reader whose answer the start recorded. */
export function geminiRunningHerdr(
  platform: NodeJS.Platform, socketIdentity: () => string | undefined,
  starts: () => HerdrReader | undefined, generation: () => number | undefined,
): GeminiBackOptions["daemonIdentity"] {
  if (platform !== "win32") return socketIdentity;
  return async (paneId) => {
    const reader = starts();
    const current = generation();
    if (reader === undefined || current === undefined) return undefined;
    await reader.readGeminiDaemonIdentity(current, paneId, Deadline.after(WINDOWS_GEMINI_PROOF_MS, monotonicNowMs));
    return reader.geminiDaemonIdentity(current);
  };
}

/**
 * Whom the command lines show in this conversation. An agy that does not name another agent's saved one may be in it.
 * Windows only: a `/resume` inside agy does not show here.
 */
export function geminiCommandLineHolder(lines: readonly string[], conversation: string, others: ReadonlySet<string>):
  "this" | "unknown" | "nobody" {
  let holder: "unknown" | "nobody" = "nobody";
  for (const line of lines) {
    const words = line.replace(/["']/gu, "").split(/[\s=]+/u);
    if (words.includes(conversation)) return "this";
    const named = words.flatMap((word, index) => word === "--conversation" ? [words[index + 1] ?? ""] : []);
    if (named.length !== 1 || !others.has(named[0]!)) holder = "unknown";
  }
  return holder;
}

/**
 * Whether the pane's agy holds exactly this conversation's lock, and is the marked launch where the
 * conversation is a gateway one. The command line still names the old conversation after /clear, so it
 * stands in for the lock only on Windows, where the lock cannot be read.
 */
export async function geminiIsBack(
  options: GeminiBackOptions, pane: Readonly<{ paneId: string; terminalId: string }>, info: unknown, conversation: string,
): Promise<boolean> {
  const pid = programName(harnessArgv(info)?.[0] ?? "") === "agy" ? agentProcessId(info) : undefined;
  if (pid === undefined) return false;
  if ((options.lock?.platform ?? process.platform) === "win32") {
    if (!argvNamesSession("gemini", info, conversation)) return false;
  } else {
    const held = (await readHeldConversations([pid], options.lock)).get(pid);
    if (typeof held !== "object" || held.conversation !== conversation) return false;
  }
  const { attempts } = options;
  // With no start store nothing here runs on the gateway.
  if (attempts === undefined || attempts.geminiConversationRoute(conversation, pane.paneId) === "own-login") return true;
  const identity = await options.daemonIdentity(pane.paneId);
  const lane = identity === undefined ? undefined : attempts.geminiTerminalLane(pane.terminalId, identity);
  return lane !== undefined && markedProcess(info, lane.marker) === pid;
}
