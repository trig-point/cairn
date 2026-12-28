/** How an agent's newest turn ended, read from the records the live permission mode pass already parses. */
import type { RawAgentSnapshot } from "@cairn/contract/fleet";
import type { OpenMask } from "./transcript/mask.ts";

export type LastTurn = NonNullable<RawAgentSnapshot["last_turn"]>;

// A retry can cure only these; every list of the vendors' codes is here.
const CLAUDE_CURABLE: ReadonlySet<string> = new Set(["server_error"]);
const CLAUDE_FINAL: ReadonlySet<string> = new Set([
  "authentication_failed", "oauth_org_not_allowed", "billing_error", "rate_limit", "invalid_request",
  "model_not_found", "max_output_tokens", "unknown",
]);
const CODEX_CURABLE: ReadonlySet<string> = new Set(["response_stream_disconnected"]);
const CODEX_FINAL: ReadonlySet<string> = new Set([
  "context_window_exceeded", "usage_limit_exceeded", "server_overloaded", "http_connection_failed",
  "response_stream_connection_failed", "response_too_many_failed_attempts", "internal_server_error",
  "unauthorized", "bad_request", "sandbox_error", "thread_rollback_failed", "cyber_policy", "other",
]);

export function isKnownErrorCode(code: string): boolean {
  return [CLAUDE_CURABLE, CLAUDE_FINAL, CODEX_CURABLE, CODEX_FINAL].some((codes) => codes.has(code));
}

const MAX_CODE_CHARACTERS = 80;
const MAX_MESSAGE_CHARACTERS = 200;
const CLAUDE_ENDINGS: ReadonlySet<unknown> = new Set(["end_turn", "stop_sequence", "max_tokens", "refusal"]);

// Claude Code's records of a local command or shell line; any other message starts a turn.
const CLAUDE_LOCAL_WRAPPERS = /^<(?:command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|bash-input|bash-stdout|bash-stderr)>/u;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function ended(id: unknown, at: unknown, error?: LastTurn["error"]): LastTurn | undefined {
  if (typeof id !== "string" || id === "" || typeof at !== "string" || Number.isNaN(Date.parse(at))) return undefined;
  return { id, at, ...(error === undefined ? {} : { error }) };
}

// Masked before the cut, which could otherwise leave half a key.
function turnError(code: string, curable: boolean, message: string, openMask: OpenMask): NonNullable<LastTurn["error"]> {
  return { curable, code: code.slice(0, MAX_CODE_CHARACTERS), message: openMask()(message).slice(0, MAX_MESSAGE_CHARACTERS) };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => object(block)?.text).filter((text) => typeof text === "string").join("\n");
}

function claudeAssistant(record: Record<string, unknown>, openMask: OpenMask): LastTurn | null | undefined {
  const message = object(record.message);
  if (record.isApiErrorMessage === true) {
    const code = typeof record.error === "string" && record.error !== "" ? record.error : "unknown";
    return ended(record.uuid, record.timestamp, turnError(code, CLAUDE_CURABLE.has(code), textOf(message?.content), openMask));
  }
  if (message?.model === "<synthetic>") return undefined;
  return CLAUDE_ENDINGS.has(message?.stop_reason) ? ended(message?.id, record.timestamp) : null;
}

function claudeUser(record: Record<string, unknown>): LastTurn | null | undefined {
  if (record.isMeta === true || record.isCompactSummary === true) return undefined;
  const content = object(record.message)?.content;
  if (Array.isArray(content) && content.some((block) => object(block)?.type === "tool_result")) return undefined;
  const text = textOf(content);
  if (text.startsWith("[Request interrupted by user")) return ended(record.uuid, record.timestamp);
  return CLAUDE_LOCAL_WRAPPERS.test(text) ? undefined : null;
}

/** `null`: a turn has begun since the last end. `undefined`: the record says nothing about turns. */
export function turnFromClaudeRecord(value: unknown, openMask: OpenMask): LastTurn | null | undefined {
  const record = object(value);
  if (record === undefined || record.isSidechain === true) return undefined;
  if (record.type === "assistant") return claudeAssistant(record, openMask);
  return record.type === "user" ? claudeUser(record) : undefined;
}

// Codex writes a plain code, or one key that holds the code's details.
function codexErrorOf(error: Record<string, unknown>, openMask: OpenMask): NonNullable<LastTurn["error"]> {
  const info = error.codex_error_info;
  const code = typeof info === "string" ? info : Object.keys(object(info) ?? {})[0] ?? "other";
  const status = object(object(info)?.[code])?.http_status_code;
  const message = typeof error.message === "string" ? error.message : "";
  const curable = CODEX_CURABLE.has(code)
    || (code === "http_connection_failed" && (typeof status !== "number" || status >= 500))
    // Codex 0.179.0 records a dropped stream as "other", so only its text names it.
    || (code === "other" && message.startsWith("stream disconnected"));
  return turnError(code, curable, message, openMask);
}

export function turnFromCodexRecord(value: unknown, openMask: OpenMask): LastTurn | null | undefined {
  const record = object(value);
  const payload = object(record?.payload);
  if (record?.type !== "event_msg") return undefined;
  if (payload?.type === "task_started") return null;
  if (payload?.type === "turn_aborted") return ended(payload.turn_id, record.timestamp);
  if (payload?.type !== "task_complete") return undefined;
  const error = object(payload.error);
  return ended(payload.turn_id, record.timestamp, error === undefined ? undefined : codexErrorOf(error, openMask));
}
