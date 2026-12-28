import { handoffConfirmationLine, type AgentCompactProof } from "@cairn/contract/fleet";
import { turnFromClaudeRecord } from "./last-turn.ts";
import { visitClaudeSessionFrom } from "./transcript/claude/file-reader.ts";
import { isPersonMessage } from "./transcript/claude/mapping.ts";
import { ClaudeQueueTracker } from "./transcript/claude/waiting.ts";

type Entry = Readonly<{
  type?: unknown; subtype?: unknown; isSidechain?: unknown; isApiErrorMessage?: unknown; isMeta?: unknown;
  operation?: unknown; toolUseResult?: unknown; attachment?: { type?: unknown };
  message?: { id?: unknown; model?: unknown; content?: unknown };
}>;

/** The newest thing in the main conversation. `open` is a message or tool result with no reply yet. */
type Newest = { kind: "open" } | { kind: "reply"; id: unknown; texts: string[]; ended: boolean; tool: boolean };

const blocksOf = (entry: Entry): readonly { type?: unknown; text?: unknown }[] =>
  Array.isArray(entry.message?.content) ? entry.message.content as { type?: unknown; text?: unknown }[] : [];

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

/** A `!` shell line the person ran, which the chat keeps out of its messages. */
const isShellLine = (entry: Entry): boolean => {
  const content = entry.message?.content;
  return entry.type === "user" && entry.isMeta !== true && typeof content === "string" && content.startsWith("<bash-input>");
};

/** An answer to the agent's question is a tool result that the person wrote. */
const isAnswer = (entry: Entry): boolean => typeof entry.toolUseResult === "object" && entry.toolUseResult !== null
  && "answers" in entry.toolUseResult;

/** A Stop hook keeps the same turn going, so the reply before it was not the last word. */
const isHookContinuation = (entry: Entry): boolean => entry.type === "attachment" && entry.attachment?.type === "hook_blocking_error";

/** `newest` after one more record; unchanged for a record that is neither a reply nor something to answer. */
function after(newest: Newest, entry: Entry): Newest {
  if (entry.type === "assistant") return withReply(newest, entry);
  if (isHookContinuation(entry) || isShellLine(entry)) return { kind: "open" };
  if (blocksOf(entry).some((block) => block.type === "tool_result") || isPersonMessage(entry as Record<string, unknown>)) return { kind: "open" };
  // An interrupt ends the turn with no reply to confirm anything.
  if (entry.type === "user" && turnFromClaudeRecord(entry)) return cutOff();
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
  #newest: Newest = { kind: "open" };
  #confirms = false;
  #everConfirmed = false;
  /** The line stood and something came after it. A Stop hook takes this back: its turn is still going. */
  #followed = false;
  /** The person spoke after the line stood, so no later line confirms this press. */
  #spokenSince = false;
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
    const spoke = taken || isShellLine(entry) || isAnswer(entry) || isPersonMessage(entry as Record<string, unknown>);
    this.#newest = taken ? { kind: "open" } : after(this.#newest, entry);
    this.#confirms = endsWithLine(this.#newest, this.#line);
    this.#spokenSince ||= spoke && this.#everConfirmed;
    this.#everConfirmed ||= this.#confirms;
    this.#followed = !isHookContinuation(entry) && (this.#followed || this.#confirms);
  }

  public state(): AgentCompactProof["state"] {
    if (this.#spokenSince) return "outdated";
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
