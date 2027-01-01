type Billing = "paid" | "gateway budget" | "subscription" | "not recorded";
export const unrecordedTokenModel = "not recorded";

/** One seat's or judge's part of a round; `tokens` is null when the store does not know them. */
export type TokenRun = Readonly<{
  seatId: string;
  /** The seat's name in the report, which may add its model to the ID. */
  seat: string;
  model: string;
  billing: Billing;
  tokens: Readonly<{ input: number; cached: number; output: number }> | null;
  /** The known tokens are not all the run took. */
  partial: boolean;
}>;

const pools = new Map<unknown, Billing>([["dollars", "paid"], ["gateway-budget", "gateway budget"], ["claude-cap", "subscription"],
  ["codex-cap", "subscription"], ["muse-cap", "subscription"], ["grok-subscription", "subscription"]]);

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function seatRun(seat: string, outcome: Record<string, unknown> | undefined): TokenRun {
  const usage = (outcome?.usage ?? {}) as Record<string, unknown>;
  const { inputTokens: input, cachedInputTokens: cached, outputTokens: output, pool } = usage;
  const model = typeof outcome?.observedModel === "string" ? outcome.observedModel : unrecordedTokenModel;
  const billing = pools.get(pool) ?? "not recorded";
  // An API seat whose provider reported nothing is stored as zeros.
  if (!count(input) || !count(cached) || !count(output) || input + output === 0) {
    return { seatId: seat, seat, model, billing, tokens: null, partial: true };
  }
  // Claude cache writes are not stored, and a run cut short may have lost the usage of its last call.
  const partial = pool === "claude-cap" || outcome?.status === "no_output" || outcome?.status === "truncated";
  // Claude counts cache reads apart from input; every other pool counts them inside it.
  return { seatId: seat, seat, model, billing, tokens: { input: pool === "claude-cap" ? input + cached : input, cached, output }, partial };
}

/**
 * The seat runs of one pull request, summed. New input is the stored input without its cached part; it is not known for
 * a run without a stored pool, because only the pool says whether the cached part is inside the input.
 */
export function pullRequestTokens(runs: readonly TokenRun[]) {
  const known = runs.flatMap(({ tokens, billing }) => tokens === null ? []
    : [{ ...tokens, fresh: billing === "not recorded" || tokens.cached > tokens.input ? null : tokens.input - tokens.cached }]);
  const fresh = known.flatMap((tokens) => tokens.fresh ?? []);
  const total = (counts: readonly number[]) => counts.length === 0 ? null : counts.reduce((sum, tokens) => sum + tokens, 0);
  return { counted: known.length, uncounted: runs.length - known.length, withoutPool: known.length - fresh.length,
    newInput: total(fresh), cachedInput: total(known.map(({ cached }) => cached)), output: total(known.map(({ output }) => output)) };
}

export type JudgeSpend = { status: string; model: string; cost_usd: number; cost_status: string; cost_unavailable: string | null };

// The reasons critic-harness stores for a judge without a dollar cost (judge-pricing.ts has the gateway one).
const unpricedJudges = new Map<string | null, Billing>([["Subscription seat", "subscription"],
  ["Gateway budget usage has no dollar rate", "gateway budget"]]);

/** The store keeps no token counts for the judge; a run that made no model call is null. */
export function judgeRun(run: JudgeSpend): TokenRun | null {
  const known = run.cost_status === "known";
  const ended = run.status === "completed" || run.status === "failed";
  if (ended && known && run.cost_usd === 0 && run.cost_unavailable === null) return null;
  const billing = known && run.cost_usd > 0 ? "paid" : unpricedJudges.get(run.cost_unavailable) ?? "not recorded";
  return { seatId: "judge", seat: "judge", model: run.model, billing, tokens: null, partial: true };
}

export type TokenRound = Readonly<{ key: string; repo: string; pr: number | null; commit: string; at: number; runs: readonly TokenRun[] }>;

