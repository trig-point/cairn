// Pure decisions on what the review adapter may send back to the review client. The client
// prints malformed data and upstream error text, so this module forwards only what it rebuilds.
import { yoRefusalReason } from "@cairn/contract/review-panel";
import { isMessage, MAX_TEXT_LENGTH } from "./request-body-policy.ts";

export type ResponseLimits = Readonly<{ headerBytes: number; headerFields: number; totalBytes: number; eventBytes: number }>;
export const RESPONSE_LIMITS: ResponseLimits = { headerBytes: 16 * 1024, headerFields: 128, totalBytes: 16 * 1024 * 1024, eventBytes: 1024 * 1024 };

export type FailureCode = "yo-refused" | "yo-timeout" | "yo-response-invalid";
const FAILURE_STATUS: Readonly<Record<FailureCode, number>> = { "yo-refused": 502, "yo-timeout": 504, "yo-response-invalid": 502 };

/** Before any downstream header: a fixed non-2xx answer. The caller holds its 200 head until the first frame, so a stream of only comments is still before the header. */
export type Failure = Readonly<{ kind: "fail"; code: FailureCode; status: number; headers: Readonly<Record<string, string>>; body: string }>;
/** After streamed headers: one fixed error event, then the response must be destroyed with no clean end. */
export type Abort = Readonly<{ kind: "abort"; code: FailureCode; event: string }>;
export type Pass = Readonly<{ kind: "pass"; status: 200; headers: Readonly<Record<string, string>>; body: string }>;

