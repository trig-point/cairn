import { handoffConfirmationLine, type AgentCompactProof } from "@cairn/contract/fleet";
import { turnFromClaudeRecord } from "./last-turn.ts";
import { KNOWN_RECORD_TYPES } from "./transcript/claude/mapping.ts";
import { visitClaudeSessionFrom } from "./transcript/claude/file-reader.ts";
import { ClaudeQueueTracker } from "./transcript/claude/waiting.ts";

type Entry = Readonly<{
  type?: unknown; subtype?: unknown; isSidechain?: unknown; isApiErrorMessage?: unknown; isMeta?: unknown;
  operation?: unknown; origin?: { kind?: unknown };
  attachment?: { type?: unknown; isMeta?: unknown; origin?: { kind?: unknown } };
  message?: { id?: unknown; model?: unknown; content?: unknown };
}>;

/** The newest thing in the main conversation. `open` is a message or tool result with no reply yet. */
type Newest = { kind: "open" } | { kind: "reply"; id: unknown; texts: string[]; ended: boolean; tool: boolean };

type Block = Readonly<{ type?: unknown; text?: unknown; name?: unknown; id?: unknown; tool_use_id?: unknown; is_error?: unknown }>;

const blocksOf = (entry: Entry): readonly Block[] =>
  Array.isArray(entry.message?.content) ? entry.message.content as Block[] : [];

/** An API error or an interrupt: a turn that ended, whose empty last words are never the line. */
const cutOff = (): Newest => ({ kind: "reply", id: undefined, texts: [""], ended: true, tool: false });

/** `newest` after one more assistant record; records that share a message ID are one reply. */
function withReply(newest: Newest, entry: Entry): Newest {
  if (entry.isApiErrorMessage === true) return cutOff();
  if (entry.message?.model === "<synthetic>") return newest;
  const id = entry.message?.id;
  const reply = newest.kind === "reply" && newest.id === id ? newest : { kind: "reply" as const, id, texts: [], ended: false, tool: false };
  for (const block of blocksOf(entry)) {
    if (block.type === "text" && typeof block.text === "string") reply.texts.push(block.text);
    if (block.type === "tool_use") reply.tool = true;
  }
  if (turnFromClaudeRecord(entry) !== null) reply.ended = true;
  return reply;
}

/** Record types that carry no conversation, beyond the chat's own bookkeeping kinds. */
const NO_CONVERSATION: ReadonlySet<unknown> = new Set(["system", "api-request-route", "api-request", "api-request-blob", "session-owner",
  "data-flow-records", "data-flow-incomplete", "call-started", "derived-from", "tools-used", "agent-name"]);
/** Attachments Claude Code writes about its hooks and its own prompt; a continuing Stop hook is one. */
const QUIET_ATTACHMENTS: ReadonlySet<unknown> = new Set(["hook_blocking_error", "hook_success", "hook_non_blocking_error",
  "async_hook_response", "prompt_snapshot"]);
/** The whole record: a person's message can begin the same way and go on. */
const COMPACT_COMMAND = /^<command-name>\/compact<\/command-name>\s*<command-message>compact<\/command-message>\s*<command-args>(?:(?!<\/command-args>)[\s\S])*<\/command-args>\s*$/u;
const COMMAND_OUTPUT = /^<local-command-(?:stdout|stderr)>/u;

/** Calls whose result the person writes: an answer, or a plan they may have edited. */
const ASKS_THE_PERSON: ReadonlySet<unknown> = new Set(["AskUserQuestion", "ExitPlanMode"]);

/** A tool result for a call the agent made itself, not one that asks the person, and not refused. */
const isOwnResult = (block: Block, calls: ReadonlySet<unknown>): boolean =>
  block.type === "tool_result" && block.is_error !== true && calls.has(block.tool_use_id);

/** A Stop hook keeps the same turn going, so the reply before it was not the last word. */
const isHookContinuation = (entry: Entry): boolean => entry.type === "attachment" && entry.attachment?.type === "hook_blocking_error";

/** `newest` after one more record; unchanged for a record that is neither a reply nor something to answer. */
function after(newest: Newest, entry: Entry, ends: boolean): Newest {
  if (entry.type === "assistant") return withReply(newest, entry);
  // An interrupt ends the turn with no reply to confirm anything.
  if (entry.type === "user" && turnFromClaudeRecord(entry)) return cutOff();
  if (ends || isHookContinuation(entry) || blocksOf(entry).some((block) => block.type === "tool_result")) return { kind: "open" };
  return newest;
}

function parseEntry(line: string): Entry | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null ? parsed : undefined;
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const endsWithLine = (newest: Newest, line: string | undefined): boolean =>
  newest.kind === "reply" && newest.ended && !newest.tool && newest.texts.join("\n").trimEnd().split("\n").at(-1) === line;

