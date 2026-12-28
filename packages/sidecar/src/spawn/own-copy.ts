import { createHash } from "node:crypto";
import { SPAWN_RELAY_TIMEOUT_MS, type LaneCopyActionPayload, type LaneCopyActionResult } from "@cairn/contract/fleet";

/** `unoffered`: the machine makes no copies. `unanswered`: it was asked and may have acted. */
export type LaneCopyAnswer = LaneCopyActionResult | "unoffered" | "unanswered";
/** What the relay keeps of its time to answer, and to read a startup screen that stalled. */
export const RELAY_REPLY_RESERVE_MS = 5_000;
export const STARTUP_READ_BUDGET_MS = 4_000;
// Preflight before the copy, and opening the terminal after it.
const AROUND_THE_COPY_MS = 6_000;
/** From the start of the copy to the last moment its answer can still reach the person. */
export const OWN_COPY_DEADLINE_MS = SPAWN_RELAY_TIMEOUT_MS - RELAY_REPLY_RESERVE_MS - STARTUP_READ_BUDGET_MS - AROUND_THE_COPY_MS;
/** A start limit near the whole time still leaves the machine this long to make the copy. */
export const COPY_MAKE_MIN_MS = 30_000;
/** A removal with less than this left would outlive the answer. */
const REMOVAL_MIN_MS = 2_000;

export type AskForCopy = (payload: LaneCopyActionPayload, budgetMs: number) => Promise<LaneCopyAnswer>;

export type OwnCopy =
  | Readonly<{ kind: "refused"; line: string }>
  | Readonly<{ kind: "none"; line?: string }>
  | Readonly<{ kind: "copy"; folder: string; branch: string; mainCheckout: string; others: readonly string[] }>;

type OwnCopyStart = Readonly<{
  attemptId: string; lane: string; ticket: string; kind: string; workingDirectory: string;
}>;

/** The attempt ID of a start, from who asked and their start ID. Shaped as a random ID, which the wire asks for. */
export function requestAttemptId(owner: string, requestId: string): string {
  const hex = createHash("sha256").update(JSON.stringify([owner, requestId])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function makeOwnCopy(ask: AskForCopy, start: OwnCopyStart, budgetMs: number, left: () => number): Promise<OwnCopy> {
  const answer = await ask({ op: "make", ...start }, budgetMs);
  if (answer === "unoffered") return { kind: "none" };
  if (answer !== "unanswered") {
    if (answer.kind === "copy") return { kind: "copy", folder: answer.startFolder, branch: answer.branch, mainCheckout: answer.mainCheckout, others: answer.others };
    if (answer.kind === "as-today") return { kind: "none", line: answer.line };
  }
  const line = answer === "unanswered" ? "Making the lane's own copy took too long. Repeat the start."
    : answer.kind === "refused" ? answer.line : "Could not make the lane's own copy.";
  // A refused or lost make may still have left a copy. The machine takes one call at a time for an attempt, so this waits.
  const removal = left() >= REMOVAL_MIN_MS ? await ask({ op: "remove", attemptId: start.attemptId }, left()) : "unanswered";
  const removed = typeof removal !== "string" && removal.kind === "removed";
  return { kind: "refused", line: removed ? line : `${line} A copy may remain.` };
}

/** Asks the machine to take the copy of a failed start away, and says what stayed. */
export async function dropOwnCopy(ask: AskForCopy, attemptId: string, folder: string, budgetMs: number): Promise<string | undefined> {
  const answer = budgetMs < REMOVAL_MIN_MS ? "unanswered" : await ask({ op: "remove", attemptId }, budgetMs);
  if (typeof answer !== "string" && answer.kind === "removed") return undefined;
  return typeof answer !== "string" && answer.kind === "kept" ? `Own copy kept: ${answer.line} ${folder}`
    : `Own copy may remain: ${folder}`;
}
