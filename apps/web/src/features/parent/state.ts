import { isGroupLeader, fleetParentRefFromWire, fleetParentRefKey, resolveFleetParentRef, stableAgentRef, type FleetParentRef, type AgentParentSetMessage, type AgentParentSetResultMessage, type ErrorMessage, type ServerMessage } from "@cairn/contract";

import type { AgentRow } from "../../shared/fleet/model.ts";
import type { LeaseKey, LeaseTransportContextValue } from "../lease/index.ts";
import { renameLeaseStep } from "../rename/index.ts";
import type { RailRowMenuItem } from "../fleet/index.ts";

export function parentAssignmentItem(row: AgentRow, capabilities: readonly string[] | undefined, onSelect: () => void): RailRowMenuItem {
  const available = row.occurrenceId !== undefined && row.isParentStub !== true && row.feed === "live"
    && capabilities?.includes("agent.parent.set") === true;
  return { label: "Assign to orchestrator", onSelect, disabled: !available,
    ...(available ? {} : { title: "Not available for this agent" }) };
}

export type ParentTarget = Pick<AgentParentSetMessage, "nodeId" | "agentId" | "occurrenceId">;
export type ParentChoice = Pick<AgentParentSetMessage, "parentNodeId" | "parentAgentId">;
type ParentOutcome = AgentParentSetResultMessage["outcome"];
export interface ParentRecord extends ParentTarget, ParentChoice {
  readonly status: "claiming" | "sending" | "confirming" | "updated" | "refused" | "failed";
  readonly requestId?: string;
  readonly notice?: string;
  readonly expectedParent: FleetParentRef | null;
}

export function parentReference(row: AgentRow): FleetParentRef | undefined {
  const reference = stableAgentRef({ ...row, nodeId: row.machine });
  return reference === undefined ? undefined : fleetParentRefFromWire(reference);
}

function parentOutcomeNotice(outcome: ParentOutcome): string {
  switch (outcome) {
    case "updated": return "Saving...";
    case "parent-not-found": return "Agent not found";
    case "not-orchestrator": return "Not an orchestrator";
    case "self-parent": return "Can't assign to itself";
    case "cycle": return "Assignment would create a cycle";
    case "agent-starting": return "Agent is starting";
    case "unsupported": return "Machine can't assign";
    case "budget-expired": return "Assignment timed out";
    case "cancelled": return "Assignment cancelled";
    case "stale-fence":
    case "stale-leg":
    case "stale-daemon-generation": return "Agent changed; try again";
    case "write-failed":
    case "budget-too-large": return "Assignment failed";
  }
}

function parentErrorNotice(code: ErrorMessage["code"]): string {
  switch (code) {
    case "target-not-found": return "Agent not found";
    case "machine-not-connected": return "Machine offline";
    default: return "Assignment failed";
  }
}

/** The live orchestrators the child may be put under; the child itself is never one of them. */
export function listOrchestrators(rows: readonly AgentRow[], child?: Pick<AgentRow, "machine" | "id">): readonly AgentRow[] {
  return rows.filter((row) => isGroupLeader(row.role) && row.isParentStub !== true && row.feed === "live"
    && (child === undefined || row.machine !== child.machine || row.id !== child.id))
    .slice().sort((left, right) => left.name.localeCompare(right.name) || left.machine.localeCompare(right.machine));
}

export function finishParentPicker(store: ParentStateStore, record: ParentRecord | undefined, submittedHere: boolean): boolean {
  if (record?.status !== "updated") return false;
  store.clear(record.occurrenceId);
  return submittedHere;
}

export function watchParentLease(
  store: ParentStateStore,
  record: ParentRecord,
  lease: LeaseTransportContextValue,
  key: LeaseKey,
  send: (target: ParentTarget, epoch: number, parent: ParentChoice) => boolean,
): () => void {
  let claimSent = false;
  const advance = (): void => {
    if (store.get(record.occurrenceId)?.status !== "claiming") return;
    const step = renameLeaseStep(lease.store.get(key), claimSent, lease.takeoverAvailable?.() === true);
    switch (step.kind) {
      case "send":
        if (!send(record, step.epoch, { parentNodeId: record.parentNodeId, parentAgentId: record.parentAgentId })) {
          store.fail(record.occurrenceId, "Assignment failed");
        }
        break;
      case "claim":
        claimSent = true;
        if (!lease.claimLease(key)) store.fail(record.occurrenceId, "Assignment failed");
        break;
      case "fail": store.fail(record.occurrenceId, "Assignment failed"); break;
      case "wait": break;
    }
  };
  // Subscribe before claiming so an immediate lease grant cannot be missed.
  const unsubscribe = lease.store.subscribe(advance);
  advance();
  return unsubscribe;
}

