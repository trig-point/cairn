import { checkJudgeRoute, resolveJudgeRoute, resolveJudgeTier, type JudgeTier } from "./judge-config.ts";
import { budgetDifference, priceJudgeUsage, unitsToDollars, type JudgeUsage } from "./judge-pricing.ts";
import { googleThinkingTokens, servedModelIdentity } from "./core/usage.ts";
import { openSeatTransport, providerEndpoint, SeatListenerUnconfirmed, SeatRequestNotSent, SeatRouteUnavailable, type CredentialProviderRoute } from "./seat-transport.ts";
import { InvalidScorerOutputError, type JudgeIdentity, type JudgeModelScorer } from "./validity-judge.ts";
import type { SeatProcessGate } from "./seat-cli-process.ts";

interface JudgeProviderScore {
  readonly content: string;
  readonly usage: JudgeUsage;
  readonly costUsd: number | null;
  readonly rateCardId: string | null;
  readonly costUnavailable: string | null;
}

export interface JudgeRoundCost {
  readonly costUsd: number | null;
  readonly ratedCostUsd: number;
  readonly costUnavailable: string | null;
}

interface JudgeProviderScorer extends JudgeModelScorer {
  readonly score: (prompt: string, identity: JudgeIdentity) => Promise<JudgeProviderScore>;
}

export interface ResolvedJudgeScorer {
  readonly identity: JudgeIdentity;
  readonly scorer: JudgeProviderScorer;
  readonly readCost: () => JudgeRoundCost;
}

export interface JudgeScorerOptions {
  readonly signal: AbortSignal;
  readonly environment?: NodeJS.ProcessEnv;
  readonly openTransport?: (route: CredentialProviderRoute, signal: AbortSignal) => JudgeRequest;
  /** A route the caller already verified, such as the owner's judge handoff; it must match the tier's route kind. */
  readonly route?: CredentialProviderRoute | undefined;
  readonly gate?: SeatProcessGate;
  readonly unverifiedDrain?: () => void;
  /** When the judge's budget ends, in wall time. */
  readonly deadline?: number | undefined;
}

type JudgeRequest = (init: RequestInit) => Promise<Response>;

export class JudgeBudgetExhaustedError extends Error {
  override readonly name = "JudgeBudgetExhaustedError";
}

export class JudgeTransportError extends Error {
  override readonly name = "JudgeTransportError";
}

type ProviderEnvelope = {
  model?: unknown;
  choices?: { message?: { content?: unknown }; finish_reason?: unknown }[];
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown; prompt_tokens_details?: unknown };
};

function checkCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException("Judge scoring cancelled", "AbortError");
}

function usageCount(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new InvalidScorerOutputError(`Judge usage ${field} must be a non-negative safe integer`);
  }
  return value;
}

function readUsage(raw: ProviderEnvelope["usage"], personal: boolean, google: boolean): JudgeUsage {
  const inputTokens = usageCount(raw?.prompt_tokens, "prompt_tokens");
  const completionTokens = usageCount(raw?.completion_tokens, "completion_tokens");
  const thinkingTokens = google ? googleThinkingTokens(raw ?? {}) : 0;
  if (thinkingTokens === undefined) {
    throw new InvalidScorerOutputError("Google judge usage total_tokens must cover prompt_tokens and completion_tokens");
  }
  const outputTokens = completionTokens + thinkingTokens;
  const details = raw?.prompt_tokens_details;
  if (details !== undefined && (typeof details !== "object" || details === null || Array.isArray(details))) {
    throw new InvalidScorerOutputError("Judge usage prompt_tokens_details must be an object");
  }
  const cachedInputTokens = details === undefined ? 0 :
    usageCount((details as { cached_tokens?: unknown }).cached_tokens, "prompt_tokens_details.cached_tokens");
  if (personal && cachedInputTokens > inputTokens) throw new InvalidScorerOutputError("Judge cached tokens exceed prompt tokens");
  return { inputTokens, cachedInputTokens, outputTokens };
}

async function readEnvelope(response: Response): Promise<ProviderEnvelope> {
  if (!response.ok) throw new JudgeTransportError(`Judge request failed with HTTP ${response.status}`);
  let value: unknown;
  try { value = await response.json(); }
  catch { throw new InvalidScorerOutputError("Judge response is not valid JSON"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidScorerOutputError("Judge response must be a JSON object");
  }
  return value;
}

function servedModelMismatch(envelope: ProviderEnvelope, requiredModel: string | undefined): string | undefined {
  const served = servedModelIdentity(envelope.model);
  if (requiredModel === undefined || served === requiredModel) return undefined;
  const named = served !== undefined && /^[\w.:/-]{1,128}$/u.test(served) ? served : "an unnamed model";
  return `Judge reply came from ${named}, not ${requiredModel}`;
}

function refuseServedModel(mismatch: string | undefined): void {
  if (mismatch !== undefined) throw new InvalidScorerOutputError(mismatch);
}

function requestBody(prompt: string, model: string, effort: string): string {
  return JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: 2048,
    ...(effort !== "default" ? { reasoning_effort: effort } : {}), response_format: { type: "json_object" }, temperature: 0 });
}

function openJudgeTransport(options: JudgeScorerOptions, route: CredentialProviderRoute): JudgeRequest {
  if (options.openTransport) return options.openTransport(route, options.signal);
  let endpoint: URL;
  try { endpoint = providerEndpoint(route); }
  catch { throw new SeatRouteUnavailable("Judge credential handoff does not match the configured route"); }
  try {
    // The transport passes its words, which a judge's callback would take for a retained scratch path.
    const drain = options.unverifiedDrain;
    const request = openSeatTransport(route, endpoint, options.signal, options.gate, drain && (() => drain()), options.gate !== undefined,
      undefined, undefined, { deadline: options.deadline });
    return init => request(endpoint.href, init);
  } catch {
    throw new SeatRouteUnavailable("Judge credential handoff is unavailable");
  }
}

