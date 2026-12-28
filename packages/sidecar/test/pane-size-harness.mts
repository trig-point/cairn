/**
 * A pane size world: a real lease registry and machine authority, a recording dispatcher whose
 * settlements the test decides, and a feed the test publishes by hand. The reconciler and the
 * ingress handler are wired to it exactly as compose wires them.
 */
import type { AgentGoneMessage, AgentStateMessage, PaneResizeMessage, ServerMessage } from "@cairn/contract";
import type { PaneResizeActionResult, UplinkActionName } from "@cairn/contract/fleet";
import {
  MachineAuthorityRegistry,
  type AuthorityCaller,
  type AuthorityDispatcherPort,
  type DispatchedSettlement,
} from "../src/connector-uplink/machine-authority.ts";
import { LeaseRegistry, occurrenceLeaseKey, type LeaseKey } from "../src/lease/index.ts";
import {
  PaneResizeHandler,
  PaneSizeReconciler,
  type PaneSizeFeed,
  type PinnedSizes,
} from "../src/resize/index.ts";

export const NODE_ID = "node-size";

export type Geometry = Readonly<{ width: number; height: number }>;

export type SentResize = {
  readonly requestId: string;
  readonly payload: Readonly<{ paneId: string; columns: number; rows: number }>;
  readonly caller: AuthorityCaller;
  /** The page request this attempt carries, filled in by onResizeStarted in the same turn. */
  setterRequestId: string;
  readonly leg: object;
  settled: boolean;
  readonly resolve: (settlement: DispatchedSettlement<"pane.resize">) => void;
};

type AgentRecord = {
  paneId: string;
  sessionId: string | null;
  rows: number | undefined;
  columns: number | undefined;
  listed: boolean;
  cairnAgentId?: string;
  idUnreadable?: boolean;
};

export type PaneKey = Readonly<{ sessionId: string }> | Readonly<{ occurrenceId: string }>;

