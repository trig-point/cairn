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
export const DESIGN_DECISION_PROOF_STATES = ["unread", "missing", "mismatch", "verified", "canceled"] as const;
export type DesignDecisionProofState = (typeof DESIGN_DECISION_PROOF_STATES)[number];

export type DesignDecisionReceipt = Readonly<
  | { kind: "message"; id: string; machine: string }
  | { kind: "ask"; id: string }
  | { kind: "none"; reason: string; conversation: string }
>;

export const DESIGN_DECISION_KEEP = "Keep it";
export const DESIGN_DECISION_CHANGE = "Change it";
export const DESIGN_DECISION_END = "End it";

/** What an agent says about one decision. No field carries the result of the receipt's check. */
export type DesignDecisionDraft = Readonly<{
  words: string; saidAt: string; covers: string; proof: string; receipt: DesignDecisionReceipt; tickets: readonly string[];
}>;

/**
 * An entry as the host keeps it. The words never change; tickets are added, and a receipt that was not found can be replaced. An entry from an answered question has the
 * option the operator chose and the agent's proposal, and `words` holds only what the operator typed.
 */
export type StoredDesignDecision = DesignDecisionDraft & Readonly<{
  id: string; writtenBy?: string | undefined; node: string; writtenAt: string;
  chose?: string | undefined; proposal?: string | undefined;
}>;

/** The entry this one took the place of, and the question whose answer did it. */
export type DesignDecisionLinks = Readonly<{ replaces?: string | undefined; question?: string | undefined }>;

export type DesignDecisionSummary = Readonly<
  Pick<StoredDesignDecision, "id" | "words" | "chose" | "proposal" | "saidAt" | "writtenBy" | "node">
  & DesignDecisionLinks
  & { how?: ReceiptCheck["how"]; tickets: string[]; openAsk?: string | undefined; ended?: Readonly<{ at: string; question: string; replacedBy?: string | undefined }> | undefined }
>;

