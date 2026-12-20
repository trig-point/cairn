import type { DirectoryListingMessage } from "@cairn/contract";
import type { TreeDataLoader } from "@headless-tree/core";
import type { DirectoryTransportContextValue } from "./directory.ts";

export const DIRECTORY_TREE_ROOT_ID = "";

export interface DirectoryTreeNode {
  readonly name: string;
  readonly relativePath: string;
}

export interface DirectoryPathSegment {
  readonly label: string;
  readonly path: string;
}

/** Empty and "." parts are dropped so a connector alias such as "a//b" or "./a" still reads as a path. */
export function directoryPathSegments(relativePath: string): ReadonlyArray<DirectoryPathSegment> {
  const parts = relativePath.split("/").filter((part) => part.length > 0 && part !== ".");
  const segments: DirectoryPathSegment[] = [{ label: "root", path: DIRECTORY_TREE_ROOT_ID }];
  let accumulated = "";
  for (const part of parts) {
    accumulated = accumulated.length === 0 ? part : `${accumulated}/${part}`;
    segments.push({ label: part, path: accumulated });
  }
  return segments;
}

export function parentDirectoryPath(relativePath: string): string | null {
  const segments = directoryPathSegments(relativePath);
  if (segments.length < 2) return null;
  return segments[segments.length - 2]?.path ?? DIRECTORY_TREE_ROOT_ID;
}

export function ancestorDirectoryPaths(relativePath: string): ReadonlyArray<string> {
  return directoryPathSegments(relativePath).map((segment) => segment.path);
}

export function directoryPathLabel(relativePath: string): string {
  return directoryPathSegments(relativePath).map((segment) => segment.label).join(" / ");
}

export function directoryTreeNodeName(relativePath: string): string {
  const segments = directoryPathSegments(relativePath);
  return segments[segments.length - 1]?.label ?? "root";
}

/**
 * The transport answers a listing through a subscribable store rather than a promise, so the
 * settle check runs once up front for a reply the store already holds.
 */
function requestDirectoryListing(
  transport: DirectoryTransportContextValue,
  machine: string,
  relativePath: string,
): Promise<DirectoryListingMessage> {
  return new Promise((resolve, reject) => {
    let unsubscribe: (() => void) | null = null;
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      const state = transport.store.get(machine, relativePath);
      if (state === undefined || state.kind === "pending") return;
      settled = true;
      unsubscribe?.();
      if (state.kind === "listing") resolve(state.listing);
      else reject(new Error(state.message));
    };
    unsubscribe = transport.store.subscribe(settle);
    const requestId = transport.listDirectory(machine, relativePath);
    settle();
    if (settled || requestId !== null) return;
    settled = true;
    unsubscribe();
    reject(new Error("Browsing is not available on this machine."));
  });
}

/**
 * The transport arrives as a getter because a caller that rebuilds its context value would
 * otherwise replace this loader and restart every fetch the tree has already made.
 */
export function createDirectoryTreeLoader(
  readTransport: () => DirectoryTransportContextValue,
  machine: string,
  knownNames: Map<string, string>,
  onLoadFailure: (itemId: string, message: string) => void,
): TreeDataLoader<DirectoryTreeNode> {
  return {
    getItem: (itemId: string): DirectoryTreeNode => ({
      name: knownNames.get(itemId) ?? directoryTreeNodeName(itemId),
      relativePath: itemId,
    }),
    getChildren: async (itemId: string): Promise<string[]> => {
      try {
        const listing = await requestDirectoryListing(readTransport(), machine, itemId);
        for (const directory of listing.directories) knownNames.set(directory.relativePath, directory.name);
        return listing.directories.map((directory) => directory.relativePath);
      } catch (loadError: unknown) {
        // An empty array would read as an empty folder, so the caller reports the failure instead.
        onLoadFailure(itemId, loadError instanceof Error ? loadError.message : String(loadError));
        return [];
      }
    },
  };
}
