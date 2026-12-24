/**
 * The 7.0 ordering rule, model-checked over generated interleavings.
 *
 * The model is a bookkeeper stated without reference to how either half is built. It counts
 * authority transitions, remembers the fence each mutation was authorized under, and remembers the
 * leg and the acknowledged incarnation each readiness proof was taken under. It reads two things
 * from the implementation and nothing else: the verdict of `admit`, and whether a pane is bound.
 *
 * The model never discards a proof. One whose leg or incarnation has moved on is kept as
 * an expected STALE proof and the registry is required to have dropped it; a proof still under the
 * current pair is required to be bound and to carry the current incarnation. A model that cleared
 * its own record every turn would pass whatever the registry did, which is what an earlier version
 * of this file did.
 *
 * Properties: ordering: in a generated interleaving of dispatch, reply, disconnect, revocation,
 * lease replacement and daemon restart, no mutation authorized under a predecessor executes after
 * the successor takes effect, and no successor takes effect while an execution is unresolved
 * (model-checked against the 7.0 rule).
 *
 * What this model cannot reach, stated so a reader does not credit it with more than it proves. `attemptWrite` always offers the current link and the model's own generation, so two arms
 * of `ConnectorFence.admit` never fire here:
 *
 * - the fence comparison, `request.fence < highestAcknowledged`: carried by control 1a in
 *   fleet-fence.test.mts and by "admit refuses an older fence, a foreign incarnation and a stale
 *   link, in that order" in packages/connector/test/fence.test.mts;
 * - the stale-link branch: carried by the same connector test and by "a fence on a link that is not
 *   current is ignored" beside it.
 *
 * Reaching them from here would mean generating a write on a link the model has already replaced,
 * which is a different property: those two are deterministic controls, and this file does not stand
 * in for them.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import {
  ConnectorFence,
  type FenceOutstandingSet,
  type FenceRefusalKind,
} from "@cairn/connector";
import {
  MachineAuthorityRegistry,
  type AuthorityDispatcherPort,
  type DispatchedSettlement,
} from "../src/connector-uplink/machine-authority.ts";

const NODE_ID = "node-property";
const SESSION = "session-1";
const OCCURRENCE = "occurrence-1";
const UNRELATED = "session-2";


const SPAWN = "spawn:cleanup";

const TRANSITIONS = [
  "grantLease",
  "releaseLease",
  "grantOccurrence",
  "grantUnrelated",
  "releaseUnrelated",
  "dispatchResize",
  "dispatchCleanupClose",
  "dispatchStart",
  "revokeCredential",
  "replaceControlLeg",
  "disconnect",
  "restartDaemon",
  "dispatchMutation",
  "dispatchRead",
  "attemptWrite",
  "settleOldest",
] as const;

type Transition = (typeof TRANSITIONS)[number];

type ModelMutation = {
  readonly requestId: string;
  readonly authorizedFence: number;
  readonly daemonGeneration: number;
  readonly grants: ReadonlyMap<string, number | undefined>;
  readonly keys: readonly string[];
  readonly close: boolean;
  issued: boolean;
};

/** One readiness proof, kept for the life of the trace so its invalidation can be required. */
type ModelProof = {
  readonly paneId: string;
  readonly legEpoch: number;
  readonly observedGeneration: number;
};

type Model = {
  fence: number;
  legEpoch: number;
  /** The daemon incarnation the connector is running now. */
  generation: number;
  /** The incarnation the sidecar has accepted on the current leg, read off the acknowledgement. */
  observedGeneration: number | undefined;
  legPresent: boolean;
  acknowledgedFence: number | undefined;
  holders: Map<string, number>;
  grants: Map<string, number>;
  unresolved: ReturnType<AuthorityDispatcherPort["unresolvedMutations"]>;
  expectedUnresolved: ModelMutation[];
  /**
   * What the connector still holds. The sidecar resolving a mutation does not make the connector's
   * entry vanish, so pruning this by the acknowledgement would hide the very write being checked.
   */
  dispatched: ModelMutation[];
  proofs: ModelProof[];
};

type RunResult = Readonly<{ endedWith: Transition; violations: readonly string[]; bound: number }>;

/** Outstanding entries, keyed off the model so the fence sees the same set the rule reasons about. */
class ModelOutstanding implements FenceOutstandingSet {
  private readonly model: Model;

  public constructor(model: Model) {
    this.model = model;
  }

  public hasEntryBelow(fence: number): boolean {
    return this.model.dispatched.some((entry) => entry.authorizedFence < fence);
  }

  public hasEntryFromPreviousIncarnation(): boolean {
    return false;
  }

  public isEmpty(): boolean {
    return this.model.dispatched.length === 0;
  }

