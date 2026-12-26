import { ATOMIC_TERMINAL_STATUS } from "./windows-atomic-terminal.ts";

type TerminalMeaning = keyof typeof ATOMIC_TERMINAL_STATUS;

/** Which of the four values the guardian writes a status byte is, or nothing when it is none of them. */
function meaningOf(status: number): TerminalMeaning | undefined {
  return (Object.keys(ATOMIC_TERMINAL_STATUS) as TerminalMeaning[]).find((name) => ATOMIC_TERMINAL_STATUS[name] === status);
}

/** The guardian's terminal frame once Node has parsed it. `status` is checked against the table, not trusted. */
export type AtomicTerminal = Readonly<{ status: number; workerExit: number; filesRemoved: boolean; folderRemoved?: boolean }>;

/** What Node saw for itself, apart from anything the native side said. */
export type AtomicObservations = Readonly<{
  /** The direct guardian child exited 0 within its bound. */
  guardianExitedClean: boolean;
  /** The guardian waited its held supervisor handle and said so. */
  supervisorSignaled: boolean;
  /** Node's own look found the run directory absent before it acknowledged the terminal frame, and again after the guardian exited. */
  pathAbsentBeforeAck: boolean | undefined;
  pathAbsentAfterExit: boolean | undefined;
  /** Both raw output streams reached end of file while the guardian was alive. */
  streamsDrained: boolean | undefined;
  terminalAcknowledged: boolean;
}>;

/** Every fact the merged receipt carries; only the all-clear shape passes `verifiedAtomicReceipt`. */
export type AtomicReceiptFacts = Readonly<{
  cleanup: boolean;
  active: number;
  signaled: boolean;
  failure: string | null;
  supervisorSignaled: boolean;
  guardianSignaled: boolean;
  filesRemoved: boolean;
  workerExit: number;
  runUntil: string;
}>;

/** The receipt that passes `verifiedAtomicReceipt`: every named observation present and the worker's exit 0. */
export type AtomicSessionReceipt = Readonly<{ cleanup: true; active: 0; signaled: true; failure: null; supervisorSignaled: true; guardianSignaled: true; filesRemoved: true; workerExit: 0; runUntil: string }>;

export type AtomicOutcome = "success" | "worker-failed" | "deadline" | "fault" | "unconfirmed";

/** What an unconfirmed cleanup still knows: the guardian's last frame and each of Node's own observations. */
export type AtomicUnproven = Readonly<{
  ended: "deadline" | "fault" | "worker failed" | "unconfirmed";
  guardian: TerminalMeaning | "no answer";
  folderRemoved: boolean | undefined;
  seen: AtomicObservations;
}>;

export type AtomicResult = Readonly<{ outcome: AtomicOutcome; exitCode: number; receipt: AtomicReceiptFacts; unproven?: AtomicUnproven }>;

const FAILURES: Readonly<Record<Exclude<AtomicOutcome, "success">, string>> = {
  "worker-failed": "The worker exited with a failure",
  deadline: "The session ran past its deadline",
  fault: "The session was cancelled or broke its protocol",
  unconfirmed: "Cleanup was not confirmed",
};

/** Cleanup counts only when the guardian said so and Node saw every one of its own observations. */
function cleanupConfirmed(terminal: AtomicTerminal | undefined, seen: AtomicObservations): boolean {
  const meaning = terminal === undefined ? undefined : meaningOf(terminal.status);
  if (terminal === undefined || meaning === undefined || meaning === "unconfirmed" || !terminal.filesRemoved) return false;
  return seen.guardianExitedClean && seen.supervisorSignaled && seen.pathAbsentBeforeAck === true && seen.pathAbsentAfterExit === true && seen.streamsDrained === true && seen.terminalAcknowledged;
}

function facts(terminal: AtomicTerminal | undefined, seen: AtomicObservations, runUntil: string, outcome: AtomicOutcome, confirmed: boolean): AtomicReceiptFacts {
  return {
    cleanup: confirmed,
    active: confirmed ? 0 : 1,
    signaled: confirmed,
    failure: outcome === "success" ? null : FAILURES[outcome],
    supervisorSignaled: seen.supervisorSignaled,
    guardianSignaled: seen.guardianExitedClean,
    filesRemoved: terminal !== undefined && terminal.filesRemoved && seen.pathAbsentBeforeAck === true && seen.pathAbsentAfterExit === true,
    workerExit: terminal?.workerExit ?? 0xffffffff,
    runUntil,
  };
}

