import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { machineUpdateOutcome, type MachineUpdateRun, isFailureOver, updateOffered } from "@cairn/contract";
import { create } from "zustand";
import type { MachineFeed } from "./model.ts";

/** How long a completed "Updated" confirmation stays visible before clearing automatically. */
export const UPDATED_NOTICE_TTL_MS = 5 * 60 * 1000;

/** Absent until the host has listed the updates once. A lost connection keeps the last list on screen. */
export type MachineUpdateView = Readonly<{ connected: boolean; runs: readonly MachineUpdateRun[]; problem?: string }> | undefined;

/** Each request answers its result, or the words to show. */
export interface MachineUpdateClient {
  subscribe: (listener: () => void) => () => void;
  view: () => MachineUpdateView;
  /** `endedRunId` names the ended run that the page showed at the click; without it an earlier run is answered. */
  run: (nodeId: string, build: string, endedRunId: string | undefined) => Promise<MachineUpdateRun | string>;
  /** Runs the check of that run again, with no installer. */
  check: (nodeId: string, runId: string) => Promise<MachineUpdateRun | string>;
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
  [Key in "machine" | "machineName" | "feed" | "unavailable" | "actionCapabilities" | "updateCommand" | "updateBuild" | "updateBlocked" | "hostUpdate"]?: MachineFeed[Key] | undefined;
}>;

/** What one machine offers now. The host alone decides, and names why there is no Update. */
export function updateOffer(feed: UpdatableMachine | undefined, run: MachineUpdateRun | undefined): "run" | "copy" | undefined {
  if (feed === undefined || !updateOffered(feed, run)) return undefined;
  return feed.feed === "live" && feed.updateBlocked === undefined && feed.actionCapabilities?.includes("terminal.run") === true ? "run" : "copy";
}

export type SeenUpdate = Readonly<{
  runId: string;
  /** Epoch ms when this browser first observed the run reach "updated". */
  completedAt?: number;
  /** True once the operator dismissed this run's "Updated" confirmation. */
  dismissed?: true;
}>;

/** Accepts both the structured record and the legacy plain-runId string stored by earlier builds. */
export type SeenUpdateEntry = SeenUpdate | string;

type Seen = Readonly<Record<string, SeenUpdate>>;
const SEEN_KEY = "cairn.machine-updates-seen";

export function normalizeSeenUpdate(entry: unknown): SeenUpdate | undefined {
  if (typeof entry === "string") return { runId: entry };
  if (typeof entry !== "object" || entry === null) return undefined;
  const candidate = entry as Record<string, unknown>;
  if (typeof candidate.runId !== "string") return undefined;
  const completedAt = typeof candidate.completedAt === "number" && Number.isFinite(candidate.completedAt)
    ? candidate.completedAt
    : undefined;
  const dismissed = candidate.dismissed === true ? true : undefined;
  return {
    runId: candidate.runId,
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(dismissed === undefined ? {} : { dismissed }),
  };
}

function savedSeen(): Seen {
  if (typeof window === "undefined") return {};
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}");
    if (typeof saved !== "object" || saved === null) return {};
    const normalized = Object.create(null) as Record<string, SeenUpdate>;
    for (const [nodeId, raw] of Object.entries(saved as Record<string, unknown>)) {
      const entry = normalizeSeenUpdate(raw);
      if (entry !== undefined) normalized[nodeId] = entry;
    }
    return normalized;
  } catch (error: unknown) {
    console.warn("Saved updates could not be read", error);
    return {};
  }
}

function persistSeen(seen: Seen): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
  } catch (error: unknown) {
    console.warn("Seen updates could not be saved", error);
  }
}

interface SeenUpdatesState {
  readonly seen: Seen;
  readonly see: (nodeId: string, runId: string) => void;
  readonly markCompleted: (nodeId: string, runId: string, completedAt?: number) => void;
  readonly dismiss: (nodeId: string, runId: string, now?: number) => void;
}