  public refuseUnissued(fence: number, kind: FenceRefusalKind): number {
    const before = this.model.dispatched.length;
    if (kind === "stale-fence") {
      this.model.dispatched = this.model.dispatched.filter(entry => entry.issued || entry.authorizedFence >= fence);
    }
    return before - this.model.dispatched.length;
  }
}

async function runTrace(transitions: readonly Transition[]): Promise<RunResult> {
  const violations: string[] = [];
  const model: Model = {
    fence: 0,
    legEpoch: 0,
    generation: 1,
    observedGeneration: undefined,
    legPresent: false,
    acknowledgedFence: undefined,
    holders: new Map(),
    grants: new Map(),
    unresolved: [],
    expectedUnresolved: [],
    dispatched: [],
    proofs: [],
  };

  let requestCounter = 0;
  let paneCounter = 0;
  let currentLeg: object = {};

  const dispatcher: AuthorityDispatcherPort = {
    dispatch: (_nodeId, action, _payload, options) => {
      requestCounter += 1;
      const requestId = `request-${requestCounter}`;
      if (options.mutation && action !== "workspace.create") {
        const keys = action === "pane.resize" ? [SESSION, OCCURRENCE]
          : action === "pane.close" ? [SPAWN, OCCURRENCE, SESSION] : action === "agent.start" ? [] : [SESSION];
        model.unresolved = [...model.unresolved, {
          requestId, action, fence: options.fence,
          ...(options.leaseAuthority === undefined ? {} : { leaseAuthority: options.leaseAuthority }),
        }];
        const entry = {
          requestId, authorizedFence: options.fence, daemonGeneration: options.daemonGeneration, issued: false,
          keys, close: action === "pane.close",
          grants: new Map((action === "pane.close" ? [...keys, UNRELATED] : keys).map(key => [key, model.grants.get(key)])),
        };
        model.dispatched.push(entry);
        model.expectedUnresolved.push(entry);
      }
      const settlement = action === "pane.readiness"
        ? { requestId, action, outcome: "ok", cause: "reply", result: { ready: true } }
        : action === "workspace.create"
          ? { requestId, action, outcome: "ok", cause: "reply", result: { workspaceId: "workspace", terminalId: "terminal", paneId: "pane-close" } }
          : { requestId, action, outcome: "unknown", cause: "reply" };
      return Promise.resolve(settlement as DispatchedSettlement<typeof action>);
    },
    resolveMutations: (_nodeId, acknowledgedFence) => {
      model.unresolved = model.unresolved.filter(entry => entry.fence >= acknowledgedFence);
      model.expectedUnresolved = model.expectedUnresolved.filter(entry => entry.authorizedFence >= acknowledgedFence);
    },
    unresolvedMutations: () => model.unresolved,
  };

  const outstanding = new ModelOutstanding(model);
  const fenceHolder: { fence: ConnectorFence | undefined } = { fence: undefined };
  const authority = new MachineAuthorityRegistry({
    dispatcher,
    sendOnControlLeg: (_nodeId, frame) => {
      if (!model.legPresent) {
        return false;
      }
      fenceHolder.fence?.fenceReceived(currentLeg, frame);
      return true;
    },
  });
  const fence = new ConnectorFence({
    outstanding,
    currentLink: () => (model.legPresent ? currentLeg : undefined),
    sendAck: (frame) => {
      if (!model.legPresent) {
        return false;
      }
      const unsettledBelowAcknowledgement = model.dispatched
        .filter((entry) => entry.authorizedFence < frame.fence)
        .map((entry) => entry.requestId);
      if (unsettledBelowAcknowledgement.length > 0) {
        violations.push(
          `acknowledgement ${frame.fence} preceded settlement of ${unsettledBelowAcknowledgement.join(", ")}`,
        );
      }
      const verdict = authority.fenceAcknowledged(NODE_ID, currentLeg, frame);
      if (verdict.accepted) {
        model.acknowledgedFence = frame.fence;
        model.observedGeneration = frame.daemonGeneration;
      }
      return true;
    },
    legId: () => `leg-${model.legEpoch}`,
  });
  fenceHolder.fence = fence;
  fence.daemonGenerationChanged(model.generation);

  const caller = {
    sessionKey: { nodeId: NODE_ID, sessionId: SESSION },
    ownerId: "owner-1",
    epoch: 1,
  };

  const admitLeg = (): void => {
    currentLeg = {};
    model.legEpoch += 1;
    // Admission is an authority transition in the model too, because it is one in the registry.
    model.fence += 1;
    model.legPresent = true;
    model.observedGeneration = undefined;
    model.acknowledgedFence = undefined;
    fence.controlLinkChanged();
    authority.controlAdmitted(NODE_ID, currentLeg);
  };

  const disconnect = (): void => {
    if (!model.legPresent) {
      return;
    }
    const goneLeg = currentLeg;
    model.legPresent = false;
    model.observedGeneration = undefined;
    model.acknowledgedFence = undefined;
    fence.controlLinkChanged();
    authority.legGone(NODE_ID, goneLeg);
  };

  const emitLease = (kind: "granted" | "released", sessionId = SESSION): void => {
    const previous = model.holders.get(sessionId);
    if (kind === "released" && previous === undefined) return;
    const epoch = kind === "released" ? previous! : (model.grants.get(sessionId) ?? 0) + 1;
    // A cleanup close cannot name the key its pane is taken under next, so any grant conflicts with it.
    // A release takes no pane, and the session's own end releases its key under a running close.
    const conflicts = model.expectedUnresolved.some(entry => entry.close && kind === "granted"
      || entry.keys.includes(sessionId) && !(entry.close && sessionId === SESSION));
    const starts = (): number => model.dispatched.filter(entry => entry.keys.length === 0).length;
    const startsBefore = starts();
    if (conflicts) {
      model.fence += 1;
      model.acknowledgedFence = undefined;
    }
    if (kind === "granted") {
      model.grants.set(sessionId, epoch);
      model.holders.set(sessionId, epoch);
      if (sessionId === SESSION) caller.epoch = epoch;
    } else model.holders.delete(sessionId);
    authority.observeLeases({
      onLeaseEvent: (listener) => {
        listener({
          key: { nodeId: NODE_ID, sessionId }, kind, ownerId: caller.ownerId, epoch,
          ...(kind === "released" ? { reason: "released" as const } : {}),
        });
        return () => undefined;
      },
    });
    if (!conflicts && starts() !== startsBefore) violations.push("a lease change on another key refused an unsent start");
  };

  const writeOptions = () => ({ deadline: Deadline.after(10_000, monotonicNowMs), mutation: true });
  const checkDispatch = (outcome: { kind: string }, expected: boolean): void => {
    if ((outcome.kind === "dispatched") !== (expected && model.legPresent && model.acknowledgedFence === model.fence)) {
      violations.push("sidecar dispatch disagreed with the current lease or acknowledged fence");
    }
  };
  const dispatchMutation = (): void => checkDispatch(authority.dispatch(
    NODE_ID, caller, "pane.input", { paneId: "pane-input", text: "hi" }, writeOptions(),
  ), model.holders.has(SESSION));
  const dispatchResize = (): void => checkDispatch(authority.dispatch(
    NODE_ID, caller, "pane.resize", { paneId: "pane-resize", rows: 40, columns: 80, occupant: { terminalId: "terminal", sessionId: SESSION } },
    { ...writeOptions(), holderKeys: [SESSION, OCCURRENCE] },
  ), [SESSION, OCCURRENCE].every(key => !model.holders.has(key) || model.holders.get(key) === caller.epoch));
  // A spawn cleanup closes under its own caller key, never a key of the pane it closes.
  const spawner = { sessionKey: { nodeId: NODE_ID, sessionId: SPAWN }, ownerId: "spawner", epoch: 0 };
  const dispatchCleanupClose = async (): Promise<void> => {
    if (model.holders.has(SESSION) || model.holders.has(OCCURRENCE)) return;
    const created = authority.dispatch(NODE_ID, spawner, "workspace.create",
      { label: "test", workingDirectory: "/work" }, writeOptions());
    if (created.kind !== "dispatched") return;
    await created.settled;
    checkDispatch(authority.dispatch(NODE_ID, spawner, "pane.close", { paneId: "pane-close" },
      { ...writeOptions(), holderKeys: [OCCURRENCE, SESSION] }), true);
  };
  const dispatchStart = (): void => checkDispatch(authority.dispatch(
    NODE_ID, spawner, "agent.start", { paneId: "pane-start", kind: "claude", name: "start", args: [], workingDirectory: "/work" },
    writeOptions(),
  ), true);

  /** Each read takes a fresh pane, so every proof has exactly one expected state of its own. */
  const dispatchRead = async (): Promise<void> => {
    paneCounter += 1;
    const paneId = `pane-${paneCounter}`;
    const expectedLegEpoch = model.legEpoch;
    const expectedGeneration = model.observedGeneration;
    const outcome = authority.dispatch(
      NODE_ID,
      caller,
      "pane.readiness",
      { paneId },
      { deadline: Deadline.after(10_000, monotonicNowMs), mutation: false },
    );
    if (outcome.kind !== "dispatched") {
      return;
    }
    await outcome.settled;
    if (expectedGeneration === undefined) {
      violations.push("a readiness read was authorized with no acknowledged incarnation");
      return;
    }
    model.proofs.push({
      paneId,
      legEpoch: expectedLegEpoch,
      observedGeneration: expectedGeneration,
    });
  };

  const attemptWrite = (): void => {
    const oldest = model.dispatched.find(entry => !entry.issued);
    if (!model.legPresent || oldest === undefined) return;
    const verdict = fence.admit(
      { fence: oldest.authorizedFence, daemonGeneration: oldest.daemonGeneration }, currentLeg,
    );
    if (verdict.kind !== "ok") return;
    oldest.issued = true;
    if ([...oldest.grants].some(([key, epoch]) => model.grants.get(key) !== epoch)) {
      violations.push("a predecessor write was admitted after a new holder was granted a checked key");
    }
  };

  const settleOldest = (): void => {
    const settled = model.dispatched.shift();
    if (settled === undefined) {
      return;
    }
    model.unresolved = model.unresolved.filter((entry) => entry.requestId !== settled.requestId);
    model.expectedUnresolved = model.expectedUnresolved.filter(entry => entry.requestId !== settled.requestId);
    fence.outstandingChanged();
  };

  const restartDaemon = (): void => {
    model.generation += 1;
    fence.daemonGenerationChanged(undefined);
    fence.daemonGenerationChanged(model.generation);
  };

  const revokeCredential = (): void => {
    model.fence += 1;
    authority.credentialGenerationChanged([NODE_ID]);
  };

  const apply: Readonly<Record<Transition, () => void | Promise<void>>> = {
    grantLease: () => emitLease("granted"),
    releaseLease: () => emitLease("released"),
    grantOccurrence: () => emitLease("granted", OCCURRENCE),
    grantUnrelated: () => emitLease("granted", UNRELATED),
    releaseUnrelated: () => emitLease("released", UNRELATED),
    dispatchResize,
    dispatchCleanupClose,
    dispatchStart,
    revokeCredential,
    replaceControlLeg: admitLeg,
    disconnect,
    restartDaemon,
    dispatchMutation,
    dispatchRead,
    attemptWrite,
    settleOldest,
  };

  /**
   * Every proof ever taken is checked every turn against the model's own record of the pair it was
   * taken under. A proof under the current pair must still be bound and carry the current
   * incarnation; every other proof must be gone.
   */
  const checkProofs = (): void => {
    for (const proof of model.proofs) {
      const bound = authority.evidenceForPane(NODE_ID, proof.paneId);
      const stillCurrent =
        model.legPresent &&
        proof.legEpoch === model.legEpoch &&
        proof.observedGeneration === model.observedGeneration;
      if (stillCurrent) {
        if (bound === undefined) {
          violations.push(`proof for ${proof.paneId} was dropped while its leg and incarnation hold`);
        } else if (bound.remoteGeneration !== proof.observedGeneration) {
          violations.push(`proof for ${proof.paneId} is bound to the wrong incarnation`);
        }
        continue;
      }
      if (bound !== undefined) {
        violations.push(`proof for ${proof.paneId} survived a leg or incarnation change`);
      }
    }
  };

  admitLeg();

  let endedWith: Transition = transitions[0] ?? "grantLease";
  for (const transition of transitions) {
    endedWith = transition;
    await apply[transition]();
    checkProofs();
    if (authority.announcedFence(NODE_ID) !== model.fence) violations.push(`unexpected fence after ${transition}`);
  }

  return { endedWith, violations, bound: model.proofs.length };
}

