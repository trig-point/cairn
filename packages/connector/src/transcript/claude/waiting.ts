import { parsePromptSenderHeaders } from "@cairn/contract";

/** One message still in Claude's queue: the id of an operator's own send, or undefined for anything else. */
export type WaitingEntry = Readonly<{ content: string; sendId: string | undefined; unreadable?: unknown }>;
/** One entry a `popAll` took back, and when the record says so. */
export type PoppedEntry = Readonly<{ sendId: string | undefined; at: number }>;
export type ClaudeQueue = Readonly<{ waiting: readonly WaitingEntry[]; popped: readonly PoppedEntry[] }>;

const PASTED_CONTENT_PATTERN = /<pasted_content id="([^"\r\n]+)">([\s\S]*?)<\/pasted_content(?: id="\1")?>/gu;

/** Claude wraps a pasted message in tags that the operator never typed. */
export const unwrapPastes = (text: string): string => text.replace(PASTED_CONTENT_PATTERN, "$2");

function operatorSendId(content: string): string | undefined {
  const text = unwrapPastes(content);
  // Only blank lines and image tokens may stand before the sender line.
  const headers = parsePromptSenderHeaders(text);
  if (headers === undefined || !text.slice(0, headers.leading.end).includes("[cairn-sender: operator ")) return undefined;
  // Two sender lines in one entry are two sends, which no single row of the page stands for.
  return headers.later.length > 0 ? undefined : headers.leading.deliveryId;
}

type QueueLine = Readonly<{ type?: unknown; operation?: unknown; content?: unknown; timestamp?: unknown }>;

function parseEntry(line: string): QueueLine | Readonly<{ unreadable: unknown }> {
  try {
    return JSON.parse(line) as QueueLine;
  } catch (error: unknown) {
    return { unreadable: error };
  }
}

/** A dequeue names nothing and takes the oldest; the others name what they took. */
function takeOut(waiting: WaitingEntry[], content: string | undefined): void {
  const index = content === undefined ? 0 : waiting.findIndex((candidate) => candidate.content === content);
  if (index >= 0) waiting.splice(index, 1);
}

/**
 * What waits now by Claude's own record: every `enqueue` that no later `dequeue`, `remove` or `popAll`
 * took out, less task notifications, which Up leaves in the queue. A line that cannot be read may have
 * queued anything, so it counts as something foreign.
 */
export function claudeQueue(record: string): ClaudeQueue {
  const waiting: WaitingEntry[] = [];
  const popped: PoppedEntry[] = [];
  for (const line of record.split("\n")) {
    if (!line.includes('"queue-operation"')) continue;
    const entry = parseEntry(line);
    if ("unreadable" in entry) {
      waiting.push({ content: "", sendId: undefined, unreadable: entry.unreadable });
      continue;
    }
    if (entry.type !== "queue-operation") continue;
    const content = typeof entry.content === "string" ? entry.content : undefined;
    if (entry.operation === "enqueue") {
      waiting.push({ content: content ?? "", sendId: content === undefined ? undefined : operatorSendId(content) });
    } else if (entry.operation === "dequeue" || entry.operation === "remove" || entry.operation === "popAll") {
      takeOut(waiting, content);
      if (entry.operation === "popAll") popped.push({ sendId: operatorSendId(content ?? ""), at: Date.parse(String(entry.timestamp)) });
    }
  }
  return { waiting: waiting.filter((entry) => !entry.content.startsWith("<task-notification>")), popped };
}
