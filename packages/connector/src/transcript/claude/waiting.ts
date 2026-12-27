import { parsePromptSenderHeaders } from "@cairn/contract";

/** One message still in Claude's queue: the id of an operator's own send, or undefined for anything else. */
export type WaitingEntry = Readonly<{ content: string; sendId: string | undefined }>;

function operatorSendId(content: string): string | undefined {
  if (!content.startsWith("[cairn-sender: operator ")) return undefined;
  const headers = parsePromptSenderHeaders(content);
  // Two sender lines in one entry are two sends, which no single row of the page stands for.
  return headers === undefined || headers.later.length > 0 ? undefined : headers.leading.deliveryId;
}

/**
 * What waits now by Claude's own record: every `enqueue` that no later `dequeue`, `remove` or `popAll`
 * took out, less task notifications, which Up leaves in the queue. A line that cannot be read may have
 * queued anything, so it counts as something foreign.
 */
export function waitingEntries(record: string): readonly WaitingEntry[] {
  const waiting: WaitingEntry[] = [];
  for (const line of record.split("\n")) {
    if (!line.includes('"queue-operation"')) continue;
    let entry: Readonly<{ type?: unknown; operation?: unknown; content?: unknown }>;
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      waiting.push({ content: "", sendId: undefined });
      continue;
    }
    if (entry.type !== "queue-operation") continue;
    const content = typeof entry.content === "string" ? entry.content : undefined;
    if (entry.operation === "enqueue") {
      waiting.push({ content: content ?? "", sendId: content === undefined ? undefined : operatorSendId(content) });
    } else if (entry.operation === "dequeue" || entry.operation === "remove" || entry.operation === "popAll") {
      // A dequeue names nothing and takes the oldest; the others name what they took.
      const index = content === undefined ? 0 : waiting.findIndex((candidate) => candidate.content === content);
      if (index >= 0) waiting.splice(index, 1);
    }
  }
  return waiting.filter((entry) => !entry.content.startsWith("<task-notification>"));
}
