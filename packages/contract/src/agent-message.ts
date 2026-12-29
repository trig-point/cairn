export const AGENT_MESSAGE_ID_CONFLICT = "this ID belongs to another message, which may have arrived; this text was not sent, send it without --id";
export const AGENT_MESSAGE_MAX_BYTES = 80_000;

// `isWellFormed` is newer than the lib of some packages that compile this file.
const LONE_SURROGATE = /\p{Cs}/u;
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;
const CONTROL = /(?![\n])\p{Cc}/u;
const TURNS_DIRECTION = /\p{Bidi_Control}/u;

export type AgentMessageText = Readonly<{ ok: true; text: string }> | Readonly<{ ok: false; reason: string }>;

const refused = (reason: string): AgentMessageText => ({ ok: false, reason });

/** What the host types for a sent text, or why it types nothing. */
export function checkAgentMessageText(sent: string): AgentMessageText {
  if (LONE_SURROGATE.test(sent)) return refused("the text is not valid UTF-8");
  const lines = sent.replace(/\r\n/g, "\n");
  if (lines.trim().length === 0) return refused("the text is empty");
  // Tabs are refused too: in some agents' input, a tab queues or completes.
  if (CONTROL.test(lines)) return refused("the text holds a control character, such as a tab");
  if (TURNS_DIRECTION.test(lines)) return refused("the text holds a character that turns the text direction");
  // Broken everywhere, so no text can pose as a sender line.
  const text = lines.replace(/(cairn-sender):/giu, "$1 :");
  // A reader doesn't see invisible characters. Emoji joiners are among them, so they refuse a text only when they hide a marker.
  if (/cairn-sender:/iu.test(text.replace(INVISIBLE, ""))) return refused("the text hides a sender line marker behind invisible characters");
  if (new TextEncoder().encode(text).byteLength > AGENT_MESSAGE_MAX_BYTES) return refused("the text is over 80,000 bytes");
  return { ok: true, text };
}
