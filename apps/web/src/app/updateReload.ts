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

/** True when any still-mounted changed field holds unsent text, a password, a picked file, or a marked choice. */
export function changedFieldsHoldUnsentWork(hasMarker = (): boolean => typeof document !== "undefined" && document.querySelector("[data-unsent-work]") !== null): boolean {
  if (hasMarker()) return true;
  for (const field of [...changed]) {
    if (field.isConnected === false) { changed.delete(field); continue; }
    if (field.type === "file") { if ((field.files?.length ?? 0) > 0) return true; continue; }
    const current = field.value ?? field.textContent ?? "";
    if (current.trim() !== "" && current !== (initialValues.get(field) ?? field.defaultValue ?? "")) return true;
  }
  return false;
}

export type UpdateReload = Readonly<{
  storage: Pick<Storage, "getItem" | "setItem">;
  hasUncarriedWork: () => boolean;
  keepDrafts: (storage: Pick<Storage, "setItem">) => void;
  reload: () => void;
}>;

/** Decides whether the page may reload itself once for a build without losing unsent work. */
export function reloadForBuild(revision: string, { storage, hasUncarriedWork, keepDrafts, reload }: UpdateReload): boolean {
  if (changedFieldsHoldUnsentWork() || hasUncarriedWork()) return false;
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