export function paneSizeWorld(options: Readonly<{
  pinned?: (authority: Pick<MachineAuthorityRegistry, "dispatch">) => PinnedSizes;
  /** Every send takes this size, as for a pane that keeps one. */
  kept?: Geometry | undefined;
}> = {}) {
  // No timer: a lease in these tests lives until it is released.
  const leases = new LeaseRegistry({ ttlMs: 60_000, schedule: () => () => undefined });
  const sent: SentResize[] = [];
  /** The request ids the reconciler asked the connector to cancel, in order. */
  const cancels: string[] = [];
  let pendingCaller: AuthorityCaller | undefined;
  let currentLeg: object | undefined;
  const offeredByLeg = new Map<object, readonly UplinkActionName[]>();
  const dispatcher: AuthorityDispatcherPort = {
    dispatch<TAction extends UplinkActionName>(
      _nodeId: string,
      action: TAction,
      payload: unknown,
      options: Readonly<{ onSent?: (requestId: string) => void }>,
    ): Promise<DispatchedSettlement<TAction>> {
      const { promise, resolve } = Promise.withResolvers<DispatchedSettlement<TAction>>();
      if (action === "cancel") {
        cancels.push((payload as Readonly<{ targetRequestId: string }>).targetRequestId);
        return promise;
      }
      if (action !== "pane.resize" || pendingCaller === undefined || currentLeg === undefined) {
        throw new Error(`unexpected dispatch of ${action}`);
      }
      const requestId = `action-${String(sent.length + 1)}`;
      options.onSent?.(requestId);
      sent.push({
        requestId,
        payload: payload as SentResize["payload"],
        caller: pendingCaller,
        setterRequestId: "",
        leg: currentLeg,
        settled: false,
        resolve: resolve as unknown as SentResize["resolve"],
      });
      return promise;
    },
    resolveMutations: () => undefined,
    unresolvedMutations: () => [],
  };
  const authority = new MachineAuthorityRegistry({ dispatcher, sendOnControlLeg: () => true });
  authority.observeLeases(leases);

  const agents = new Map<string, AgentRecord>();
  // Each occurrence gets its own herdr terminal here, so a replacement is always another agent.
  const terminalIdFor = (occurrenceId: string): string => `terminal-${occurrenceId}`;
  const feed: PaneSizeFeed = {
    locateSession(nodeId, sessionId) {
      if (nodeId !== NODE_ID) {
        return undefined;
      }
      const matches = [...agents].filter(([, agent]) => agent.listed && agent.sessionId === sessionId);
      const [match] = matches;
      return match === undefined || matches.length > 1
        ? undefined
        : { paneId: match[1].paneId, occurrenceId: match[0], agentId: terminalIdFor(match[0]) };
    },
    locateOccurrence(nodeId, occurrenceId) {
      const agent = agents.get(occurrenceId);
      return nodeId !== NODE_ID || agent === undefined || !agent.listed
        ? undefined
        : { paneId: agent.paneId, sessionId: agent.sessionId, agentId: terminalIdFor(occurrenceId) };
    },
  };
  const offeredCapabilitiesFor = (): readonly string[] =>
    currentLeg === undefined ? [] : offeredByLeg.get(currentLeg) ?? [];
  const trackedOutcomes: Promise<Readonly<{ kind: string }>>[] = [];
  const recording: Pick<MachineAuthorityRegistry, "dispatch"> = {
    dispatch: (nodeId, caller, action, payload, dispatchOptions) => {
      pendingCaller = caller;
      try {
        return authority.dispatch(nodeId, caller, action, payload, dispatchOptions);
      } finally {
        pendingCaller = undefined;
      }
    },
  };
  const pinned = options.pinned?.(recording);
  const { kept } = options;
  const reconciler = new PaneSizeReconciler({
    ...(kept === undefined ? {} : { sizeFor: () => kept }),
    ...(pinned === undefined ? {} : { sizeFor: (nodeId, paneId, asked) => pinned.sizeFor(nodeId, paneId, asked) }),
    authority: {
      controlReadiness: (nodeId) => authority.controlReadiness(nodeId),
      dispatch: recording.dispatch,
    },
    leases,
    feed,
    offeredCapabilitiesFor,
    callDeadlineMs: 5_000,
    clock: () => 0,
    onResizeStarted: (request, outcome) => {
      const attempt = sent.at(-1);
      if (attempt !== undefined && attempt.setterRequestId === "") {
        attempt.setterRequestId = request.requestId;
      }
      trackedOutcomes.push(outcome);
    },
  });
  authority.onFenceAcknowledged((nodeId) => reconciler.readinessChanged(nodeId));
  authority.onControlAdmitted((nodeId) => reconciler.readinessChanged(nodeId));
  const handler = new PaneResizeHandler({ leases, feed, offeredCapabilitiesFor, reconciler });

  const publish = (occurrenceId: string): void => {
    const agent = agents.get(occurrenceId);
    if (agent === undefined) {
      throw new Error(`no agent ${occurrenceId}`);
    }
    const message = {
      type: "agent.state",
      nodeId: NODE_ID,
      agentId: `agent-${occurrenceId}`,
      name: `agent-${occurrenceId}`,
      sessionId: agent.sessionId,
      paneId: agent.paneId,
      occurrenceId,
      state: "waiting",
      ...(agent.rows === undefined ? {} : { nativeRows: agent.rows }),
      ...(agent.columns === undefined ? {} : { nativeColumns: agent.columns }),
      ...(agent.cairnAgentId === undefined ? {} : agent.idUnreadable === true ? { cairnAgentIdStatus: "store-unreadable" }
        : { cairnAgentId: agent.cairnAgentId, cairnAgentIdStatus: "bound" }),
    } as unknown as AgentStateMessage;
    pinned?.observeFeed({ nodeId: NODE_ID, message });
    reconciler.observeFeed({ nodeId: NODE_ID, message });
  };

  const world = {
    leases,
    authority,
    reconciler,
    handler,
    sent,
    cancels,
    trackedOutcomes,
    agents,
    admitLeg(capabilities: readonly UplinkActionName[] = ["pane.resize"]): object {
      const leg = {};
      offeredByLeg.set(leg, capabilities);
      currentLeg = leg;
      authority.controlAdmitted(NODE_ID, leg);
      return leg;
    },
    currentLeg(): object | undefined {
      return currentLeg;
    },
    /** Rewrites what a leg offered, which only a dispatcher out of step with the hello would see. */
    setOffered(leg: object, capabilities: readonly UplinkActionName[]): void {
      offeredByLeg.set(leg, capabilities);
    },
    acknowledge(): void {
      if (currentLeg === undefined) {
        throw new Error("no leg to acknowledge on");
      }
      const verdict = authority.fenceAcknowledged(NODE_ID, currentLeg, {
        type: "connector.fence.ack",
        fence: authority.inspect(NODE_ID).fence,
        legId: "leg",
        daemonGeneration: 1,
      });
      if (!verdict.accepted) {
        throw new Error(`acknowledgement rejected as ${verdict.rejection}`);
      }
    },
    ready(capabilities?: readonly UplinkActionName[]): object {
      const leg = world.admitLeg(capabilities);
      world.acknowledge();
      return leg;
    },
    addAgent(
      occurrenceId: string,
      options: Readonly<{ paneId?: string; sessionId?: string | null; rows?: number; columns?: number }> = {},
    ): void {
      agents.set(occurrenceId, {
        paneId: options.paneId ?? "w1:p1",
        sessionId: options.sessionId === undefined ? "session-1" : options.sessionId,
        rows: options.rows,
        columns: options.columns,
        listed: true,
      });
      publish(occurrenceId);
    },
    /** What the feed reports for the pane; the new state is published at once. */
    observe(occurrenceId: string, rows: number | undefined, columns: number | undefined): void {
      const agent = agents.get(occurrenceId);
      if (agent === undefined) {
        throw new Error(`no agent ${occurrenceId}`);
      }
      agent.rows = rows;
      agent.columns = columns;
      publish(occurrenceId);
    },
    /** The agent's Cairn ID becomes confirmed. */
    bind(occurrenceId: string, cairnAgentId: string): void {
      agents.get(occurrenceId)!.cairnAgentId = cairnAgentId;
      publish(occurrenceId);
    },
    setIdUnreadable(occurrenceId: string, unreadable: boolean): void {
      agents.get(occurrenceId)!.idUnreadable = unreadable;
      publish(occurrenceId);
    },
    republish(occurrenceId: string): void {
      publish(occurrenceId);
    },
    observed(occurrenceId: string): Geometry | undefined {
      const agent = agents.get(occurrenceId);
      return agent?.rows === undefined || agent.columns === undefined
        ? undefined
        : { width: agent.columns, height: agent.rows };
    },
    /** Hidden from lookups without a departure, as a listing that lags would be. */
    setListed(occurrenceId: string, listed: boolean): void {
      const agent = agents.get(occurrenceId);
      if (agent !== undefined) {
        agent.listed = listed;
      }
    },
    depart(occurrenceId: string): void {
      const agent = agents.get(occurrenceId);
      if (agent === undefined) {
        return;
      }
      agents.delete(occurrenceId);
      const message = {
        type: "agent.gone",
        nodeId: NODE_ID,
        agentId: `agent-${occurrenceId}`,
        sessionId: agent.sessionId,
        paneId: agent.paneId,
        occurrenceId,
        reason: "pane-closed",
      } as AgentGoneMessage;
      reconciler.observeFeed({ nodeId: NODE_ID, message });
    },
    leaseKey(key: PaneKey): LeaseKey {
      return "sessionId" in key
        ? { nodeId: NODE_ID, sessionId: key.sessionId }
        : occurrenceLeaseKey(NODE_ID, key.occurrenceId);
    },
    claim(ownerId: string, key: PaneKey): number {
      const granted = leases.claim(world.leaseKey(key), ownerId, `claim-${ownerId}`);
      if (granted.type !== "lease.granted") {
        throw new Error(`claim by ${ownerId} was ${granted.type}`);
      }
      return granted.epoch;
    },
    release(ownerId: string, key: PaneKey, epoch: number): void {
      const released = leases.release(world.leaseKey(key), ownerId, epoch, `release-${ownerId}`);
      if (released.type !== "lease.released") {
        throw new Error(`release by ${ownerId} was ${released.type}`);
      }
    },
    page(ownerId: string) {
      const replies: ServerMessage[] = [];
      let requestCount = 0;
      return {
        ownerId,
        replies,
        lastRequestId: (): string => `${ownerId}-resize-${String(requestCount)}`,
        resize(
          geometry: Geometry,
          key: PaneKey = { sessionId: "session-1" },
          options: Readonly<{ epoch?: number; paneId?: string }> = {},
        ): ServerMessage | undefined {
          requestCount += 1;
          const message = {
            type: "pane.resize",
            requestId: `${ownerId}-resize-${String(requestCount)}`,
            nodeId: NODE_ID,
            paneId: options.paneId ?? "w1:p1",
            epoch: options.epoch ?? 1,
            geometry,
            ...key,
          } as PaneResizeMessage;
          const response = handler.handle(message, ownerId, (reply) => replies.push(reply));
          if (response !== undefined) {
            replies.push(response);
          }
          return response;
        },
      };
    },
    /** Settles one attempt; the reconciler reacts once the promise chain has run. */
    async settle(attempt: SentResize, settlement: SettlementShape): Promise<void> {
      if (attempt.settled) {
        throw new Error(`${attempt.requestId} settled twice`);
      }
      attempt.settled = true;
      attempt.resolve(settlementFor(attempt, settlement));
      await drain();
    },
    unsettled(): SentResize[] {
      return sent.filter((attempt) => !attempt.settled);
    },
  };
  return world;
}

