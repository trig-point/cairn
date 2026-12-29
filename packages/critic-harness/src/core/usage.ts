import type { CriticProviderRoute } from "./provider-route.ts";
import type { ProviderRetryLedger } from "./rate-limit-retry.ts";
import type { UsageOutcome } from "./terminal.ts";

const SERVED_MODEL_OMITTED = "(model omitted by provider)";
const MIXED_SERVED_MODELS_PREFIX = "(mixed served models: ";
const UPSTREAM_PROVIDER_OMITTED = "(provider omitted by gateway)";

export function servedModelIdentity(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const identity = value.trim();
  if (!identity || identity === SERVED_MODEL_OMITTED || identity.startsWith(MIXED_SERVED_MODELS_PREFIX)) return undefined;
  return identity;
}

function summarizeIdentities(
  identities: ReadonlySet<string>,
  mixedLabel: string,
  omittedIdentity: string,
): string {
  if (identities.size === 0) return omittedIdentity;
  if (identities.size === 1) {
    const [identity] = identities;
    return identity ?? omittedIdentity;
  }
  const prefix = mixedLabel === "served models" ? MIXED_SERVED_MODELS_PREFIX : `(mixed ${mixedLabel}: `;
  return `${prefix}${JSON.stringify([...identities])})`;
}

function describeCount(value: unknown): string {
  return typeof value === "number" ? String(value) : JSON.stringify(value ?? null);
}

// A present count that is null, non-numeric or negative is unpriceable: summing it would fabricate a
// zero or cancel a real count across rounds. Google negatives keep their own check further down.
function unusableCountProblem(usage: ProviderUsage, googleEndpoint: boolean): string | null {
  for (const field of ["prompt_tokens", "completion_tokens"] as const) {
    const value: unknown = usage[field];
    if (!Number.isFinite(value) || (!googleEndpoint && (value as number) < 0)) {
      return `usage.${field} is ${describeCount(value)}, not a non-negative number`;
    }
  }
  const cached: unknown = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens;
  if (cached != null && (!Number.isFinite(cached) || (cached as number) < 0)) {
    return `usage cached token count is ${describeCount(cached)}, not a non-negative number`;
  }
  return null;
}

