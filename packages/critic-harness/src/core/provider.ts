import { Buffer } from "node:buffer";
import type { ReasoningField } from "./options.ts";
import type { CriticProviderRoute } from "./provider-route.ts";
import { errorMessage, rawString } from "./tool-text.ts";
import { gatewayConnectionBroke, gatewayConnectionReason, MAX_RETRIED_5XX_ATTEMPT_MS, planRetryWait, type ProviderRetry } from "./rate-limit-retry.ts";
import { assembleStreamedResponse } from "./stream-response.ts";
import { HarnessExit, type TerminalResult } from "./terminal.ts";
import type { ChatMessage, ProviderResponse } from "./provider-types.ts";
import type { ToolSchema } from "./tool-schema.ts";

export type { ChatMessage, ProviderChoice } from "./provider-types.ts";

export interface ProviderRequestInput {
  baseUrl: string;
  route: Pick<CriticProviderRoute, "includeOpenRouterUsage" | "withholdFinalRoundTools" | "effectiveEffort">;
  finalRound: boolean;
  maxCompletionTokens: number;
  messages: ChatMessage[];
  model: string;
  /** Optional prefix-cache routing hint. Sent verbatim as `prompt_cache_key` when set; omitted
   * otherwise, because a provider that does not know the field may reject it. */
  promptCacheKey?: string | undefined;
  provider: string;
  /** Hard per-call reasoning cap. Replaces `reasoning_effort` on the wire: the gateway 400s on both. */
  reasoningBudgetTokens?: number | undefined;
  reasoningEffort: string;
  /** Which field carries the effort: flat `reasoning_effort`, or `reasoning: {effort}`. */
  reasoningField: ReasoningField;
  /** Ask for an SSE stream and assemble it into the same response shape (CAI-2168). Opt-in per seat:
   * a buffered turn sends no headers until it finishes, and undici fails it at 300s without them. */
  stream: boolean;
  /** Null leaves the field off the request, for a model that rejects any value (grok-4.7 on Bedrock). */
  temperature: number | null;
  tools: ToolSchema[];
  /** Nucleus sampling cutoff. Sent as `top_p` only when set; omitted otherwise, so the provider default applies. */
  topP?: number | undefined;
}

interface BuiltProviderRequest {
  init: RequestInit;
  url: string;
}

export type ProviderCallResult =
  | { ok: true; response: ProviderResponse }
  | { ok: false; terminal: TerminalResult };

const TRANSIENT_4XX = new Set([408, 429]);
/** Re-sent under the retry policy; Bedrock's "unable to process your request" arrives as a 503 (CAI-3421). */
const RETRYABLE_STATUSES = new Set([...TRANSIENT_4XX, 500, 502, 503, 504]);

/** Guards against a pathological or self-referential `cause` chain. */
const MAX_CAUSE_DEPTH = 5;

// A rejection may contain throwing getters. Describe it without losing the typed failure.
function readProperty(error: unknown, key: string): string | null {
  try {
    const value = (error as Record<string, unknown>)[key];
    return value == null ? null : rawString(value);
  } catch {
    return null;
  }
}

/** Stringify a non-Error rejection (a bare string, a number) without letting a hostile value throw. */
function safeString(error: unknown): string {
  try {
    return rawString(error);
  } catch {
    return "unreadable value";
  }
}

function describeOneError(error: unknown): string {
  const name = readProperty(error, "name");
  const code = readProperty(error, "code");
  const message = readProperty(error, "message") ?? safeString(error);
  const label = [name ?? "", code == null ? "" : `[${code}]`].filter(Boolean).join(" ");
  return label ? `${label}: ${message}` : message;
}

// Fetch wraps network failures, so retain the cause chain for diagnosis.
function describeError(error: unknown): string {
  const links: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  let depth = 0;
  for (; depth < MAX_CAUSE_DEPTH && current != null && !seen.has(current); depth++) {
    seen.add(current);
    links.push(describeOneError(current));
    try {
      current = (current as { cause?: unknown }).cause;
    } catch {
      break;
    }
  }
  // Say that we truncated rather than silently dropping the root cause. A chain cut at the cap must
  // not read as a chain that ended.
  if (depth === MAX_CAUSE_DEPTH && current != null) links.push("… (cause chain truncated)");
  // `Promise.reject(null)` would otherwise render "request failed: " with a dangling colon.
  return links.length > 0 ? links.join(" <- caused by ") : "unreadable rejection (no message)";
}

