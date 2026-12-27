import { createContext, useContext, useSyncExternalStore } from "react";
import { machineUpdateOutcome, type MachineUpdateRun } from "@cairn/contract";
import { create } from "zustand";
import type { MachineFeed } from "./model.ts";

/** Absent until the host has listed the updates once. A lost connection keeps the last list on screen. */
export type MachineUpdateView = Readonly<{ connected: boolean; runs: readonly MachineUpdateRun[]; problem?: string }> | undefined;

/** Each request answers its result, or the words to show. */
export interface MachineUpdateClient {
  subscribe: (listener: () => void) => () => void;
  view: () => MachineUpdateView;
  /** `endedRunId` names the ended run that the page showed at the click; without it an earlier run is answered. */
  run: (nodeId: string, build: string, endedRunId: string | undefined) => Promise<MachineUpdateRun | string>;
  output: (nodeId: string) => Promise<Readonly<{ runId: string; output: string }> | string>;
}

const MachineUpdateContext = createContext<MachineUpdateClient | undefined>(undefined);
export const MachineUpdateProvider = MachineUpdateContext.Provider;
export const useMachineUpdateClient = (): MachineUpdateClient | undefined => useContext(MachineUpdateContext);

const noSubscription = () => () => undefined;
const noView = () => undefined;

export function useMachineUpdateView(): MachineUpdateView {
  const client = useMachineUpdateClient();
  const view = client?.view ?? noView;
  return useSyncExternalStore(client?.subscribe ?? noSubscription, view, view);
}

export type UpdatableMachine = Readonly<{
  [Key in "machine" | "feed" | "unavailable" | "actionCapabilities" | "updateCommand" | "updateBuild" | "updateBlocked" | "hostUpdate"]?: MachineFeed[Key] | undefined;
}>;

/** What one machine offers now. The host alone decides, and names why there is no Update. */
export function updateOffer(feed: UpdatableMachine | undefined, run: MachineUpdateRun | undefined): "run" | "copy" | undefined {
  if (feed?.updateCommand === undefined || feed.updateBlocked === "updating") return undefined;
  // This page's own list can be ahead of the machine's status.
  if (run !== undefined && machineUpdateOutcome(run) === "unfinished") return undefined;
  return feed.feed === "live" && feed.updateBlocked === undefined && feed.actionCapabilities?.includes("terminal.run") === true ? "run" : "copy";
}

type Seen = Readonly<Record<string, string>>;
const SEEN_KEY = "cairn.machine-updates-seen";

function savedSeen(): Seen {
  if (typeof window === "undefined") return {};
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}");
    return typeof saved === "object" && saved !== null ? saved as Seen : {};
  } catch (error: unknown) {
    console.warn("Saved updates could not be read", error);
    return {};
  }
}

/** Per browser: the run of each machine that was seen going. */
export const useSeenUpdates = create<Readonly<{ seen: Seen; see: (nodeId: string, runId: string) => void }>>()((set, get) => ({
  seen: savedSeen(),
  see(nodeId, runId) {
    // Another tab may have written since this one read.
    const seen = { ...get().seen, ...savedSeen(), [nodeId]: runId };
    set({ seen });
    try {
      localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
    } catch (error: unknown) {
      console.warn("Seen updates could not be saved", error);
    }
  },
}));

/** A finished update reads "Updated" only where it was seen going, so a new browser does not list every old one. */
export function isUpdateShown(run: MachineUpdateRun, seenRunId: string | undefined): boolean {
  return machineUpdateOutcome(run) !== "updated" || seenRunId === run.id;
}

/** A failure goes once the host has no update for its machine, as after an update by the copied command. */
export function isFailureOver(run: MachineUpdateRun, feed: UpdatableMachine | undefined): boolean {
  return machineUpdateOutcome(run) === "failed" && feed?.updateCommand === undefined;
}

/** The machines whose line says how an update stands. */
export function useShownUpdates(feeds: readonly MachineFeed[]): ReadonlySet<string> {
  const view = useMachineUpdateView();
  const seen = useSeenUpdates((state) => state.seen);
  return new Set(view?.runs.filter((run) => isUpdateShown(run, seen[run.nodeId]) && !isFailureOver(run, feeds.find((feed) => feed.machine === run.nodeId))).map(({ nodeId }) => nodeId));
}
