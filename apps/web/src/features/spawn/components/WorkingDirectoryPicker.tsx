import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { DirectoryListingMessage } from "@cairn/contract";
import {
  asyncDataLoaderFeature,
  hotkeysCoreFeature,
  searchFeature,
  selectionFeature,
} from "@headless-tree/core";
import { useTree } from "@headless-tree/react";
import {
  createDirectoryTreeLoader,
  directoryPathLabel,
  directoryPathSegments,
  DIRECTORY_TREE_ROOT_ID,
  parentDirectoryPath,
  type DirectoryTreeNode,
} from "../directory-tree.ts";
import { useDirectoryResolution, useDirectoryState, useDirectoryTransport } from "../directory.ts";
import {
  DIRECTORY_PANEL_LABEL,
  directoryPickerReducer,
  filterKeyAction,
  folderFilterView,
  initialDirectoryPickerState,
  shouldOpenDirectoryPicker,
  checkingRecentFolder,
  currentRecentFolderChoice,
  spawnFolderValue,
  resolvedRecentFolder,
  type RecentFolderChoice,
  visibleRecentFolders,
  type DirectoryPickerAction,
  type DirectoryPickerState,
} from "../picker-state.ts";

const RECENT_FOLDER_REPLY_LIMIT_MS = 15_000;

type ResolveIntent = "validate" | "open" | "navigate" | "choose";

function reasonText(reason: string): string {
  switch (reason) {
    case "outside_root": return "The directory is outside the machine spawn root.";
    case "not_found": return "The directory was not found on the selected machine.";
    case "not_directory": return "The working directory is not a directory.";
    default: return "The working directory could not be resolved on the selected machine.";
  }
}

