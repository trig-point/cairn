import { z } from "zod";

export const AGENT_MESSAGE_ID_CONFLICT = "this ID belongs to another message, which may have arrived; this text was not sent, send it without --id";
export const AGENT_MESSAGE_MAX_BYTES = 80_000;

export const agentSendToolInputSchema = z.object({
  agent: z.string().min(1).optional(),
  parent: z.boolean().optional(),
  machine: z.string().min(1).optional(),
  question: z.boolean().optional(),
  id: z.string().min(1).optional(),
  text: z.string(),
});

export type AgentSendToolInput = z.infer<typeof agentSendToolInputSchema>;

export type AgentMessageAnswer = Readonly<{
  outcome: "delivered" | "refused" | "pending" | "not-confirmed";
  reason?: string | undefined;
  target?: Readonly<{ name: string; machine: string }> | undefined;
  unsearched?: readonly string[] | undefined;
}>;

export type AgentMessageTarget = Readonly<{
  agent?: string | undefined;
  machine?: string | undefined;
}>;

export type AgentMessageFollowUp = Readonly<{
  pending: string;
  notConfirmed: string;
}>;

/** Shared wording for the command and MCP tool: who, why, unsearched machines, and no repeat advice on ID conflict. */
export function formatAgentMessageAnswer(
  answer: AgentMessageAnswer,
  askedTarget: AgentMessageTarget,
  followUp: AgentMessageFollowUp,
): string {
  const asked = askedTarget.agent === undefined
    ? "your parent"
    : `${askedTarget.agent}${askedTarget.machine === undefined ? "" : ` on ${askedTarget.machine}`}`;
  const who = answer.target === undefined ? asked : `${answer.target.name} on ${answer.target.machine}`;
  const missed = answer.unsearched ?? [];
  const unsearched = missed.length === 0 || answer.reason?.includes("not searched:") ? "" : `; not searched: ${missed.join(", ")}`;
  const why = answer.reason === undefined ? "" : `: ${answer.reason}`;
  if (answer.outcome === "delivered") return `delivered to ${who}${unsearched}`;
  if (answer.outcome === "refused") return `refused, nothing typed to ${who}${why}${unsearched}`;
  if (answer.reason === AGENT_MESSAGE_ID_CONFLICT) return `not confirmed for ${who}${why}${unsearched}`;
  return answer.outcome === "pending"
    ? `pending for ${who}${why}${unsearched}. The host has it and delivers it; don't send it again. ${followUp.pending}`
    : `not confirmed for ${who}${why}${unsearched}. ${followUp.notConfirmed}`;
}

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
