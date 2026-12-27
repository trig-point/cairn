import { MAX_WAITING_SENDS, parsePromptSenderHeaders } from "@cairn/contract";

/** One message still in Claude's queue: the id of an operator's own send, or undefined for anything else. */
type WaitingEntry = Readonly<{ content: string; sendId: string | undefined; at?: number; unreadable?: unknown }>;
/** One entry a `popAll` took back, and when the record says so. */
type PoppedEntry = Readonly<{ sendId: string | undefined; at: number }>;
/** `taken` holds the send IDs the agent itself took from its queue. */
export type ClaudeQueue = Readonly<{ waiting: readonly WaitingEntry[]; popped: readonly PoppedEntry[]; taken: readonly string[] }>;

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
function takeOut(waiting: WaitingEntry[], content: string | undefined): WaitingEntry | undefined {
  const index = content === undefined ? 0 : waiting.findIndex((candidate) => candidate.content === content);
  return index >= 0 ? waiting.splice(index, 1)[0] : undefined;
}

/** A Cancel reads only what was just taken back. */
const KEPT_POPPED = MAX_WAITING_SENDS;

/**
 * What waits now by Claude's own record, fed one line at a time: every `enqueue` that no later `dequeue`,
 * `remove` or `popAll` took out, less task notifications, which Up leaves in the queue. A line that
 * cannot be read may have queued anything, so it counts as something foreign.
 */
export class ClaudeQueueTracker {
  private readonly waiting: WaitingEntry[] = [];
  private readonly popped: PoppedEntry[] = [];
  private readonly taken: string[] = [];
  /** When the running process started; what an earlier one queued left with it. */
  private readonly since: number;

  public constructor(since = 0) {
    this.since = since;
  }

  public apply(line: string): void {
    if (!line.includes('"queue-operation"')) return;
    const entry = parseEntry(line);
    if ("unreadable" in entry) {
      this.waiting.push({ content: "", sendId: undefined, unreadable: entry.unreadable });
      return;
    }
    if (entry.type !== "queue-operation") return;
    const content = typeof entry.content === "string" ? entry.content : undefined;
    const at = Date.parse(String(entry.timestamp));
    // Dropped before this process's first operation, so its dequeue takes its own oldest entry.
    if (at >= this.since) this.dropEarlier();
    if (entry.operation === "enqueue") {
      this.waiting.push({ content: content ?? "", sendId: content === undefined ? undefined : operatorSendId(content), at });
    } else if (entry.operation === "dequeue" || entry.operation === "remove" || entry.operation === "popAll") {
      const left = takeOut(this.waiting, content);
      if (entry.operation !== "popAll") {
        if (left?.sendId !== undefined) this.taken.push(left.sendId);
        this.taken.splice(0, this.taken.length - MAX_WAITING_SENDS);
        return;
      }
      this.popped.push({ sendId: operatorSendId(content ?? ""), at });
      this.popped.splice(0, this.popped.length - KEPT_POPPED);
    }
  }

  private dropEarlier(): void {
    for (let index = this.waiting.length - 1; index >= 0; index -= 1) {
      if ((this.waiting[index]!.at ?? this.since) < this.since) this.waiting.splice(index, 1);
    }
  }

  public snapshot(): ClaudeQueue {
    this.dropEarlier();
    return { waiting: this.waiting.filter((entry) => !entry.content.startsWith("<task-notification>")), popped: [...this.popped], taken: [...this.taken] };
  }
}

export function claudeQueue(record: string, since = 0): ClaudeQueue {
  const tracker = new ClaudeQueueTracker(since);
  for (const line of record.split("\n")) tracker.apply(line);
  return tracker.snapshot();
}
