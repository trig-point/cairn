import { z } from "zod";

import { ASK_ID_PATTERN } from "./ask-id.ts";
import { PROMPT_SENDER_ID_PATTERN } from "./prompt-sender.ts";
import { normalizeTicketKey } from "./tracked-work.ts";

export const DESIGN_DECISION_MAX_WORDS_CHARS = 2_000;
export const DESIGN_DECISION_MAX_SENTENCE_CHARS = 300;
export const DESIGN_DECISION_MAX_NAME_CHARS = 200;
export const DESIGN_DECISION_MAX_TICKETS = 20;
export const DESIGN_DECISION_PAGE_SIZE = 10;
/** How long the host reads Linear for one request; under every caller's own wait, so its answer still arrives. */
export const DESIGN_DECISION_TICKET_LIMIT_MS = 5_000;

export const DESIGN_DECISION_CHECKS = ["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"] as const;
export type DesignDecisionCheck = (typeof DESIGN_DECISION_CHECKS)[number];
export const RECEIPT_WORDS_FOUND = ["said", "chosen", "not-known"] as const;
export const RECEIPT_UNREAD_REASONS = ["before-version", "key", "sender-not-confirmed", "no-message-id"] as const;
export type ReceiptCheck = Readonly<{
  result: DesignDecisionCheck;
  how?: (typeof RECEIPT_WORDS_FOUND)[number] | undefined;
  reason?: (typeof RECEIPT_UNREAD_REASONS)[number] | undefined;
}>;
/** The whole text the words were compared with; `question` is what an answer answers. */
export type ReceiptSource = Readonly<{
  text?: string | undefined; textLength?: number | undefined; question?: string | undefined; questionLength?: number | undefined;
}>;
/** The list shows this much of each text, so that ten entries fit into an agent's context. */
export const RECEIPT_LIST_CHARS = 500;
export const DESIGN_DECISION_TICKET_STATES = ["open", "canceled", "done", "not-found", "unread"] as const;
export type DesignDecisionTicketState = (typeof DESIGN_DECISION_TICKET_STATES)[number];

export type DesignDecisionReceipt = Readonly<
  | { kind: "message"; id: string; machine: string }
  | { kind: "ask"; id: string }
  | { kind: "none"; reason: string; conversation: string }
>;

/** What an agent says about one decision. No field carries the result of the receipt's check. */
export type DesignDecisionDraft = Readonly<{
  words: string; saidAt: string; covers: string; proof: string; receipt: DesignDecisionReceipt; tickets: readonly string[];
}>;

/** An entry as the host keeps it. Its tickets grow, and one without a found receipt can take another. */
export type StoredDesignDecision = DesignDecisionDraft & Readonly<{
  id: string; writtenBy?: string | undefined; node: string; writtenAt: string;
}>;

export type DesignDecisionView = Omit<StoredDesignDecision, "tickets"> & Readonly<{
  tickets: Readonly<{ key: string; state: DesignDecisionTicketState }>[];
  check: ReceiptCheck & ReceiptSource & Readonly<{ at?: string | undefined }>;
  nobodyBuilds: boolean;
}>;

export type DesignDecisionFields = Readonly<{
  words?: string | undefined; saidAt?: string | undefined; covers?: string | undefined; proof?: string | undefined;
  message?: string | undefined; machine?: string | undefined; ask?: string | undefined;
  noMessageReason?: string | undefined; conversation?: string | undefined; tickets?: readonly string[] | undefined;
}>;

/** The keys in their stored form, or why they cannot be taken. */
export function designDecisionTickets(given: readonly string[]): Readonly<{ keys: string[] } | { problem: string }> {
  const keys: string[] = [];
  for (const raw of given) {
    const key = normalizeTicketKey(raw);
    if (key === undefined) return { problem: "Give each ticket by its key" };
    if (!keys.includes(key)) keys.push(key);
  }
  return keys.length > DESIGN_DECISION_MAX_TICKETS ? { problem: `At most ${DESIGN_DECISION_MAX_TICKETS} tickets` } : { keys };
}

const missing = (value: string | undefined, longest: number) => value === undefined || value.trim() === "" || value.length > longest;
// A line break in a printed field could add a line that reads like the host's own.
const LINE_BREAKERS = /[\p{Cc}\u2028\u2029]/u;