function unprovenFrom(terminal: AtomicTerminal | undefined, seen: AtomicObservations): AtomicUnproven {
  const guardian = (terminal === undefined ? undefined : meaningOf(terminal.status)) ?? "no answer";
  const ended = guardian === "deadline" || guardian === "fault" ? guardian
    : guardian === "normal" && terminal?.workerExit !== 0 ? "worker failed" : "unconfirmed";
  return { ended, guardian, folderRemoved: terminal?.folderRemoved, seen };
}

/**
 * Builds the merged receipt and the session's exit, checking in order: unconfirmed cleanup, a latched deadline,
 * a cancellation or protocol fault, a worker failure, and only then success. Each field is assigned by name.
 */
export function atomicResult(terminal: AtomicTerminal | undefined, seen: AtomicObservations, runUntil: string): AtomicResult {
  const confirmed = cleanupConfirmed(terminal, seen);
  const settle = (outcome: AtomicOutcome, exitCode: number): AtomicResult => ({ outcome, exitCode, receipt: facts(terminal, seen, runUntil, outcome, confirmed) });
  if (!confirmed || terminal === undefined) return { ...settle("unconfirmed", 1), unproven: unprovenFrom(terminal, seen) };
  const meaning = meaningOf(terminal.status);
  if (meaning === "deadline") return settle("deadline", 124);
  if (meaning === "fault") return settle("fault", 1);
  if (terminal.workerExit !== 0) return settle("worker-failed", terminal.workerExit);
  return settle("success", 0);
}

/** The only error a failed session throws: fixed text, the original error as `cause`, the cleanup evidence kept apart. */
export class AtomicSessionError extends Error {
  public readonly outcome: Exclude<AtomicOutcome, "success">;
  public readonly exitCode: number;
  public readonly evidence: AtomicReceiptFacts;
  public readonly unproven: AtomicUnproven | undefined;

  public constructor(result: AtomicResult, cause?: unknown) {
    if (result.outcome === "success") throw new Error("a successful session has no error");
    super(FAILURES[result.outcome], cause === undefined ? undefined : { cause });
    this.name = "AtomicSessionError";
    this.outcome = result.outcome;
    this.exitCode = result.exitCode;
    this.evidence = result.receipt;
    this.unproven = result.unproven;
  }
}

const NOTHING_SEEN: AtomicObservations = { guardianExitedClean: false, supervisorSignaled: false, pathAbsentBeforeAck: undefined, pathAbsentAfterExit: undefined, streamsDrained: undefined, terminalAcknowledged: false };

/** A refused start always throws with the cleanup evidence, a verified one included, so the caller's error cannot replace it. */
export async function refuseStart(finished: Promise<AtomicResult>, cause: unknown): Promise<never> {
  const result = await finished.catch(() => atomicResult(undefined, NOTHING_SEEN, "0"));
  throw new AtomicSessionError(result.outcome !== "success" ? result
    : { outcome: "fault", exitCode: 1, receipt: { ...result.receipt, failure: FAILURES.fault } }, cause);
}

export type AtomicCloser = Readonly<{ close(operationError?: unknown): Promise<AtomicReceiptFacts> }>;

/**
 * One terminal promise for every call. The first operation error given before it settles is kept; success cannot clear it,
 * and a failed cleanup never replaces it. A cleanup that throws before returning a promise counts as a rejected one.
 */
export function createCloser(finish: () => Promise<AtomicResult>): AtomicCloser {
  let settled: Promise<AtomicReceiptFacts> | undefined;
  let carried: { error: unknown } | undefined;
  return {
    close(operationError?: unknown): Promise<AtomicReceiptFacts> {
      if (operationError !== undefined) carried ??= { error: operationError };
      settled ??= new Promise<AtomicResult>((resolve) => { resolve(finish()); }).catch(() => atomicResult(undefined, NOTHING_SEEN, "0")).then((result) => {
        if (result.outcome === "success" && carried === undefined) return result.receipt;
        if (result.outcome === "success") throw carried?.error;
        throw new AtomicSessionError(result, carried?.error);
      });
      return settled;
    },
  };
}
