import type { DatabaseSync } from "node:sqlite";
import {
  ASK_TEXT_MAX_CHARS, comparedQuote, PROMPT_SENDER_ID_PATTERN, quoteHasGap, quoteStandsIn, RECEIPT_LIST_CHARS,
  type DesignDecisionReceipt, type ReceiptCheck, type ReceiptCheckRequestMessage, type ReceiptCheckResultMessage, type ReceiptSource,
} from "@cairn/contract";
import { answeredCheck } from "./answer-words.ts";
import { checkedWords, readDesignDecisionsInForce, saveReceiptCheck, type CheckedDesignDecision } from "./design-decision-store.ts";
import { isCurrentLane } from "./operator-asks.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import { holdsKey, type KeptWords, type SenderIdentityStore } from "./sender-identity.ts";

type ReceiptAnswer = ReceiptCheck & ReceiptSource;
type ReceiptRefusal = Readonly<{ refused: string }>;
export type ReceiptCheckOptions = Readonly<{
  database: () => DatabaseSync | undefined;
  identities: Pick<SenderIdentityStore, "keptWords">;
  onError(error: unknown): void;
  now?: () => Date;
}>;

type StoredAnswer = Readonly<{
  title: string; body: string; status: string; answer?: string; answeredOption?: string | null; answeredAt?: string;
}>;

function wordsProblem(words: string): string | undefined {
  if (holdsKey(words)) return "The words hold a key, so they are not taken";
  if (quoteHasGap(words)) return "Quote one unbroken piece, without [...]";
  return comparedQuote(words) === "" ? "Give the operator's words" : undefined;
}

function unread(kept: KeptWords & { missing: string }): ReceiptAnswer | ReceiptRefusal {
  const { missing, sender } = kept;
  if (missing === "answer") return { refused: "This is an answer. Name the question's ID." };
  if (sender.kind !== "operator") return { result: "not-from-operator" };
  if (missing === "key" || missing === "before-version") return { result: "unreadable", reason: missing };
  return { result: "unreadable", reason: "sender-not-confirmed" };
}

/** What is shown beside a result: nothing for an empty text, and the start of a very long one. */
function shown(text: string): ReceiptSource {
  if (text === "") return {};
  return text.length <= ASK_TEXT_MAX_CHARS ? { text } : { text: text.slice(0, ASK_TEXT_MAX_CHARS), textLength: text.length };
}

function messageCheck(identities: ReceiptCheckOptions["identities"], id: string, words: string): ReceiptAnswer | ReceiptRefusal {
  const kept = PROMPT_SENDER_ID_PATTERN.test(id) ? identities.keptWords(id) : undefined;
  if (kept === undefined) return { refused: "The host knows no message with that ID. For an older message, say why there is no message ID" };
  if ("missing" in kept) return unread(kept);
  const { text } = kept;
  // Stored text was scanned with the patterns of that day.
  if (holdsKey(text)) return { result: "unreadable", reason: "key" };
  return quoteStandsIn(words, text) ? { result: "found", how: "said", ...shown(text) } : { result: "not-in-words", ...shown(text) };
}

function askCheck(db: DatabaseSync, id: string, words: string): ReceiptAnswer | ReceiptRefusal {
  const row = db.prepare("SELECT record FROM asks WHERE id = ?").get(id.toLowerCase());
  if (row === undefined) return { refused: "The host knows no question with that ID" };
  const { title, body, status, answer, answeredOption } = JSON.parse(String(row.record)) as StoredAnswer;
  if (status !== "answered" || answer === undefined) return { refused: "That question has no answer" };
  const question = `${title}\n\n${body}`;
  const check = answeredCheck(words, { question, answer, option: answeredOption });
  return check.reason === "key" ? check : { ...check, ...shown(answer), question };
}

/** Answers at once, from the host's own stores. A store that cannot be read gives "not checked". */
export function checkReceipt(options: ReceiptCheckOptions, receipt: DesignDecisionReceipt, words: string): ReceiptAnswer | ReceiptRefusal {
  const problem = wordsProblem(words);
  if (problem !== undefined) return { refused: problem };
  if (receipt.kind === "none") return { result: "unreadable", reason: "no-message-id" };
  try {
    if (receipt.kind === "message") return messageCheck(options.identities, receipt.id, words);
    const db = options.database();
    return db === undefined ? { result: "not-checked" } : askCheck(db, receipt.id, words);
  } catch (error) {
    options.onError(error);
    return { result: "not-checked" };
  }
}

