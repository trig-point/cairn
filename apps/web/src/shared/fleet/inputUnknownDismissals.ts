import { useSyncExternalStore } from "react";

import type { AgentRow, FleetSnapshot, NeedsYouItem } from "./model.ts";

export const INPUT_UNKNOWN_DISMISSALS_STORAGE_KEY = "cairn.inputUnknown.dismissals";
const MAX_DISMISSALS = 200;
const NO_REASON = "unspecified";

/**
 * The operator hid one agent's input-unknown reading. changedAt pins the exact reading, so a later
 * unknown with the same reason (after a change this page never saw) shows again.
 */
export interface InputUnknownDismissal {
  readonly machine: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly reason: string;
  readonly changedAt: string | null;
}

type DismissableRow = Pick<AgentRow, "machine" | "id" | "sessionId" | "assignment" | "inputUnknownReason" | "changedAt">;

// The page's own downgrade while the sidecar version is unproved, never a reading from the agent.
const PAGE_DOWNGRADE_REASON = "inference-unavailable";

function sameAgent(dismissal: InputUnknownDismissal, row: Pick<AgentRow, "machine" | "id">): boolean {
  return dismissal.machine === row.machine && dismissal.agentId === row.id;
}

function showsDismissedReading(dismissal: InputUnknownDismissal, row: DismissableRow): boolean {
  return dismissal.sessionId === row.sessionId
    && dismissal.reason === (row.inputUnknownReason ?? NO_REASON)
    && dismissal.changedAt === (row.changedAt ?? null);
}

function isInputUnknownDismissed(
  dismissals: readonly InputUnknownDismissal[],
  row: DismissableRow,
): boolean {
  return dismissals.some((dismissal) => sameAgent(dismissal, row) && showsDismissedReading(dismissal, row));
}

/** Marks dismissed rows; the reading itself stays unknown, so the agent page still warns. */
export function applyInputUnknownDismissals(
  snapshot: FleetSnapshot,
  dismissals: readonly InputUnknownDismissal[],
): FleetSnapshot {
  if (!snapshot.agents.some((agent) => isInputUnknownDismissed(dismissals, agent))) {
    return snapshot;
  }
  return {
    ...snapshot,
    agents: snapshot.agents.map((agent) => (
      isInputUnknownDismissed(dismissals, agent) ? { ...agent, inputUnknownDismissed: true } : agent
    )),
  };
}

export function addInputUnknownDismissal(
  dismissals: readonly InputUnknownDismissal[],
  row: DismissableRow,
): readonly InputUnknownDismissal[] {
  if (row.assignment !== "unknown" || row.sessionId === null) {
    return dismissals;
  }
  const dismissal: InputUnknownDismissal = {
    machine: row.machine,
    agentId: row.id,
    sessionId: row.sessionId,
    reason: row.inputUnknownReason ?? NO_REASON,
    changedAt: row.changedAt ?? null,
  };
  return [...dismissals.filter((existing) => !sameAgent(existing, row)), dismissal].slice(-MAX_DISMISSALS);
}

/** The row a Needs you item stands for, as far as a dismissal needs it. */
export function dismissableRowOf(item: NeedsYouItem): DismissableRow {
  return {
    machine: item.machine,
    id: item.id,
    sessionId: item.sessionId,
    assignment: item.kind,
    ...(item.inputUnknownReason === undefined ? {} : { inputUnknownReason: item.inputUnknownReason }),
    ...(item.changedAt === undefined ? {} : { changedAt: item.changedAt }),
  };
}

function contradicts(dismissal: InputUnknownDismissal, row: AgentRow): boolean {
  return row.feed === "live"
    && row.inputUnknownReason !== PAGE_DOWNGRADE_REASON
    && sameAgent(dismissal, row)
    && !showsDismissedReading(dismissal, row);
}

/**
 * Drops a dismissal once a live row of that agent shows another reading. A missing row, a stale
 * feed or the page's reconnect downgrade proves nothing, so none of them clears a dismissal.
 */
export function pruneInputUnknownDismissals(
  dismissals: readonly InputUnknownDismissal[],
  snapshot: FleetSnapshot,
): readonly InputUnknownDismissal[] {
  const kept = dismissals.filter((dismissal) => !snapshot.agents.some((agent) => contradicts(dismissal, agent)));
  return kept.length === dismissals.length ? dismissals : kept;
}

function isDismissal(value: unknown): value is InputUnknownDismissal {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.machine === "string"
    && typeof record.agentId === "string"
    && typeof record.sessionId === "string"
    && typeof record.reason === "string"
    && (typeof record.changedAt === "string" || record.changedAt === null);
}

function parseDismissals(text: string | null): readonly InputUnknownDismissal[] {
  if (text === null) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter(isDismissal) : [];
  } catch {
    return [];
  }
}

export interface InputUnknownDismissalStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export interface InputUnknownDismissalStore {
  read: () => readonly InputUnknownDismissal[];
  subscribe: (listener: () => void) => () => void;
  dismiss: (row: DismissableRow) => void;
  prune: (snapshot: FleetSnapshot) => void;
}

/** Storage that throws or is missing reads as empty; dismissals then last only for this page. */
export function createInputUnknownDismissalStore(
  storage: () => InputUnknownDismissalStorage | undefined,
): InputUnknownDismissalStore {
  const listeners = new Set<() => void>();
  let current: readonly InputUnknownDismissal[] | undefined;

  function read(): readonly InputUnknownDismissal[] {
    if (current === undefined) {
      try {
        current = parseDismissals(storage()?.getItem(INPUT_UNKNOWN_DISMISSALS_STORAGE_KEY) ?? null);
      } catch {
        current = [];
      }
    }
    return current;
  }

  function replace(next: readonly InputUnknownDismissal[]): void {
    if (next === read()) {
      return;
    }
    current = next;
    try {
      storage()?.setItem(INPUT_UNKNOWN_DISMISSALS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // A refused write keeps the dismissal for this page only.
    }
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    read,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dismiss: (row) => replace(addInputUnknownDismissal(read(), row)),
    prune: (snapshot) => replace(pruneInputUnknownDismissals(read(), snapshot)),
  };
}

export const inputUnknownDismissalStore = createInputUnknownDismissalStore(
  () => (typeof window === "undefined" ? undefined : window.localStorage),
);

const NO_DISMISSALS: readonly InputUnknownDismissal[] = [];

export function useInputUnknownDismissals(): readonly InputUnknownDismissal[] {
  return useSyncExternalStore(
    inputUnknownDismissalStore.subscribe,
    inputUnknownDismissalStore.read,
    () => NO_DISMISSALS,
  );
}
