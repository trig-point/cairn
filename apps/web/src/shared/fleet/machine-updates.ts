import { createContext, useContext, useEffect, useRef, useSyncExternalStore } from "react";
import { machineUpdateOutcome, machineUpdateStanding, type MachineUpdateRun, isFailureOver, updateOffered } from "@cairn/contract";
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
  dismissedRuns?: readonly string[];
}>;

/** Accepts both the structured record and the legacy plain-runId string stored by earlier builds. */
type SeenUpdateEntry = SeenUpdate | string;

type Seen = Readonly<Record<string, SeenUpdate>>;
const SEEN_KEY = "cairn.machine-updates-seen";
const HEX_SHA_RE = /^[0-9a-f]{8,}$/iu;

function normalizeSeenUpdate(entry: unknown, now?: number): SeenUpdate | undefined {
  if (typeof entry === "string") return { runId: entry };
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
  const candidate = entry as Record<string, unknown>;
  if (typeof candidate.runId !== "string") return undefined;
  const rawCompletedAt = typeof candidate.completedAt === "number" && Number.isFinite(candidate.completedAt)
    ? candidate.completedAt
    : undefined;
  const completedAt = rawCompletedAt === undefined
    ? undefined
    : now === undefined ? rawCompletedAt : Math.min(rawCompletedAt, now);
  const dismissed = candidate.dismissed === true ? true : undefined;
  const dismissedRuns = Array.isArray(candidate.dismissedRuns) ? candidate.dismissedRuns.filter((runId): runId is string => typeof runId === "string") : [];
  return {
    runId: candidate.runId,
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(dismissed === undefined ? {} : { dismissed }),
    ...(dismissedRuns.length === 0 ? {} : { dismissedRuns }),
  };
}

function savedSeen(): Seen {
  if (typeof window === "undefined") return {};
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}");
    if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return {};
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

const unsavedNodeIds = new Set<string>();

function persistSeen(seen: Seen): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
    unsavedNodeIds.clear();
  } catch (error: unknown) {
    const saved = savedSeen();
    for (const nodeId of Object.keys(seen)) {
      if (!seenEqual({ [nodeId]: seen[nodeId]! }, saved[nodeId] === undefined ? {} : { [nodeId]: saved[nodeId] })) {
        unsavedNodeIds.add(nodeId);
      }
    }
    console.warn("Seen updates could not be saved", error);
  }
}

/**
 * Reconciles in-memory and persisted state per machine:
 * - Preserves sticky `dismissed: true` and the earliest `completedAt` for matching runs.
 * - Keeps unsaved local transitions when `localStorage` writes are failing.
 */
function reconcileEntry(
  localEntry: SeenUpdate | undefined,
  remoteEntry: SeenUpdate | undefined,
  preserveLocalUnsaved: boolean,
): SeenUpdate | undefined {
  if (localEntry === undefined) return remoteEntry;
  if (remoteEntry === undefined) return localEntry;
  if (localEntry.runId !== remoteEntry.runId) {
    const current = preserveLocalUnsaved ? localEntry : remoteEntry;
    const dismissedRuns = [...new Set([...localEntry.dismissedRuns ?? [], ...remoteEntry.dismissedRuns ?? [],
      ...(localEntry.dismissed === true ? [localEntry.runId] : []), ...(remoteEntry.dismissed === true ? [remoteEntry.runId] : [])])];
    return { ...current, ...(dismissedRuns.length === 0 ? {} : { dismissedRuns }) };
  }
  const completedAt = localEntry.completedAt !== undefined && remoteEntry.completedAt !== undefined
    ? Math.min(localEntry.completedAt, remoteEntry.completedAt)
    : (localEntry.completedAt ?? remoteEntry.completedAt);
  const dismissed = localEntry.dismissed === true || remoteEntry.dismissed === true ? true : undefined;
  const dismissedRuns = [...new Set([...localEntry.dismissedRuns ?? [], ...remoteEntry.dismissedRuns ?? []])];
  return {
    runId: localEntry.runId,
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(dismissed === undefined ? {} : { dismissed }),
    ...(dismissedRuns.length === 0 ? {} : { dismissedRuns }),
  };
}

function reconcileSeen(local: Seen, remote: Seen): Seen {
  const merged = Object.create(null) as Record<string, SeenUpdate>;
  for (const nodeId of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const next = reconcileEntry(local[nodeId], remote[nodeId], unsavedNodeIds.has(nodeId));
    if (next !== undefined) merged[nodeId] = next;
  }
  return merged;
}

