import model from "./model.json" with { type: "json" };

/** A change's facts before the logarithms; `seats` is not here because a full panel always has five. */
export interface RiskFacts {
  readonly lines: number; readonly files: number; readonly areas: number; readonly entropy: number;
  readonly tests: number; readonly docs: number; readonly deleted: number; readonly fresh: number;
  readonly ci: number; readonly prs30: number; readonly hot60: number;
}

const FACT_NAMES = ["lines", "files", "areas", "entropy", "tests", "docs", "deleted", "fresh", "ci", "prs30", "hot60", "seats"];
const PANEL_SEATS = 5;

export interface RiskModel {
  readonly version: 1;
  readonly facts: readonly string[];
  readonly mean: readonly number[];
  readonly scale: readonly number[];
  readonly weights: readonly number[];
}

export const SCORE_VERSION = model.version;

export function parseRiskModel(value: unknown): RiskModel {
  const candidate = value as Partial<RiskModel> | null;
  const numbers = (list: unknown, length: number): boolean =>
    Array.isArray(list) && list.length === length && list.every((item) => Number.isFinite(item));
  if (candidate?.version !== 1 || !Array.isArray(candidate.facts) || candidate.facts.join() !== FACT_NAMES.join() ||
      !numbers(candidate.mean, FACT_NAMES.length) || !numbers(candidate.scale, FACT_NAMES.length) ||
      !candidate.scale?.every((item) => item > 0) || !numbers(candidate.weights, FACT_NAMES.length + 1)) {
    throw new Error("Risk model file is invalid");
  }
  return candidate as RiskModel;
}

const riskModel = parseRiskModel(model);

/** The chance that a full panel finds something serious. */
export function riskScore(facts: RiskFacts): number {
  const inputs = [
    Math.log1p(facts.lines), Math.log1p(facts.files), Math.log1p(facts.areas), facts.entropy,
    facts.tests, facts.docs, facts.deleted, facts.fresh, facts.ci,
    Math.log1p(facts.prs30), Math.log1p(facts.hot60), Math.log(PANEL_SEATS),
  ];
  const sum = inputs.reduce((total, input, index) =>
    total + riskModel.weights[index + 1]! * (input - riskModel.mean[index]!) / riskModel.scale[index]!, riskModel.weights[0]!);
  return 1 / (1 + Math.exp(-sum));
}
