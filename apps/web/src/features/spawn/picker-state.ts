import type { DirectoryListingMessage, DirectoryResolvedMessage } from "@cairn/contract";
import { ancestorDirectoryPaths, DIRECTORY_TREE_ROOT_ID } from "./directory-tree.ts";

export const DIRECTORY_PANEL_LABEL = "Choose working directory";

export type DirectoryPickerState = Readonly<{
  isOpen: boolean;
  currentPath: string;
  pathDraft: string;
  expandedItems: readonly string[];
  focusedItem: string | null;
  highlighted: number | null;
}>;

export type DirectoryPickerAction =
  | { readonly type: "open"; readonly path: string }
  | { readonly type: "close" }
  | { readonly type: "navigate"; readonly path: string }
  | { readonly type: "draft"; readonly text: string }
  | { readonly type: "expanded"; readonly items: readonly string[] }
  | { readonly type: "focus"; readonly item: string | null }
  | { readonly type: "highlight"; readonly step: 1 | -1; readonly count: number };

export const initialDirectoryPickerState: DirectoryPickerState = {
  isOpen: false,
  currentPath: DIRECTORY_TREE_ROOT_ID,
  pathDraft: "",
  expandedItems: [DIRECTORY_TREE_ROOT_ID],
  focusedItem: null,
  highlighted: null,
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
  // Elsewhere a backslash or a colon can be part of a folder's name.
  const onWindows = !("absolutePath" in listing) || /^(?:[A-Za-z]:|\\\\)/u.test(listing.absolutePath);
  if (typed.includes("/") || (onWindows && /\\|^[A-Za-z]:/u.test(typed))) return null;
  const prefix = typed.toLowerCase();
  const matches = listing.directories.filter((entry) => entry.name.toLowerCase().startsWith(prefix));
  return { matches, emptyNotice: matches.length === 0 ? `No folders start with "${typed}"` : null };
}

export function filterEnterTarget(matches: readonly DirectoryEntry[], highlighted: number | null): string | null {
  const chosen = highlighted === null ? undefined : matches[highlighted];
  return (chosen ?? (matches.length === 1 ? matches[0] : undefined))?.relativePath ?? null;
}

function steppedHighlight(highlighted: number | null, step: 1 | -1, count: number): number | null {
  if (count === 0) return null;
  if (highlighted === null) return step === 1 ? 0 : count - 1;
  return Math.min(count - 1, Math.max(0, highlighted + step));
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
      return { ...state, isOpen: false };
    case "navigate":
      return navigateTo(state, action.path);
    case "draft":
      return { ...state, pathDraft: action.text, highlighted: null };
    case "highlight":
      return { ...state, highlighted: steppedHighlight(state.highlighted, action.step, action.count) };
    case "expanded":
      return { ...state, expandedItems: action.items };
    case "focus":
      return { ...state, focusedItem: action.item };
  }
}
