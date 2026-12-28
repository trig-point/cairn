import type { AgentRenameResultMessage, ErrorMessage, ServerMessage } from "@cairn/contract";

import { inputEpoch, type LeaseState } from "../lease/index.ts";

export type RenameOutcome = AgentRenameResultMessage["outcome"];

export interface RenameTarget {
  readonly nodeId: string;
  readonly agentId: string;
  readonly occurrenceId: string;
}

/** "confirming": herdr accepted the name; the field is waiting for the feed to show it. */
type RenameStatus = "claiming" | "sending" | "confirming" | "renamed" | "refused" | "failed";

export interface RenameRecord extends RenameTarget {
  readonly name: string;
  readonly status: RenameStatus;
  readonly requestId?: string;
  readonly outcome?: RenameOutcome;
  readonly errorCode?: ErrorMessage["code"] | "not-sent" | "not-confirmed";
}

export function machineOffersRename(
  machineFeed: Readonly<{ actionCapabilities?: readonly string[] }> | undefined,
): boolean {
  return machineFeed?.actionCapabilities?.includes("agent.rename") === true;
}

/** Herdr's rule in words, for the tooltip beside an invalid-name label. */
export const AGENT_NAME_RULE = "a-z first, then a-z, 0-9, - or _; 32 at most";

/** The operator's words for each refusal. A totality test writes every row out by hand. */
const RENAME_OUTCOME_WORDS = {
  renamed: "Renamed",
  "invalid-name": "Invalid name",
  "name-taken": "Name taken",
  "agent-starting": "Agent still starting",
  unsupported: "Machine can't rename",
} as const satisfies Readonly<Record<RenameOutcome, string>>;

function failureWords(errorCode: RenameRecord["errorCode"]): string {
  switch (errorCode) {
    case "machine-not-connected":
      return "Machine offline";
    case "target-not-found":
      return "Agent gone";
    case "not-confirmed":
      return "Rename not confirmed";
    default:
      return "Rename failed";
  }
}

/** The one short label the field shows, or null while there is nothing to say. */
export function renameNotice(record: RenameRecord | undefined): string | null {
  if (record === undefined) {
    return null;
  }
  switch (record.status) {
    case "claiming":
    case "sending":
    case "confirming":
      return "Saving...";
    case "renamed":
      return null;
    case "refused":
      return record.outcome === undefined ? null : RENAME_OUTCOME_WORDS[record.outcome];
    case "failed":
      return failureWords(record.errorCode);
  }
}

export type RenameLeaseStep =
  | Readonly<{ kind: "send"; epoch: number }>
  | Readonly<{ kind: "claim" }>
  | Readonly<{ kind: "wait" }>
  | Readonly<{ kind: "fail"; errorCode: "already-owned" | "stale-owner" | "no-lease" }>;

/** What a waiting rename or restart does next under this lease state; `claimSent` says a claim already went out. */
export function renameLeaseStep(leaseState: LeaseState, claimSent: boolean, takeover: boolean): RenameLeaseStep {
  // The click takes control in its own request, as typing does, whoever holds the agent.
  if (takeover) return { kind: "send", epoch: inputEpoch(leaseState) };
  switch (leaseState.kind) {
    case "yours":
      return { kind: "send", epoch: leaseState.epoch };
    case "claim-pending":
    case "release-pending":
    case "lease-unknown":
      return { kind: "wait" };
    case "held-by-someone-else":
      return { kind: "fail", errorCode: "already-owned" };
    case "stale-owner":
      // An expired lease has no holder: claim it again, as for an unclaimed one.
      return claimSent ? { kind: "fail", errorCode: "stale-owner" } : { kind: "claim" };
    case "unclaimed":
      return claimSent ? { kind: "fail", errorCode: "no-lease" } : { kind: "claim" };
  }
}

export type RenameStateListener = () => void;

export type RenameFeedTimer = (callback: () => void, delayMs: number) => () => void;

export interface RenameStateStoreOptions {
  /** Arms the wait for the feed; tests fire it by hand. */
  readonly schedule?: RenameFeedTimer;
}

const defaultSchedule: RenameFeedTimer = (callback, delayMs) => {
  const handle = setTimeout(callback, delayMs);
  return () => {
    clearTimeout(handle);
  };
};

export function renameInFlight(record: RenameRecord | undefined): boolean {
  return record?.status === "claiming" || record?.status === "sending" || record?.status === "confirming";
}