function receiptOf({ message, machine, ask, noMessageReason, conversation }: DesignDecisionFields): DesignDecisionReceipt | string {
  const given = [message, ask, noMessageReason].filter((value) => value !== undefined).length;
  if (given !== 1) return "Name one receipt: a message ID, an ask ID, or why there is no message ID";
  if (message !== undefined) {
    if (!PROMPT_SENDER_ID_PATTERN.test(message)) return "A message ID is 12 to 32 hex characters";
    if (missing(machine, DESIGN_DECISION_MAX_NAME_CHARS)) return "Name the message's machine";
    return conversation === undefined ? { kind: "message", id: message, machine: machine! } : "Only a receipt without an ID names a conversation";
  }
  if (machine !== undefined) return "Only a message ID takes a machine";
  if (ask !== undefined) {
    if (!new RegExp(ASK_ID_PATTERN, "u").test(ask.toLowerCase())) return "Give the ask's whole ID";
    return conversation === undefined ? { kind: "ask", id: ask.toLowerCase() } : "Only a receipt without an ID names a conversation";
  }
  if (missing(noMessageReason, DESIGN_DECISION_MAX_NAME_CHARS)) return "Say why there is no message ID, in few words";
  if (missing(conversation, DESIGN_DECISION_MAX_NAME_CHARS)) return "Name the conversation";
  return { kind: "none", reason: noMessageReason!, conversation: conversation! };
}

/** The command, the tool and the host refuse with the same words. */
export function readDesignDecisionDraft(fields: DesignDecisionFields): Readonly<{ draft: DesignDecisionDraft } | { problem: string }> {
  const { words, saidAt, covers, proof } = fields;
  if (missing(words, DESIGN_DECISION_MAX_WORDS_CHARS)) return { problem: `Give the operator's words, at most ${DESIGN_DECISION_MAX_WORDS_CHARS} characters` };
  if (!z.iso.datetime({ offset: true }).safeParse(saidAt).success) return { problem: "Give when it was said, as 2027-01-15T18:30:00Z or with an offset" };
  if (missing(covers, DESIGN_DECISION_MAX_SENTENCE_CHARS)) return { problem: `Say what it covers, at most ${DESIGN_DECISION_MAX_SENTENCE_CHARS} characters` };
  if (missing(proof, DESIGN_DECISION_MAX_SENTENCE_CHARS)) return { problem: `Say what proves it, at most ${DESIGN_DECISION_MAX_SENTENCE_CHARS} characters` };
  const oneLine = [covers, proof, fields.machine, fields.noMessageReason, fields.conversation];
  if (oneLine.some((value) => value !== undefined && LINE_BREAKERS.test(value))) return { problem: "Only the words can have line breaks" };
  const receipt = receiptOf(fields);
  if (typeof receipt === "string") return { problem: receipt };
  const tickets = designDecisionTickets(fields.tickets ?? []);
  if ("problem" in tickets) return tickets;
  return { draft: { words: words!, saidAt: new Date(saidAt!).toISOString(), covers: covers!, proof: proof!, receipt, tickets: tickets.keys } };
}

const CHECK_WORDS: Readonly<Record<DesignDecisionCheck, string>> = {
  found: "found", "not-in-words": "words not in it", "not-from-operator": "not from the operator",
  unreadable: "could not be read", "not-checked": "not checked yet",
};
const TICKET_WORDS: Readonly<Record<DesignDecisionTicketState, string>> = {
  open: "open", canceled: "canceled", done: "done, not checked against the decision",
  "not-found": "not in Linear", unread: "could not be read",
};

const HOW_WORDS: Readonly<Record<(typeof RECEIPT_WORDS_FOUND)[number], string>> = {
  said: "said", chosen: "chosen, not said", "not-known": "not known whether said or chosen",
};
const REASON_WORDS: Readonly<Record<(typeof RECEIPT_UNREAD_REASONS)[number], string>> = {
  "before-version": "no text from that time", key: "withheld because of a key", "sender-not-confirmed": "the sender was not confirmed",
  "no-message-id": "no message ID",
};

export function receiptCheckWords({ result, how, reason }: ReceiptCheck): string {
  const detail = how === undefined ? reason === undefined ? undefined : REASON_WORDS[reason] : HOW_WORDS[how];
  return detail === undefined ? CHECK_WORDS[result] : `${CHECK_WORDS[result]} (${detail})`;
}

