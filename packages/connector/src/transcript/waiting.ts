import { parsePromptSenderHeaders } from "@cairn/contract";

/** One message an agent still holds: the id of an operator's own send, or undefined for anything else. */
export type WaitingEntry = Readonly<{ content: string; sendId: string | undefined; at?: number; unreadable?: unknown }>;
/** One entry the agent's record says was taken back, and when. */
export type PoppedEntry = Readonly<{ sendId: string | undefined; at: number }>;
/** `taken` holds the send IDs the agent itself took from its queue. */
export type WaitingQueue = Readonly<{ waiting: readonly WaitingEntry[]; popped: readonly PoppedEntry[]; taken: readonly string[] }>;

export function operatorSendId(text: string): string | undefined {
  // Only blank lines and image tokens may stand before the sender line.
  const headers = parsePromptSenderHeaders(text);
  if (headers === undefined || !text.slice(0, headers.leading.end).includes("[cairn-sender: operator ")) return undefined;
  // Two sender lines in one entry are two sends, which no single row of the page stands for.
  return headers.later.length > 0 ? undefined : headers.leading.deliveryId;
}