export type TokenSum = {
  billing: Billing;
  input: number | null;
  cached: number | null;
  output: number | null;
  knownRuns: number;
  unknownRuns: number;
  lowerBound: boolean;
};

/**
 * Sums per billing, so tokens that cost money are never added to subscription tokens.
 * `elsewhere` holds runs counted in another row that may belong to this one.
 */
function sums(runs: readonly TokenRun[], elsewhere: readonly TokenRun[] = []): TokenSum[] {
  return [...Map.groupBy(runs, (run) => run.billing)].sort(([left], [right]) => left.localeCompare(right)).map(([billing, own]) => {
    const known = own.flatMap(({ tokens }) => tokens === null ? [] : [tokens]);
    const total = (field: "input" | "cached" | "output") =>
      known.length === 0 ? null : known.reduce((sum, tokens) => sum + tokens[field], 0);
    // A run with no recorded billing may belong to any of them.
    const fits = (run: TokenRun) => run.billing === billing || run.billing === "not recorded";
    const lowerBound = runs.some((run) => run.partial && fits(run)) || elsewhere.some(fits);
    return { billing, input: total("input"), cached: total("cached"), output: total("output"),
      knownRuns: known.length, unknownRuns: own.length - known.length, lowerBound };
  });
}

export function tokenReport(rounds: readonly TokenRound[]) {
  const runs = rounds.flatMap((round) => round.runs);
  const pullRequests = [...Map.groupBy(rounds, (round) => round.pr === null ? null : `${round.repo}#${String(round.pr)}`)]
    .map(([name, own]) => ({ name, rounds: own.length, sums: sums(own.flatMap((round) => round.runs)) }));
  const seats = [...Map.groupBy(runs, (run) => JSON.stringify([run.seat, run.model]))]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, own]) => {
      const { seatId, seat, model } = own[0] as TokenRun;
      const unnamed = model === unrecordedTokenModel ? [] : runs.filter((run) => run.seatId === seatId && run.model === unrecordedTokenModel);
      return { seat, model, sums: sums(own, unnamed) };
    });
  const unknownSeats = [...Map.groupBy(runs, (run) => run.seat)]
    .map(([seat, own]) => ({ seat, unknown: own.filter((run) => run.tokens === null).length, runs: own.length }))
    .filter((entry) => entry.unknown > 0)
    .sort((left, right) => right.unknown - left.unknown || left.seat.localeCompare(right.seat));
  return {
    unknownSeats,
    total: sums(runs),
    pullRequests,
    rounds: rounds.map((round) => ({ repo: round.repo, pr: round.pr, commit: round.commit,
      at: new Date(round.at).toISOString(), sums: sums(round.runs) })),
    seats,
  };
}

export type TokenReport = ReturnType<typeof tokenReport>;

/** The one proposal about cost: the pull request that took the most tokens over several rounds. */
export function costProposal(tokens: TokenReport, minimumRounds: number): string | null {
  if (tokens.rounds.length < minimumRounds) return null;
  for (const billing of ["paid", "gateway budget", "subscription"] as const) {
    const sized = (sum: TokenSum | undefined) => (sum?.input ?? 0) + (sum?.output ?? 0);
    const own = (sumList: readonly TokenSum[]) => sumList.find((sum) => sum.billing === billing);
    const [most] = tokens.pullRequests.filter((entry) => entry.name !== null && entry.rounds >= 3 && sized(own(entry.sums)) > 0)
      .sort((left, right) => sized(own(right.sums)) - sized(own(left.sums)));
    if (most === undefined) continue;
    const total = own(tokens.total) as TokenSum;
    const atLeast = (sum: TokenSum) => sum.lowerBound ? "at least " : "";
    const taken = own(most.sums) as TokenSum;
    return `${String(most.name)} took ${atLeast(taken)}${sized(taken)} of the day's ${atLeast(total)}${sized(total)} ` +
      `${billing} tokens over ${most.rounds} rounds. Read why it took ${most.rounds} rounds.`;
  }
  return null;
}