export type DesignDecisionView = Omit<StoredDesignDecision, "tickets"> & DesignDecisionLinks & Readonly<{
  tickets: Readonly<{ key: string; state: DesignDecisionTicketState; mergeProof: DesignDecisionProofState }>[];
  check: ReceiptCheck & ReceiptSource & Readonly<{ at?: string | undefined }>;
  nobodyBuilds: boolean;
  built: boolean;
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

/** What an agent asks to change about one entry. No `change` means the decision ends. */
export type DesignDecisionPivot = Readonly<{
  decisionId: string;
  basis: Readonly<
    | { kind: "evidence"; tried: string; showed: string; evidence: string; instead: string }
    | { kind: "words"; words: string; saidAt: string; receipt: DesignDecisionReceipt }
  >;
  change?: Readonly<{ covers: string; proof: string; tickets: readonly string[] }> | undefined;
}>;

export type DesignDecisionPivotFields = DesignDecisionFields & Readonly<{
  id?: string | undefined; tried?: string | undefined; showed?: string | undefined; evidence?: string | undefined;
  instead?: string | undefined; end?: boolean | undefined;
}>;

const PIVOT_PARTS = { tried: "what was tried", showed: "what it showed", evidence: "a link to the evidence", instead: "what would be done instead" } as const;
const SAID_FIELDS = ["words", "saidAt", "message", "machine", "ask", "noMessageReason", "conversation"] as const;

function evidenceOf(fields: DesignDecisionPivotFields): DesignDecisionPivot["basis"] | string {
  const absent = Object.entries(PIVOT_PARTS).find(([name]) => missing(fields[name as keyof typeof PIVOT_PARTS], DESIGN_DECISION_MAX_WORDS_CHARS));
  if (absent !== undefined) return `Give ${absent[1]} (${absent[0]}), at most ${DESIGN_DECISION_MAX_WORDS_CHARS} characters`;
  const { tried, showed, evidence, instead } = fields;
  if ([tried, showed, evidence, instead].some((value) => LINE_BREAKERS.test(value!))) return "What was tried, showed, the evidence and instead are one line each";
  if (!/^https:\/\/\S+$/u.test(evidence!)) return "The evidence is a link that begins with https://";
  return { kind: "evidence", tried: tried!, showed: showed!, evidence: evidence!, instead: instead! };
}

function newWordsOf(fields: DesignDecisionPivotFields): DesignDecisionPivot["basis"] | string {
  // The draft's own rules, with stand-ins for the parts that only a new entry has.
  const read = readDesignDecisionDraft({ ...fields, covers: "-", proof: "-", tickets: [] });
  if ("problem" in read) return read.problem;
  const { words, saidAt, receipt } = read.draft;
  return { kind: "words", words, saidAt, receipt };
}

function changeOf({ covers, proof, tickets, end }: DesignDecisionPivotFields): Readonly<{ change?: DesignDecisionPivot["change"] } | { problem: string }> {
  if (end === true) {
    return covers === undefined && proof === undefined && (tickets ?? []).length === 0 ? {}
      : { problem: "A decision that ends takes no covers, proof or tickets" };
  }
  if (missing(covers, DESIGN_DECISION_MAX_SENTENCE_CHARS) || LINE_BREAKERS.test(covers!)) return { problem: "Say what the new entry covers, on one line, or that the decision ends" };
  if (missing(proof, DESIGN_DECISION_MAX_SENTENCE_CHARS) || LINE_BREAKERS.test(proof!)) return { problem: "Say what proves it, on one line" };
  const keys = designDecisionTickets(tickets ?? []);
  return "problem" in keys ? keys : { change: { covers: covers!, proof: proof!, tickets: keys.keys } };
}

export function readDesignDecisionPivot(fields: DesignDecisionPivotFields): Readonly<{ pivot: DesignDecisionPivot } | { problem: string }> {
  if (fields.id === undefined) return { problem: "Give the decision's ID" };
  const said = SAID_FIELDS.some((name) => fields[name] !== undefined);
  if (said && Object.keys(PIVOT_PARTS).some((name) => fields[name as keyof typeof PIVOT_PARTS] !== undefined)) {
    return { problem: "Give what was tried or the operator's new words, not both" };
  }
  const basis = said ? newWordsOf(fields) : evidenceOf(fields);
  if (typeof basis === "string") return { problem: basis };
  const change = changeOf(fields);
  return "problem" in change ? change : { pivot: { decisionId: fields.id.toLowerCase(), basis, ...change } };
}

const CHECK_WORDS: Readonly<Record<DesignDecisionCheck, string>> = {
  found: "found", "not-in-words": "words not in it", "not-from-operator": "not from the operator",
  unreadable: "could not be read", "not-checked": "not checked yet",
};
const TICKET_WORDS: Readonly<Record<DesignDecisionTicketState, string>> = {
  open: "open", canceled: "canceled", done: "done",
  "not-found": "not in Linear", unread: "could not be read",
};
const PROOF_WORDS: Readonly<Record<Exclude<DesignDecisionProofState, "canceled">, string>> = {
  unread: "merge proof unread", missing: "merge proof missing", verified: "merge proof verified",
  mismatch: "merge proof mismatch (check by hand: compare the reviewed commit against the merged commit on GitHub or with git diff)",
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

export function receiptWords(receipt: DesignDecisionReceipt): string {
  if (receipt.kind === "message") return `message ${receipt.id} on ${receipt.machine}`;
  if (receipt.kind === "ask") return `ask ${receipt.id}`;
  return `no message ID (${receipt.reason}), conversation ${receipt.conversation}`;
}


export function designDecisionLines(entry: DesignDecisionView): string[] {
  const checkedAt = entry.check.at === undefined ? "" : ` at ${entry.check.at}`;
  return [
    entry.id,
    `  Words: ${entry.words === "" ? "none typed" : quoted(entry.words)}`,
    ...(entry.chose === undefined ? [] : [`  The operator chose ${quoted(entry.chose)}`]),
    ...(entry.proposal === undefined ? [] : [`  The agent's proposal: ${quoted(entry.proposal)}`]),
    ...(entry.replaces === undefined ? [] : [`  Replaces: ${entry.replaces}`]),
    ...(entry.question === undefined ? [] : [`  Question ID: ${entry.question}`]),
    `  Said: ${entry.saidAt}`,
    `  Receipt: ${receiptWords(entry.receipt)}: ${receiptCheckWords(entry.check)}${checkedAt}`,
    ...receiptSourceLines(entry.check),
    `  Covers: ${entry.covers}`,
    `  Proof: ${entry.proof}`,
    ...entry.tickets.map(({ key, state, mergeProof }) => `  Ticket: ${key} ${TICKET_WORDS[state]}${mergeProof === "canceled" ? "" : `, ${PROOF_WORDS[mergeProof]}`}`),
    `  ${entry.built ? "Built" : "Build unverified"}`,
    ...(entry.nobodyBuilds ? ["  Nobody builds this"] : []),
    `  Written by ${entry.writtenBy ?? "an unnamed agent"} on ${entry.node} at ${entry.writtenAt}`,
  ];
}

type Reply = Readonly<
  | { kind: "saved"; decision: DesignDecisionView }
  | { kind: "same"; decision: DesignDecisionView }
  | { kind: "asked"; askId: string; outcome: string }
  | { kind: "list"; decisions: readonly DesignDecisionView[]; total: number; nextOffset?: number | undefined }
>;

export function designDecisionResultLines(result: Reply): string[] {
  if (result.kind === "asked") return [result.outcome];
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
  action: z.enum(["list", "add", "build", "pivot"]),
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
  tried: z.string().optional(),
  showed: z.string().optional(),
  evidence: z.string().optional(),
  instead: z.string().optional(),
  end: z.boolean().optional(),
});
export type DesignDecisionToolInput = z.infer<typeof designDecisionToolInputSchema>;

export const receiptCheckToolInputSchema = z.strictObject({ words: z.string(), message: z.string().optional(), ask: z.string().optional() });
export type ReceiptCheckToolInput = z.infer<typeof receiptCheckToolInputSchema>;

/** `cairn receipt check` ends with these; agents and hooks act on them. */
export const RECEIPT_EXIT_CODES = {
  found: 0, "not-in-words": 1, usage: 2, "not-from-operator": 3, unreadable: 4, "not-checked": 5, refused: 6, unreachable: 7,
} as const;