/** Per browser: the run of each machine that was seen going, when it finished, and whether it was dismissed. */
export const useSeenUpdates = create<SeenUpdatesState>()((set, get) => ({
  seen: savedSeen(),
  see(nodeId, runId) {
    // Another tab may have written since this one read.
    const merged = { ...get().seen, ...savedSeen() };
    const existing = merged[nodeId];
    const next: SeenUpdate = existing?.runId === runId ? existing : { runId };
    const seen = { ...merged, [nodeId]: next };
    set({ seen });
    persistSeen(seen);
  },
  markCompleted(nodeId, runId, completedAt = Date.now()) {
    const merged = { ...get().seen, ...savedSeen() };
    const existing = merged[nodeId];
    if (existing?.runId !== runId || existing.completedAt !== undefined) return;
    const seen = { ...merged, [nodeId]: { ...existing, completedAt } };
    set({ seen });
    persistSeen(seen);
  },
  dismiss(nodeId, runId, now = Date.now()) {
    const merged = { ...get().seen, ...savedSeen() };
    const existing = merged[nodeId];
    const completedAt = existing?.runId === runId && existing.completedAt !== undefined ? existing.completedAt : now;
    const seen = { ...merged, [nodeId]: { runId, completedAt, dismissed: true as const } };
    set({ seen });
    persistSeen(seen);
  },
}));

/** Concise label for a finished update, including the short build SHA when available. */
export function updatedBuildLabel(run: Pick<MachineUpdateRun, "wantedBuild" | "reportedBuild">): string {
  const shortBuild = (run.reportedBuild ?? run.wantedBuild).trim().slice(0, 7);
  return shortBuild.length > 0 ? `Updated to ${shortBuild}` : "Updated";
}

/** A finished update reads "Updated" only where it was seen going, until dismissed or its window expires. */
export function isUpdateShown(
  run: MachineUpdateRun,
  seen: SeenUpdateEntry | undefined,
  now: number = Date.now(),
): boolean {
  if (machineUpdateOutcome(run) !== "updated") return true;
  const entry = normalizeSeenUpdate(seen);
  if (entry === undefined || entry.runId !== run.id) return false;
  if (entry.dismissed === true) return false;
  if (entry.completedAt !== undefined && now - entry.completedAt >= UPDATED_NOTICE_TTL_MS) return false;
  return true;
}

/** Earliest epoch ms at which any currently shown "updated" confirmation expires, or undefined if none. */
export function nextUpdateExpiry(
  runs: readonly MachineUpdateRun[] | undefined,
  seen: Seen,
  now: number,
): number | undefined {
  if (runs === undefined) return undefined;
  let earliest: number | undefined;
  for (const run of runs) {
    if (machineUpdateOutcome(run) !== "updated") continue;
    const entry = seen[run.nodeId];
    if (entry === undefined || entry.runId !== run.id || entry.dismissed === true || entry.completedAt === undefined) continue;
    const expiresAt = entry.completedAt + UPDATED_NOTICE_TTL_MS;
    if (expiresAt <= now) continue;
    if (earliest === undefined || expiresAt < earliest) earliest = expiresAt;
  }
  return earliest;
}

/** Schedules a single re-render when the earliest active "Updated" notice expires. */
export function useUpdateExpiryNow(runs: readonly MachineUpdateRun[] | undefined): number {
  const seen = useSeenUpdates((state) => state.seen);
  const [, bump] = useState(0);
  const now = Date.now();
  const nextExpiry = nextUpdateExpiry(runs, seen, now);
  useEffect(() => {
    if (nextExpiry === undefined) return undefined;
    const delay = Math.max(0, nextExpiry - Date.now());
    const timer = window.setTimeout(() => {
      bump((count) => count + 1);
    }, delay);
    return () => {
      window.clearTimeout(timer);
    };
  }, [nextExpiry]);
  return now;
}

/** The machines whose line says how an update stands. */
export function useShownUpdates(feeds: readonly MachineFeed[]): ReadonlySet<string> {
  const view = useMachineUpdateView();
  const seen = useSeenUpdates((state) => state.seen);
  const now = useUpdateExpiryNow(view?.runs);
  return new Set(view?.runs.filter((run) => isUpdateShown(run, seen[run.nodeId], now) && !isFailureOver(run, feeds.find((feed) => feed.machine === run.nodeId))).map(({ nodeId }) => nodeId));
}
