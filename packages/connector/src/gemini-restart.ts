import { GEMINI_GATEWAY_REFUSALS, isGeminiModelUnlistedCause } from "@cairn/contract/fleet";
import { GATEWAY_UNREACHABLE_REASON, type GeminiWaitingReason } from "@cairn/contract";


import type { StartAttempts } from "./actions/start-attempts.ts";
import type { GeminiSentence } from "./herdr-run.ts";
import { readHeldConversations, sameGeminiConversation, type GeminiLockOptions, type HeldConversation } from "./gemini-lock.ts";
import type { GeminiRouteProcess } from "./gemini-session-sync.ts";
import type { ProcessTableRead } from "./process-table.ts";
import type { ProcessLine } from "./windows-command-lines.ts";
import { agentProcessId, harnessArgv, programName } from "./launch-readback.ts";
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
  if (cause === undefined) return undefined;
  if (isGeminiModelUnlistedCause(cause)) return { retry: false, reason: cause };
  if (!SENTENCES.has(cause)) return undefined;
  const waiting = PASSING.get(cause);
  return waiting === undefined ? { retry: false, reason: cause as GeminiSentence } : { retry: true, reason: waiting };
}

export type GeminiBackOptions = Readonly<{
  attempts: Pick<StartAttempts, "geminiConversationRoute" | "geminiTerminalLane"> | undefined;
  daemonIdentity(paneId: string): string | undefined | Promise<string | undefined>;
  lock?: GeminiLockOptions;
  windowsReading?: (terminalId: string, pid: number) => HeldConversation;
  windowsGatewayBack?: (pane: GeminiRouteProcess, conversation: string) => Promise<boolean>;
}>;

type AgyPane = Readonly<{ paneId: string; conversation: string }>;

type AgyLook = Readonly<{
  conversation: string;
  otherSaved: ReadonlySet<string>;
  /** The process that is being switched; its children are its own. */
  own?: number;
  processes: readonly ProcessLine[] | undefined;
  /** The other panes Herdr lists an agy in, each with the conversation listed there. */
  panes(): Promise<readonly AgyPane[]>;
  processInfo(paneId: string): Promise<unknown>;
  table(): Promise<ProcessTableRead>;
  onUnread(error: unknown): void;
}>;

/**
 * Whether an agy may hold this conversation outside the panes sampled by session sync. An agy in a pane that
 * lists it may be in it whatever its arguments say, and so may one that nothing places elsewhere, or one behind a
 * read that failed. A `/clear` or `/resume` shows once agy tells Herdr.
 */
export async function geminiElsewhereOnWindows(look: AgyLook): Promise<"this" | "another" | "nobody" | undefined> {
  if (look.processes === undefined) return undefined;
  const others: number[] = [];
  const unexplained: number[] = [];
  const otherSaved = new Set([...look.otherSaved].map(id => id.toLowerCase()));
  for (const { pid, line } of look.processes) {
    if (pid === look.own) continue;
    const words = line.replace(/["']/gu, "").split(/[\s=]+/u);
    if (words.some(word => sameGeminiConversation(word, look.conversation))) return "this";
    others.push(pid);
    const named = words.flatMap((word, index) => word === "--conversation" ? [words[index + 1] ?? ""] : []);
    if (named.length !== 1 || !otherSaved.has(named[0]!.toLowerCase())) unexplained.push(pid);
  }
  if (others.length === 0) return "nobody";
  return await placedElsewhere(look, others, unexplained) ? "nobody" : "another";
}

/**
 * Whether no pane that lists this conversation runs one of the agys, and each unexplained one is the switched
 * agy's child or runs in a pane that lists another conversation.
 */
async function placedElsewhere(look: AgyLook, others: readonly number[], unexplained: readonly number[]): Promise<boolean> {
  try {
    const panes = await look.panes();
    const here = panes.filter((pane) => sameGeminiConversation(pane.conversation, look.conversation));
    if (here.length === 0 && unexplained.length === 0) return true;
    const read = await look.table();
    if (read.kind !== "ok") return false;
    const parents = new Map(read.rows.flatMap((row) => row.kind === "valid" ? [[row.pid, row.parentPid] as const] : []));
    const under = (pid: number, roots: ReadonlySet<number>) => {
      const seen = new Set<number>();
      for (let next: number | undefined = pid; next !== undefined && !seen.has(next); next = parents.get(next)) {
        if (roots.has(next)) return true;
        seen.add(next);
      }
      return false;
    };
    const notOwn = (pid: number) => look.own === undefined || !under(pid, new Set([look.own]));
    for (const pane of here) {
      const roots = paneRoots(await look.processInfo(pane.paneId));
      if (others.some((pid) => notOwn(pid) && under(pid, roots))) return false;
    }
    let left = unexplained.filter(notOwn);
    for (const pane of panes) {
      if (left.length === 0) break;
      if (sameGeminiConversation(pane.conversation, look.conversation)) continue;
      const roots = paneRoots(await look.processInfo(pane.paneId));
      left = left.filter((pid) => !under(pid, roots));
    }
    return left.length === 0;
  } catch (error: unknown) {
    look.onUnread(error);
    return false;
  }
}

function paneRoots(info: unknown): ReadonlySet<number> {
  const { shell_pid: shell, foreground_processes: front } = (info ?? {}) as { shell_pid?: unknown; foreground_processes?: unknown };
  const listed = Array.isArray(front) ? front.map((process) => (process as { pid?: unknown } | null)?.pid) : [];
  return new Set([shell, ...listed].filter((pid): pid is number => typeof pid === "number" && pid > 0));
}

/**
 * Whether the pane's agy holds exactly this conversation's lock, and is the marked launch where the
 * conversation is a gateway one. After /clear, its command line still names the old conversation.
 */
export async function geminiIsBack(
  options: GeminiBackOptions, pane: Readonly<{ paneId: string; terminalId: string }>, info: unknown, conversation: string,
): Promise<boolean> {
  const pid = programName(harnessArgv(info)?.[0] ?? "") === "agy" ? agentProcessId(info) : undefined;
  if (pid === undefined) return false;
  const windows = (options.lock?.platform ?? process.platform) === "win32";
  const held = windows && options.windowsReading !== undefined ? options.windowsReading(pane.terminalId, pid)
    : (await readHeldConversations([pid], options.lock)).get(pid);
  if (typeof held !== "object" || !sameGeminiConversation(held.conversation, conversation)) return false;
  const { attempts } = options;
  const routeId = windows ? held.conversation : conversation;
  // With no start store nothing here runs on the gateway.
  if (attempts === undefined || (attempts.geminiConversationRoute(routeId, pane.paneId) === "own-login"
    && (routeId === conversation || attempts.geminiConversationRoute(conversation, pane.paneId) === "own-login"))) return true;
  if (windows) return held.startedAtMs !== undefined && await options.windowsGatewayBack?.({
    terminalId: pane.terminalId, pid, startedAtMs: held.startedAtMs, info,
  }, routeId) === true;
  const identity = await options.daemonIdentity(pane.paneId);
  const lane = identity === undefined ? undefined : attempts.geminiTerminalLane(pane.terminalId, identity);
  return lane !== undefined && markedProcess(info, lane.marker) === pid;
}
