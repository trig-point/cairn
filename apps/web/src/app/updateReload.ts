type TypedField = Readonly<{ value?: string; textContent?: string | null; type?: string; matches(selector: string): boolean }>;

/** Composer text is carried over, the terminal's box has already sent its text, and a search is not work. */
const NOT_LOST = "[data-carried-draft], .xterm-helper-textarea, [type=search], [type=checkbox], [type=radio], [type=range], [type=file]";

const typed = new Set<TypedField>();

export function noteTypedField(field: unknown): void {
  const candidate = field as TypedField | null;
  if (typeof candidate?.matches === "function" && !candidate.matches(NOT_LOST)) typed.add(candidate);
}

/** A field the page has since removed still counts: its text may live on in the page's memory. */
export function typedTextWouldBeLost(): boolean {
  return [...typed].some((field) => (field.value ?? field.textContent ?? "") !== "");
}

const RELOADED_FOR_KEY = "cairn.reloaded-for-build";

export type UpdateReload = Readonly<{
  storage: Pick<Storage, "getItem" | "setItem">;
  draftsHoldUncarried: () => boolean;
  keepDrafts: (storage: Pick<Storage, "setItem">) => void;
  reload: () => void;
}>;

/** The one place that decides a page may reload itself: once per build, and only when nothing typed or attached is lost. */
export function reloadForBuild(revision: string, { storage, draftsHoldUncarried, keepDrafts, reload }: UpdateReload): boolean {
  if (typedTextWouldBeLost() || draftsHoldUncarried()) return false;
  try {
    if (storage.getItem(RELOADED_FOR_KEY) === revision) return false;
    storage.setItem(RELOADED_FOR_KEY, revision);
    keepDrafts(storage);
  } catch (error) {
    // Without storage nothing stops a second reload or carries the drafts.
    console.warn("page not reloaded for the new build", error);
    return false;
  }
  reload();
  return true;
}