function readMergedSeen(inMemory: Seen, now: number = Date.now()): Seen {
  if (typeof window === "undefined") return inMemory;
  const saved = savedSeen();
  const merged = reconcileSeen(inMemory, saved);
  const clamped = clampSeen(merged, now);
  if (!seenEqual(saved, clampSeen(saved, now)) || !seenEqual(merged, clamped)) persistSeen(clamped);
  return clamped;
}

function clampSeen(seen: Seen, now: number): Seen {
  return Object.fromEntries(Object.entries(seen).map(([nodeId, entry]) => [nodeId, normalizeSeenUpdate(entry, now)!]));
}

function initialSeen(): Seen {
  const saved = savedSeen();
  const clamped = clampSeen(saved, Date.now());
  if (!seenEqual(saved, clamped)) persistSeen(clamped);
  return clamped;
}

function seenEqual(left: Seen, right: Seen): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    const a = left[key];
    const b = right[key];
    if (a?.runId !== b?.runId || a?.completedAt !== b?.completedAt || a?.dismissed !== b?.dismissed
      || JSON.stringify(a?.dismissedRuns) !== JSON.stringify(b?.dismissedRuns)) return false;
  }
  return true;
}

interface SeenUpdatesState {
  readonly seen: Seen;
  readonly see: (nodeId: string, runId: string) => void;
  readonly markCompleted: (nodeId: string, runId: string, completedAt?: number) => void;
  readonly dismiss: (nodeId: string, runId: string, now?: number) => void;
}

/** Per browser: the run of each machine that was seen going, when it finished, and whether it was dismissed. */
export const useSeenUpdates = create<SeenUpdatesState>()((set, get) => ({
  seen: initialSeen(),
  see(nodeId, runId) {
    // Another tab may have written since this one read.
    const merged = readMergedSeen(get().seen);
    const existing = merged[nodeId];
    const dismissedRuns = [...new Set([...existing?.dismissedRuns ?? [], ...(existing?.dismissed === true ? [existing.runId] : [])])];
    const next: SeenUpdate = existing?.runId === runId ? existing : { runId, ...(dismissedRuns.length === 0 ? {} : { dismissedRuns }) };
    const seen = { ...merged, [nodeId]: next };
    set({ seen });
    persistSeen(seen);
  },
  markCompleted(nodeId, runId, completedAt = Date.now()) {
    const merged = readMergedSeen(get().seen, completedAt);
    const existing = merged[nodeId];
    if (existing?.runId !== runId || existing.dismissed === true) {
      if (!seenEqual(get().seen, merged)) set({ seen: merged });
      return;
    }
    if (existing.completedAt !== undefined && existing.completedAt <= completedAt) {
      if (!seenEqual(get().seen, merged)) set({ seen: merged });
      return;
    }
    const seen = { ...merged, [nodeId]: { ...existing, completedAt } };
    set({ seen });
    persistSeen(seen);
  },
  dismiss(nodeId, runId, now = Date.now()) {
    const merged = readMergedSeen(get().seen, now);
    const existing = merged[nodeId];
    if (existing !== undefined && existing.runId !== runId) {
      const dismissedRuns = [...new Set([...existing.dismissedRuns ?? [], runId])];
      const seen = { ...merged, [nodeId]: { ...existing, dismissedRuns } };
      set({ seen });
      persistSeen(seen);
      return;
    }
    const completedAt = existing?.completedAt === undefined ? now : Math.min(existing.completedAt, now);
    const seen = { ...merged, [nodeId]: { ...existing, runId, completedAt, dismissed: true as const } };
    set({ seen });
    persistSeen(seen);
  },
}));

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== SEEN_KEY && event.key !== null) return;
    const current = useSeenUpdates.getState().seen;
    const next = readMergedSeen(current);
    if (!seenEqual(current, next)) {
      useSeenUpdates.setState({ seen: next });
    }
  });
}

/** Concise label for a finished update, slicing 7 chars only for hex SHAs and falling back when reportedBuild is blank. */
export function updatedBuildLabel(run: Pick<MachineUpdateRun, "wantedBuild" | "reportedBuild">): string {
  const reported = run.reportedBuild?.trim() ?? "";
  const raw = reported.length > 0 ? reported : run.wantedBuild.trim();
  if (raw.length === 0) return "Updated";
  const label = HEX_SHA_RE.test(raw) ? raw.slice(0, 7) : raw;
  return `Updated to ${label}`;
}

