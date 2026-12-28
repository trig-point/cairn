import { handoffConfirmationLine, type AgentCompactProof } from "@cairn/contract/fleet";
import { turnFromClaudeRecord } from "./last-turn.ts";
import { readClaudeSessionFrom } from "./transcript/claude/file-reader.ts";
import { isPersonMessage } from "./transcript/claude/mapping.ts";
import { ClaudeQueueTracker } from "./transcript/claude/waiting.ts";

type Entry = Readonly<{
  type?: unknown; subtype?: unknown; isSidechain?: unknown; isApiErrorMessage?: unknown;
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

/** `newest` after one more record; unchanged for a record that is neither a reply nor something to answer. */
function after(newest: Newest, entry: Entry): Newest {
  if (entry.type === "assistant") return withReply(newest, entry);
  if (blocksOf(entry).some((block) => block.type === "tool_result") || isPersonMessage(entry)) return { kind: "open" };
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

type Followed = Readonly<{ newest: Newest; confirms: boolean; confirmedOnce: boolean; waiting: boolean }>;

/** Every record from the mark on, or at once the state after which the rest no longer matters. */
function follow(records: readonly Readonly<{ raw: string }>[], line: string | undefined): Followed | "compacted" | "unreadable" {
  const queue = new ClaudeQueueTracker();
  let newest: Newest = { kind: "open" };
  let confirms = false;
  let confirmedOnce = false;
  for (const { raw } of records) {
    if (raw.trim() === "") continue;
    const entry = parseEntry(raw);
    if (entry === undefined) return "unreadable";
    if (entry.isSidechain === true) continue;
    if (entry.type === "system" && entry.subtype === "compact_boundary") return "compacted";
    queue.apply(raw);
    newest = after(newest, entry);
    confirms = endsWithLine(newest, line);
    confirmedOnce ||= confirms;
  }
  return { newest, confirms, confirmedOnce, waiting: queue.snapshot().waiting.length > 0 };
}

function stateFor({ newest, confirms, confirmedOnce, waiting }: Followed): AgentCompactProof["state"] {
  if (confirms) return waiting ? "queued" : "confirmed";
  if (confirmedOnce) return "outdated";
  // A reply holding only thinking so far has not said its last word.
  return newest.kind === "reply" && newest.ended && newest.texts.length > 0 ? "no-line" : "pending";
}

/**
 * What the conversation says after byte `from` about one press, or, without a press, only whether it was
 * compacted. The line counts only as the last line of an ended reply that nothing followed.
 */
export async function readCompactProof(claudeHome: string, sessionId: string, from: number, pressId?: string): Promise<AgentCompactProof> {
  const read = await readClaudeSessionFrom(claudeHome, sessionId, from);
  if (read === undefined) return { state: "unreadable" };
  const line = pressId === undefined ? undefined : handoffConfirmationLine(pressId);
  const followed = follow(read.records, line);
  if (typeof followed === "string") return { state: followed };
  if (read.heldBytes > 0) return { state: "unreadable" };
  return { state: line === undefined ? "pending" : stateFor(followed) };
}
