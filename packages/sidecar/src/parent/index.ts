import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import { isGroupLeader, fleetParentRefFromWire, fleetParentRefToWire, resolveFleetParentRef, stableAgentRef, walkFleetGroupingParent, type AgentParentLink, type AgentParentSetMessage, type AgentParentSetResultMessage, type ErrorMessage, type FleetGroupableAgent, type ServerMessage } from "@cairn/contract";
import { withCurrentFenceReadiness } from "../connector-uplink/fence-readiness.ts";
import type { AuthorityOutcome } from "../connector-uplink/machine-authority.ts";
import { afterTakeover, occurrenceLeaseKey, type LeaseKey, type LeaseTakeover } from "../lease/index.ts";
import { refusalCode, type RenameHandlerOptions } from "../rename/index.ts";
import { switchRefs, type HarnessSuccessor, type harnessSuccessors } from "../harness-successors.ts";

export type ParentAgentRecord = FleetGroupableAgent;
type Outcome = AgentParentSetResultMessage["outcome"];
export type PageTakeover = Readonly<{ isLive(): boolean; claim: LeaseTakeover }>;
type ParentRef = ReturnType<typeof fleetParentRefToWire> | null;
type Options = RenameHandlerOptions & Readonly<{ roster: () => readonly ParentAgentRecord[]; successor?: HarnessSuccessor;
  rawParent: (nodeId: string, agentId: string) => ParentRef | undefined;
  replacementStatus: ReturnType<ReturnType<typeof harnessSuccessors>["replacementStatus"]["snapshot"]> }>;
type Selection = Readonly<{ parent: AgentParentLink | null }> | Readonly<{ refusal: Outcome }>;
type Ready = Readonly<{ reply: ServerMessage }> | Readonly<{ dispatched: AuthorityOutcome<"agent.parent.set"> }>;
type Pending = Readonly<{ nodeId: string; agentId: string; occurrenceId: string; sessionId: string | undefined; parent: AgentParentLink | null;
  before: ParentRef; rawBefore: ParentRef | undefined; uncertain: boolean }>;
const REFUSALS: ReadonlyMap<string, Outcome> = new Map([
  ["parent-write-failed", "write-failed"], ["stale-fence", "stale-fence"], ["stale-leg", "stale-leg"],
  ["stale-daemon-generation", "stale-daemon-generation"], ["budget-expired", "budget-expired"],
  ["budget-too-large", "budget-too-large"], ["cancelled", "cancelled"],
]);

function agentKey(nodeId: string, agentId: string): string { return JSON.stringify([nodeId, agentId]); }
function sameRef(left: ParentRef, right: ParentRef): boolean {
  return left === null || right === null ? left === right : left.kind === right.kind && left.node === right.node && left.value === right.value;
}