export interface ProviderUsage {
  completion_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  cost?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  total_tokens?: number;
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * Google bills thinking tokens as output but reports them only in total_tokens: total minus prompt minus completion.
 * Undefined when the three counts cannot show that number, so a caller never prices a reply on completion tokens alone.
 */
export function googleThinkingTokens(usage: { readonly prompt_tokens?: unknown; readonly completion_tokens?: unknown; readonly total_tokens?: unknown }): number | undefined {
  const { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total } = usage;
  if (!isCount(prompt) || !isCount(completion) || !isCount(total) || total < prompt + completion) return undefined;
  return total - prompt - completion;
}

export interface ServedIdentity {
  model?: string | undefined;
  provider?: string | undefined;
}

/** One provider round-trip. Token counts are null when the response carried no usable usage block. */
interface ProviderCallRecord {
  durationMs: number;
  /** Milliseconds from the start of the review loop to this call's return. */
  elapsedMs: number;
  finishReason: string | null;
  outputTokens: number | null;
  promptTokens: number | null;
}

export interface UsageRecord {
  apiCalls: number;
  /** Present only when the seat's deadline, not the round limit, forced the final round. */
  finalRoundReason?: "deadline";
  cachedInputTokens: number;
  evalMode: boolean;
  /**
   * DIAGNOSTIC ONLY. Never use this provider-reported value to price a seat. Meta's
   * Anthropic-compatible endpoint returned USD 0.19074 vs contributor-tier USD 0.003556,
   * and USD 0.73203 vs USD 0.0144. Both matched Anthropic's Opus 5/25 card to the cent,
   * making the wrong number deterministic and plausible-looking.
   */
  gatewayCostUsd: number | null;
  inputTokens: number;
  model: string;
  outcome: UsageOutcome;
  outputTokens: number;
  pool: "dollars";
  providerFinishReason: string | null;
  reasoningEffort: string;
  reasoningEffortRequested: string;
  /** Present only when the request carried `thinking.budget_tokens`, so `reasoningEffort: default` is not read as uncapped. */
  reasoningBudgetTokens?: number;
  /** Present only when an HTTP answer or broken connection was retried, so a slow seat is explained by its waiting. */
  rateLimitRetries?: number;
  rateLimitWaitMs?: number;
  reasoningTokens: number | null;
  outputTokenAccountingError?: string;
  servedModel: string;
  source: string;
  uncachedInputTokens: number;
  upstreamProvider: string;
}

/** Rewritten after every provider call, so a seat killed mid-run still leaves what it had spent. */
interface ProgressRecord extends UsageRecord {
  calls: ProviderCallRecord[];
}

export interface UsageRecorderOptions {
  route: Pick<CriticProviderRoute, "effectiveEffort" | "separateThinkingTokens">;
  evalMode: boolean;
  model: string;
  /** Where the per-call {@link ProgressRecord} goes. Undefined writes none. */
  progressFile?: string | undefined;
  provider: string;
  rateLimitLedger?: ProviderRetryLedger | undefined;
  reasoningBudgetTokens?: number | undefined;
  reasoningEffort: string;
  usageFile: string | undefined;
  writeFile(path: string, content: string): void;
}

export class UsageRecorder {
  private readonly calls: ProviderCallRecord[] = [];
  private deadlineForcedFinalRound = false;
  private finalized = false;
  private gatewayCostUsd: number | undefined;
  private reasoningTokensUnavailable = false;
  private reasoningTokens: number | undefined;
  private outputTokenAccountingError: string | undefined;
  private providerFinishReason: string | null = null;
  private readonly servedModels = new Set<string>();
  private tokens = {
    apiCalls: 0,
    cachedInputTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  private readonly upstreamProviders = new Set<string>();

  private readonly options: UsageRecorderOptions;

  constructor(options: UsageRecorderOptions) {
    this.options = options;
  }

  get outputTokens(): number {
    return this.tokens.outputTokens;
  }

  /** The same summary the usage file records, so a caller can compare it before the run is finalized. */
  get servedModel(): string {
    return summarizeIdentities(this.servedModels, "served models", SERVED_MODEL_OMITTED);
  }

  /** Written now so a seat killed during its forced final call still shows the deadline on disk. */
  markDeadlineReached(): void {
    this.deadlineForcedFinalRound = true;
    this.writeProgress();
  }

  add(
    usage: ProviderUsage | undefined,
    served?: ServedIdentity,
    providerFinishReason?: string,
    timing?: { durationMs: number; elapsedMs: number },
  ): void {
    const outputBefore = this.tokens.outputTokens;
    const counted = this.accumulate(usage, served, providerFinishReason);
    if (timing) {
      this.calls.push({
        ...timing,
        finishReason: providerFinishReason ?? null,
        outputTokens: counted ? this.tokens.outputTokens - outputBefore : null,
        promptTokens: counted ? usage?.prompt_tokens ?? null : null,
      });
    }
    this.writeProgress();
  }

  private writeProgress(): void {
    if (!this.options.progressFile || this.finalized) return;
    const progress: ProgressRecord = { ...this.buildRecord("running"), calls: this.calls };
    this.writeQuietly(this.options.progressFile, progress);
  }

  /** Returns whether the response's usage was counted. */
  private accumulate(
    usage: ProviderUsage | undefined,
    served: ServedIdentity | undefined,
    providerFinishReason: string | undefined,
  ): boolean {
    this.providerFinishReason = providerFinishReason ?? null;
    this.servedModels.add(served?.model || SERVED_MODEL_OMITTED);
    this.upstreamProviders.add(served?.provider || UPSTREAM_PROVIDER_OMITTED);
    const googleEndpoint = this.options.route.separateThinkingTokens;
    if (!usage) {
      if (googleEndpoint) this.outputTokenAccountingError ??= "Google omitted usage for a provider response";
      return false;
    }
    const countProblem = unusableCountProblem(usage, googleEndpoint);
    if (countProblem) {
      this.outputTokenAccountingError ??= countProblem;
      return false;
    }
    this.tokens.apiCalls += 1;
    this.tokens.inputTokens += usage.prompt_tokens ?? 0;
    this.tokens.cachedInputTokens +=
      usage.prompt_cache_hit_tokens ??
      usage.prompt_tokens_details?.cached_tokens ??
      0;
    const completionTokens = usage.completion_tokens ?? 0;
    const thinkingTokens = googleEndpoint ? googleThinkingTokens(usage) : 0;
    if (thinkingTokens === undefined) {
      this.outputTokenAccountingError ??= "Google usage omitted valid prompt_tokens, completion_tokens, or total_tokens";
    }
    this.tokens.outputTokens += completionTokens + (thinkingTokens ?? 0);
    if (Number.isFinite(usage.completion_tokens_details?.reasoning_tokens)) {
      this.reasoningTokens =
        (this.reasoningTokens ?? 0) +
        (usage.completion_tokens_details?.reasoning_tokens ?? 0);
    } else {
      this.reasoningTokensUnavailable = true;
    }
    if (Number.isFinite(usage.cost)) {
      this.gatewayCostUsd = (this.gatewayCostUsd ?? 0) + (usage.cost ?? 0);
    }
    return true;
  }

  finalize(outcome: UsageOutcome): void {
    if (this.finalized) return;
    this.finalized = true;
    if (this.options.usageFile) this.writeQuietly(this.options.usageFile, this.buildRecord(outcome));
  }

  private buildRecord(outcome: UsageOutcome): UsageRecord {
    return {
      source: this.options.provider,
      model: this.options.model,
      pool: "dollars",
      outcome,
      ...(this.deadlineForcedFinalRound ? { finalRoundReason: "deadline" as const } : {}),
      providerFinishReason: this.providerFinishReason,
      reasoningEffort: this.options.route.effectiveEffort,
      reasoningEffortRequested: this.options.reasoningEffort,
      ...(this.options.reasoningBudgetTokens === undefined
        ? {}
        : { reasoningBudgetTokens: this.options.reasoningBudgetTokens }),
      ...(this.options.rateLimitLedger === undefined || this.options.rateLimitLedger.retries === 0
        ? {}
        : {
            rateLimitRetries: this.options.rateLimitLedger.retries,
            rateLimitWaitMs: this.options.rateLimitLedger.waitedMs,
          }),
      evalMode: this.options.evalMode,
      servedModel: this.servedModel,
      upstreamProvider: summarizeIdentities(
        this.upstreamProviders,
        "upstream providers",
        UPSTREAM_PROVIDER_OMITTED,
      ),
      gatewayCostUsd: this.gatewayCostUsd ?? null,
      reasoningTokens: this.reasoningTokensUnavailable
        ? null
        : (this.reasoningTokens ?? null),
      ...(this.outputTokenAccountingError === undefined
        ? {}
        : {outputTokenAccountingError: this.outputTokenAccountingError}),
      ...this.tokens,
      uncachedInputTokens: Math.max(
        0,
        this.tokens.inputTokens - this.tokens.cachedInputTokens,
      ),
    };
  }

  private writeQuietly(path: string, record: UsageRecord): void {
    try {
      this.options.writeFile(path, `${JSON.stringify(record)}\n`);
    } catch {
      // Accounting is best-effort and must never alter the review result.
    }
  }
}
