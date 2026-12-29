import { hasUnsentWork as registeredUnsentWork } from "../shared/unsentWork.ts";

const RELOADED_FOR_KEY = "cairn.reloaded-for-build";

export type UpdateReload = Readonly<{
  storage: Pick<Storage, "getItem" | "setItem">;
  hasUnsentWork?: () => boolean;
  keepDrafts: (storage: Pick<Storage, "setItem">) => void;
  reload: () => void;
}>;

/** The one place that decides a page may reload itself: once per build, and only when no registered unsent work is lost. */
export function reloadForBuild(
  revision: string,
  { storage, hasUnsentWork = registeredUnsentWork, keepDrafts, reload }: UpdateReload,
): boolean {
  if (hasUnsentWork()) return false;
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