// Decoded bytes distinguish empty bodies from short responses. Compressed wire lengths cannot.
function describeResponse(response: Response, raw: string): string {
  const contentLength = response.headers.get("content-length");
  const contentType = response.headers.get("content-type");
  const contentEncoding = response.headers.get("content-encoding");
  return [
    `HTTP ${response.status}`,
    `decodedBytes=${Buffer.byteLength(raw, "utf8")}`,
    contentLength == null ? "" : `content-length=${contentLength} (wire)`,
    contentEncoding == null ? "" : `content-encoding=${contentEncoding} (decoded size will exceed wire)`,
    contentType == null ? "" : `content-type=${contentType}`,
  ].filter(Boolean).join(", ");
}

// Non-transient 4xx means our request was rejected and must remain an un-excludable config failure;
// timeouts, rate limits, and 5xx responses are retryable provider failures.
function classifyHttpFailure(
  status: number,
): "config-error" | "unreachable" {
  if (
    status >= 400 &&
    status < 500 &&
    !TRANSIENT_4XX.has(status)
  ) {
    return "config-error";
  }
  return "unreachable";
}

/** Names the reasoning field the request actually carried, so a 400 points at the right knob. */
function describeReasoningRequest(input: ProviderRequestInput): string {
  if (input.reasoningBudgetTokens !== undefined) {
    return `sent thinking.budget_tokens=${input.reasoningBudgetTokens} (no ${input.reasoningField})`;
  }
  if (input.reasoningEffort === "default") return "sent no reasoning field (reasoning-effort=default)";
  return `requested reasoning-effort=${input.reasoningEffort} via ${input.reasoningField} (effective=${input.route.effectiveEffort})`;
}

export function buildProviderRequest(
  input: ProviderRequestInput,
): BuiltProviderRequest {
  const withholdTools =
    input.tools.length === 0 || (input.finalRound && input.route.withholdFinalRoundTools);
  return {
    url: `${input.baseUrl.replace(/\/$/, "")}/chat/completions`,
    init: {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: input.model,
        messages: input.messages,
        // Dropping BOTH fields together is deliberate: `tool_choice` without `tools` is meaningless, and
        // Meta validates tool names only against the most recent assistant turn, so prior `tool_calls`
        // already answered by `tool` messages stay valid with no `tools` array present.
        ...(withholdTools
          ? {}
          : { tools: input.tools, tool_choice: input.finalRound ? "none" : "auto" }),
        ...(input.temperature === null ? {} : { temperature: input.temperature }),
        ...(input.topP !== undefined ? { top_p: input.topP } : {}),
        max_tokens: input.maxCompletionTokens,
        ...(input.route.includeOpenRouterUsage ? { usage: { include: true } } : {}),
        ...(input.promptCacheKey ? { prompt_cache_key: input.promptCacheKey } : {}),
        ...(input.reasoningBudgetTokens !== undefined
          ? { thinking: { type: "enabled", budget_tokens: input.reasoningBudgetTokens } }
          : input.reasoningEffort === "default"
            ? {}
            : input.reasoningField === "reasoning"
              ? { reasoning: { effort: input.reasoningEffort } }
              : { reasoning_effort: input.reasoningEffort }),
        // Without include_usage a streamed round carries no usage at all, and would record as unpriced.
        ...(input.stream ? { stream: true, stream_options: { include_usage: true } } : {}),
      }),
    },
  };
}

interface SentRequest {
  callRetries: number;
  raw: string;
  response: Response;
}

