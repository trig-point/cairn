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

export function isClosed(entry: OverrideEntry): boolean {
  return entry.clearedAt !== undefined || entry.retired !== undefined;
}

export function spokenWords({ raw }: OverrideEntry): string | undefined {
  return raw.words ?? raw.option;
}

/** Never refuses: a source that cannot be checked is stored as "not checked", and `notes` says why. */
export function keptReceipt(
  check: CheckWords, source: DesignDecisionReceipt | undefined, words: string | undefined, label: string, notes: string[],
): Kept | undefined {
  if (source === undefined) return undefined;
  if (holdsKey(Object.values(source).join("\n"))) {
    notes.push(`${label}: not checked. The source holds a key, so it is not stored`);
    return NOT_CHECKED;
  }
  const answer = words === undefined ? { refused: "Give the operator's words" } : check(source, words);
  if ("refused" in answer) {
    notes.push(`${label}: not checked. ${answer.refused}`);
    return { source, ...NOT_CHECKED };
  }
  const { result, how, reason } = answer;
  if (result === "not-checked") notes.push(`${label}: not checked. The host could not read the source`);
  return { source, result, ...(how === undefined ? {} : { how }), ...(reason === undefined ? {} : { reason }) };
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