/** One rename per launch at a time, keyed by occurrence, because a pane's terminal outlives a launch. */
export class RenameStateStore {
  private readonly records = new Map<string, RenameRecord>();
  private readonly listeners = new Set<RenameStateListener>();
  private readonly feedTimers = new Map<string, () => void>();
  private readonly schedule: RenameFeedTimer;

  public constructor(options: RenameStateStoreOptions = {}) {
    this.schedule = options.schedule ?? defaultSchedule;
  }

  public subscribe(listener: RenameStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public get(occurrenceId: string): RenameRecord | undefined {
    return this.records.get(occurrenceId);
  }

  /** False while a rename of the same launch is still in flight. */
  public begin(target: RenameTarget, name: string): boolean {
    if (renameInFlight(this.records.get(target.occurrenceId))) {
      return false;
    }
    this.set({ ...target, name, status: "claiming" });
    return true;
  }

  public refuseLocally(target: RenameTarget, name: string, outcome: RenameOutcome): void {
    this.set({ ...target, name, status: "refused", outcome });
  }

  public markSending(occurrenceId: string, requestId: string): void {
    const record = this.records.get(occurrenceId);
    if (record?.status !== "claiming") {
      return;
    }
    this.set({ ...record, status: "sending", requestId });
  }

  public fail(occurrenceId: string, errorCode: NonNullable<RenameRecord["errorCode"]>): void {
    const record = this.records.get(occurrenceId);
    if (record?.status !== "claiming" && record?.status !== "sending") {
      return;
    }
    this.set({ ...record, status: "failed", errorCode });
  }

  public receive(message: ServerMessage): boolean {
    if (message.type !== "agent.rename.result" && message.type !== "error") {
      return false;
    }
    const record = this.findSending(message.requestId);
    if (record === undefined) {
      return false;
    }
    if (message.type === "error") {
      this.set({ ...record, status: "failed", errorCode: message.code });
      return true;
    }
    if (message.outcome !== "renamed") {
      this.set({ ...record, status: "refused", outcome: message.outcome });
      return true;
    }
    this.set({ ...record, status: "confirming", name: message.name, outcome: message.outcome });
    this.armFeedTimer(record.occurrenceId, message.requestId, message.feedDueMs);
    return true;
  }

  /** Ends a rename once the feed reports the new name, even after its window has expired. */
  public confirmFromFeed(occurrenceId: string, feedName: string | undefined): void {
    const record = this.records.get(occurrenceId);
    const waiting = record?.status === "confirming"
      || (record?.status === "failed" && record.errorCode === "not-confirmed");
    if (!waiting || feedName !== record.name) {
      return;
    }
    this.cancelFeedTimer(occurrenceId);
    this.set({ ...record, status: "renamed" });
  }

  public clear(occurrenceId: string): void {
    this.cancelFeedTimer(occurrenceId);
    if (this.records.delete(occurrenceId)) {
      this.publish();
    }
  }

  public markConnectionLost(): void {
    let changed = false;
    for (const [occurrenceId, record] of this.records) {
      if (record.status === "claiming" || record.status === "sending") {
        this.records.set(occurrenceId, { ...record, status: "failed", errorCode: "not-sent" });
        changed = true;
      }
    }
    if (changed) {
      this.publish();
    }
  }

  private armFeedTimer(occurrenceId: string, requestId: string, delayMs: number): void {
    this.cancelFeedTimer(occurrenceId);
    this.feedTimers.set(occurrenceId, this.schedule(() => {
      this.feedTimers.delete(occurrenceId);
      const record = this.records.get(occurrenceId);
      if (record?.status === "confirming" && record.requestId === requestId) {
        this.set({ ...record, status: "failed", errorCode: "not-confirmed" });
      }
    }, delayMs));
  }

  private cancelFeedTimer(occurrenceId: string): void {
    this.feedTimers.get(occurrenceId)?.();
    this.feedTimers.delete(occurrenceId);
  }

  private findSending(requestId: string | undefined): RenameRecord | undefined {
    for (const record of this.records.values()) {
      if (record.status === "sending" && record.requestId === requestId) {
        return record;
      }
    }
    return undefined;
  }

  private set(record: RenameRecord): void {
    this.records.set(record.occurrenceId, record);
    this.publish();
  }

  private publish(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