/** A missing-program notice stays until dismissed; other confirmations expire. */
export function isUpdateShown(
  run: MachineUpdateRun,
  seen: SeenUpdateEntry | undefined,
  now: number = Date.now(),
  machine?: UpdatableMachine,
): boolean {
  if (machineUpdateOutcome(run) !== "updated") return true;
  const entry = normalizeSeenUpdate(seen);
  if (entry?.dismissedRuns?.includes(run.id) === true) return false;
  if (run.check?.reason !== undefined && (machine === undefined || machineUpdateStanding(machine, run)?.kind === "updated")
    && (entry?.runId !== run.id || entry.dismissed !== true)) return true;
  if (entry === undefined || entry.runId !== run.id) return false;
  if (entry.dismissed === true) return false;
  if (entry.completedAt !== undefined && now - entry.completedAt >= UPDATED_NOTICE_TTL_MS) return false;
  return true;
}

/** Earliest epoch ms at which any currently shown "updated" confirmation expires, or undefined if none. */
function nextUpdateExpiry(
  runs: readonly MachineUpdateRun[] | undefined,
  seen: Seen,
  now: number,
): number | undefined {
  if (runs === undefined) return undefined;
  let earliest: number | undefined;
  for (const run of runs) {
    if (machineUpdateOutcome(run) !== "updated") continue;
    const entry = normalizeSeenUpdate(seen[run.nodeId]);
    if (entry === undefined || entry.runId !== run.id || entry.dismissed === true || entry.completedAt === undefined) continue;
    const expiresAt = entry.completedAt + UPDATED_NOTICE_TTL_MS;
    if (expiresAt <= now) continue;
    if (earliest === undefined || expiresAt < earliest) earliest = expiresAt;
  }
  return earliest;
}

const expiryTargets = new Map<symbol, number>();
const expiryListeners = new Set<() => void>();
let expiryTick = 0;
let expiryTimer: number | undefined;

function subscribeExpiry(listener: () => void): () => void {
  expiryListeners.add(listener);
  return () => {
    expiryListeners.delete(listener);
  };
}

function getExpiryTick(): number {
  return expiryTick;
}

function rescheduleSharedExpiry(): void {
  if (typeof window === "undefined") return;
  if (expiryTimer !== undefined) {
    window.clearTimeout(expiryTimer);
    expiryTimer = undefined;
  }
  let earliest: number | undefined;
  for (const target of expiryTargets.values()) {
    if (earliest === undefined || target < earliest) earliest = target;
  }
  if (earliest === undefined) return;
  const delay = Math.min(UPDATED_NOTICE_TTL_MS, Math.max(1, earliest - Date.now()));
  expiryTimer = window.setTimeout(() => {
    expiryTimer = undefined;
    expiryTick += 1;
    for (const listener of expiryListeners) listener();
  }, delay);
}

/** Shares a single expiry timer across all update views and re-renders when the earliest active "Updated" notice expires. */
export function useUpdateExpiryNow(runs: readonly MachineUpdateRun[] | undefined): number {
  const seen = useSeenUpdates((state) => state.seen);
  const tick = useSyncExternalStore(subscribeExpiry, getExpiryTick, getExpiryTick);
  const targetIdRef = useRef<symbol | undefined>(undefined);
  targetIdRef.current ??= Symbol("machine-update-expiry");
  const now = Date.now();
  const nextExpiry = nextUpdateExpiry(runs, seen, now);
  useEffect(() => {
    const id = targetIdRef.current!;
    if (nextExpiry === undefined) {
      expiryTargets.delete(id);
    } else {
      expiryTargets.set(id, nextExpiry);
    }
    rescheduleSharedExpiry();
    return () => {
      expiryTargets.delete(id);
      rescheduleSharedExpiry();
    };
  }, [nextExpiry, tick]);
  return now;
}

/** The machines whose line says how an update stands. */
export function useShownUpdates(feeds: readonly MachineFeed[]): ReadonlySet<string> {
  const view = useMachineUpdateView();
  const seen = useSeenUpdates((state) => state.seen);
  const now = useUpdateExpiryNow(view?.runs);
  return new Set(view?.runs.filter((run) => {
    const machine = feeds.find((feed) => feed.machine === run.nodeId);
    return isUpdateShown(run, seen[run.nodeId], now, machine) && !isFailureOver(run, machine);
  }).map(({ nodeId }) => nodeId));
}
