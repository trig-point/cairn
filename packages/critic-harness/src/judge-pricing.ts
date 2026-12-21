import { GOOGLE_JUDGE_MODEL } from "./judge-config.ts";
import type { JudgeIdentity } from "./validity-judge.ts";

export interface JudgeUsage {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
}

const rateCardId = "openrouter+meta+google+primalabs-2026-11-11+gemini-4-carbon-periods+gemini-helium";
const unitsPerDollar = 10_000_000_000;

type Rates = readonly [input: number, cachedInput: number, output: number];
interface RatePeriod {
  readonly rates: Rates;
  readonly from?: string;
  readonly through?: string;
}

const rates = new Map<string, Rates | readonly RatePeriod[]>([
  ["moonshotai/kimi-k2.7-code", [0.73, 0.15, 3.5]],
  ["moonshotai/kimi-k3", [3, 0.3, 15]],
  ["ember-1", [3, 0.3, 15]],
  ["z-ai/glm-5.2", [1.19, 0.221, 3.74]],
  ["z-ai/glm-5.3", [1.4, 0.26, 4.4]],
  ["deepseek/deepseek-v4-flash-0731", [0.09, 0.016, 0.18]],
  ["muse-spark-1.1", [1.25, 0.15, 4.25]],
  ["muse-spark-1.2", [1.25, 0.15, 4.25]],
  ["muse-spark-1.3", [1.25, 0.15, 4.25]],
  ["muse-spark-1.2-contributor", [0.1, 0.002, 0.2]],
  ["muse-spark-1.3-contributor", [0.1, 0.002, 0.2]],
  ["primalabs-ai/MiMo-V2.6-Pro-RL", [0.43, 0.0036, 0.87]],
  ["gemini-4-argon", [
    { rates: [2, 0.1, 10], from: "2026-10-19", through: "2026-11-30" },
    { rates: [4, 0.2, 20], from: "2026-12-01" },
  ]],
  ["gemini-4-carbon", [
    { rates: [2, 0.1, 10], from: "2026-11-11", through: "2026-11-30" },
    { rates: [4, 0.2, 20], from: "2026-12-01" },
  ]],
  // The gemini-helium row of Google's paid Standard tier, https://aistudio.google.com/docs/pricing (read 2026-12-21).
  [GOOGLE_JUDGE_MODEL, [1.5, 0.075, 7.5]],
  ["gemini-3.8-flash", [{ rates: [0.75, 0.075, 3.75], through: "2026-12-31" }]],
]);

export type JudgePrice =
  | { readonly units: bigint; readonly rateCardId: string; readonly costUnavailable: null }
  | { readonly units: null; readonly rateCardId: null; readonly costUnavailable: string };

function unpriced(reason: string): JudgePrice {
  return { units: null, rateCardId: null, costUnavailable: reason };
}

function isFlatRate(entry: Rates | readonly RatePeriod[]): entry is Rates {
  return typeof entry[0] === "number";
}

function charge(tokenCount: number, ratePerMillion: number): bigint {
  return BigInt(tokenCount) * BigInt(Math.round(ratePerMillion * (unitsPerDollar / 1_000_000)));
}

export function priceJudgeUsage(identity: JudgeIdentity, usage: JudgeUsage, usageDate: string): JudgePrice {
  if (identity.pool === "gateway-budget") return unpriced("Gateway budget usage has no dollar rate");
  const entry = rates.get(identity.model);
  if (!entry) return unpriced(`No rate for the judge model on card '${rateCardId}'`);
  const rate = isFlatRate(entry) ? entry : entry.find(period =>
    (!period.from || period.from <= usageDate) && (!period.through || period.through >= usageDate))?.rates;
  if (!rate) return unpriced(`No rate period for the judge model on card '${rateCardId}'`);
  const { inputTokens, cachedInputTokens, outputTokens } = usage;
  const [inputRate, cachedRate, outputRate] = rate;
  return {
    units: charge(inputTokens - cachedInputTokens, inputRate) + charge(cachedInputTokens, cachedRate) + charge(outputTokens, outputRate),
    rateCardId,
    costUnavailable: null,
  };
}

export function unitsToDollars(units: bigint): number {
  return Number(units) / unitsPerDollar;
}

export function budgetDifference(budgetUsd: string): (spent: bigint) => bigint {
  const decimal = /^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(budgetUsd)
    ? budgetUsd.replace(/^\+/u, "").toLowerCase() : Number(budgetUsd).toString();
  const [mantissa, exponent = "0"] = decimal.split("e") as [string, string?];
  const [whole, fraction = ""] = mantissa.split(".") as [string, string?];
  const digits = BigInt(whole + fraction) * BigInt(unitsPerDollar);
  const power = Number(exponent) - fraction.length;
  const limit = power >= 0 ? digits * 10n ** BigInt(power) : digits;
  const scale = power < 0 ? 10n ** BigInt(-power) : 1n;
  return spent => limit - spent * scale;
}
