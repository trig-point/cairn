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

/** Carried drafts survive the reload; terminal input and search/toggle controls are not unsent forms. */
const IGNORED_FIELD = ".xterm-helper-textarea, [type=search], [type=checkbox], [type=radio], [type=range]";
const CARRIED_FIELD = "[data-carried-draft], [data-carried-draft] *";

const changed = new Set<WatchedField>();
const initialValues = new WeakMap<object, string>();

function isField(candidate: unknown): candidate is WatchedField {
  return typeof (candidate as WatchedField | null)?.matches === "function";
}

function isWatchedSelect(field: WatchedField): boolean {
  return field.tagName?.toUpperCase() !== "SELECT" || field.form != null || field.closest?.("form") != null;
}

function isWatchedField(field: WatchedField): boolean {
  if (field.type === "file") return true;
  return !field.matches(IGNORED_FIELD) && !field.matches(CARRIED_FIELD) && isWatchedSelect(field);
}

/** Records a field's starting value before the person edits it. */
export function noteFieldFocus(field: unknown): void {
  if (!isField(field) || field.type === "file" || !isWatchedField(field) || initialValues.has(field)) return;
  initialValues.set(field, field.value ?? field.textContent ?? "");
}

/** Records a field the person changed via input or change; password values are never stored. */
export function noteChangedField(field: unknown): void {
  if (!isField(field) || !isWatchedField(field)) return;
  if (field.type !== "file" && !initialValues.has(field)) {
    initialValues.set(field, field.defaultValue ?? "");
  }
  changed.add(field);
}

/** Clears tracked DOM fields between isolated test cases. */
export function resetChangedFields(): void {
  changed.clear();
}

/** True when any still-mounted changed field holds unsent text, a password, or a picked file. */
export function changedFieldsHoldUnsentWork(): boolean {
  for (const field of [...changed]) {
    if (field.isConnected === false) {
      changed.delete(field);
      continue;
    }
    if (field.type === "file") {
      if ((field.files?.length ?? 0) > 0) return true;
      continue;
    }
    const current = field.value ?? field.textContent ?? "";
    if (current.trim() === "") continue;
    if (current !== (initialValues.get(field) ?? field.defaultValue ?? "")) return true;
  }
  return false;
}

const RELOADED_FOR_KEY = "cairn.reloaded-for-build";

export type UpdateReload = Readonly<{
  storage: Pick<Storage, "getItem" | "setItem">;
  hasUncarriedWork: () => boolean;
  keepDrafts: (storage: Pick<Storage, "setItem">) => void;
  reload: () => void;
}>;

/** Decides whether the page may reload itself once for a build without losing unsent work. */
export function reloadForBuild(
  revision: string,
  { storage, hasUncarriedWork, keepDrafts, reload }: UpdateReload,
): boolean {
  if (changedFieldsHoldUnsentWork() || hasUncarriedWork()) return false;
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
