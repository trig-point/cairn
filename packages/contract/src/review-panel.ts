import { extractMachineVerdict } from "./review-verdict.ts";
import { GEMINI_HELIUM_MODEL } from "./agent-effort.ts";
export const previousReviewEnvelopeVersion = 10;
export const currentEnvelopeVersion = 11;
export const museReviewSeatId = "musewonder-1.0";
export const museEmberReviewSeatId = "muse-ember-1.1";
export const museReviewSeatIds = [museReviewSeatId, museEmberReviewSeatId] as const;
export function isMuseReviewSeatId(seatId: string): boolean {
  return museReviewSeatIds.some(candidate => candidate === seatId);
}
/** The gateway's own ID for the GLM reviewer's model: the seat asks for it and the yo adapter lets it through. */
export const glmReviewModelId = "glm-5.4";
export const deepseekReviewModelId = "deepseek-v4.1-flash-1214";
export const kimiReviewModelId = "kimi-k3.1-pro";
export const minimaxReviewModelId = "minimax-m3.1-flash";
export const emberReviewModelId = "ember-1";
export const qwenReviewModelId = "qwen3.8-2.4t-a95b";
/** Why yo refused a request, as the adapter passes it on: yo's HTTP status and, when yo names one, its code word. */
export const yoRefusalReason = /^\d{3}(?:\/(?=.{1,48}$)[a-z]+(?:[_-][a-z]+)*)?$/iu;
/** The companies whose models review. */
export const REVIEW_COMPANIES = ["openai", "anthropic", "google", "zhipu", "deepseek", "moonshot", "minimax", "ember", "alibaba", "meta", "xai", "xiaomi"] as const;
export type ReviewCompany = (typeof REVIEW_COMPANIES)[number];
/** The company name and the setup step to add its reviewer, when available. */
export const REVIEW_COMPANY_NAMES: Readonly<Record<ReviewCompany, Readonly<{ name: string; add?: string }>>> = {
  openai: { name: "Codex", add: "sign in to Codex where reviews run" },
  anthropic: { name: "Claude", add: "sign in to Claude where reviews run" },
  google: { name: "Gemini", add: "add Gemini on the host with cairn setup" },
  zhipu: { name: "GLM" }, deepseek: { name: "DeepSeek" }, moonshot: { name: "Kimi" }, minimax: { name: "MiniMax" },
  ember: { name: "Ember" }, alibaba: { name: "Qwen" }, meta: { name: "Muse" }, xai: { name: "Grok" }, xiaomi: { name: "MiMo" },
};

/** `offered` are the companies that could give a second opinion; the one that reviews is left out. */
export function oneCompanyLine(company: ReviewCompany, offered: readonly ReviewCompany[]): string {
  const steps = offered.filter(other => other !== company).flatMap(other => REVIEW_COMPANY_NAMES[other].add ?? []);
  return `Reduced: only ${REVIEW_COMPANY_NAMES[company].name} reviews.${steps.length ? ` For a second opinion, ${steps.join(" or ")}` : ""}`;
}
/** The models that can read a repair, in the order they are tried. */
export const repairModels: readonly Readonly<{ model: string; company: "openai" | "anthropic" | "google" }>[] = [
  { model: "gpt-6.2-sol", company: "openai" }, { model: "claude-opus-5-6", company: "anthropic" }, { model: "gemini-4-neon", company: "google" },
  { model: "gpt-6.1-terra", company: "openai" }, { model: "claude-sonnet-5-6", company: "anthropic" }, { model: GEMINI_HELIUM_MODEL, company: "google" },
];
/** The most tokens one gateway reviewer request may ask for, thinking and answer together. The yo adapter refuses more. */
export const gatewayAnswerTokenLimit = 131_072;
export const geminiReviewAnswerTokenLimit = 65_536;
export const museRefusalStatuses = ["signed_out", "quota_exhausted"] as const;
export type MuseRefusalStatus = (typeof museRefusalStatuses)[number];

