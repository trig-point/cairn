import type { ChatMessage, ProviderResponse } from "./provider-types.ts";
import type { ProviderUsage } from "./usage.ts";

interface ToolCallFragment {
  extra_content?: unknown;
  function?: { arguments?: string | null; name?: string | null } | null;
  id?: string | null;
  index?: number | null;
  type?: string | null;
}

interface StreamDelta {
  content?: string | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
  tool_calls?: ToolCallFragment[] | null;
}

interface StreamChunk {
  choices?: { delta?: StreamDelta | null; finish_reason?: string | null; index?: number }[] | null;
  error?: unknown;
  model?: string | null;
  provider?: string | null;
  usage?: ProviderUsage | null;
}

type AssembledToolCall = NonNullable<ChatMessage["tool_calls"]>[number];

export type StreamAssembly =
  | { ok: true; response: ProviderResponse }
  | { ok: false; failure: "api-error" | "ended-early" | "malformed"; detail: string };

type StreamFailure = Extract<StreamAssembly, { ok: false }>;

interface StreamState {
  chunkCount: number;
  content: string | null;
  contentBytes: number;
  finishReason?: string;
  model?: string;
  provider?: string;
  reasoning?: string;
  reasoningContent?: string;
  sawDone: boolean;
  toolCalls: Map<number, AssembledToolCall>;
  usage?: ProviderUsage;
}

const DATA_PREFIX = "data:";
const DONE_SENTINEL = "[DONE]";

/**
 * Assemble an OpenAI-compatible chat-completions SSE body into the non-streamed response shape, so the
 * review loop, finish-reason and usage code read a streamed round exactly as they read a buffered one.
 *
 * A body that never states a finish_reason is `ended-early`, never a success: the loop treats an
 * unverified origin's missing finish_reason as clean, so a cut stream would otherwise score its partial
 * text as a finished review. Usage is left absent when no usage chunk arrived, which is exactly what
 * the buffered path does with a response that omits `usage`.
 */
export function assembleStreamedResponse(raw: string, strict?: { model: string; answerLimit: number }): StreamAssembly {
  const state: StreamState = { chunkCount: 0, content: null, contentBytes: 0, sawDone: false, toolCalls: new Map() };
  for (const line of raw.split(/\r?\n/)) {
    // Blank lines end an SSE event; `:` lines are comments/keepalives; `event:`/`id:`/`retry:` carry no payload.
    if (!line.startsWith(DATA_PREFIX)) continue;
    const payload = line.slice(DATA_PREFIX.length).trim();
    if (payload === DONE_SENTINEL) {
      state.sawDone = true;
      break;
    }
    const failure = applyDataLine(state, line, payload, strict);
    if (failure) return failure;
  }
  if (strict && !state.sawDone) return { ok: false, failure: "ended-early", detail: "No [DONE] received" };
  return toResponse(state);
}

