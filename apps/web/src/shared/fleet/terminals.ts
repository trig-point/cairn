import { createContext, useContext, useSyncExternalStore } from "react";
import { DisplayHold, useDisplayHold } from "./displayHold.ts";
import type { TerminalListMessage, TerminalOpenMessage } from "@cairn/contract";
import type { PaneRecentTransportContextValue } from "../../features/recent-history/index.ts";
import type { MachineFeed } from "./model.ts";

export type Terminal = TerminalListMessage["terminals"][number];
type TerminalOpenFields = Pick<TerminalOpenMessage, "nodeId" | "workingDirectory" | "label">;
/** Absent until the sidecar has listed for a signed-in operator, so nobody else gets a group. */
export type TerminalView = Readonly<{ terminals: readonly Terminal[]; problem?: string; denied?: true }> | undefined;

/** Both requests answer null when done, and otherwise the words to show. */
export interface TerminalClient {
  subscribe: (listener: () => void) => () => void;
  view: () => TerminalView;
  open: (fields: TerminalOpenFields) => Promise<string | null>;
  close: (id: string, stopUpdate?: true) => Promise<string | null>;
  /** A terminal's scrollback, kept apart from the agents' panes and keyed by its ID as the pane. */
  recent: PaneRecentTransportContextValue;
}

export const terminalName = (terminal: Terminal): string => terminal.label === "" ? terminal.folder : terminal.label;

/** A machine that has listed no action yet has not said whether it takes terminals. */
export function needsTerminalUpdate(feed: MachineFeed | undefined): boolean {
  return feed?.feed === "live" && (feed.actionCapabilities?.length ?? 0) > 0 && feed.terminals !== true;
}

const TerminalContext = createContext<TerminalClient | undefined>(undefined);
export const TerminalProvider = TerminalContext.Provider;
export const useTerminalClient = (): TerminalClient | undefined => useContext(TerminalContext);

const noSubscription = () => () => undefined;
const noView = () => undefined;

export function useTerminalView(): TerminalView {
  const client = useTerminalClient();
  const view = client?.view ?? noView;
  return useSyncExternalStore(client?.subscribe ?? noSubscription, view, view);
}

const displayHolds = new WeakMap<TerminalClient, DisplayHold<NonNullable<TerminalView>>>();

export function useTerminalDisplayView(): Readonly<{ value: TerminalView; held: boolean }> {
  const client = useTerminalClient();
  const view = useTerminalView();
  let shared = client === undefined ? undefined : displayHolds.get(client);
  if (client !== undefined && shared === undefined) {
    shared = new DisplayHold<NonNullable<TerminalView>>();
    displayHolds.set(client, shared);
  }
  return useDisplayHold(view, shared);
}