async function requestJudge(request: JudgeRequest, body: string, signal: AbortSignal): Promise<Response> {
  try {
    return await request({ method: "POST", headers: { "Content-Type": "application/json" }, body });
  } catch (error: unknown) {
    if (error instanceof SeatListenerUnconfirmed) throw error;
    if (error instanceof SeatRequestNotSent) throw new SeatRequestNotSent("Judge route is unavailable");
    checkCancelled(signal);
    if (error instanceof SeatRouteUnavailable) throw new SeatRouteUnavailable("Judge route is unavailable");
    throw new JudgeTransportError("Judge request failed");
  }
}

/** Resolves one provider and keeps its spending limit for the lifetime of a round. */
export function resolveJudgeScorer(options: JudgeScorerOptions): ResolvedJudgeScorer {
  if (process.platform === "win32") throw new JudgeTransportError("Judge scoring is unavailable on Windows");
  checkCancelled(options.signal);
  return openJudgeScorer(resolveJudgeTier(options.environment ?? process.env), options);
}

export function openJudgeScorer(tier: JudgeTier, options: JudgeScorerOptions): ResolvedJudgeScorer {
  if (process.platform === "win32") throw new JudgeTransportError("Judge scoring is unavailable on Windows");
  const { signal } = options;
  checkCancelled(signal);
  const { identity, requestModel, budgetUsd } = tier;
  const route = options.route === undefined ? resolveJudgeRoute(options.environment ?? process.env, tier) : checkJudgeRoute(options.route, tier);
  const request = openJudgeTransport(options, route);
  const personal = identity.pool === "dollars";
  const google = route.kind === "direct";
  const requiredModel = google ? requestModel : undefined;
  const remaining = budgetDifference(budgetUsd);
  let ratedUnits = 0n;
  let costUnavailable: string | null = null;
  let scoring = false;

  function recordUsageCost(usage: JudgeUsage) {
    const price = priceJudgeUsage(identity, usage, new Date().toISOString().slice(0, 10));
    if (price.units === null) {
      costUnavailable = price.costUnavailable;
      if (personal) throw new InvalidScorerOutputError(price.costUnavailable);
    } else {
      ratedUnits += price.units;
      if (remaining(ratedUnits) < 0n) throw new JudgeBudgetExhaustedError("Judge cost exceeded the round budget");
    }
    return price;
  }

  // Google names the model that answered. A reply from another model leaves the round's dollar cost unknown before
  // its usage is counted, so a budget refusal on that same reply still reports the cost as unknown.
  function noteServedModel(envelope: ProviderEnvelope): string | undefined {
    const mismatch = servedModelMismatch(envelope, requiredModel);
    if (mismatch !== undefined) costUnavailable ??= mismatch;
    return mismatch;
  }

  async function score(prompt: string, selected: JudgeIdentity): Promise<JudgeProviderScore> {
    checkCancelled(signal);
    if (selected.model !== identity.model || selected.effort !== identity.effort || selected.pool !== identity.pool) {
      throw new InvalidScorerOutputError("Judge scorer identity does not match the configured role");
    }
    if (personal && remaining(ratedUnits) <= 0n) throw new JudgeBudgetExhaustedError("Judge round budget is exhausted");
    if (personal && costUnavailable) throw new InvalidScorerOutputError(costUnavailable);
    if (scoring) throw new Error("Judge scorer already has a request in progress");
    scoring = true;
    try {
      const body = requestBody(prompt, requestModel, identity.effort);
      let response: Response;
      let envelope: ProviderEnvelope;
      let usage: JudgeUsage;
      let content: string | undefined;
      try {
        for (let attempt = 1; ; attempt++) {
          checkCancelled(signal);
          response = await requestJudge(request, body, signal);
          checkCancelled(signal);
          envelope = await readEnvelope(response);
          checkCancelled(signal);
          usage = readUsage(envelope.usage, personal, google);
          const payload = envelope.choices?.[0]?.message?.content;
          content = typeof payload === "string" && payload.trim() ? payload : undefined;
          if (content !== undefined || personal || attempt === 2) break;
          // The first request may have used gateway budget even if the retry is refused.
          recordUsageCost(usage);
        }
      } catch (error: unknown) {
        // A local handoff refusal cannot have incurred a provider charge.
        if (!(error instanceof SeatRequestNotSent)) costUnavailable ??= "Judge request did not return usable billing data";
        checkCancelled(signal);
        throw error;
      }
      const mismatch = noteServedModel(envelope);
      const price = recordUsageCost(usage);
      refuseServedModel(mismatch);
      if (content === undefined) {
        const reason = envelope.choices?.[0]?.finish_reason;
        const finishReason = typeof reason === "string" && /^[a-z0-9_-]{1,64}$/iu.test(reason) ? reason : "unknown";
        throw new InvalidScorerOutputError(`Judge response has no model payload (HTTP ${response.status}, finish_reason: ${finishReason})`);
      }
      return { content, usage, costUsd: price.units === null ? null : unitsToDollars(price.units),
        rateCardId: price.rateCardId, costUnavailable: price.costUnavailable };
    } finally {
      scoring = false;
    }
  }

  return {
    identity, scorer: { score },
    readCost() {
      const ratedCostUsd = unitsToDollars(ratedUnits);
      return { costUsd: costUnavailable === null ? ratedCostUsd : null, ratedCostUsd, costUnavailable };
    },
  };
}