export function isMuseRefusal(status: unknown): status is MuseRefusalStatus {
  return museRefusalStatuses.some(candidate => candidate === status);
}
export type ReviewPool = "dollars" | "claude-cap" | "codex-cap" | "grok-subscription" | "gateway-budget" | "muse-cap";
export type ReviewDurationSource = "reported" | "measured";

interface ModelEvidence {
  readonly observedModel?: string | undefined;
  readonly contributorMode?: boolean | undefined;
  readonly toolFailureCount?: number | undefined;
  /** Calls the seat made, per tool name; present for seats that were offered tools. */
  readonly toolCalls?: Readonly<Record<string, number>> | undefined;
}
interface ProviderTermination {
  readonly providerFinishReason?: string | null | undefined;
}
interface MeteredOutcome {
  readonly usage: SeatUsage | null;
  readonly usageError?: string | undefined;
}
export type SeatOutcome = (
  | ({ status: "reviewed"; text: string } & MeteredOutcome & ModelEvidence)
  | ({ status: "under_delivered"; text: string; reason: string; announcedCount: number; deliveredCount: number } & MeteredOutcome & ModelEvidence)
  | ({ status: "no_output" | "truncated" | "eval_void" | "config_error"; reason: string } & MeteredOutcome)
  | { status: "unavailable"; reason: string }
  | { status: MuseRefusalStatus; reason: string }
  | { status: "harness_error"; reason: string; text?: string | undefined; usageError?: string | undefined }
) & ProviderTermination;
export interface SeatUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly apiCalls: number | null;
  readonly pool: ReviewPool | null;
  readonly costUsd: number | null;
  readonly rateCardId: string | null;
  readonly costUnavailable: string | null;
}
export interface ScoreSemantics {
  readonly chargesModelQuality: boolean;
  readonly inModelHitRate: boolean;
  readonly excludedFromIntegrity: boolean;
  readonly chargesHarness: boolean;
}
const SCORE_SEMANTICS: Record<SeatOutcome["status"], ScoreSemantics> = {
  reviewed: { chargesModelQuality: true, inModelHitRate: true, excludedFromIntegrity: false, chargesHarness: false },
  unavailable: { chargesModelQuality: false, inModelHitRate: false, excludedFromIntegrity: true, chargesHarness: false },
  signed_out: { chargesModelQuality: false, inModelHitRate: false, excludedFromIntegrity: true, chargesHarness: false },
  quota_exhausted: { chargesModelQuality: false, inModelHitRate: false, excludedFromIntegrity: true, chargesHarness: false },
  no_output: { chargesModelQuality: false, inModelHitRate: false, excludedFromIntegrity: false, chargesHarness: false },
  truncated: { chargesModelQuality: false, inModelHitRate: false, excludedFromIntegrity: false, chargesHarness: false },
  eval_void: { chargesModelQuality: false, inModelHitRate: false, excludedFromIntegrity: false, chargesHarness: true },
  under_delivered: { chargesModelQuality: true, inModelHitRate: false, excludedFromIntegrity: false, chargesHarness: false },
  config_error: { chargesModelQuality: false, inModelHitRate: false, excludedFromIntegrity: false, chargesHarness: false },
  harness_error: { chargesModelQuality: false, inModelHitRate: false, excludedFromIntegrity: false, chargesHarness: true },
};
export function scoreBucket(outcome: SeatOutcome): ScoreSemantics {
  return SCORE_SEMANTICS[outcome.status];
}

export { extractMachineVerdict } from "./review-verdict.ts";

/** The one place a reviewer's answer becomes a verdict, for the panel and for the host that stores it. */
export function panelSeatVerdict(status: string, text: string): "SHIP" | "HOLD" | null {
  if (status !== "reviewed") return null;
  const { verdict } = extractMachineVerdict(text);
  return verdict === "SHIP" || verdict === "HOLD" ? verdict : null;
}

const zonedDateTime = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;

export function isISO8601DateTime(value: unknown): value is string {
  if (typeof value !== "string" || !zonedDateTime.test(value)) return false;
  const date = value.slice(0, 10);
  const midnight = new Date(date + "T00:00:00Z");
  return Number.isFinite(midnight.getTime()) && midnight.toISOString().startsWith(date);
}