function applyDataLine(state: StreamState, line: string, payload: string,
  strict?: { model: string; answerLimit: number }): StreamFailure | null {
  let chunk: StreamChunk;
  try {
    chunk = JSON.parse(payload) as StreamChunk;
  } catch {
    return { ok: false, failure: "malformed", detail: `a data line is not JSON after ${state.chunkCount} chunks; head: ${line.slice(0, 200)}` };
  }
  if (chunk === null || typeof chunk !== "object") {
    return { ok: false, failure: "malformed", detail: `a data line is not a JSON object after ${state.chunkCount} chunks; head: ${line.slice(0, 200)}` };
  }
  state.chunkCount += 1;
  if (chunk.error) return { ok: false, failure: "api-error", detail: JSON.stringify(chunk.error).slice(0, 300) };
  if (strict && chunk.model && chunk.model !== strict.model) return malformedChunk(state, "Seat model changed");
  if (chunk.model) state.model ??= chunk.model;
  if (chunk.provider) state.provider ??= chunk.provider;
  if (chunk.usage != null) {
    const usageProblem = usageShapeProblem(chunk.usage);
    if (usageProblem) return malformedChunk(state, usageProblem);
    state.usage = chunk.usage;
  }
  if (chunk.choices != null && !Array.isArray(chunk.choices)) {
    return malformedChunk(state, `choices is ${kindOf(chunk.choices)}, not an array`);
  }
  const choice = chunk.choices?.find((candidate) => (candidate?.index ?? 0) === 0);
  if (strict && typeof choice?.delta?.content === "string") {
    state.contentBytes += Buffer.byteLength(choice.delta.content);
    if (state.contentBytes > strict.answerLimit) return malformedChunk(state, "Seat answer exceeded its limit");
  }
  const finishProblem = notOptionalString(choice?.finish_reason, "finish_reason");
  if (finishProblem) return malformedChunk(state, finishProblem);
  if (choice?.finish_reason) state.finishReason = choice.finish_reason;
  const problem = choice?.delta == null ? null : applyDelta(state, choice.delta);
  return problem === null ? null : malformedChunk(state, problem);
}

function malformedChunk(state: StreamState, problem: string): StreamFailure {
  return { ok: false, failure: "malformed", detail: `${problem} in chunk ${state.chunkCount}` };
}

