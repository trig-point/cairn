import type { DirectoryListingMessage, DirectoryResolvedMessage } from "@cairn/contract";
import { ancestorDirectoryPaths, DIRECTORY_TREE_ROOT_ID } from "./directory-tree.ts";

export const DIRECTORY_PANEL_LABEL = "Choose working directory";

export type DirectoryPickerState = Readonly<{
  isOpen: boolean;
  currentPath: string;
  pathDraft: string;
  expandedItems: readonly string[];
  focusedItem: string | null;
  highlighted: string | null;
  awaitedRequestId: string | null;
}>;

export type DirectoryPickerAction =
  | { readonly type: "open"; readonly path: string }
  | { readonly type: "close" }
  | { readonly type: "navigate"; readonly path: string }
  | { readonly type: "draft"; readonly text: string }
  | { readonly type: "expanded"; readonly items: readonly string[] }
  | { readonly type: "focus"; readonly item: string | null }
  | { readonly type: "highlight"; readonly step: 1 | -1; readonly paths: readonly string[] }
  | { readonly type: "await"; readonly requestId: string | null };

export const initialDirectoryPickerState: DirectoryPickerState = {
  isOpen: false,
  currentPath: DIRECTORY_TREE_ROOT_ID,
  pathDraft: "",
  expandedItems: [DIRECTORY_TREE_ROOT_ID],
  focusedItem: null,
  highlighted: null,
  awaitedRequestId: null,
};

type DirectoryEntry = DirectoryListingMessage["directories"][number];

export type FolderFilterView = Readonly<{
  matches: readonly DirectoryEntry[];
  emptyNotice: string | null;
}>;

/** Null leaves the list as it is: nothing typed, a path typed, or no listing to filter. */
export function folderFilterView({ draft, listing, unavailable }: {
  readonly draft: string;
  readonly listing: DirectoryListingMessage | undefined;
  readonly unavailable: boolean;
}): FolderFilterView | null {
  const typed = draft.trim();
  if (typed.length === 0 || unavailable || listing === undefined) return null;
  if (/[/\\]|^[A-Za-z]:/u.test(typed)) return null;
  const prefix = typed.toLowerCase();
  const matches = listing.directories.filter((entry) => entry.name.toLowerCase().startsWith(prefix));
  return { matches, emptyNotice: matches.length === 0 ? `No folders start with "${typed}"` : null };
}

export function filterEnterTarget(
  matches: readonly DirectoryEntry[],
  highlighted: string | null,
  draft: string,
): string | null {
  const typed = draft.trim();
  const chosen = matches.find((entry) => entry.relativePath === highlighted)
    ?? matches.find((entry) => entry.name === typed)
    ?? matches.find((entry) => entry.name.toLowerCase() === typed.toLowerCase())
    ?? (matches.length === 1 ? matches[0] : undefined);
  return chosen?.relativePath ?? null;
}

/** What a key in the box does; null leaves the key to the box. */
export function filterKeyAction({ key, isComposing, filter, highlighted, draft }: {
  readonly key: string;
  readonly isComposing: boolean;
  readonly filter: FolderFilterView | null;
  readonly highlighted: string | null;
  readonly draft: string;
}): Extract<DirectoryPickerAction, { readonly type: "highlight" | "navigate" }> | { readonly type: "submit" } | null {
  // These keys belong to the input method until it has finished the word.
  if (isComposing) return null;
  if (filter !== null && (key === "ArrowDown" || key === "ArrowUp")) {
    return { type: "highlight", step: key === "ArrowDown" ? 1 : -1, paths: filter.matches.map((entry) => entry.relativePath) };
  }
  if (key !== "Enter") return null;
  const target = filter === null ? null : filterEnterTarget(filter.matches, highlighted, draft);
  return target === null ? { type: "submit" } : { type: "navigate", path: target };
}

function steppedHighlight(highlighted: string | null, step: 1 | -1, paths: readonly string[]): string | null {
  const from = highlighted === null ? -1 : paths.indexOf(highlighted);
  const next = from === -1
    ? (step === 1 ? 0 : paths.length - 1)
    : Math.min(paths.length - 1, Math.max(0, from + step));
  return paths[next] ?? null;
}

export function visibleRecentFolders(draft: string, paths: readonly string[]): readonly string[] {
  return draft.length === 0 ? paths : [];
}

export type RecentFolderChoice = Readonly<{
  machine: string; value: string; draftVersion: object | undefined; requestId: string | null; path: string;
}>;

export function currentRecentFolderChoice(
  choice: RecentFolderChoice | null, machine: string, value: string, draftVersion: object | undefined, requestId: string | null,
): RecentFolderChoice | null {
  return choice !== null && requestId !== null && choice.requestId === requestId
    && choice.machine === machine && choice.value === value && choice.draftVersion === draftVersion ? choice : null;
}

export function resolvedRecentFolder(choice: RecentFolderChoice, response: DirectoryResolvedMessage): string | null {
  return choice.machine === response.nodeId && choice.requestId === response.requestId
    && "relativePath" in response ? choice.path : null;
}

export function checkingRecentFolder(choice: RecentFolderChoice | null, status: string | undefined): boolean {
  return choice !== null && status === "pending";
}

export function spawnFolderValue(value: string, offered: readonly string[] = []): string {
  return offered.includes(value) ? value : value.trim();
}

export function recentLanesLoading(pending: boolean, fetching: boolean): boolean {
  return pending || fetching;
}

export function shouldOpenDirectoryPicker(
  resolveRequestId: string | null,
  pickerRequestId: string | null,
  response: DirectoryResolvedMessage,
): response is Extract<DirectoryResolvedMessage, { readonly relativePath: string }> {
  return pickerRequestId !== null
    && pickerRequestId === resolveRequestId
    && "relativePath" in response;
}

/** The identity of an unchanged array is load-bearing: headless-tree rebuilds the tree when it changes. */
function withAncestorsExpanded(expandedItems: readonly string[], path: string): readonly string[] {
  const missing = ancestorDirectoryPaths(path).filter((ancestor) => !expandedItems.includes(ancestor));
  return missing.length === 0 ? expandedItems : [...expandedItems, ...missing];
}

function navigateTo(state: DirectoryPickerState, path: string): DirectoryPickerState {
  return {
    ...state,
    currentPath: path,
    pathDraft: "",
    highlighted: null,
    awaitedRequestId: null,
    expandedItems: withAncestorsExpanded(state.expandedItems, path),
    focusedItem: path,
  };
}

export function directoryPickerReducer(
  state: DirectoryPickerState,
  action: DirectoryPickerAction,
): DirectoryPickerState {
  switch (action.type) {
    case "open":
      return { ...navigateTo(state, action.path), isOpen: true };
    case "close":
      return { ...state, isOpen: false, awaitedRequestId: null };
    case "navigate":
      return navigateTo(state, action.path);
    case "draft":
      return { ...state, pathDraft: action.text, highlighted: null, awaitedRequestId: null };
    case "highlight":
      return { ...state, highlighted: steppedHighlight(state.highlighted, action.step, action.paths) };
    case "await":
      return { ...state, awaitedRequestId: action.requestId };
    case "expanded":
      return { ...state, expandedItems: action.items };
    case "focus":
      return { ...state, focusedItem: action.item };
  }
}