export class AgentParentHandler {
  private readonly options: Options;
  private tail: Promise<unknown> = Promise.resolve();
  private readonly pending = new Map<string, Pending>();
  public constructor(options: Options) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) throw new RangeError("callDeadlineMs must be a positive integer");
    if (!Number.isInteger(options.feedDueMs) || options.feedDueMs <= 0) throw new RangeError("feedDueMs must be a positive integer");
    this.options = options;
  }

  private roster(roster: readonly ParentAgentRecord[]): readonly ParentAgentRecord[] {
    const successor = this.options.successor?.snapshot?.() ?? this.options.successor;
    for (const [key, pending] of this.pending) {
      const current = this.options.feed.lookupKillTarget(pending.nodeId, pending.agentId);
      const agent = roster.find((candidate) => candidate.nodeId === pending.nodeId && candidate.agentId === pending.agentId);
      const observed = agent?.parentRef === undefined ? null : fleetParentRefToWire(agent.parentRef);
      // An old matching snapshot cannot confirm a write that might never have committed.
      const written = pending.parent?.ref ?? null;
      const expected = this.effectiveRef(written, successor);
      const raw = this.options.rawParent(pending.nodeId, pending.agentId);
      const rawConfirms = raw !== undefined && sameRef(raw, written) && (!pending.uncertain
        || (pending.rawBefore !== undefined && !sameRef(raw, pending.rawBefore)));
      const projectedConfirms = sameRef(observed, expected) && (!pending.uncertain || !sameRef(expected, this.effectiveRef(pending.before, successor)));
      if (current?.occurrenceId !== pending.occurrenceId || current.sessionId !== pending.sessionId
        || (agent !== undefined && (rawConfirms || projectedConfirms))) this.pending.delete(key);
    }
    return roster.map((agent) => {
      const pending = this.pending.get(agentKey(agent.nodeId, agent.agentId));
      if (pending === undefined) return agent;
      const updated = { ...agent };
      const ref = this.effectiveRef(pending.parent?.ref ?? null, successor);
      if (ref === null) delete updated.parentRef;
      else updated.parentRef = fleetParentRefFromWire(ref);
      return updated;
    });
  }

  private effectiveRef(ref: ParentRef, successor: HarnessSuccessor | undefined): ParentRef {
    return ref === null ? null : successor?.(ref)?.ref ?? ref;
  }

  private selection(message: AgentParentSetMessage, roster: readonly ParentAgentRecord[]): Selection {
    const child = roster.find((agent) => agent.nodeId === message.nodeId && agent.agentId === message.agentId);
    if (child === undefined || stableAgentRef(child) === undefined) return { refusal: "agent-starting" };
    if (message.parentAgentId === null) return { parent: null };
    const parent = roster.find((agent) => agent.nodeId === message.parentNodeId && agent.agentId === message.parentAgentId);
    if (parent === undefined || !this.options.isConnectedFor(parent.nodeId)) return { refusal: "parent-not-found" };
    if (parent === child) return { refusal: "self-parent" };
    if (!isGroupLeader(parent.role)) return { refusal: "not-orchestrator" };
    const ref = stableAgentRef(parent);
    if (ref === undefined) return { refusal: "agent-starting" };
    if (this.options.replacementStatus(switchRefs(parent)) !== "current") return { refusal: "parent-not-found" };
    if (resolveFleetParentRef(roster, fleetParentRefFromWire(ref)) !== parent) return { refusal: "parent-not-found" };
    const ancestry = walkFleetGroupingParent(roster, parent.nodeId, parent.agentId, child);
    if (ancestry.kind === "cycle") return { refusal: "cycle" };
    if (ancestry.kind !== "orchestrator") return { refusal: "parent-not-found" };
    // Empty names cannot cross the connector's parent-link parser.
    if (parent.name.trim().length === 0) return { refusal: "parent-not-found" };
    return { parent: { ref, label: parent.name } };
  }

  public handle(message: AgentParentSetMessage, ownerId: string, operatorCurrent?: () => boolean,
    takeover?: PageTakeover): Promise<ServerMessage> {
    const operation = this.tail.then(() => this.handleCurrent(message, ownerId, operatorCurrent, takeover));
    this.tail = operation.catch(() => undefined);
    return operation;
  }

  private async handleCurrent(request: AgentParentSetMessage, ownerId: string, operatorCurrent: (() => boolean) | undefined,
    takeover: PageTakeover | undefined): Promise<ServerMessage> {
    let message = request;
    const result = (outcome: Outcome): AgentParentSetResultMessage => ({ type: "agent.parent.set.result", requestId: message.requestId,
      nodeId: message.nodeId, agentId: message.agentId, occurrenceId: message.occurrenceId, outcome, feedDueMs: this.options.feedDueMs });
    const error = (code: ErrorMessage["code"]): ServerMessage => ({ type: "error", requestId: message.requestId, code, message: "Parent assignment unavailable" });
    const refused = (code: string): ServerMessage => {
      const outcome = REFUSALS.get(code);
      if (outcome !== undefined) return result(outcome);
      if (code === "not-found") return error("target-not-found");
      if (code === "not-authorized") return error("no-lease");
      if (code === "not-connected") return error("machine-not-connected");
      if (code === "unsupported-action") return result("unsupported");
      return error("internal");
    };
    if (operatorCurrent?.() === false) return error("unauthorized");
    const record = this.options.feed.lookupKillTarget(message.nodeId, message.agentId);
    if (record === undefined || record.occurrenceId !== message.occurrenceId) return error("target-not-found");
    const key: LeaseKey = record.sessionId === undefined ? occurrenceLeaseKey(message.nodeId, record.occurrenceId) : { nodeId: message.nodeId, sessionId: record.sessionId };
    // The turn waits behind earlier choices; a page that has since closed takes no control.
    if (takeover?.isLive() === false) return error("no-lease");
    const taken = afterTakeover(message, key, takeover?.claim);
    if ("code" in taken) return taken;
    message = taken;
    const authorization = this.options.leases.authorizeSessionMutation(key, ownerId, message.epoch);
    if (!authorization.ok) return error(authorization.reason);
    if (!this.options.isConnectedFor(message.nodeId)) return error("machine-not-connected");
    let selectedParent: AgentParentLink | null = null;
    let parentBefore: ParentRef = null;
    let rawBefore: ParentRef | undefined;
    const deadline = Deadline.after(this.options.callDeadlineMs, this.options.clock ?? monotonicNowMs);
    const ready = await withCurrentFenceReadiness<Ready>({ authority: this.options.authority, nodeId: message.nodeId, deadline,
      timer: this.options.timer ?? ((callback, delay) => { const handle = setTimeout(callback, delay); return () => clearTimeout(handle); }),
      runReady: () => {
        if (operatorCurrent?.() === false) return { reply: error("unauthorized") };
        if (!this.options.capabilitiesFor(message.nodeId)?.includes("agent.parent.set")) return { reply: result("unsupported") };
        const current = this.options.feed.lookupKillTarget(message.nodeId, message.agentId);
        if (current?.occurrenceId !== message.occurrenceId) return { reply: error("target-not-found") };
        const observedRoster = this.options.roster();
        const roster = this.roster(observedRoster);
        // Until the feed confirms this edge or a retry succeeds, another child could rely on an unknown write.
        if ([...this.pending.values()].some((pending) => pending.uncertain && agentKey(pending.nodeId, pending.agentId) !== agentKey(message.nodeId, message.agentId))) return { reply: error("delivery-unconfirmed") };
        const selected = this.selection(message, roster);
        if ("refusal" in selected) return { reply: result(selected.refusal) };
        selectedParent = selected.parent;
        const observedChild = observedRoster.find((agent) => agent.nodeId === message.nodeId && agent.agentId === message.agentId);
        parentBefore = observedChild?.parentRef === undefined ? null : fleetParentRefToWire(observedChild.parentRef);
        rawBefore = this.options.rawParent(message.nodeId, message.agentId);
        return { dispatched: this.options.authority.dispatch(message.nodeId, { sessionKey: key, ownerId, epoch: message.epoch }, "agent.parent.set",
          { paneId: record.paneId, occupant: { terminalId: record.terminalId, sessionId: record.sessionId ?? null }, parent: selected.parent }, { deadline, mutation: true }) };
      }, onTimedOut: () => ({ reply: error("machine-not-connected") }), onWaitRejected: () => ({ reply: error("internal") }) });
    if ("reply" in ready) return ready.reply;
    if (ready.dispatched.kind === "refused") return refused(ready.dispatched.reason);
    const { settlement } = await ready.dispatched.settled;
    if (settlement.outcome === "ok" || settlement.outcome === "unknown") {
      // Keep accepted edges while the feed lags; a new occurrence cannot inherit this reservation.
      this.pending.set(agentKey(message.nodeId, message.agentId), { nodeId: message.nodeId, agentId: message.agentId,
        occurrenceId: record.occurrenceId, sessionId: record.sessionId, parent: selectedParent, before: parentBefore, rawBefore, uncertain: settlement.outcome === "unknown" });
      return settlement.outcome === "ok" ? result("updated") : error("delivery-unconfirmed");
    }
    if (settlement.outcome === "unsupported") return result("unsupported");
    if (settlement.outcome === "refused") {
      return refused(refusalCode(settlement.reason));
    }
    return error("internal");
  }
}
