import { gatewayAnswerTokenLimit, glmReviewModelId } from "@cairn/contract/review-panel";

export const REVIEW_MODEL_IDS = ["ember-1", "qwen3.8-2.4t-a95b"] as const;

const JUDGE_MODEL_ID = "deepseek-v4.1-flash-1017";
/** Served when the upstream catalog lists them; readiness never waits on one. */
const OPTIONAL_MODEL_IDS = [glmReviewModelId, "glm-5.3", "ergo-1.0", "deepseek-v4.1-flash-1214", "kimi-k3.1-pro", "minimax-m3.1-flash"] as const;
export const ALLOWED_MODEL_IDS: readonly string[] = [...REVIEW_MODEL_IDS, JUDGE_MODEL_ID, ...OPTIONAL_MODEL_IDS];

export const MAX_TEXT_LENGTH = 1_048_576;

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The object, or undefined when it is not one or carries a key outside `allowed`. */
function onlyKeys(value: unknown, allowed: readonly string[]): Fields | undefined {
  return isFields(value) && Object.keys(value).every((key) => allowed.includes(key)) ? value : undefined;
}

function isBoundedNumber(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

function isTokenCount(value: unknown): boolean {
  return Number.isInteger(value) && isBoundedNumber(value, 1, gatewayAnswerTokenLimit);
}

function isText(value: unknown): boolean {
  return typeof value === "string" && value.length <= MAX_TEXT_LENGTH;
}

function isIdentifier(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

function isToolCall(value: unknown): boolean {
  const call = onlyKeys(value, ["id", "type", "function"]);
  const target = onlyKeys(call?.["function"], ["name", "arguments"]);
  return call !== undefined && isIdentifier(call["id"])
    && (call["type"] === undefined || call["type"] === "function")
    && typeof target?.["name"] === "string"
    && isText(target["arguments"]);
}

/** An assistant turn carries the reasoning fields the PR client replays on the next round; no other role may. */
export function isMessage(value: unknown): boolean {
  const message = onlyKeys(value, ["role", "content", "tool_calls", "tool_call_id", "name", "reasoning", "reasoning_content"]);
  const { content, tool_calls: calls } = message ?? {};
  return typeof message?.["role"] === "string"
    && (content === undefined || content === null || isText(content))
    && (calls === undefined || (Array.isArray(calls) && calls.every(isToolCall)))
    && (message["tool_call_id"] === undefined || isIdentifier(message["tool_call_id"]))
    && (message["name"] === undefined || typeof message["name"] === "string")
    && ["reasoning", "reasoning_content"].every((key) => message[key] === undefined || (message["role"] === "assistant" && isText(message[key])));
}

/** `parameters` is an opaque JSON schema: any property name is legal, and the HTTP front caps the whole body (CAI-3083). */
function isTool(value: unknown): boolean {
  const tool = onlyKeys(value, ["type", "function"]);
  const target = onlyKeys(tool?.["function"], ["name", "description", "parameters"]);
  return tool?.["type"] === "function"
    && typeof target?.["name"] === "string"
    && (target["description"] === undefined || isText(target["description"]))
    && isFields(target["parameters"]);
}

/** One check per optional top-level field; a field missing from the request passes. */
const FIELD_CHECKS: Record<string, (value: unknown) => boolean> = {
  response_format: (value) => onlyKeys(value, ["type"])?.["type"] === "json_object",
  tools: (value) => Array.isArray(value) && value.every(isTool),
  tool_choice: (value) => value === "auto" || value === "none" || value === "required",
  temperature: (value) => isBoundedNumber(value, 0, 2),
  top_p: (value) => isBoundedNumber(value, 0, 1),
  max_tokens: isTokenCount,
  max_completion_tokens: isTokenCount,
  usage: (value) => typeof onlyKeys(value, ["include"])?.["include"] === "boolean",
  prompt_cache_key: (value) => typeof value === "string" && value.length > 0 && value.length <= 256,
  thinking: (value) => {
    const thinking = onlyKeys(value, ["type", "budget_tokens"]);
    return typeof thinking?.["type"] === "string" && isTokenCount(thinking["budget_tokens"]);
  },
  reasoning: (value) => typeof onlyKeys(value, ["effort"])?.["effort"] === "string",
  reasoning_effort: (value) => typeof value === "string",
  stream: (value) => typeof value === "boolean",
  stream_options: (value) => typeof onlyKeys(value, ["include_usage"])?.["include_usage"] === "boolean",
};

export interface ValidatedCompletion {
  readonly model: string;
  readonly stream: boolean;
  /** Re-serialized from the validated fields, never the caller's bytes. */
  readonly payload: string;
}

/** The completion request when every field is allowed and well typed, otherwise undefined. */
export function validateCompletionBody(parsed: unknown): ValidatedCompletion | undefined {
  const body = onlyKeys(parsed, ["model", "messages", ...Object.keys(FIELD_CHECKS)]);
  const { model, messages } = body ?? {};
  if (body === undefined || typeof model !== "string" || !ALLOWED_MODEL_IDS.includes(model)) {
    return undefined;
  }
  if (!Array.isArray(messages) || messages.length === 0 || !messages.every(isMessage)) {
    return undefined;
  }
  if (body["max_tokens"] !== undefined && body["max_completion_tokens"] !== undefined) {
    return undefined;
  }
  const fieldsAreValid = Object.entries(FIELD_CHECKS).every(([key, check]) => body[key] === undefined || check(body[key]));
  return fieldsAreValid ? { model, stream: body["stream"] === true, payload: JSON.stringify(body) } : undefined;
}

/** Readiness requires every review model exactly once in a well-formed listing. */
export function normalizeModelListing(listing: unknown): { object: "list"; data: { id: string; object: "model" }[] } | undefined {
  if (isFields(listing) && Object.hasOwn(listing, "error")) return undefined;
  const entries = isFields(listing) ? listing["data"] : undefined;
  if (!Array.isArray(entries) || !entries.every((entry) => isFields(entry) && typeof entry["id"] === "string" && entry["id"].trim() !== "")) {
    return undefined;
  }
  const ids = entries.map((entry) => (entry as { id: string }).id);
  const hasRepeat = new Set(ids).size !== ids.length;
  if (hasRepeat || !REVIEW_MODEL_IDS.every((id) => ids.includes(id))) {
    return undefined;
  }
  return { object: "list", data: ALLOWED_MODEL_IDS.filter((id) => ids.includes(id)).map((id) => ({ id, object: "model" })) };
}
