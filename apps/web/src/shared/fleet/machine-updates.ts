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
  run: (nodeId: string, endedRunId: string | undefined) => Promise<MachineUpdateRun | string>;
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
  [Key in "machine" | "feed" | "unavailable" | "actionCapabilities" | "updateCommand" | "hostUpdate"]?: MachineFeed[Key] | undefined;
}>;

/** What one machine offers now. The host alone decides whether there is a command at all. */
export function updateOffer(feed: UpdatableMachine | undefined, run: MachineUpdateRun | undefined): "run" | "copy" | undefined {
  if (feed?.updateCommand === undefined) return undefined;
  const outcome = run === undefined ? undefined : machineUpdateOutcome(run);
  if (outcome === "unfinished") return undefined;
  // A refused machine sends no report, so its update would wait forever.
  if (outcome === "waiting" && feed.unavailable !== "version-mismatch") return undefined;
  return feed.feed === "live" && feed.actionCapabilities?.includes("terminal.run") === true ? "run" : "copy";
}

/** What a dismissal hid: a row that waited for the machine's report, or an ended one. False for a row only seen. */
type Dismissed = false | "waiting" | "ended";
type Mark = Readonly<{ runId: string; dismissed: Dismissed }>;
type Marks = Readonly<Record<string, Mark>>;
const MARKS_KEY = "cairn.machine-updates";

function savedMarks(): Marks {
  if (typeof window === "undefined") return {};
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(MARKS_KEY) ?? "{}");
    return typeof saved === "object" && saved !== null ? saved as Marks : {};
  } catch (error: unknown) {
    console.warn("Saved update rows could not be read", error);
    return {};
  }
}

/** Per browser: which update rows were seen or dismissed, and which terminal is open in the panel. */
export const useUpdatePanel = create<Readonly<{
  marks: Marks;
  openRunId: string | undefined;
  open: (runId: string | undefined) => void;
  mark: (nodeId: string, runId: string, dismissed: Dismissed) => void;
}>>()((set, get) => ({
  marks: savedMarks(),
  openRunId: undefined,
  open: (openRunId) => set({ openRunId }),
  mark(nodeId, runId, dismissed) {
    // Another tab may have dismissed a row since this one read them.
    const saved = savedMarks();
    const earlier = saved[nodeId];
    // Seeing a run never takes back its dismissal in another tab.
    const kept = dismissed === false && earlier?.runId === runId ? earlier : { runId, dismissed };
    const marks = { ...get().marks, ...saved, [nodeId]: kept };
    set({ marks });
    try {
      localStorage.setItem(MARKS_KEY, JSON.stringify(marks));
    } catch (error: unknown) {
      console.warn("Update rows could not be saved", error);
    }
  },
}));

/** A finished update shows only where it was seen going, so a new browser does not list every old one. */
export function isUpdateShown(run: MachineUpdateRun, mark: Mark | undefined): boolean {
  const outcome = machineUpdateOutcome(run);
  if (outcome === "unfinished") return true;
  const own = mark?.runId === run.id ? mark : undefined;
  // A failure that comes after its waiting row was dismissed is news.
  if (outcome === "failed") return own?.dismissed !== "ended";
  return own === undefined ? outcome === "waiting" : own.dismissed === false;
}
