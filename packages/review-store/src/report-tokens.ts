type Billing = "paid" | "gateway budget" | "subscription" | "not recorded";

/** One seat's or judge's part of a round; `tokens` is null when the store does not know them. */
export type TokenRun = Readonly<{
  seat: string;
  model: string;
  billing: Billing;
  tokens: Readonly<{ input: number; cached: number; output: number }> | null;
}>;

const pools = new Map<unknown, Billing>([["dollars", "paid"], ["gateway-budget", "gateway budget"], ["claude-cap", "subscription"],
  ["codex-cap", "subscription"], ["muse-cap", "subscription"], ["grok-subscription", "subscription"]]);

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function seatRun(seat: string, outcome: Record<string, unknown> | undefined): TokenRun {
  const usage = (outcome?.usage ?? {}) as Record<string, unknown>;
  const { inputTokens: input, cachedInputTokens: cached, outputTokens: output, pool } = usage;
  const model = typeof outcome?.observedModel === "string" ? outcome.observedModel : "not recorded";
  const billing = pools.get(pool) ?? "not recorded";
  // An API seat whose provider reported nothing is stored as zeros.
  if (!count(input) || !count(cached) || !count(output) || input + output === 0) return { seat, model, billing, tokens: null };
  // Claude counts cache reads apart from input; every other pool counts them inside it.
  return { seat, model, billing, tokens: { input: pool === "claude-cap" ? input + cached : input, cached, output } };
}

export type JudgeSpend = { status: string; model: string; cost_usd: number; cost_status: string; cost_unavailable: string | null };

/** The store keeps no token counts for the judge. */
export function judgeRun(run: JudgeSpend): TokenRun {
  const paid = run.cost_status === "known" && run.cost_usd > 0;
  const billing = paid ? "paid" : run.cost_unavailable === "Subscription seat" ? "subscription" : "not recorded";
  return { seat: "judge", model: run.model, billing, tokens: null };
}

export type TokenRound = Readonly<{ key: string; repo: string; pr: number | null; commit: string; at: number; runs: readonly TokenRun[] }>;

export type TokenSum = {
  billing: Billing;
  input: number;
  cached: number;
  output: number;
  knownRuns: number;
  unknownRuns: number;
  lowerBound: boolean;
};

/** Sums per billing, so tokens that cost money are never added to subscription tokens. */
function sums(runs: readonly TokenRun[]): TokenSum[] {
  return [...Map.groupBy(runs, (run) => run.billing)].sort(([left], [right]) => left.localeCompare(right)).map(([billing, own]) => {
    const known = own.flatMap(({ tokens }) => tokens === null ? [] : [tokens]);
    const total = (field: "input" | "cached" | "output") => known.reduce((sum, tokens) => sum + tokens[field], 0);
    // A run with no recorded billing may belong to any of them.
    const lowerBound = runs.some((run) => run.tokens === null && (run.billing === billing || run.billing === "not recorded"));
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
    .map(([, own]) => ({ seat: (own[0] as TokenRun).seat, model: (own[0] as TokenRun).model, sums: sums(own) }));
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
    const sized = (sum: TokenSum | undefined) => sum === undefined ? 0 : sum.input + sum.output;
    const own = (sumList: readonly TokenSum[]) => sumList.find((sum) => sum.billing === billing);
    const [most] = tokens.pullRequests.filter((entry) => entry.name !== null && entry.rounds >= 3 && sized(own(entry.sums)) > 0)
      .sort((left, right) => sized(own(right.sums)) - sized(own(left.sums)));
    if (most === undefined) continue;
    const total = own(tokens.total) as TokenSum;
    const atLeast = (sum: TokenSum) => sum.lowerBound ? "at least " : "";
    const taken = own(most.sums) as TokenSum;
    return `${String(most.name)} took ${atLeast(taken)}${sized(taken)} of the day's ${atLeast(total)}${sized(total)} ` +
      `${billing} tokens over ${most.rounds} rounds. Read why it needed ${most.rounds} rounds.`;
  }
  return null;
}
