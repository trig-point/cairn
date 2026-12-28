import { MAX_WAITING_SENDS } from "@cairn/contract";
import { operatorSendId, type PoppedEntry, type WaitingEntry, type WaitingQueue } from "../waiting.ts";

const PASTED_CONTENT_PATTERN = /<pasted_content id="([^"\r\n]+)">([\s\S]*?)<\/pasted_content(?: id="\1")?>/gu;

/** Claude wraps a pasted message in tags that the operator never typed. */
export const unwrapPastes = (text: string): string => text.replace(PASTED_CONTENT_PATTERN, "$2");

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
      this.waiting.push({ content: content ?? "", sendId: content === undefined ? undefined : operatorSendId(unwrapPastes(content)), at });
    } else if (entry.operation === "dequeue" || entry.operation === "remove" || entry.operation === "popAll") {
      const left = takeOut(this.waiting, content);
      if (entry.operation !== "popAll") {
        if (left?.sendId !== undefined) this.taken.push(left.sendId);
        this.taken.splice(0, this.taken.length - MAX_WAITING_SENDS);
        return;
      }
      this.popped.push({ sendId: operatorSendId(unwrapPastes(content ?? "")), at });
      this.popped.splice(0, this.popped.length - KEPT_POPPED);
    }
  }

  private dropEarlier(): void {
    for (let index = this.waiting.length - 1; index >= 0; index -= 1) {
      if ((this.waiting[index]!.at ?? this.since) < this.since) this.waiting.splice(index, 1);
    }
  }

  public snapshot(): WaitingQueue {
    this.dropEarlier();
    return { waiting: this.waiting.filter((entry) => !entry.content.startsWith("<task-notification>")), popped: [...this.popped], taken: [...this.taken] };
  }
}

export function claudeQueue(record: string, since = 0): WaitingQueue {
  const tracker = new ClaudeQueueTracker(since);
  for (const line of record.split("\n")) tracker.apply(line);
  return tracker.snapshot();
}