function kindOf(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

function notOptionalNumber(value: unknown, field: string): string | null {
  return value == null || Number.isFinite(value) ? null : `${field} is ${kindOf(value)}, not a number`;
}

// Token counts feed UsageRecorder's sums, where a string would concatenate instead of add.
function usageShapeProblem(usage: unknown): string | null {
  if (typeof usage !== "object" || Array.isArray(usage)) return `usage is ${kindOf(usage)}, not an object`;
  const fields = usage as Record<string, unknown>;
  const topLevel = ["prompt_tokens", "completion_tokens", "total_tokens", "prompt_cache_hit_tokens", "cost"]
    .map((field) => notOptionalNumber(fields[field], `usage.${field}`));
  const promptDetails = fields.prompt_tokens_details as Record<string, unknown> | null | undefined;
  const completionDetails = fields.completion_tokens_details as Record<string, unknown> | null | undefined;
  return topLevel.find((problem) => problem !== null) ??
    notOptionalNumber(promptDetails?.cached_tokens, "usage.prompt_tokens_details.cached_tokens") ??
    notOptionalNumber(completionDetails?.reasoning_tokens, "usage.completion_tokens_details.reasoning_tokens");
}

function notOptionalString(value: unknown, field: string): string | null {
  return value == null || typeof value === "string" ? null : `${field} is ${kindOf(value)}, not a string`;
}

// A present field of the wrong type fails the round: skipping it would score the remaining text as the review.
function deltaShapeProblem(delta: StreamDelta): string | null {
  if (typeof delta !== "object") return `delta is ${kindOf(delta)}, not an object`;
  if (delta.tool_calls != null && !Array.isArray(delta.tool_calls)) {
    return `delta.tool_calls is ${kindOf(delta.tool_calls)}, not an array`;
  }
  return notOptionalString(delta.content, "delta.content") ??
    notOptionalString(delta.reasoning, "delta.reasoning") ??
    notOptionalString(delta.reasoning_content, "delta.reasoning_content");
}

function applyDelta(state: StreamState, delta: StreamDelta): string | null {
  const problem = deltaShapeProblem(delta);
  if (problem) return problem;
  if (typeof delta.content === "string") state.content = (state.content ?? "") + delta.content;
  if (typeof delta.reasoning === "string") state.reasoning = (state.reasoning ?? "") + delta.reasoning;
  if (typeof delta.reasoning_content === "string") {
    state.reasoningContent = (state.reasoningContent ?? "") + delta.reasoning_content;
  }
  for (const fragment of delta.tool_calls ?? []) {
    const fragmentProblem = mergeToolCallFragment(state, fragment);
    if (fragmentProblem) return fragmentProblem;
  }
  return null;
}

function toResponse(state: StreamState): StreamAssembly {
  const { finishReason } = state;
  if (!finishReason) {
    return {
      ok: false,
      failure: "ended-early",
      detail:
        `the stream ended with no finish_reason after ${state.chunkCount} chunks (${state.sawDone ? "[DONE] received" : "no [DONE]"}); ` +
        "the connection was cut or the provider stopped early, so the partial turn is discarded",
    };
  }
  const assembledCalls = [...state.toolCalls.entries()].sort(([left], [right]) => left - right);
  const incomplete = assembledCalls.find(([, call]) => !call.id || !call.function.name);
  if (incomplete) {
    return {
      ok: false,
      failure: "malformed",
      detail: `streamed tool call at index ${incomplete[0]} never received its ${incomplete[1].id ? "function name" : "id"}`,
    };
  }
  const message: ChatMessage & { reasoning?: string; reasoning_content?: string } = {
    role: "assistant",
    content: state.content,
    ...(assembledCalls.length ? { tool_calls: assembledCalls.map(([, call]) => call) } : {}),
    ...(state.reasoning === undefined ? {} : { reasoning: state.reasoning }),
    ...(state.reasoningContent === undefined ? {} : { reasoning_content: state.reasoningContent }),
  };
  return {
    ok: true,
    response: {
      choices: [{ finish_reason: finishReason, message }],
      ...(state.model === undefined ? {} : { model: state.model }),
      ...(state.provider === undefined ? {} : { provider: state.provider }),
      ...(state.usage === undefined ? {} : { usage: state.usage }),
    },
  };
}

// Google omits indices on parallel calls, so IDs keep their arguments separate.
function resolveToolCallIndex(toolCalls: StreamState["toolCalls"], fragment: ToolCallFragment): number | string {
  if (fragment.index != null) return fragment.index;
  if (!fragment.id && toolCalls.size > 1) return "tool call fragment has no id or index with multiple calls in progress";
  const existing = fragment.id
    ? [...toolCalls].find(([, call]) => call.id === fragment.id)
    : toolCalls.entries().next().value;
  if (existing) return existing[0];
  let index = toolCalls.size;
  while (toolCalls.has(index)) index += 1;
  return index;
}

// The first fragment for an index carries id, type and name; later ones only append argument text.
function mergeToolCallFragment(state: StreamState, fragment: ToolCallFragment): string | null {
  const problem = fragmentShapeProblem(fragment);
  if (problem) return problem;
  const toolCalls = state.toolCalls;
  const index = resolveToolCallIndex(toolCalls, fragment);
  if (typeof index === "string") return index;
  let call = toolCalls.get(index);
  if (call?.id && fragment.id && call.id !== fragment.id) return `tool call index ${index} has conflicting ids`;
  if (!call) {
    call = { id: "", type: "function", function: { name: "", arguments: "" } };
    toolCalls.set(index, call);
  }
  if (fragment.id && !call.id) call.id = fragment.id;
  if (fragment.type) call.type = fragment.type;
  if (fragment.function?.name && !call.function.name) call.function.name = fragment.function.name;
  if (typeof fragment.function?.arguments === "string") call.function.arguments += fragment.function.arguments;
  if (fragment.extra_content !== undefined) call.extra_content = fragment.extra_content;
  return null;
}

function fragmentShapeProblem(fragment: ToolCallFragment): string | null {
  if (fragment === null || typeof fragment !== "object") return `tool call fragment is ${kindOf(fragment)}, not an object`;
  if (fragment.index != null && !Number.isSafeInteger(fragment.index)) return `tool call index is ${kindOf(fragment.index)}, not a safe integer`;
  return notOptionalString(fragment.id, "tool call id") ??
    notOptionalString(fragment.function?.name, "tool call name") ??
    notOptionalString(fragment.function?.arguments, "tool call arguments");
}