export function WorkingDirectoryPicker({
  machine,
  recentFolders = [],
  draftVersion,
  onCheckingFolder,
  value,
  disabled,
  canBrowse = true,
  unavailableReason = null,
  onChange,
  error,
  fieldId = "spawn-working-directory",
}: {
  readonly machine: string;
  readonly recentFolders?: readonly string[];
  readonly draftVersion?: object;
  readonly onCheckingFolder?: (checking: boolean) => void;
  readonly value: string;
  readonly disabled: boolean;
  readonly canBrowse?: boolean;
  readonly unavailableReason?: string | null;
  readonly onChange: (value: string) => void;
  readonly error: string | null;
  /** Set where a second picker is mounted on the page, so their labels stay apart. */
  readonly fieldId?: string;
}): React.JSX.Element {
  const directoryTransport = useDirectoryTransport();
  const [pickerState, dispatchPicker] = useReducer(directoryPickerReducer, initialDirectoryPickerState);
  const [resolveRequestId, setResolveRequestId] = useState<string | null>(null);
  const [resolveIntent, setResolveIntent] = useState<ResolveIntent>("validate");
  const recentChoice = useRef<RecentFolderChoice | null>(null);
  const resolveState = useDirectoryResolution(resolveRequestId);
  const directoryState = useDirectoryState(machine, pickerState.currentPath);
  useLayoutEffect(() => {
    const choice = resolveIntent === "choose" && !disabled
      ? currentRecentFolderChoice(recentChoice.current, machine, value, draftVersion, pickerState.awaitedRequestId)
      : null;
    onCheckingFolder?.(checkingRecentFolder(choice, resolveState?.kind));
  }, [disabled, draftVersion, machine, onCheckingFolder, pickerState.awaitedRequestId, resolveIntent, resolveState, value]);
  useLayoutEffect(() => () => onCheckingFolder?.(false), [onCheckingFolder]);
  useEffect(() => {
    if (resolveIntent !== "choose" || resolveState?.kind !== "pending") return;
    const timeout = window.setTimeout(() => {
      setResolveRequestId(null);
      dispatchPicker({ type: "await", requestId: null });
    }, RECENT_FOLDER_REPLY_LIMIT_MS);
    return () => window.clearTimeout(timeout);
  }, [resolveIntent, resolveRequestId, resolveState]);
  useLayoutEffect(() => {
    if (resolveIntent === "choose") {
      const choice = currentRecentFolderChoice(recentChoice.current, machine, value, draftVersion, pickerState.awaitedRequestId);
      if (choice === null || disabled) {
        setResolveRequestId(null);
        return;
      }
      if (resolveState?.kind !== "resolved") return;
      const path = resolvedRecentFolder(choice, resolveState.response);
      if (path !== null) {
        onChange(path);
        dispatchPicker({ type: "close" });
        setResolveRequestId(null);
      }
      return;
    }
    if (resolveState?.kind !== "resolved") return;
    const response = resolveState.response;
    const resolvedPath = "relativePath" in response ? response.relativePath : null;
    if (response.nodeId !== machine || (resolveIntent !== "validate" && pickerState.awaitedRequestId !== resolveRequestId)) {
      setResolveRequestId(null);
      return;
    }
    if (resolveIntent === "open" && shouldOpenDirectoryPicker(resolveRequestId, pickerState.awaitedRequestId, response)) {
      dispatchPicker({ type: "open", path: response.relativePath });
    } else if (resolveIntent === "navigate" && resolvedPath !== null) {
      dispatchPicker({ type: "navigate", path: resolvedPath });
    }
    // A miss keeps its request because dropping it would unmount the message it just produced.
    if (resolvedPath !== null) setResolveRequestId(null);
  }, [disabled, draftVersion, machine, onChange, pickerState.awaitedRequestId, resolveIntent, resolveRequestId, resolveState, value]);

  useEffect(() => {
    if (!pickerState.isOpen) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        dispatchPicker({ type: "close" });
        return;
      }
      if (event.key !== "Backspace" || event.target instanceof HTMLInputElement) return;
      const parentPath = parentDirectoryPath(pickerState.currentPath);
      if (parentPath === null) return;
      event.preventDefault();
      dispatchPicker({ type: "navigate", path: parentPath });
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [pickerState.currentPath, pickerState.isOpen]);

  const requestResolve = (path: string, intent: ResolveIntent): string | null => {
    const requestId = directoryTransport.resolveDirectory?.(machine, path) ?? null;
    if (intent === "choose") {
      recentChoice.current = { machine, value, draftVersion, requestId, path };
      onCheckingFolder?.(requestId !== null);
    }
    setResolveIntent(intent);
    dispatchPicker({ type: "await", requestId: intent === "validate" ? null : requestId });
    setResolveRequestId(requestId);
    return requestId;
  };

  const resolveTypedPath = (): void => {
    if (machine.length === 0 || value.trim().length === 0) return;
    requestResolve(spawnFolderValue(value, recentFolders), "validate");
  };

  const openPicker = (): void => {
    if (disabled || !canBrowse || machine.length === 0) return;
    if (value.trim().length === 0) {
      dispatchPicker({ type: "open", path: DIRECTORY_TREE_ROOT_ID });
      return;
    }
    // Opening is a move, so it has to come before the request it would otherwise drop.
    dispatchPicker({ type: "open", path: DIRECTORY_TREE_ROOT_ID });
    requestResolve(spawnFolderValue(value, recentFolders), "open");
  };

  const submitPathDraft = (): void => {
    const typedPath = pickerState.pathDraft.trim();
    // Moving folders empties the box, so Enter on an empty box must not move anywhere.
    if (typedPath.length === 0) return;
    requestResolve(typedPath, "navigate");
  };

  const chooseCurrent = (): void => {
    onChange(pickerState.currentPath);
    dispatchPicker({ type: "close" });
  };

  const currentListing = directoryState?.kind === "listing" ? directoryState.listing : undefined;
  const resolutionError = resolveState?.kind === "resolved" && "reason" in resolveState.response
    ? reasonText(resolveState.response.reason)
    : resolveState?.kind === "error" || resolveState?.kind === "unknown" ? resolveState.message : null;
  const listingError = directoryState?.kind === "error" || directoryState?.kind === "unknown" ? directoryState.message : null;

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-2 text-step--1 text-ink-2">
      <label htmlFor={fieldId}>working directory</label>
      <div className="flex gap-2">
        <input data-walk={fieldId} id={fieldId} className="min-w-0 pointer-coarse:min-w-[44px] flex-1 border border-border-strong bg-bg px-3 py-2 text-ink outline-accent" value={value} onChange={(changeEvent) => onChange(changeEvent.currentTarget.value)} disabled={disabled} placeholder={machine === "" ? "relative to the spawn root" : "/workspace/project"} onBlur={resolveTypedPath} />
        <button className="border border-border-strong px-3 py-2 text-ink" type="button" onClick={openPicker} disabled={disabled || machine.length === 0 || !canBrowse}>browse</button>
      </div>
      {unavailableReason === null ? null : <span className="text-step--1 text-caution" role="alert">{unavailableReason}</span>}
      {resolutionError === null ? null : <span data-walk="spawn-working-directory-error" className="text-step--1 text-caution" role="alert">{resolutionError}</span>}
      {error === null ? null : <span data-walk="spawn-working-directory-error" className="text-step--1 text-caution" role="alert">{error}</span>}
      {pickerState.isOpen ? (
        <DirectoryTreePanel
          key={machine}
          machine={machine}
          disabled={disabled}
          pickerState={pickerState}
          dispatchPicker={dispatchPicker}
          listingError={listingError}
          currentListing={currentListing}
          isListingPending={directoryState?.kind === "pending" || directoryState === undefined}
          onSubmitPathDraft={submitPathDraft}
          onChoose={chooseCurrent}
          recentFolders={visibleRecentFolders(pickerState.pathDraft, recentFolders)}
          onChooseRecent={(path) => requestResolve(path, "choose")}
        />
      ) : null}
    </div>
  );
}

