/** How an agent's newest turn ended, read from the records the live permission mode pass already parses. */
import type { RawAgentSnapshot } from "@cairn/contract/fleet";
import type { OpenMask } from "./transcript/mask.ts";

export type LastTurn = NonNullable<RawAgentSnapshot["last_turn"]>;

/** What one pass over a conversation file says about its agent now. */
export type LiveReading = Readonly<{ permissionMode?: RawAgentSnapshot["live_permission_mode"]; permissionModeAtMs?: number | undefined; permissionModeState?: Readonly<{ kind: "complete" } | { kind: "unread" } | { kind: "unfinished" }> | undefined; lastTurn?: LastTurn | undefined }>;

// A retry can cure only these; every list of the vendors' codes is here.
const CLAUDE_CURABLE: ReadonlySet<string> = new Set(["server_error"]);
export const CLAUDE_FINAL: ReadonlySet<string> = new Set([
  "authentication_failed", "oauth_org_not_allowed", "billing_error", "rate_limit", "invalid_request",
  "model_not_found", "max_output_tokens", "unknown",
]);
const CODEX_CURABLE: ReadonlySet<string> = new Set(["response_stream_disconnected"]);
export const CODEX_FINAL: ReadonlySet<string> = new Set([
  "context_window_exceeded", "usage_limit_exceeded", "server_overloaded", "http_connection_failed",
  "response_stream_connection_failed", "response_too_many_failed_attempts", "internal_server_error",
  "unauthorized", "bad_request", "sandbox_error", "thread_rollback_failed", "cyber_policy", "other",
  "session_budget_exceeded", "api_key_spend_limit_exceeded", "project_spend_limit_exceeded", "organization_spend_limit_exceeded",
  "gateway_spend_limit_exceeded", "rate_limit_exceeded", "flex_unavailable", "model_not_found", "policy_capacity_unavailable",
  "inference_hook_denied", "bio_policy", "misalignment_policy_violation", "too_many_denials", "invalid_prompt",
  "active_turn_not_steerable",
]);

export function isKnownErrorCode(code: string): boolean {
  return [CLAUDE_CURABLE, CLAUDE_FINAL, CODEX_CURABLE, CODEX_FINAL].some((codes) => codes.has(code));
}

// Codex 0.179.0 records a cut, closed or timed-out stream as "other", with a rate limit under the same prefix, so only
// these transport texts after it count (codex-rs: codex-api/src/sse/responses.rs, endpoint/responses_websocket.rs).
const CODEX_STREAM_PREFIX = "stream disconnected before completion: ";
const CODEX_TRANSPORT_TEXTS = [
  "error sending request", "stream closed before response.completed", "idle timeout waiting for SSE",
  "idle timeout waiting for websocket", "idle timeout sending websocket request", "websocket closed", "websocket connection is closed",
  "Transport error: ", "IO error: ", "WebSocket protocol error: Connection reset without closing handshake",
];

const MAX_CODE_CHARACTERS = 80;
const MAX_MESSAGE_CHARACTERS = 200;
const CLAUDE_INTERRUPT = /^\[Request interrupted by user( for tool use)?\]$/u;
const CLAUDE_ENDINGS: ReadonlySet<unknown> = new Set(["end_turn", "stop_sequence", "max_tokens", "refusal"]);

// Claude Code's records of a local command or shell line; any other message starts a turn.
const CLAUDE_LOCAL_WRAPPERS = /^<(?:command-name|command-args|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr)>/u;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const CODEX_WORK_ITEMS: ReadonlySet<string> = new Set([
  "reasoning", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output", "local_shell_call", "web_search_call",
]);