void test("the 7.0 ordering rule holds over generated interleavings, and every transition ends a trace", async () => {
  const endings = new Set<Transition>();
  let boundProofs = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom(...TRANSITIONS), { minLength: 1, maxLength: 24 }),
      async (transitions) => {
        const result = await runTrace(transitions);
        endings.add(result.endedWith);
        boundProofs += result.bound;
        assert.deepEqual(result.violations, [], result.violations.join("; "));
        return true;
      },
    ),
    { numRuns: 400, examples: [
      [["grantLease", "dispatchMutation", "grantUnrelated", "releaseLease", "grantLease", "attemptWrite"]],
      [["grantLease", "dispatchResize", "grantOccurrence", "attemptWrite"]],
      [["dispatchCleanupClose", "grantUnrelated", "attemptWrite"]],
      [["dispatchCleanupClose", "grantLease", "attemptWrite"]],
      [["dispatchStart", "grantUnrelated", "attemptWrite"]],
      [["grantUnrelated", "dispatchResize", "releaseUnrelated", "attemptWrite"]],
    ] },
  );

  // A sample that never reached a transition proves nothing about it, so every kind is required.
  assert.deepEqual(
    [...TRANSITIONS].filter((transition) => !endings.has(transition)),
    [],
    "every transition ended at least one trace in the sample",
  );
  // And a sample that never bound a proof would satisfy the evidence invariant by having nothing.
  assert.equal(boundProofs > 0, true, "the sample took at least one readiness proof");
});