// Quoted on one line, so no line of a text can pass for one of the host's.
export const quoted = (text: string) => JSON.stringify(text).replace(/[\p{Cc}\u2028\u2029]/gu, (mark) => `\\u${mark.charCodeAt(0).toString(16).padStart(4, "0")}`);

export function receiptSourceLines({ question, text, textLength, questionLength }: ReceiptSource): string[] {
  const line = (label: string, shown: string, length: number | undefined) => {
    if (length === undefined) return `  ${label}: ${quoted(shown)}`;
    const rest = shown.length === RECEIPT_LIST_CHARS ? " (cairn receipt check shows more)" : "";
    return `  ${label}, first ${shown.length} of ${length} characters${rest}: ${quoted(shown)}`;
  };
  return [...(question === undefined ? [] : [line("Question", question, questionLength)]),
    ...(text === undefined ? [] : [line(question === undefined ? "Whole message" : "Whole answer", text, textLength)])];
}

function receiptWords(receipt: DesignDecisionReceipt): string {
  if (receipt.kind === "message") return `message ${receipt.id} on ${receipt.machine}`;
  if (receipt.kind === "ask") return `ask ${receipt.id}`;
  return `no message ID (${receipt.reason}), conversation ${receipt.conversation}`;
}

export function designDecisionLines(entry: DesignDecisionView): string[] {
  const checkedAt = entry.check.at === undefined ? "" : ` at ${entry.check.at}`;
  return [
    entry.id,
    `  Words: ${quoted(entry.words)}`,
    `  Said: ${entry.saidAt}`,
    `  Receipt: ${receiptWords(entry.receipt)}: ${receiptCheckWords(entry.check)}${checkedAt}`,
    ...receiptSourceLines(entry.check),
    `  Covers: ${entry.covers}`,
    `  Proof: ${entry.proof}`,
    ...entry.tickets.map(({ key, state }) => `  Ticket: ${key} ${TICKET_WORDS[state]}`),
    ...(entry.nobodyBuilds ? ["  Nobody builds this"] : []),
    `  Written by ${entry.writtenBy ?? "an unnamed agent"} on ${entry.node} at ${entry.writtenAt}`,
  ];
}

type Reply = Readonly<
  | { kind: "saved"; decision: DesignDecisionView }
  | { kind: "same"; decision: DesignDecisionView }
  | { kind: "list"; decisions: readonly DesignDecisionView[]; total: number; nextOffset?: number | undefined }
>;

export function designDecisionResultLines(result: Reply): string[] {
  if (result.kind === "saved") return designDecisionLines(result.decision);
  if (result.kind === "same") {
    return ["These words are already recorded; nothing was added. For another decision, add it as different.", ...designDecisionLines(result.decision)];
  }
  if (result.decisions.length === 0) {
    return [result.total === 0 ? "No design decisions." : `No design decisions from that offset on; there are ${result.total}.`];
  }
  return [...result.decisions.flatMap(designDecisionLines), ...(result.nextOffset === undefined ? [] : [`More from offset ${result.nextOffset}`])];
}

/** Strict, so an extra field such as a check's result is refused rather than dropped. */
export const designDecisionToolInputSchema = z.strictObject({
  action: z.enum(["list", "add", "build"]),
  offset: z.int().min(0).optional(),
  id: z.uuid().optional(),
  words: z.string().optional(),
  saidAt: z.string().optional(),
  covers: z.string().optional(),
  proof: z.string().optional(),
  message: z.string().optional(),
  machine: z.string().optional(),
  ask: z.string().optional(),
  noMessageReason: z.string().optional(),
  conversation: z.string().optional(),
  tickets: z.array(z.string()).optional(),
  different: z.boolean().optional(),
});
export type DesignDecisionToolInput = z.infer<typeof designDecisionToolInputSchema>;

export const receiptCheckToolInputSchema = z.strictObject({ words: z.string(), message: z.string().optional(), ask: z.string().optional() });
export type ReceiptCheckToolInput = z.infer<typeof receiptCheckToolInputSchema>;

/** `cairn receipt check` ends with these; agents and hooks act on them. */
export const RECEIPT_EXIT_CODES = {
  found: 0, "not-in-words": 1, usage: 2, "not-from-operator": 3, unreadable: 4, "not-checked": 5, refused: 6, unreachable: 7,
} as const;
