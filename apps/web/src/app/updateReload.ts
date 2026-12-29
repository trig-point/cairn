type WatchedField = Readonly<{
  isConnected?: boolean;
  value?: string;
  defaultValue?: string;
  textContent?: string | null;
  type?: string;
  tagName?: string;
  files?: Readonly<{ length: number }> | null;
  form?: unknown;
  matches(selector: string): boolean;
  closest?: (selector: string) => unknown;
}>;

const IGNORED = ".xterm-helper-textarea, [type=search], [type=checkbox], [type=radio], [type=range]";
const CARRIED = "[data-carried-draft], [data-carried-draft] *";
const RELOADED_FOR_KEY = "cairn.reloaded-for-build";

const changed = new Set<WatchedField>();
const initialValues = new WeakMap<object, string>();

const isField = (candidate: unknown): candidate is WatchedField => typeof (candidate as WatchedField | null)?.matches === "function";

const isWatched = (field: WatchedField): boolean => field.type === "file"
  || (!field.matches(IGNORED) && !field.matches(CARRIED)
    && (field.tagName?.toUpperCase() !== "SELECT" || field.form != null || field.closest?.("form") != null));

/** Records a field's starting value before the person edits it. */
export function noteFieldFocus(field: unknown): void {
  if (!isField(field) || field.type === "file" || field.type === "password" || !isWatched(field) || initialValues.has(field)) return;
  initialValues.set(field, field.value ?? field.textContent ?? "");
}

/** Records a field changed via input or change; password values are never stored. */
export function noteChangedField(field: unknown): void {
  if (!isField(field) || !isWatched(field)) return;
  if (field.type !== "file" && field.type !== "password" && !initialValues.has(field)) initialValues.set(field, field.defaultValue ?? "");
  changed.add(field);
}

/** Clears tracked DOM fields between isolated test cases. */
export function resetChangedFields(): void {
  changed.clear();
}

/** The one check asked at reload time: true when any open field, picked file, marked choice, or store work would be lost. */
export function isSomethingOpen(extraOpen?: () => boolean): boolean {
  if (typeof document !== "undefined" && document.querySelector("[data-unsent-work]") !== null) return true;
  for (const field of [...changed]) {
    if (field.isConnected === false) { changed.delete(field); continue; }
    if (field.type === "file") { if ((field.files?.length ?? 0) > 0) return true; continue; }
    const current = field.value ?? field.textContent ?? "";
    if (current.trim() !== "" && current !== (initialValues.get(field) ?? field.defaultValue ?? "")) return true;
  }
  return extraOpen?.() === true;
}

/** Keeps message-box text and reloads when the person clicks the build banner's Reload button. */
export function reloadWithDrafts(
  storage: Pick<Storage, "setItem">,
  keepDrafts: (storage: Pick<Storage, "setItem">) => void,
  reload: () => void,
): void {
  try {
    keepDrafts(storage);
  } catch (error) {
    console.warn("drafts not kept before reload", error);
  }
  reload();
}

export type UpdateReload = Readonly<{
  storage: Pick<Storage, "getItem" | "setItem">;
  isOpen: () => boolean;
  keepDrafts: (storage: Pick<Storage, "setItem">) => void;
  reload: () => void;
}>;

/** Decides whether the page may reload itself once for a build without losing open work. */
export function reloadForBuild(revision: string, { storage, isOpen, keepDrafts, reload }: UpdateReload): boolean {
  if (isSomethingOpen(isOpen)) return false;
  try {
    if (storage.getItem(RELOADED_FOR_KEY) === revision) return false;
    storage.setItem(RELOADED_FOR_KEY, revision);
    keepDrafts(storage);
  } catch (error) {
    console.warn("page not reloaded for the new build", error);
    return false;
  }
  reload();
  return true;
}