/** When the host recorded the receipt's message or answer (epoch ms), or undefined when none is known. */
export function receiptToldAt(options: ReceiptCheckOptions, receipt: DesignDecisionReceipt): number | undefined {
  if (receipt.kind === "none") return undefined;
  try {
    if (receipt.kind === "message") {
      const time = PROMPT_SENDER_ID_PATTERN.test(receipt.id) ? options.identities.keptWords(receipt.id)?.recordedAt : undefined;
      return typeof time === "number" && Number.isFinite(time) ? time : undefined;
    }
    const row = options.database()?.prepare("SELECT record FROM asks WHERE id = ?").get(receipt.id.toLowerCase());
    if (row === undefined) return undefined;
    const { status, answeredAt } = JSON.parse(String(row.record)) as StoredAnswer;
    const time = status === "answered" && typeof answeredAt === "string" ? Date.parse(answeredAt) : Number.NaN;
    return Number.isNaN(time) ? undefined : time;
  } catch (error) {
    options.onError(error);
    return undefined;
  }
}

const canChange = ({ result, reason }: ReceiptCheck) => result === "not-checked" || reason === "before-version";

/** Reads again each result that can still change, and gives back the entries. A source that is gone leaves the result. */
export function recheckReceipts(options: ReceiptCheckOptions): ReturnType<typeof readDesignDecisionsInForce> {
  const read = () => readDesignDecisionsInForce(options.database, options.onError, "written");
  const inForce = read();
  if (inForce.kind === "unreadable") return inForce;
  // A result that cannot be saved must not stop the entries from being read.
  try {
    const db = options.database();
    for (const { entry, check } of inForce.decisions.filter((decision) => canChange(decision.check))) {
      const next = checkReceipt(options, entry.receipt, checkedWords(entry));
      // A read that failed says nothing, so what was stored stays.
      if (db === undefined || "refused" in next || next.result === "not-checked" || (next.result === check.result && next.reason === check.reason)) continue;
      saveReceiptCheck(db, entry.id, next, (options.now ?? (() => new Date()))());
    }
  } catch (error) {
    options.onError(error);
    return inForce;
  }
  return read();
}

/** For a list: the start of each long text, with its whole length. */
export function briefSource(check: CheckedDesignDecision["check"] & ReceiptSource): CheckedDesignDecision["check"] & ReceiptSource {
  const { text, textLength, question } = check;
  const long = (value: string | undefined): value is string => value !== undefined && value.length > RECEIPT_LIST_CHARS;
  return {
    ...check,
    ...(long(text) ? { text: text.slice(0, RECEIPT_LIST_CHARS), textLength: textLength ?? text.length } : {}),
    ...(long(question) ? { question: question.slice(0, RECEIPT_LIST_CHARS), questionLength: question.length } : {}),
  };
}

/** What an answer shows of the source itself; undefined when the source was refused. */
export function sourceTexts(answer: ReturnType<typeof checkReceipt>): ReceiptSource | undefined {
  if ("refused" in answer) return undefined;
  const { text, textLength, question } = answer;
  return Object.fromEntries(Object.entries({ text, textLength, question }).filter(([, value]) => value !== undefined));
}

/** The entry with the whole message beside it, read from its row; no second copy is kept. */
export function withSource(options: ReceiptCheckOptions, decision: CheckedDesignDecision): CheckedDesignDecision & { check: CheckedDesignDecision["check"] & ReceiptSource } {
  const source = sourceTexts(checkReceipt(options, decision.entry.receipt, checkedWords(decision.entry)));
  if (source === undefined) return decision;
  return { ...decision, check: { ...decision.check, ...source } };
}

type Handler = Extract<RouterDispositionTable["receipt-check.request"], { kind: "handler" }>;
type Result = ReceiptCheckResultMessage["result"];
const refuse = (code: Extract<Result, { kind: "error" }>["code"], detail: string): Result => ({ kind: "error", code, detail });

function asked(options: ReceiptCheckOptions, { words, message, ask }: ReceiptCheckRequestMessage): Result {
  if ((message === undefined) === (ask === undefined)) return refuse("invalid", "Name a message ID or a question's ID");
  // The check reads the source's kind and ID alone, so no machine is needed here.
  const receipt: DesignDecisionReceipt = message === undefined ? { kind: "ask", id: ask! } : { kind: "message", id: message, machine: "" };
  const answer = checkReceipt(options, receipt, words);
  return "refused" in answer ? refuse("refused", answer.refused) : { kind: "checked", check: answer };
}

export function receiptCheckDisposition(options: ReceiptCheckOptions): Handler {
  return {
    kind: "handler",
    handle(request, context: RouterHandlerContext) {
      let result: Result;
      try {
        result = context.laneNodeId === undefined || !isCurrentLane(context)
          ? refuse("unauthenticated", "Current lane credential required") : asked(options, request);
      } catch (error) {
        options.onError(error);
        result = refuse("unavailable", "The receipt check is unavailable");
      }
      context.send({ type: "receipt-check.result", requestId: request.requestId, result });
    },
  };
}
