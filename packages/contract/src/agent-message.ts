export const AGENT_MESSAGE_MAX_BYTES = 80_000;

const CONTROL = /(?![\n])\p{Cc}/u;
const TURNS_DIRECTION = /\p{Bidi_Control}/u;

export type AgentMessageText = Readonly<{ ok: true; text: string }> | Readonly<{ ok: false; reason: string }>;

const refused = (reason: string): AgentMessageText => ({ ok: false, reason });

/** What the host types for a sent text, or why it types nothing. */
export function checkAgentMessageText(sent: string): AgentMessageText {
  if (!sent.isWellFormed()) return refused("the text is not valid UTF-8");
  if (new TextEncoder().encode(sent).byteLength > AGENT_MESSAGE_MAX_BYTES) return refused("the text is over 80,000 bytes");
  const lines = sent.replaceAll("\r\n", "\n");
  if (lines.trim().length === 0) return refused("the text is empty");
  // A tab is refused too: in some agents' input it is a key that queues or completes.
  if (CONTROL.test(lines)) return refused("the text holds a control character, such as a tab");
  if (TURNS_DIRECTION.test(lines)) return refused("the text holds a character that turns the text direction");
  // Broken everywhere, so no text can pass for a line that says who sent it.
  return { ok: true, text: lines.replace(/(cairn-sender):/giu, "$1 :") };
}
