import { operatorSendId, type WaitingEntry } from "../waiting.ts";

type HistoryLine = Readonly<{ display?: unknown; timestamp?: unknown; conversationId?: unknown }>;

export type GeminiDelivered = Readonly<{ sendIds: ReadonlySet<string>; texts: ReadonlySet<string> }>;

function parseLine(line: string): HistoryLine | undefined {
  try {
    return JSON.parse(line) as HistoryLine;
  } catch (error: unknown) {
    void error;
    return undefined;
  }
}

/**
 * What waits by agy's `history.jsonl`: this conversation's lines from the running process, after the last one
 * it took. A taken-back line stays in the file, so those are named by the caller. Undefined when a line
 * cannot be read, the unfinished last one included.
 */
export function geminiWaiting(
  history: string, sessionId: string, since: number, delivered: GeminiDelivered, tookBack: ReadonlySet<string>,
): readonly WaitingEntry[] | undefined {
  if (history !== "" && !history.endsWith("\n")) return undefined;
  let waiting: WaitingEntry[] = [];
  for (const line of history.split("\n")) {
    if (line === "") continue;
    const entry = parseLine(line);
    if (entry === undefined) return undefined;
    if (entry.conversationId !== sessionId || typeof entry.display !== "string" || !(Number(entry.timestamp) >= since)) continue;
    const sendId = operatorSendId(entry.display);
    if ((sendId !== undefined && delivered.sendIds.has(sendId)) || delivered.texts.has(entry.display.trim())) waiting = [];
    else if (sendId === undefined || !tookBack.has(sendId)) waiting.push({ content: entry.display, sendId, at: Number(entry.timestamp) });
  }
  return waiting;
}
