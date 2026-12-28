const KEPT_DRAFTS_KEY = "cairn.drafts-kept";

export type KeptDraft = Readonly<{ paneKey: string; text: string; route: string | null; terminalId?: string; occurrenceIds?: readonly string[] }>;
type Owner = Readonly<{ terminalId: string; occurrenceIds: ReadonlySet<string> }>;

/** Writes every half-written text, and its owner, for the page that loads next. */
export function keepDraftTexts(storage: Pick<Storage, "setItem">,
  drafts: Iterable<Readonly<{ paneKey: string; text: string; route: string | null }>>, owners: ReadonlyMap<string, Owner>): void {
  const kept: KeptDraft[] = [...drafts].filter((draft) => draft.text !== "").map(({ paneKey, text, route }) => {
    const owner = owners.get(paneKey);
    return { paneKey, text, route, ...(owner === undefined ? {} : { terminalId: owner.terminalId, occurrenceIds: [...owner.occurrenceIds] }) };
  });
  storage.setItem(KEPT_DRAFTS_KEY, JSON.stringify(kept));
}

/** Read once, so a later load does not bring old text back. */
export function takeDraftTexts(storage: Pick<Storage, "getItem" | "removeItem">): readonly KeptDraft[] {
  const stored = storage.getItem(KEPT_DRAFTS_KEY);
  if (stored === null) return [];
  storage.removeItem(KEPT_DRAFTS_KEY);
  return JSON.parse(stored) as KeptDraft[];
}