/** What the records from the mark on say about one press, fed one line at a time. */
class Follower {
  readonly #line: string | undefined;
  readonly #queue = new ClaudeQueueTracker();
  /** The agent's own tool calls, those that ask the person left out. */
  readonly #calls = new Set<unknown>();
  #compactRan = false;
  #newest: Newest = { kind: "open" };
  #confirms = false;
  #everConfirmed = false;
  /** The line stood and something came after it. A Stop hook takes this back: its turn is still going. */
  #followed = false;
  /** A record not known to be harmless came after the line stood, so no later line confirms this press. */
  #spent = false;
  /** Set once the rest no longer matters. */
  public stopped: "compacted" | "unreadable" | undefined;

  public constructor(line: string | undefined) {
    this.#line = line;
  }

  public readonly visit = (raw: string): boolean => {
    if (raw.trim() === "") return true;
    const entry = parseEntry(raw);
    if (entry === undefined) this.stopped = "unreadable";
    else if (entry.isSidechain !== true && entry.type === "system" && entry.subtype === "compact_boundary") this.stopped = "compacted";
    if (entry === undefined || this.stopped !== undefined) return false;
    if (entry.isSidechain !== true) this.#take(raw, entry);
    return true;
  };

  #take(raw: string, entry: Entry): void {
    const queued = this.#queue.snapshot().waiting.length;
    this.#queue.apply(raw);
    // Claude took a waiting message: it reached the agent, though its prompt record comes later. popAll gave it back.
    const taken = (entry.operation === "dequeue" || entry.operation === "remove") && this.#queue.snapshot().waiting.length < queued;
    for (const block of blocksOf(entry)) if (block.type === "tool_use" && !ASKS_THE_PERSON.has(block.name)) this.#calls.add(block.id);
    const ends = !this.#leavesPressStanding(entry, taken);
    this.#newest = after(this.#newest, entry, ends);
    this.#confirms = endsWithLine(this.#newest, this.#line);
    this.#spent ||= ends && this.#everConfirmed;
    this.#everConfirmed ||= this.#confirms;
    this.#followed = !isHookContinuation(entry) && (this.#followed || this.#confirms);
  }

  /** Only what is listed here is harmless after the line; a form nobody knows ends the press. */
  #leavesPressStanding(entry: Entry, taken: boolean): boolean {
    if (entry.type === "assistant") return true;
    if (entry.type === "queue-operation") return !taken;
    if (entry.type === "attachment") {
      const { type, isMeta, origin } = entry.attachment ?? {};
      return QUIET_ATTACHMENTS.has(type) || (type === "queued_command" && (isMeta === true || origin?.kind === "task-notification"));
    }
    if (entry.type !== "user") return NO_CONVERSATION.has(entry.type) || KNOWN_RECORD_TYPES.has(String(entry.type));
    // A task report is told by its origin, never by its text, which a person can paste.
    if (entry.isMeta === true || entry.origin?.kind === "task-notification") return true;
    const blocks = blocksOf(entry);
    if (blocks.some((block) => block.type === "tool_result")) return blocks.every((block) => isOwnResult(block, this.#calls));
    const content = entry.message?.content;
    if (typeof content !== "string") return false;
    const compact = COMPACT_COMMAND.test(content);
    this.#compactRan ||= compact;
    return compact || (this.#compactRan && COMMAND_OUTPUT.test(content));
  }

  public state(): AgentCompactProof["state"] {
    if (this.#spent) return "outdated";
    if (this.#confirms) return this.#queue.snapshot().waiting.length > 0 ? "queued" : "confirmed";
    if (this.#followed) return "outdated";
    // A reply holding only thinking so far has not said its last word.
    const newest = this.#newest;
    return newest.kind === "reply" && newest.ended && newest.texts.length > 0 ? "no-line" : "pending";
  }
}

/**
 * What the conversation says after byte `from` about one press, or, without a press, only whether it was
 * compacted. The line counts only as the last line of an ended reply that nothing followed.
 */
export async function readCompactProof(
  claudeHome: string, sessionId: string, from: number, pressId?: string, signal?: AbortSignal,
): Promise<AgentCompactProof> {
  const line = pressId === undefined ? undefined : handoffConfirmationLine(pressId);
  const follower = new Follower(line);
  const read = await visitClaudeSessionFrom(claudeHome, sessionId, from, follower.visit, signal);
  if (read === undefined) return { state: "unreadable" };
  if (follower.stopped !== undefined) return { state: follower.stopped };
  if (read.heldBytes > 0) return { state: "unreadable" };
  return { state: line === undefined ? "pending" : follower.state() };
}
