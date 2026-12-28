export const AGENT_MESSAGE_MAX_BYTES = 80_000;

// `isWellFormed` is newer than the lib of some packages that compile this file.
const LONE_SURROGATE = /\p{Cs}/u;
const CONTROL = /(?![\n])\p{Cc}/u;
const TURNS_DIRECTION = /\p{Bidi_Control}/u;

export type AgentMessageText = Readonly<{ ok: true; text: string }> | Readonly<{ ok: false; reason: string }>;

const refused = (reason: string): AgentMessageText => ({ ok: false, reason });

/** What the host types for a sent text, or why it types nothing. */
export function checkAgentMessageText(sent: string): AgentMessageText {
  if (LONE_SURROGATE.test(sent)) return refused("the text is not valid UTF-8");
  if (new TextEncoder().encode(sent).byteLength > AGENT_MESSAGE_MAX_BYTES) return refused("the text is over 80,000 bytes");
  const lines = sent.replace(/\r\n/g, "\n");
  if (lines.trim().length === 0) return refused("the text is empty");
  // Tabs are refused too: in some agents' input, a tab queues or completes.
  if (CONTROL.test(lines)) return refused("the text holds a control character, such as a tab");
  if (TURNS_DIRECTION.test(lines)) return refused("the text holds a character that turns the text direction");
  // Broken everywhere, so no text can pose as a sender line.
  return { ok: true, text: lines.replace(/(cairn-sender):/giu, "$1 :") };
}
