import { operatorSendId, type WaitingEntry } from "../waiting.ts";

type HistoryLine = Readonly<{ display?: unknown; timestamp?: unknown; conversationId?: unknown }>;

/** `prompts` are the delivered ones by text, each with the time agy recorded it. */
export type GeminiDelivered = Readonly<{ sendIds: ReadonlySet<string>; prompts: readonly Readonly<{ text: string; at: number }>[] }>;

// agy records a delivery to the whole second.
const RECORDED_TIME_STEP_MS = 1_000;

function parseLine(line: string): HistoryLine | Readonly<{ unreadable: unknown }> {
  try {
    return JSON.parse(line) as HistoryLine;
  } catch (error: unknown) {
    return { unreadable: error };
  }
}

/**
 * What waits by agy's `history.jsonl`: this conversation's lines from the running process, after the last one
 * it took. A taken-back line stays in the file, so those are named by the caller, who knows them since
 * `knownSince` only: an older line still standing may be one, so then nothing is known. Undefined also
 * while the last line is unfinished. A broken line of this conversation counts as something foreign.
 */
export function geminiWaiting(
  history: string, sessionId: string, since: number, delivered: GeminiDelivered, tookBack: ReadonlySet<string>, knownSince = 0,
): readonly WaitingEntry[] | undefined {
  if (history !== "" && !history.endsWith("\n")) return undefined;
  // Each delivery uses up the earliest line it can be, so a repeated text never drops what was typed after it.
  const unused = [...delivered.prompts].sort((first, second) => first.at - second.at);
  let waiting: WaitingEntry[] = [];
  for (const line of history.split("\n")) {
    if (!line.includes(sessionId)) continue;
    const entry = parseLine(line);
    if ("unreadable" in entry) {
      waiting.push({ content: "", sendId: undefined, unreadable: entry.unreadable });
      continue;
    }
    if (entry.conversationId !== sessionId || typeof entry.display !== "string" || !(Number(entry.timestamp) >= since)) continue;
    const sendId = operatorSendId(entry.display);
    const text = entry.display.trim();
    const typedAt = Number(entry.timestamp);
    const match = sendId === undefined ? unused.findIndex((prompt) => prompt.text === text && typedAt < prompt.at + RECORDED_TIME_STEP_MS) : -1;
    if (match !== -1) unused.splice(match, 1);
    if (match !== -1 || (sendId !== undefined && delivered.sendIds.has(sendId))) waiting = [];
    else if (sendId === undefined || !tookBack.has(sendId)) waiting.push({ content: entry.display, sendId, at: typedAt });
  }
  return waiting.some(({ at }) => at !== undefined && at < knownSince) ? undefined : waiting;
}
