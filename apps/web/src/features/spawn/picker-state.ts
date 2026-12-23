import type { DirectoryResolvedMessage } from "@cairn/contract";
import { ancestorDirectoryPaths, DIRECTORY_TREE_ROOT_ID } from "./directory-tree.ts";

export const DIRECTORY_PANEL_LABEL = "Choose working directory";

export type DirectoryPickerState = Readonly<{
  isOpen: boolean;
  currentPath: string;
  pathDraft: string;
  expandedItems: readonly string[];
  focusedItem: string | null;
}>;

export type DirectoryPickerAction =
  | { readonly type: "open"; readonly path: string }
  | { readonly type: "close" }
  | { readonly type: "navigate"; readonly path: string }
  | { readonly type: "draft"; readonly text: string }
  | { readonly type: "expanded"; readonly items: readonly string[] }
  | { readonly type: "focus"; readonly item: string | null };

export const initialDirectoryPickerState: DirectoryPickerState = {
  isOpen: false,
  currentPath: DIRECTORY_TREE_ROOT_ID,
  pathDraft: "",
  expandedItems: [DIRECTORY_TREE_ROOT_ID],
  focusedItem: null,
};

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
    pathDraft: path,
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
      return { ...state, pathDraft: action.text };
    case "expanded":
      return { ...state, expandedItems: action.items };
    case "focus":
      return { ...state, focusedItem: action.item };
  }
}
