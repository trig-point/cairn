import type { DesignDecisionReceipt, OperatorRulingResultMessage, ReceiptCheck, ReceiptSource } from "@cairn/contract";
import type { OverrideEntry } from "@cairn/contract/operator-ruling";
import { sourceTexts, type checkReceipt } from "./receipt-check.ts";
import { holdsKey } from "./sender-identity.ts";

export type CheckWords = (source: DesignDecisionReceipt, words: string) => ReturnType<typeof checkReceipt>;
/** What is stored beside an entry for one of the operator's texts. No text of a message is kept. */
type Kept = Pick<ReceiptCheck, "result" | "how" | "reason"> & Readonly<{ source?: DesignDecisionReceipt; words?: string }>;
export type RulingReceipts = Readonly<{ raw?: Kept; confirmed?: Kept; ended?: Kept; earlier?: Kept[] }>;

type ListResult = Extract<OperatorRulingResultMessage["result"], { kind: "list" }>;
type Shown = NonNullable<ListResult["entries"][number]["receipts"]>;

export const NOT_CHECKED = { result: "not-checked" } as const;
export const RECEIPT_WAYS = "Cite a message on the page (--message <id>) or a Cairn question (--ask <id>).";

type FoundReceipt = Readonly<{ kept: Kept; words: string }> | Readonly<{ refused: string }>;

export function isClosed(entry: OverrideEntry): boolean {
  return entry.clearedAt !== undefined || entry.retired !== undefined;
}

export function spokenWords({ raw }: OverrideEntry): string | undefined {
  return raw.words ?? raw.option;
}

const LINE_BREAKS = /[\r\n\u2028\u2029]+/gu;

function refusalText(label: string, reason: string): string {
  const cleaned = reason.replace(LINE_BREAKS, " ").trim().replace(/\.+$/u, "");
  const why = cleaned === "" ? "receipt not found" : cleaned;
  const full = `${label}: ${why}. ${RECEIPT_WAYS}`;
  return full.length <= 300 ? full : `${label}: receipt not found. ${RECEIPT_WAYS}`;
}

function unfoundReason(answer: Exclude<ReturnType<CheckWords>, { refused: string }>): string {
  switch (answer.result) {
    case "not-in-words": return "words not in that message or answer";
    case "not-from-operator": return "the operator did not send that message";
    case "unreadable":
      if (answer.reason === "no-message-id") return "no message or question ID";
      if (answer.reason === "key") return "source withheld, it holds a key";
      if (answer.reason === "before-version") return "message predates stored text";
      return answer.reason === "sender-not-confirmed" ? "sender could not be confirmed" : "source could not be read";
    default: return "the host could not read the source";
  }
}

/** Requires a receipt whose words the host found in the operator's message or answered question. */
export function foundReceipt(
  check: CheckWords, source: DesignDecisionReceipt | undefined, words: string | undefined, label: string,
): FoundReceipt {
  if (source === undefined) return { refused: refusalText(label, "receipt missing") };
  if (holdsKey(Object.values(source).join("\n"))) return { refused: refusalText(label, "source holds a key") };
  if (words === undefined) return { refused: refusalText(label, "give the operator's words") };
  if (holdsKey(words)) return { refused: refusalText(label, "the words hold a key") };
  const answer = check(source, words);
  if ("refused" in answer) return { refused: refusalText(label, answer.refused) };
  if (answer.result !== "found") return { refused: refusalText(label, unfoundReason(answer)) };
  const { result, how, reason } = answer;
  return { kept: { source, result, ...(how === undefined ? {} : { how }), ...(reason === undefined ? {} : { reason }) }, words };
}

/** The message beside a result, read now, so a key pattern added since it was stored still withholds it. */
function messageBeside(check: CheckWords, { source }: Kept, words: string | undefined): ReceiptSource | undefined {
  return source === undefined || words === undefined ? undefined : sourceTexts(check(source, words));
}

/** Results alone, unless a check is given to read the messages with. */
function shown(kept: Kept = NOT_CHECKED, words: string | undefined, check: CheckWords | undefined): Shown["raw"] {
  const { result, how, reason } = kept;
  const bare = { result, ...(how === undefined ? {} : { how }), ...(reason === undefined ? {} : { reason }) };
  if (check === undefined) return bare;
  const said = kept.words === undefined || holdsKey(kept.words) ? {} : { words: kept.words };
  return { ...bare, ...messageBeside(check, kept, words), ...said };
}

/** One result for each of the operator's texts the entry has; a text with nothing stored is "not checked". */
export function shownReceipts(entry: OverrideEntry, kept: RulingReceipts, check?: CheckWords): Shown {
  return {
    raw: shown(kept.raw, spokenWords(entry), check),
    ...(entry.confirmed === undefined ? {} : { confirmed: shown(kept.confirmed, entry.confirmed.words, check) }),
    ...(isClosed(entry) ? { ended: shown(kept.ended, entry.retired?.words ?? kept.ended?.words, check) } : {}),
    earlier: (entry.earlierScopes ?? []).map(({ confirmed }, index) => shown(kept.earlier?.[index], confirmed.words, check)),
  };
}
