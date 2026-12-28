import { createHash } from "node:crypto";
import type { LaneCopyActionPayload, LaneCopyActionResult } from "@cairn/contract/fleet";

/** `unoffered`: the machine makes no copies. `unanswered`: it was asked and may have acted. */
export type LaneCopyAnswer = LaneCopyActionResult | "unoffered" | "unanswered";
export type AskForCopy = (payload: LaneCopyActionPayload, budgetMs: number) => Promise<LaneCopyAnswer>;

export type OwnCopy =
  | Readonly<{ kind: "refused"; line: string }>
  | Readonly<{ kind: "none"; line?: string }>
  | Readonly<{ kind: "copy"; folder: string; branch: string; mainCheckout: string; others: readonly string[] }>;

type OwnCopyStart = Readonly<{
  attemptId: string; lane: string; ticket: string; kind: string; workingDirectory: string;
}>;

/** A start that no saved reservation names is told apart by who asked and their request ID. */
export const requestAttemptId = (owner: string, requestId: string): string =>
  createHash("sha256").update(JSON.stringify([owner, requestId])).digest("hex").slice(0, 32);

export async function makeOwnCopy(ask: AskForCopy, start: OwnCopyStart, budgetMs: number): Promise<OwnCopy> {
  const answer = await ask({ op: "make", ...start }, budgetMs);
  if (answer === "unoffered") return { kind: "none" };
  if (answer === "unanswered") {
    // The machine takes one call at a time for an attempt, so this one waits for the make.
    await ask({ op: "remove", attemptId: start.attemptId }, budgetMs);
    return { kind: "refused", line: "Making the lane's own copy took too long. Repeat the start." };
  }
  switch (answer.kind) {
    case "copy": return { kind: "copy", folder: answer.startFolder, branch: answer.branch, mainCheckout: answer.mainCheckout, others: answer.others };
    case "as-today": return { kind: "none", line: answer.line };
    case "refused": return { kind: "refused", line: answer.line };
    default: return { kind: "refused", line: "Could not make the lane's own copy." };
  }
}

/** Asks the machine to take the copy of a failed start away, and says what stayed. */
export async function dropOwnCopy(ask: AskForCopy, attemptId: string, folder: string, budgetMs: number): Promise<string | undefined> {
  const answer = await ask({ op: "remove", attemptId }, budgetMs);
  if (typeof answer !== "string" && answer.kind === "removed") return undefined;
  return typeof answer !== "string" && answer.kind === "kept" ? `Own copy kept: ${answer.line} ${folder}`
    : `Own copy may remain: ${folder}`;
}