export type PaneSizeWorld = ReturnType<typeof paneSizeWorld>;

export type SettlementShape =
  | Readonly<{ kind: "applied"; rows?: number }>
  | Readonly<{ kind: "reverted"; rows: number }>
  | Readonly<{ kind: "refused"; code: string }>
  | Readonly<{ kind: "local-refused"; cause: string }>
  | Readonly<{ kind: "unsupported" }>
  | Readonly<{ kind: "unknown" }>;

function settlementFor(
  attempt: SentResize,
  shape: SettlementShape,
): DispatchedSettlement<"pane.resize"> {
  const base = { requestId: attempt.requestId, action: "pane.resize" as const };
  const requested = { columns: attempt.payload.columns, rows: attempt.payload.rows };
  if (shape.kind === "applied" || shape.kind === "reverted") {
    const rows = shape.rows ?? attempt.payload.rows;
    const result: PaneResizeActionResult = {
      columns: attempt.payload.columns,
      rows,
      outcome: shape.kind,
      requested,
      confirmed: "rows",
    };
    return { ...base, outcome: "ok", cause: "reply", result };
  }
  if (shape.kind === "refused") {
    return { ...base, outcome: "refused", cause: "reply", reason: { code: shape.code } };
  }
  if (shape.kind === "local-refused") {
    return { ...base, outcome: "refused", cause: shape.cause, reason: shape.cause };
  }
  if (shape.kind === "unsupported") {
    return { ...base, outcome: "unsupported", cause: "unsupported", reason: "unsupported" };
  }
  return { ...base, outcome: "unknown", cause: "reply" };
}

/** Lets every settlement already resolved run through the reconciler before the test looks. */
export async function drain(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
