// CAI-430: thrash detection for the agentic review loop.
//
// A seat that spins on one call learns nothing on the twenty-fifth pass it did not learn on the third,
// and the iteration cap's own message already says the exploration was paid for and discarded. Raising
// the cap is the tempting fix and it was refuted directly: CAI-422's uncapped experiment went from 25
// rounds to 50 and made recall WORSE and wrong all-clears MORE frequent. So the round ends instead, and
// under a reason of its own. "Hit the cap" and "went in circles" are different diagnoses that get
// different fixes, and one shared bucket makes the second invisible.

/** Times ONE call may hand back what the seat already had before the round ends. Two is a model losing
 *  track of what it read; three is a loop. */
const NO_PROGRESS_REPEAT_LIMIT = 3;

/** One executed tool call, as the loop saw it. */
export interface ObservedCall {
  name: string;
  arguments: string | undefined;
  result: string;
}

interface RepeatedCall {
  /** `name({canonical arguments})`: what the seat kept asking for. */
  signature: string;
  /** Turns this call handed back a result the seat already had. */
  repeats: number;
}

export interface NoProgressReport {
  /** The repeated calls behind the stall, most-repeated first. Usually one; a seat cycling between two
   *  exhausted calls is the same failure and lists both. */
  calls: readonly RepeatedCall[];
  /** Consecutive assistant turns in which nothing new arrived at all. */
  turnsWithoutNewInformation: number;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(source).sort().map((key) => [key, canonicalize(source[key])]),
    );
  }
  return value;
}

// Argument order does not change a call's identity. Invalid JSON retains its raw text.
function callSignature(
  name: string,
  /** Typed optional deliberately: the wire type says `string`, and `executeToolCalls` already defends
   *  against a provider that omits it. A throw here would leave the loop as a harness fatal. */
  argumentsText: string | undefined,
): string {
  const raw = argumentsText?.trim() || "{}";
  try {
    return `${name}(${JSON.stringify(canonicalize(JSON.parse(raw)))})`;
  } catch {
    return `${name}(${raw})`;
  }
}

/**
 * Watches a round for the pattern that costs money and returns nothing: one call, asked again and
 * again, handing back what the seat already had.
 *
 * The unit of judgment is a TURN, not a call. Every call in an assistant turn was chosen before any of
 * their results came back, so the seat cannot have failed to learn from an answer it had not received.
 * Judging mid-turn also made the outcome depend on the order the model happened to list its calls in:
 * `[exhausted read, new search]` would have died where `[new search, exhausted read]` lived.
 *
 * The trigger is per-CALL depth, not a running total of uninformative calls. A running total fires on a
 * seat re-checking three different files it has already read, which is what a careful reviewer does
 * before writing a verdict, and the round it kills is fully paid for. A loop, by contrast, is a small
 * set of calls asked many times, so the depth of the deepest single call is what separates them.
 */
export class ProgressGuard {
  private readonly lastResultBySignature = new Map<string, string>();
  private repeatsBySignature = new Map<string, number>();
  private turnsWithoutNewInformation = 0;

  private readonly limit: number;

  constructor(limit: number = NO_PROGRESS_REPEAT_LIMIT) {
    this.limit = limit;
  }

  /**
   * Record one assistant turn's executed tool calls. Returns a report once some single call has handed
   * back a result the seat already had `limit` turns running, and null otherwise, including for every
   * turn that carried information: that is the common case and it must stay free.
   */
  observeTurn(calls: readonly ObservedCall[]): NoProgressReport | null {
    if (!calls.length) return null;
    const repeatedThisTurn = new Set<string>();
    let learnedSomething = false;
    for (const call of calls) {
      const signature = callSignature(call.name, call.arguments);
      if (this.lastResultBySignature.get(signature) !== call.result) {
        this.lastResultBySignature.set(signature, call.result);
        // A call the seat repeated in this same turn, whose second result then differed, IS new
        // information; do not also count it as a repeat.
        repeatedThisTurn.delete(signature);
        learnedSomething = true;
        continue;
      }
      // A Set, so a call the model emitted twice in one turn counts once: it asked twice before either
      // answer arrived, which is a quirk, not a failure to learn.
      repeatedThisTurn.add(signature);
    }
    if (learnedSomething) {
      this.repeatsBySignature = new Map();
      this.turnsWithoutNewInformation = 0;
      return null;
    }

    this.turnsWithoutNewInformation += 1;
    for (const signature of repeatedThisTurn) {
      this.repeatsBySignature.set(
        signature,
        (this.repeatsBySignature.get(signature) ?? 0) + 1,
      );
    }
    const repeatedCalls = [...this.repeatsBySignature.entries()]
      .map(([signature, repeats]) => ({ signature, repeats }))
      .sort((left, right) => right.repeats - left.repeats);
    if ((repeatedCalls[0]?.repeats ?? 0) < this.limit) return null;
    return {
      calls: repeatedCalls,
      turnsWithoutNewInformation: this.turnsWithoutNewInformation,
    };
  }
}

/** The repeated calls as prose, e.g. `read_file({"path":"src/a.ts"}) (3 identical results)`. The
 *  terminal message must name the call: a false positive has to be diagnosable from the ledger rather
 *  than by paying for the round again. */
export function describeRepeatedCalls(report: NoProgressReport): string {
  return report.calls
    .map((call) => `${call.signature} (${call.repeats} identical results)`)
    .join(", ");
}