function timeOf(value: unknown): string | undefined {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

function ended(id: unknown, at: unknown, error?: LastTurn["error"]): LastTurn | undefined {
  if (typeof id !== "string" || id === "" || typeof at !== "string" || Number.isNaN(Date.parse(at))) return undefined;
  return { id, at, ...(error === undefined ? {} : { error }) };
}

function turnError(code: string, curable: boolean, message: string): NonNullable<LastTurn["error"]> {
  return { curable, code: code.slice(0, MAX_CODE_CHARACTERS), message };
}

/** When a record shows the model or its tools at work: the time, else undefined. */
export function workFromClaudeRecord(value: unknown): string | undefined {
  const record = object(value);
  if (record === undefined || record.isSidechain === true || record.isApiErrorMessage === true) return undefined;
  const message = object(record.message);
  const worked = record.type === "assistant" ? message?.model !== "<synthetic>"
    : record.type === "user" && Array.isArray(message?.content) && message.content.some((block) => object(block)?.type === "tool_result");
  return worked ? timeOf(record.timestamp) : undefined;
}

export function workFromCodexRecord(value: unknown): string | undefined {
  const record = object(value);
  const payload = object(record?.payload);
  if (record?.type !== "response_item" || payload === undefined) return undefined;
  const worked = payload.type === "message" ? payload.role === "assistant" : CODEX_WORK_ITEMS.has(String(payload.type));
  return worked ? timeOf(record.timestamp) : undefined;
}

export function withWork(turn: LastTurn, workedAt: string | undefined): LastTurn {
  return turn.error === undefined || workedAt === undefined ? turn : { ...turn, workedAt };
}

/** The turn as it leaves this reader: its error's text masked before the cut, which could otherwise leave half a key. */
export function maskedTurn(turn: LastTurn | undefined, openMask: OpenMask): LastTurn | undefined {
  if (turn?.error === undefined) return turn;
  return { ...turn, error: { ...turn.error, message: openMask()(turn.error.message).slice(0, MAX_MESSAGE_CHARACTERS) } };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => object(block)?.text).filter((text) => typeof text === "string").join("\n");
}

function claudeAssistant(record: Record<string, unknown>): LastTurn | null | undefined {
  const message = object(record.message);
  if (record.isApiErrorMessage === true) {
    const code = typeof record.error === "string" && record.error !== "" ? record.error : "unknown";
    return ended(record.uuid, record.timestamp, turnError(code, CLAUDE_CURABLE.has(code), textOf(message?.content)));
  }
  if (message?.model === "<synthetic>") return undefined;
  return CLAUDE_ENDINGS.has(message?.stop_reason) ? ended(message?.id, record.timestamp) : null;
}

function claudeUser(record: Record<string, unknown>): LastTurn | null | undefined {
  if (record.isMeta === true || record.isCompactSummary === true) return undefined;
  const content = object(record.message)?.content;
  if (Array.isArray(content) && content.some((block) => object(block)?.type === "tool_result")) return undefined;
  const text = textOf(content);
  // A prompt can quote the marker. Claude Code's own record names the message it cut, or after a refused tool its source.
  const marker = CLAUDE_INTERRUPT.exec(text);
  if (marker !== null && (record.interruptedMessageId !== undefined || (marker[1] !== undefined && record.rowSource === "harness"))) {
    return ended(record.uuid, record.timestamp);
  }
  return CLAUDE_LOCAL_WRAPPERS.test(text) ? undefined : null;
}

/** `null`: a turn has begun since the last end. `undefined`: the record says nothing about turns. */
export function turnFromClaudeRecord(value: unknown): LastTurn | null | undefined {
  const record = object(value);
  if (record === undefined || record.isSidechain === true) return undefined;
  if (record.type === "assistant") return claudeAssistant(record);
  // A prompt queued while the agent worked is recorded only as this attachment.
  if (record.type === "attachment") return object(record.attachment)?.type === "queued_command" ? null : undefined;
  return record.type === "user" ? claudeUser(record) : undefined;
}

// Codex writes a plain code, or one key that holds the code's details.
function codexErrorOf(error: Record<string, unknown>): NonNullable<LastTurn["error"]> {
  const info = error.codex_error_info;
  const code = typeof info === "string" ? info : Object.keys(object(info) ?? {})[0] ?? "other";
  const status = object(object(info)?.[code])?.http_status_code;
  const message = typeof error.message === "string" ? error.message : "";
  const curable = CODEX_CURABLE.has(code)
    || (code === "http_connection_failed" && (typeof status !== "number" || status >= 500))
    || (code === "other" && CODEX_TRANSPORT_TEXTS.some((text) => message.startsWith(CODEX_STREAM_PREFIX + text)));
  return turnError(code, curable, message);
}

export function turnFromCodexRecord(value: unknown): LastTurn | null | undefined {
  const record = object(value);
  const payload = object(record?.payload);
  if (record?.type !== "event_msg") return undefined;
  if (payload?.type === "task_started") return null;
  if (payload?.type === "turn_aborted") return ended(payload.turn_id, record.timestamp);
  if (payload?.type !== "task_complete") return undefined;
  const error = object(payload.error);
  return ended(payload.turn_id, record.timestamp, error === undefined ? undefined : codexErrorOf(error));
}
