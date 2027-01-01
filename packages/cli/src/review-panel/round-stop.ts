import { CLAUDE_ROUTE_STOPPED, CODEX_ROUTE_STOPPED } from "@cairn/connector";
import type { SeatOutcome } from "@cairn/contract/review-panel";
import { LISTENER_FAILURE_REASONS, LISTENER_UNCONFIRMED_MESSAGE, receiptWatch } from "@cairn/critic-harness";

// Only these texts of our own are repeated; any other error text may carry a path, an address or an account.
const repeatable = new Set([
  "Review ownership unknown", "Review launch lock unavailable", "Review launch identity unverified",
  "Review process identity unavailable", "Review process census unavailable", "Review process census incomplete",
  "Review start refused: no slot is free", "Review ran past its end time",
  "Review process could not start", "Review calibration stopped", "Review calibration owner changed",
  "Seat route could not be reached", "Seat route stopped sending data", "Seat route returned an invalid HTTP response",
  LISTENER_UNCONFIRMED_MESSAGE, ...LISTENER_FAILURE_REASONS.map(reason => `${LISTENER_UNCONFIRMED_MESSAGE}: ${reason}`),
]);
// What a seat reports when the round's stop, not its own work, ended it.
const stoppedSeatReasons = new Set(["Seat stopped", "CLI seat stopped", "Seat could not complete", "Review preparation failed",
  CLAUDE_ROUTE_STOPPED, CODEX_ROUTE_STOPPED, "Muse version probe could not be admitted", "Muse config probe could not be admitted"]);

/** Why a whole round stopped; the abort reason of every path except the time budget. */
class RoundStop extends DOMException {
  readonly seat: string | undefined;
  readonly refused: boolean;
  constructor(message: string, seat: string | undefined, refused: boolean, cause: unknown) {
    // Readers of an abort reason go by its name, so a stop keeps the name of what it was given.
    const name = cause === undefined ? "AbortError" : cause instanceof DOMException ? cause.name : "Error";
    super(message, name);
    this.cause = cause;
    this.seat = seat;
    this.refused = refused;
  }
}

export function roundStop(kind: string, from: { seat?: string | undefined; error?: unknown; refused?: true } = {}): Error {
  const { seat, error, refused = false } = from;
  const detail = error instanceof Error && repeatable.has(error.message) ? `: ${error.message}` : "";
  return new RoundStop(`${kind}${seat === undefined ? "" : ` for seat ${seat}`}${detail}`, seat, refused, error);
}

export const timedOut = ({ aborted, reason }: AbortSignal): boolean => aborted && reason instanceof DOMException && reason.name === "TimeoutError";

export function roundStopReason(signal: AbortSignal): string | undefined {
  if (!signal.aborted) return undefined;
  const reason: unknown = signal.reason;
  if (reason instanceof RoundStop) return reason.message;
  return timedOut(signal) ? "Review budget expired" : "Review round was cancelled";
}

/** The round's first words about an unproven exit. An abort keeps its first reason, so the saved one takes them here. */
export function roundExitWords() {
  let first = "";
  return {
    note(words: string): void { first ||= words; },
    reason(signal: AbortSignal): string | undefined {
      const stop = roundStopReason(signal);
      return stop === undefined || stop.includes(first) ? stop : `${stop}: ${first}`;
    },
  };
}

/** A shared step has no one seat to fail, so its lost receipt stops the round, whatever catches the step's error. */
export function sharedStep<Result>(step: string, abort: AbortController, run: () => Result): Result {
  return receiptWatch.run(words => abort.abort(roundStop(`${step} lost its job receipt: ${words}`)), run);
}

/** A seat that lost a receipt and did not finish its review fails with that text, over whatever its harness made of it. */
export async function seatReceipt<Result extends { outcome: SeatOutcome; unverifiedDrain?: true }>(
  signal: AbortSignal, launch: () => Promise<Result>,
): Promise<Result | { timedOut: false; outcome: SeatOutcome }> {
  let lost = "";
  const failed = (): SeatOutcome => ({ status: "harness_error", reason: `Seat lost its job receipt: ${lost}` });
  try {
    const result = await receiptWatch.run(words => { lost ||= words; }, launch);
    const kept = !lost || signal.aborted || result.unverifiedDrain === true ||
      // A short reply was still read to its end.
      result.outcome.status === "reviewed" || result.outcome.status === "under_delivered";
    return kept ? result : { ...result, outcome: failed() };
  } catch (error) {
    if (!lost || signal.aborted) throw error;
    return { timedOut: false, outcome: failed() };
  }
}

/** The first words about one seat's unproven exit, and the reasons built from them. */
export function seatExit(seat: string, abort: AbortController, unverifiedDrain: (words: string) => void) {
  let said = "";
  const reason = () => said ? `Seat exit unverified: ${said}` : "Seat exit unverified";
  return {
    reason,
    stop: (words = ""): void => {
      said ||= words;
      unverifiedDrain(words);
      abort.abort(roundStop(reason(), { seat }));
    },
    stopped: (outcome: SeatOutcome, signal: AbortSignal) => stoppedSeatOutcome(outcome, signal, seat, said),
  };
}

/** Names the stop on a seat it ended. The status stays, and a seat that ended by itself keeps its outcome. */
export function stoppedSeatOutcome(outcome: SeatOutcome, signal: AbortSignal, seat: string, words = ""): SeatOutcome {
  const stop = roundStopReason(signal);
  if (stop === undefined || !("reason" in outcome)) return outcome;
  const cause: unknown = signal.reason;
  const own = cause instanceof RoundStop && cause.seat === seat;
  // The seat whose launch was refused says so whatever its harness made of the refusal.
  if (own && cause.refused) return { ...outcome, reason: words ? `${stop}: ${words}` : stop };
  if (outcome.reason !== stop && !stoppedSeatReasons.has(outcome.reason)) return outcome;
  return { ...outcome, reason: `Round stopped: ${stop}` };
}