export class ParentStateStore {
  private readonly records = new Map<string, ParentRecord>();
  private readonly listeners = new Set<() => void>();
  private readonly timers = new Map<string, () => void>();
  private readonly schedule: (callback: () => void, delay: number) => () => void;
  public constructor(schedule = (callback: () => void, delay: number): (() => void) => {
    const handle = setTimeout(callback, delay);
    return () => clearTimeout(handle);
  }) { this.schedule = schedule; }
  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  public get(occurrenceId: string): ParentRecord | undefined { return this.records.get(occurrenceId); }
  public begin(target: ParentTarget, parent: ParentChoice, expectedParent: FleetParentRef | null): boolean {
    const status = this.get(target.occurrenceId)?.status;
    if (status === "claiming" || status === "sending" || status === "confirming") return false;
    this.set({ ...target, ...parent, expectedParent, status: "claiming", notice: "Saving..." });
    return true;
  }
  public markSending(occurrenceId: string, requestId: string): void {
    const record = this.get(occurrenceId);
    if (record?.status === "claiming") this.set({ ...record, status: "sending", requestId });
  }
  public fail(occurrenceId: string, notice: string): void {
    this.cancelTimer(occurrenceId);
    const record = this.get(occurrenceId);
    if (record !== undefined) this.set({ ...record, status: "failed", notice });
  }
  public receive(message: ServerMessage): boolean {
    if (message.type !== "agent.parent.set.result" && message.type !== "error") return false;
    const record = [...this.records.values()].find((candidate) => candidate.status === "sending"
      && candidate.requestId === message.requestId);
    if (record === undefined) return false;
    if (message.type === "error") {
      this.fail(record.occurrenceId, parentErrorNotice(message.code));
    } else {
      if (message.nodeId !== record.nodeId || message.agentId !== record.agentId || message.occurrenceId !== record.occurrenceId) {
        this.fail(record.occurrenceId, "Agent changed; try again");
        return true;
      }
      this.set({ ...record, status: message.outcome === "updated" ? "confirming" : "refused", notice: parentOutcomeNotice(message.outcome) });
      if (message.outcome === "updated" && this.get(record.occurrenceId)?.status === "confirming") {
        this.cancelTimer(record.occurrenceId);
        this.timers.set(record.occurrenceId, this.schedule(() => {
          this.fail(record.occurrenceId, "Assignment not confirmed");
        }, message.feedDueMs));
      }
    }
    return true;
  }
  public confirmFromFeed(row: AgentRow, rows: readonly AgentRow[] = []): void {
    if (row.occurrenceId === undefined) return;
    const record = this.get(row.occurrenceId);
    if (record === undefined || record.nodeId !== row.machine || record.agentId !== row.id) return;
    if (record?.status !== "confirming" && !(record?.status === "failed" && record.notice === "Assignment not confirmed")) return;
    // One roster proves that a newly bound Cairn ID still names the selected session.
    const roster = rows.map((candidate) => ({ ...candidate, nodeId: candidate.machine, agentId: candidate.id }));
    const selected = record.expectedParent === null ? undefined : resolveFleetParentRef(roster, record.expectedParent);
    const equivalent = selected !== undefined && selected.nodeId === record.parentNodeId && selected.agentId === record.parentAgentId
      && row.parentRef !== undefined && resolveFleetParentRef(roster, row.parentRef) === selected;
    const matches = record.expectedParent === null
      ? row.parentRef === undefined
      : row.parentRef !== undefined && (fleetParentRefKey(row.parentRef) === fleetParentRefKey(record.expectedParent) || equivalent);
    if (matches) {
      this.cancelTimer(row.occurrenceId);
      const confirmed = { ...record };
      delete confirmed.notice;
      this.set({ ...confirmed, status: "updated" });
    }
  }
  public markConnectionLost(): void {
    for (const record of this.records.values()) {
      if (["claiming", "sending", "confirming"].includes(record.status)) this.fail(record.occurrenceId, "Connection lost");
    }
  }
  public clear(occurrenceId: string): void {
    this.cancelTimer(occurrenceId);
    if (this.records.delete(occurrenceId)) this.publish();
  }
  private set(record: ParentRecord): void { this.records.set(record.occurrenceId, record); this.publish(); }
  private cancelTimer(occurrenceId: string): void { this.timers.get(occurrenceId)?.(); this.timers.delete(occurrenceId); }
  private publish(): void { for (const listener of this.listeners) listener(); }
}