/** Sends the entire request again only after a retryable response or a transport-confirmed break. */
async function sendWithRetry(
  input: ProviderRequestInput,
  request: BuiltProviderRequest,
  fetchProvider: (url: string, init: RequestInit) => Promise<Response>,
  retry: ProviderRetry | undefined,
): Promise<SentRequest | ProviderCallResult> {
  let callRetries = 0;
  let httpRetries = 0;
  let connectionRetries = 0;
  const wait = async (policy: ProviderRetry, decision: { waitMs: number }) => {
    policy.signal?.throwIfAborted();
    policy.activity?.();
    callRetries += 1;
    policy.ledger.retries += 1;
    policy.ledger.waitedMs += decision.waitMs;
    await policy.sleeper.sleep(decision.waitMs);
  };
  for (;;) {
    retry?.signal?.throwIfAborted();
    let response: Response;
    const sentAtMs = retry?.now();
    try {
      response = await fetchProvider(request.url, request.init);
    } catch (error: unknown) {
      retry?.signal?.throwIfAborted();
      if (error instanceof Error && gatewayConnectionBroke in error && error[gatewayConnectionBroke] === true && retry) {
        const decision = planRetryWait({
          attempt: connectionRetries, connectionBroken: true, body: "", retryAfterHeader: null,
          ledger: retry.ledger, nowMs: retry.now(), sleeper: retry.sleeper, deadlineAt: retry.deadlineAt,
        });
        if (decision !== null) {
          connectionRetries += 1;
          await wait(retry, decision);
          continue;
        }
        return { ok: false, terminal: { channel: "stdout", exitCode: HarnessExit.EndedEarly,
          kind: "unavailable", message: `${gatewayConnectionReason}${callRetries + 1} times` } };
      }
      return {
        ok: false,
        terminal: {
          channel: "stdout",
          exitCode: HarnessExit.EndedEarly,
          kind: "provider-failure",
          message: `[${input.provider}] UNREACHABLE \u2014 request failed: ${describeError(error)}`,
        },
      };
    }
    // Non-transport body read failures remain loud; curl buffers its body before returning a Response.
    const raw = await response.text();
    if (response.ok || retry === undefined || !RETRYABLE_STATUSES.has(response.status)) {
      return { callRetries, raw, response };
    }
    // A slow 5xx already spent too much of the reviewer's budget.
    if (response.status >= 500 && sentAtMs !== undefined && retry.now() - sentAtMs > MAX_RETRIED_5XX_ATTEMPT_MS) {
      return { callRetries, raw, response };
    }
    const decision = planRetryWait({
      attempt: httpRetries,
      body: raw,
      ledger: retry.ledger,
      nowMs: retry.now(),
      deadlineAt: retry.deadlineAt,
      retryAfterHeader: response.headers.get("retry-after"),
      sleeper: retry.sleeper,
    });
    if (decision === null) return { callRetries, raw, response };
    httpRetries += 1;
    await wait(retry, decision);
  }
}

export async function requestProvider(
  input: ProviderRequestInput,
  fetchProvider: (url: string, init: RequestInit) => Promise<Response>,
  retry?: ProviderRetry,
): Promise<ProviderCallResult> {
  const sent = await sendWithRetry(input, buildProviderRequest(input), fetchProvider, retry);
  if ("ok" in sent) return sent;
  const { callRetries, raw, response } = sent;
  if (!response.ok) {
    const classification = classifyHttpFailure(response.status);
    if (classification === "config-error") {
      return {
        ok: false,
        terminal: {
          channel: "stdout",
          exitCode: HarnessExit.ConfigError,
          kind: "config-error",
          message:
            `[${input.provider}] CONFIG ERROR \u2014 HTTP ${response.status} (the request was REJECTED, not unreachable): ${raw.slice(0, 300)}\n` +
            `  ${describeReasoningRequest(input)}, model=${input.model}, base-url=${input.baseUrl}\n` +
            "  Provider reasoning fields DIFFER: a value one provider accepts another 400s on. Fix the launch block; do NOT retry.",
        },
      };
    }
    const retried = callRetries === 0 ? "" : ` (gave up after ${callRetries} retries)`;
    return {
      ok: false,
      terminal: {
        channel: "stdout",
        exitCode: HarnessExit.EndedEarly,
        kind: "provider-failure",
        message: `[${input.provider}] UNREACHABLE \u2014 HTTP ${response.status}: ${raw.slice(0, 300)}${retried}`,
      },
    };
  }

  if (input.stream) {
    const assembled = assembleStreamedResponse(raw);
    if (assembled.ok) return assembled;
    const label = assembled.failure === "api-error"
      ? "API ERROR"
      : assembled.failure === "malformed"
        ? "UNREACHABLE: malformed stream"
        : "UNREACHABLE: stream ended early";
    return {
      ok: false,
      terminal: {
        channel: "stdout",
        exitCode: HarnessExit.EndedEarly,
        kind: assembled.failure === "api-error" ? "api-error" : "provider-failure",
        message: `[${input.provider}] ${label}: ${assembled.detail}; ${describeResponse(response, raw)}`,
      },
    };
  }

  let responseBody: ProviderResponse;
  try {
    responseBody = JSON.parse(raw) as ProviderResponse;
  } catch (error: unknown) {
    return {
      ok: false,
      terminal: {
        channel: "stdout",
        exitCode: HarnessExit.EndedEarly,
        kind: "provider-failure",
        message:
          `[${input.provider}] UNREACHABLE \u2014 unparseable response (${errorMessage(error)}); ` +
          `${describeResponse(response, raw)}; head: ${raw.slice(0, 200)}`,
      },
    };
  }
  if (responseBody.error) {
    return {
      ok: false,
      terminal: {
        channel: "stdout",
        exitCode: HarnessExit.EndedEarly,
        kind: "api-error",
        message: `[${input.provider}] API ERROR: ${JSON.stringify(responseBody.error).slice(0, 300)}`,
      },
    };
  }
  return { ok: true, response: responseBody };
}