function DirectoryTreePanel({
  machine,
  disabled,
  pickerState,
  dispatchPicker,
  listingError,
  currentListing,
  isListingPending,
  onSubmitPathDraft,
  onChoose,
  recentFolders,
  onChooseRecent,
}: {
  readonly machine: string;
  readonly disabled: boolean;
  readonly pickerState: DirectoryPickerState;
  readonly dispatchPicker: (action: DirectoryPickerAction) => void;
  readonly listingError: string | null;
  readonly currentListing: DirectoryListingMessage | undefined;
  readonly isListingPending: boolean;
  readonly onSubmitPathDraft: () => void;
  readonly onChoose: () => void;
  readonly recentFolders: readonly string[];
  readonly onChooseRecent: (path: string) => void;
}): React.JSX.Element {
  const directoryTransport = useDirectoryTransport();
  const knownNames = useRef(new Map<string, string>());
  const [loadFailures, setLoadFailures] = useState<ReadonlyMap<string, string>>(new Map());

  // The loader is memoised, so it reaches the current setter through a ref rather than a dependency.
  const reportLoadFailure = useRef<(itemId: string, message: string) => void>(() => undefined);
  reportLoadFailure.current = (itemId, message) => setLoadFailures(
    (previous) => previous.get(itemId) === message ? previous : new Map(previous).set(itemId, message),
  );

  const transportRef = useRef(directoryTransport);
  transportRef.current = directoryTransport;

  const dataLoader = useMemo(
    () => createDirectoryTreeLoader(
      () => transportRef.current,
      machine,
      knownNames.current,
      (itemId, message) => reportLoadFailure.current(itemId, message),
    ),
    [machine],
  );

  // headless-tree rebuilds the tree whenever the expanded array's identity changes, so a fresh
  // array every render triggers an infinite render loop rather than a wasted pass.
  const treeState = useMemo(
    () => ({ expandedItems: [...pickerState.expandedItems], focusedItem: pickerState.focusedItem }),
    [pickerState.expandedItems, pickerState.focusedItem],
  );

  const tree = useTree<DirectoryTreeNode>({
    rootItemId: DIRECTORY_TREE_ROOT_ID,
    dataLoader,
    state: treeState,
    setExpandedItems: (items) => dispatchPicker({
      type: "expanded",
      items: typeof items === "function" ? items([...pickerState.expandedItems]) : items,
    }),
    setFocusedItem: (item) => dispatchPicker({
      type: "focus",
      item: typeof item === "function" ? item(pickerState.focusedItem) : item,
    }),
    getItemName: (item) => item.getItemData()?.name ?? "",
    isItemFolder: () => true,
    createLoadingItemData: () => ({ name: "loading...", relativePath: DIRECTORY_TREE_ROOT_ID }),
    onPrimaryAction: (item) => dispatchPicker({ type: "navigate", path: item.getId() }),
    features: [asyncDataLoaderFeature, selectionFeature, hotkeysCoreFeature, searchFeature],
  });

  const parentPath = parentDirectoryPath(pickerState.currentPath);
  const loadFailure = listingError ?? loadFailures.get(pickerState.currentPath) ?? null;
  const filter = folderFilterView({
    draft: pickerState.pathDraft,
    listing: currentListing,
    unavailable: isListingPending || loadFailure !== null,
  });
  const highlightedRow = useRef<HTMLButtonElement>(null);
  useEffect(() => highlightedRow.current?.scrollIntoView({ block: "nearest" }), [pickerState.highlighted]);

  const handleBoxKey = (keyEvent: React.KeyboardEvent<HTMLInputElement>): void => {
    const action = filterKeyAction({
      key: keyEvent.key,
      isComposing: keyEvent.nativeEvent.isComposing,
      filter,
      highlighted: pickerState.highlighted,
      draft: pickerState.pathDraft,
    });
    if (action === null) return;
    keyEvent.preventDefault();
    if (action.type === "submit") onSubmitPathDraft();
    else dispatchPicker(action);
  };

  return (
    <section data-walk="spawn-working-directory-panel" className="grid gap-2 border border-border bg-bg p-3" aria-label={DIRECTORY_PANEL_LABEL}>
      <header className="flex items-center justify-between gap-3">
        <strong className="text-ink">{machine}</strong>
        <button data-walk="spawn-working-directory-close" type="button" className="text-ink-2 underline" onClick={() => dispatchPicker({ type: "close" })} disabled={disabled}>close</button>
      </header>
      <div className="flex flex-wrap items-center gap-2">
        <button data-walk="spawn-working-directory-up" type="button" className="border border-border-strong px-2 py-1 text-ink-2" onClick={() => { if (parentPath !== null) dispatchPicker({ type: "navigate", path: parentPath }); }} disabled={disabled || parentPath === null}>up one level</button>
        <nav data-walk="spawn-working-directory-path" aria-label="Current directory path" className="flex flex-wrap items-center gap-1">
          {directoryPathSegments(pickerState.currentPath).map((segment, segmentIndex) => (
            <span key={segment.path} className="flex items-center gap-1">
              {segmentIndex === 0 ? null : <span aria-hidden="true" className="text-ink-3">/</span>}
              <button type="button" className="text-ink-2 underline" onClick={() => dispatchPicker({ type: "navigate", path: segment.path })} disabled={disabled}>{segment.label}</button>
            </span>
          ))}
        </nav>
      </div>
      <input
        data-walk="spawn-working-directory-path-input"
        aria-label="Type a directory path"
        className="min-w-0 pointer-coarse:min-w-[44px] border border-border-strong bg-bg px-2 py-1 text-ink outline-accent"
        value={pickerState.pathDraft}
        disabled={disabled}
        placeholder="type a name or a path"
        onChange={(changeEvent) => dispatchPicker({ type: "draft", text: changeEvent.currentTarget.value })}
        onKeyDown={handleBoxKey}
      />
      {tree.isSearchOpen() ? <input {...tree.getSearchInputElementProps()} aria-label="Find a directory by name" className="min-w-0 pointer-coarse:min-w-[44px] border border-border-strong bg-bg px-2 py-1 text-ink" /> : null}
      {isListingPending || currentListing === undefined ? <span role="status">Loading directories...</span> : null}
      {loadFailure === null ? null : <span role="alert" className="text-caution">{loadFailure}</span>}
      {currentListing?.truncated ? <span className="text-step--1 text-caution" role="status">This directory is truncated. Hidden children are not shown.</span> : null}
      {recentFolders.length === 0 ? null : (
        <section aria-label="Recent folders" className="grid min-w-0 gap-px">
          <span className="text-ink-3">Recent folders</span>
          {recentFolders.map((path) => (
            <button className="min-w-0 break-all pl-1 text-left text-ink-2" key={path} type="button" disabled={disabled} onClick={() => onChooseRecent(path)}>{path}</button>
          ))}
        </section>
      )}
      {filter === null ? <div {...tree.getContainerProps("Directories")} className="grid max-h-64 gap-px overflow-auto">
        {tree.getItems().map((item) => (
          <button
            {...item.getProps()}
            data-walk="spawn-working-directory-row"
            key={item.getKey()}
            type="button"
            disabled={disabled}
            className={`flex items-center gap-1 text-left text-ink-2 ${item.isFocused() ? "bg-surface text-ink" : ""}`}
            style={{ paddingInlineStart: `${String(item.getItemMeta().level * 12 + 4)}px` }}
          >
            <span aria-hidden="true" className="text-ink-3">{item.isExpanded() ? "v" : ">"}</span>
            {item.isLoading() ? "loading..." : item.getItemName()}
          </button>
        ))}
      </div> : filter.emptyNotice !== null ? <span role="status">{filter.emptyNotice}</span> : (
        <div role="listbox" aria-label="Directories" className="grid max-h-64 gap-px overflow-auto">
          {filter.matches.map((match) => (
            <button
              ref={match.relativePath === pickerState.highlighted ? highlightedRow : undefined}
              role="option"
              aria-selected={match.relativePath === pickerState.highlighted}
              data-walk="spawn-working-directory-row"
              key={match.relativePath}
              type="button"
              disabled={disabled}
              className={`flex items-center gap-1 text-left text-ink-2 ${match.relativePath === pickerState.highlighted ? "border-accent! text-ink" : ""}`}
              style={{ paddingInlineStart: "4px" }}
              onClick={() => dispatchPicker({ type: "navigate", path: match.relativePath })}
            >
              <span aria-hidden="true" className="text-ink-3">{">"}</span>
              {match.name}
            </button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span data-walk="spawn-working-directory-current" className="text-ink-3">{directoryPathLabel(pickerState.currentPath)}</span>
        <button data-walk="spawn-working-directory-choose" type="button" className="bg-accent px-3 py-2 text-surface" onClick={onChoose} disabled={disabled}>use this folder</button>
      </div>
    </section>
  );
}