export const SSE_HEADERS: Readonly<Record<string, string>> = { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" };

const JSON_TYPE = "application/json; charset=utf-8";
export const responseFailure = (code: FailureCode, reason?: string): Failure => {
  const body = JSON.stringify({ error: { code, reason } });
  return { kind: "fail", code, status: FAILURE_STATUS[code], headers: { "content-type": JSON_TYPE, "content-length": String(Buffer.byteLength(body)) }, body };
};
export const responseAbort = (code: FailureCode): Abort => ({ kind: "abort", code, event: `data: ${JSON.stringify({ error: { code } })}\n\n` });

/** Yo's status with the first of its code and type that is a plain word; its message never passes. */
export function refusalReason(status: number, body: unknown): string {
  const error = (body as { error?: { code?: unknown; type?: unknown } | null } | null | undefined)?.error;
  const named = [error?.code, error?.type].filter((word) => typeof word === "string" && !/^(?:none|null|\d+)$/iu.test(word))
    .map((word) => `${status}/${word as string}`).find((reason) => yoRefusalReason.test(reason));
  return named ?? String(status);
}

const INVALID = new Error("invalid upstream response");
const reject = (): never => { throw INVALID; };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const object = (value: unknown): Record<string, unknown> => isObject(value) ? value : reject();
const optional = <T,>(value: unknown, check: (candidate: unknown) => T): T | undefined => value === undefined || value === null ? undefined : check(value);
const string = (value: unknown): string => typeof value === "string" ? value : reject();
const number = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? value : reject();
const integer = (value: unknown): number => Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : reject();
const array = (value: unknown): unknown[] => Array.isArray(value) && value.length <= 64 ? value : reject();
// "error" and any unlisted reason fail the review closed, even when upstream signals a normal end.
const FINISH_REASONS: ReadonlySet<string> = new Set(["stop", "length", "tool_calls", "content_filter", "function_call"]);
const finishReason = (value: unknown): string => FINISH_REASONS.has(string(value)) ? (value as string) : reject();
const assistantRole = (value: unknown): string => value === "assistant" ? value : reject();
const pick = (source: Record<string, unknown>, fields: Readonly<Record<string, (value: unknown) => unknown>>): Record<string, unknown> => {
  return Object.fromEntries(Object.entries(fields).flatMap(([name, check]) => {
    const value = optional(source[name], check);
    return value === undefined ? [] : [[name, value]];
  }));
};
// An error member with a value marks an upstream failure even when the status indicates success.
const noError = (source: Record<string, unknown>): void => { if (source.error !== undefined && source.error !== null) reject(); };
// Every object rebuilt from a field list is checked first; pick drops an error member silently.
const record = (value: unknown): Record<string, unknown> => { const source = object(value); noError(source); return source; };

const usage = (value: unknown): unknown => {
  const source = record(value);
  const nested = (name: string, field: string) => optional(source[name], (details) => pick(record(details), { [field]: number }));
  return {
    ...pick(source, { prompt_tokens: number, completion_tokens: number, total_tokens: number, prompt_cache_hit_tokens: number, cost: number }),
    ...optional(nested("prompt_tokens_details", "cached_tokens"), (details) => ({ prompt_tokens_details: details })),
    ...optional(nested("completion_tokens_details", "reasoning_tokens"), (details) => ({ completion_tokens_details: details })),
  };
};
// Listed members are copied as they are, null included; the request validator judges the result.
const copy = (source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> => Object.fromEntries(keys.filter((key) => key in source).map((key) => [key, source[key]]));
const toolCall = (value: unknown): unknown => {
  const source = record(value);
  const named = record(source.function ?? reject());
  return { ...copy(source, ["id", "type"]), function: copy(named, ["name", "arguments"]) };
};
// The role must be assistant, which the validator does not check; all other message rules come from the validator.
const assistantMessage = (message: Record<string, unknown>): Record<string, unknown> => {
  noError(message);
  assistantRole(message.role);
  const kept = copy(message, ["role", "content", "reasoning", "reasoning_content", "tool_calls"]);
  if (kept.content === null) delete kept.content;
  if (Array.isArray(kept.tool_calls)) kept.tool_calls = kept.tool_calls.map(toolCall);
  return isMessage(kept) ? kept : reject();
};
const envelope = (source: Record<string, unknown>): Record<string, unknown> => {
  noError(source);
  return pick(source, { model: string, provider: string, usage });
};

function normalizeCompletion(value: unknown): Record<string, unknown> {
  const source = object(value);
  const choices = array(source.choices);
  if (choices.length === 0) reject();
  return {
    object: "chat.completion",
    choices: choices.map((entry, position) => {
      const choice = object(entry);
      noError(choice);
      return { index: optional(choice.index, integer) ?? position, message: assistantMessage(object(choice.message)), finish_reason: finishReason(choice.finish_reason) };
    }),
    ...envelope(source),
  };
}

// The client replays the message it joins from fragments. The join accumulates here as fragments
// arrive (first id and type win; names and arguments concatenate), and the validator judges it at [DONE].
const TEXT_FIELDS = ["content", "reasoning", "reasoning_content"] as const;
type JoinedCall = { id?: string; type?: string; name?: string; arguments: string };
type JoinedChoice = { text: Partial<Record<(typeof TEXT_FIELDS)[number], string>>; calls: Map<number, JoinedCall> };
type Joined = Map<number, JoinedChoice>;
const joinedChoice = (joined: Joined, at: number): JoinedChoice => {
  const found = joined.get(at) ?? { text: {}, calls: new Map() };
  joined.set(at, found);
  return found;
};
// Running bound only, so a stream cannot grow without limit before [DONE].
const append = (current: string | undefined, part: string): string => {
  const next = (current ?? "") + part;
  return next.length <= MAX_TEXT_LENGTH ? next : reject();
};
// The client places calls by index, so a missing index from 0 to n - 1 leaves a hole that replays as null.
const joinedCalls = (calls: Map<number, JoinedCall>): unknown[] => Array.from({ length: calls.size }, (_, at) => calls.get(at))
  .map((call) => call === undefined ? null : { id: call.id, type: call.type, function: { name: call.name, arguments: call.arguments } });
const joinedMessages = (joined: Joined): unknown[] => [...joined.values()].map((choice) => ({
  role: "assistant",
  ...choice.text,
  ...(choice.calls.size === 0 ? {} : { tool_calls: joinedCalls(choice.calls) }),
}));

function rebuildFragment(entry: unknown, place: number, choice: JoinedChoice): Record<string, unknown> {
  const source = record(entry);
  const named = record(source.function ?? {});
  // Forwarding the resolved index makes the client join each fragment into the same call as this judge.
  const index = optional(source.index, integer) ?? place;
  const call = choice.calls.get(index) ?? { arguments: "" };
  choice.calls.set(index, call);
  const out: Record<string, unknown> = { index };
  if (call.id === undefined && source.id !== undefined) call.id = out.id = string(source.id);
  if (call.type === undefined && source.type !== undefined) call.type = out.type = string(source.type);
  const forwarded: Record<string, unknown> = {};
  const name = optional(named.name, string);
  if (name !== undefined) call.name = (call.name ?? "") + (forwarded.name = name);
  const argumentsPart = optional(named.arguments, string);
  if (argumentsPart !== undefined) call.arguments = append(call.arguments, forwarded.arguments = argumentsPart);
  return { ...out, function: forwarded };
}

function rebuildDelta(delta: Record<string, unknown>, choice: JoinedChoice): Record<string, unknown> {
  const out = new Map<string, unknown>();
  const role = optional(delta.role, assistantRole);
  if (role !== undefined) out.set("role", role);
  for (const field of TEXT_FIELDS) {
    const part = optional(delta[field], string);
    if (part === undefined) continue;
    choice.text[field] = append(choice.text[field], part);
    out.set(field, part);
  }
  const fragments = optional(delta.tool_calls, (value) => Array.isArray(value) ? value as unknown[] : reject());
  if (fragments !== undefined) out.set("tool_calls", fragments.map((entry, place) => rebuildFragment(entry, place, choice)));
  return Object.fromEntries(out);
}

function normalizeChunk(value: unknown, joined: Joined): { chunk: Record<string, unknown>; finished: boolean } {
  const source = object(value);
  let finished = false;
  const choices = optional(source.choices, array)?.map((entry, position) => {
    const choice = object(entry);
    const delta = object(choice.delta ?? {});
    noError(choice);
    noError(delta);
    const reason = optional(choice.finish_reason, finishReason);
    const at = optional(choice.index, integer) ?? position;
    if (reason !== undefined && at === 0) finished = true;
    return { index: at, delta: rebuildDelta(delta, joinedChoice(joined, at)), finish_reason: reason ?? null };
  });
  // A chunk that carries neither choices nor usage is not a completion chunk.
  if (choices === undefined && (source.usage === undefined || source.usage === null)) reject();
  return { chunk: { object: "chat.completion.chunk", ...(choices === undefined ? {} : { choices }), ...envelope(source) }, finished };
}

const mediaType = (value: string): string | undefined => {
  const [type, ...parameters] = value.split(";").map((part) => part.trim().toLowerCase());
  const plain = parameters.every((parameter) => /^charset="?utf-8"?$/u.test(parameter));
  return plain && parameters.length <= 1 ? type : undefined;
};

export type UpstreamHead = Readonly<{ status: number; rawHeaders: readonly string[] }>;

/** Null means the head is acceptable; otherwise the fixed failure to send. Only the expected media type passes. */
export function judgeHead(head: UpstreamHead, expected: "json" | "sse", limits: ResponseLimits = RESPONSE_LIMITS): Failure | null {
  const size = head.rawHeaders.reduce((sum, part) => sum + Buffer.byteLength(part) + 2, 0);
  if (head.rawHeaders.length % 2 !== 0 || head.rawHeaders.length / 2 > limits.headerFields || size > limits.headerBytes) return responseFailure("yo-response-invalid");
  if (head.status === 408 || head.status === 504) return responseFailure("yo-timeout");
  if (head.status !== 200) return responseFailure("yo-refused");
  const types = head.rawHeaders.flatMap((part, position) => position % 2 === 0 && part.toLowerCase() === "content-type" ? [head.rawHeaders[position + 1]!] : []);
  return types.length === 1 && mediaType(types[0]!) === (expected === "json" ? "application/json" : "text/event-stream") ? null : responseFailure("yo-response-invalid");
}

const decode = (bytes: Uint8Array): string => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

/** A complete upstream body becomes a rebuilt completion or a fixed failure; the upstream bytes are never forwarded. */
export function judgeBuffered(head: UpstreamHead, body: Uint8Array, limits: ResponseLimits = RESPONSE_LIMITS): Pass | Failure {
  const refused = judgeHead(head, "json", limits);
  if (refused !== null) return refused;
  try {
    if (body.length === 0 || body.length > limits.totalBytes) reject();
    const text = JSON.stringify(normalizeCompletion(JSON.parse(decode(body))));
    return { kind: "pass", status: 200, headers: { "content-type": JSON_TYPE, "content-length": String(Buffer.byteLength(text)) }, body: text };
  } catch {
    return responseFailure("yo-response-invalid");
  }
}

type SseStep = Readonly<{ frames: string; outcome: "continue" | "complete" | Failure | Abort }>;
export type SseJudge = Readonly<{ push: (bytes: Uint8Array) => SseStep; end: () => SseStep; check: () => SseStep }>;
export type SseOptions = Readonly<{ now: () => number; idleMilliseconds: number; absoluteMilliseconds: number; limits?: ResponseLimits }>;

type Verdict = Readonly<{ frames: string; finished: boolean; done: boolean }>;

function eventData(lines: readonly string[]): string[] {
  const data: string[] = [];
  for (const line of lines) {
    if (line.includes("\r")) reject();
    if (line.startsWith(":")) continue;
    const cut = line.indexOf(":");
    const field = cut < 0 ? line : line.slice(0, cut);
    const value = cut < 0 ? "" : line.slice(line[cut + 1] === " " ? cut + 2 : cut + 1);
    if (field === "data") data.push(value);
    // Every event field is judged as it is read; a later "message" cannot hide an earlier "error".
    else if (field === "event") { if (value !== "message") reject(); }
    else if (field !== "id" && field !== "retry") reject();
  }
  return data;
}

function judgeEvent(lines: readonly string[], joined: Joined, finished: boolean): Verdict {
  const data = eventData(lines);
  if (data.length === 0) return { frames: "", finished, done: false };
  const payload = data.join("\n");
  if (payload.trim() === "[DONE]") {
    if (!finished || !joinedMessages(joined).every(isMessage)) reject();
    return { frames: "data: [DONE]\n\n", finished, done: true };
  }
  const parsed = normalizeChunk(JSON.parse(payload), joined);
  return { frames: `data: ${JSON.stringify(parsed.chunk)}\n\n`, finished: finished || parsed.finished, done: false };
}

/** Feeds upstream bytes through event boundaries. Frames returned are freshly serialized and safe to send at once. */
export function createSseJudge(options: SseOptions): SseJudge {
  const limits = options.limits ?? RESPONSE_LIMITS;
  const startedAt = options.now();
  let lastActivity = startedAt;
  let lineParts: Buffer[] = [];
  let lineLength = 0;
  let eventLines: string[] = [];
  let eventSize = 0;
  // Bytes of completed lines, delimiters included; only bytes up to the terminating event count, so the verdict does not depend on the split.
  let consumed = 0;
  let sent = false;
  let finished = false;
  const joined: Joined = new Map();
  let terminal: SseStep["outcome"] | undefined;
  const stop = (outcome: SseStep["outcome"], frames = ""): SseStep => { terminal = outcome; return { frames, outcome }; };
  const stopWith = (code: FailureCode, frames = ""): SseStep => stop(sent ? responseAbort(code) : responseFailure(code), frames);

  // An event is its lines joined by "\n", without carriage returns; a blank line ends it.
  const sizeWith = (extra: number): number => eventSize + (eventLines.length > 0 ? 1 : 0) + extra;
  const line = (tail: Buffer): string => {
    const bytes = Buffer.concat([...lineParts, tail]);
    lineParts = [];
    lineLength = 0;
    const trimmed = bytes.length > 0 && bytes[bytes.length - 1] === 13 ? bytes.subarray(0, -1) : bytes;
    if (trimmed.length === 0) {
      const lines = eventLines;
      eventLines = [];
      eventSize = 0;
      const verdict = judgeEvent(lines, joined, finished);
      finished = verdict.finished;
      if (verdict.done) terminal = "complete";
      return verdict.frames;
    }
    if (sizeWith(trimmed.length) > limits.eventBytes) reject();
    eventSize = sizeWith(trimmed.length);
    eventLines.push(decode(trimmed));
    return "";
  };

  const timedOut = (): SseStep | undefined => {
    const now = options.now();
    return now - startedAt >= options.absoluteMilliseconds || now - lastActivity >= options.idleMilliseconds ? stopWith("yo-timeout") : undefined;
  };
  const check = (): SseStep => terminal === undefined ? timedOut() ?? { frames: "", outcome: "continue" } : { frames: "", outcome: terminal };

  return {
    check,
    push(bytes) {
      if (terminal !== undefined) return { frames: "", outcome: terminal };
      const late = timedOut();
      if (late !== undefined) return late;
      lastActivity = options.now();
      const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let frames = "";
      try {
        let from = 0;
        for (let lf = input.indexOf(10, from); lf >= 0; lf = input.indexOf(10, from)) {
          consumed += lineLength + (lf - from) + 1;
          if (consumed > limits.totalBytes) reject();
          const out = line(input.subarray(from, lf));
          from = lf + 1;
          if (out !== "") { frames += out; sent = true; }
          if (terminal === "complete") return { frames, outcome: "complete" };
        }
        const rest = input.subarray(from);
        if (rest.length > 0) {
          lineParts.push(Buffer.from(rest));
          lineLength += rest.length;
          if (consumed + lineLength > limits.totalBytes) reject();
          // A trailing carriage return may still be the first half of a CRLF.
          const heldBack = lineParts[lineParts.length - 1]!.at(-1) === 13 ? 1 : 0;
          if (lineLength > heldBack && sizeWith(lineLength - heldBack) > limits.eventBytes) reject();
        }
      } catch {
        return stopWith("yo-response-invalid", frames);
      }
      return { frames, outcome: "continue" };
    },
    end() {
      if (terminal !== undefined) return { frames: "", outcome: terminal };
      return timedOut() ?? stopWith("yo-response-invalid");
    },
  };
}
