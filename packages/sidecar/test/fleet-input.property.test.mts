/**
 * Properties: a send dispatches only when the independent model's current owner, epoch, pane, and
 * acknowledged fence match, and never after an unacknowledged fence change. The model covers
 * lease claims and releases, pane moves, fence raises and acknowledgements, and sends.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  MachineAuthorityRegistry,
  type AuthorityDispatcherPort,
  type DispatchedSettlement,
  type LeaseTransition,
} from "../src/connector-uplink/machine-authority.ts";
import { RemoteInputPort } from "../src/input/remote-port.ts";
import type { DaemonInputPort, InputAdmissionValidator } from "../src/input/index.ts";

const NODE_ID = "node-input-property";
const SESSION_ID = "session-input-property";
const PANE_IDS = ["pane-a", "pane-b", "pane-c"] as const;
const OWNER_IDS = ["owner-a", "owner-b"] as const;

type InputOperation =
  | Readonly<{ kind: "claim"; ownerIndex: number }>
  | Readonly<{ kind: "release" }>
  | Readonly<{ kind: "move"; paneIndex: number }>
  | Readonly<{ kind: "raise" }>
  | Readonly<{ kind: "acknowledge" }>
  | Readonly<{
      kind: "send";
      ownerIndex: number;
      epoch: number;
      paneIndex: number;
    }>
  | Readonly<{ kind: "send-current" }>;

type InputModel = Readonly<{
  ownerId: string | undefined;
  epoch: number;
  paneId: string;
  fence: number;
  acknowledgedFence: number | undefined;
}>;

type DispatchRecord = Readonly<{
  action: string;
  fence: number;
  mutation: boolean;
}>;

const operationArbitrary: fc.Arbitrary<InputOperation> = fc.oneof(
  fc.record({ kind: fc.constant("claim"), ownerIndex: fc.integer({ min: 0, max: 1 }) }),
  fc.constant({ kind: "release" }),
  fc.record({ kind: fc.constant("move"), paneIndex: fc.integer({ min: 0, max: 2 }) }),
  fc.constant({ kind: "raise" }),
  fc.constant({ kind: "acknowledge" }),
  fc.record({
    kind: fc.constant("send"),
    ownerIndex: fc.integer({ min: 0, max: 1 }),
    epoch: fc.integer({ min: 1, max: 5 }),
    paneIndex: fc.integer({ min: 0, max: 2 }),
  }),
  fc.constant({ kind: "send-current" }),
);

function ownerAt(ownerIndex: number): string {
  return OWNER_IDS[ownerIndex] ?? OWNER_IDS[0];
}

function paneAt(paneIndex: number): string {
  return PANE_IDS[paneIndex] ?? PANE_IDS[0];
}

function admissionFor(
  model: InputModel,
  ownerId: string,
  epoch: number,
  paneId: string,
  onAccepted: () => void,
): InputAdmissionValidator {
  return {
    inputAdmission: {
      nodeId: NODE_ID,
      sessionId: SESSION_ID,
      paneId,
      ownerId,
      epoch,
    },
    admit: () => {
      if (model.ownerId === undefined) {
        return { kind: "no-lease" as const };
      }
      if (model.ownerId !== ownerId || model.epoch !== epoch) {
        return {
          kind: "stale-owner" as const,
          ownerId: model.ownerId,
          epoch: model.epoch,
        };
      }
      if (model.paneId !== paneId) {
        return { kind: "moved" as const, paneId: model.paneId };
      }
      onAccepted();
      return { kind: "ok" as const };
    },
  };
}

type InputPortFactory = () => DaemonInputPort;

type InputTraceContext = {
  readonly authority: MachineAuthorityRegistry;
  readonly remote: DaemonInputPort;
  readonly dispatchRecords: DispatchRecord[];
  readonly leg: object;
  leaseListener: ((event: LeaseTransition) => void) | undefined;
};

async function runInputTrace(
  operations: readonly InputOperation[],
  inputPortFactory?: InputPortFactory,
): Promise<void> {
  const context = createInputTraceContext(inputPortFactory);
  let model: InputModel = {
    ownerId: undefined,
    epoch: 0,
    paneId: PANE_IDS[0],
    fence: 1,
    acknowledgedFence: 1,
  };
  let admittedSendCount = 0;
  const traceOperations: readonly InputOperation[] = [
    { kind: "claim", ownerIndex: 0 },
    { kind: "acknowledge" },
    { kind: "send-current" },
    ...operations,
  ];
  for (const [operationIndex, operation] of traceOperations.entries()) {
    const result = await applyInputOperation(context, model, operation, operationIndex);
    model = result.model;
    admittedSendCount += result.admitted ? 1 : 0;
  }
  assert.ok(admittedSendCount > 0, "trace must exercise an admitted send");
}

function createInputTraceContext(inputPortFactory?: InputPortFactory): InputTraceContext {
  const dispatchRecords: DispatchRecord[] = [];
  let requestCount = 0;
  const dispatcher: AuthorityDispatcherPort = {
    dispatch: (_nodeId, action, _payload, options) => {
      requestCount += 1;
      dispatchRecords.push({
        action,
        fence: options.fence,
        mutation: options.mutation,
      });
      return Promise.resolve({
        requestId: `input-property-request-${String(requestCount)}`,
        action,
        outcome: "ok",
        cause: "property-control",
        result: { accepted: true },
      } as DispatchedSettlement<typeof action>);
    },
    resolveMutations: () => undefined,
    unresolvedMutations: () => [],
  };
  const authority = new MachineAuthorityRegistry({
    dispatcher,
    sendOnControlLeg: () => true,
  });
  const leg = {};
  const context: InputTraceContext = {
    authority,
    remote: inputPortFactory?.() ?? new RemoteInputPort({
      authority,
      capabilitiesFor: () => ["pane.input"],
      callDeadlineMs: 500,
      clock: () => 12,
    }),
    dispatchRecords,
    leg,
    leaseListener: undefined,
  };
  authority.controlAdmitted(NODE_ID, leg);
  authority.fenceAcknowledged(NODE_ID, leg, {
    type: "connector.fence.ack",
    fence: 1,
    legId: "input-property-leg",
    daemonGeneration: 1,
  });
  authority.observeLeases({
    onLeaseEvent: (listener) => {
      context.leaseListener = listener;
      return () => {
        context.leaseListener = undefined;
      };
    },
  });
  return context;
}

type InputOperationResult = Readonly<{
  model: InputModel;
  admitted: boolean;
}>;

async function applyInputOperation(
  context: InputTraceContext,
  model: InputModel,
  operation: InputOperation,
  operationIndex: number,
): Promise<InputOperationResult> {
  switch (operation.kind) {
    case "claim":
      return { model: applyClaim(context, model, operation), admitted: false };
    case "release":
      return { model: applyRelease(context, model), admitted: false };
    case "move":
      return { model: { ...model, paneId: paneAt(operation.paneIndex) }, admitted: false };
    case "raise":
      return { model: applyRaise(context, model), admitted: false };
    case "acknowledge":
      return { model: applyAcknowledgement(context, model, operationIndex), admitted: false };
    case "send":
    case "send-current":
      return {
        model,
        admitted: await verifySend(context, model, operation, operationIndex),
      };
  }
}

function applyClaim(
  context: InputTraceContext,
  model: InputModel,
  operation: Extract<InputOperation, { kind: "claim" }>,
): InputModel {
  const ownerId = ownerAt(operation.ownerIndex);
  const nextModel = {
    ...model,
    ownerId,
    epoch: model.epoch + 1,
    ...(model.ownerId === undefined ? {} : { fence: model.fence + 1, acknowledgedFence: undefined }),
  };
  context.leaseListener?.({
    key: { nodeId: NODE_ID, sessionId: SESSION_ID },
    kind: "granted",
    ownerId,
    epoch: nextModel.epoch,
  });
  return nextModel;
}

function applyRelease(context: InputTraceContext, model: InputModel): InputModel {
  const ownerId = model.ownerId;
  const nextModel = { ...model, ownerId: undefined,
    ...(ownerId === undefined ? { fence: model.fence + 1, acknowledgedFence: undefined } : {}) };
  context.leaseListener?.({
    key: { nodeId: NODE_ID, sessionId: SESSION_ID },
    kind: "released",
    reason: "released",
    ownerId: ownerId ?? OWNER_IDS[0],
    epoch: model.epoch,
  });
  return nextModel;
}

function applyRaise(context: InputTraceContext, model: InputModel): InputModel {
  context.authority.credentialGenerationChanged([NODE_ID]);
  return {
    ...model,
    fence: model.fence + 1,
    acknowledgedFence: undefined,
  };
}

function applyAcknowledgement(
  context: InputTraceContext,
  model: InputModel,
  operationIndex: number,
): InputModel {
  const verdict = context.authority.fenceAcknowledged(NODE_ID, context.leg, {
    type: "connector.fence.ack",
    fence: model.fence,
    legId: "input-property-leg",
    daemonGeneration: 1,
  });
  assert.equal(verdict.accepted, true, `acknowledgement ${String(operationIndex)}`);
  return { ...model, acknowledgedFence: model.fence };
}

function sendArguments(
  model: InputModel,
  operation: Extract<InputOperation, { kind: "send" | "send-current" }>,
): Readonly<{ ownerId: string; epoch: number; paneId: string }> {
  if (operation.kind === "send-current") {
    return {
      ownerId: model.ownerId ?? OWNER_IDS[0],
      epoch: model.epoch,
      paneId: model.paneId,
    };
  }
  return {
    ownerId: ownerAt(operation.ownerIndex),
    epoch: operation.epoch,
    paneId: paneAt(operation.paneIndex),
  };
}

async function verifySend(
  context: InputTraceContext,
  model: InputModel,
  operation: Extract<InputOperation, { kind: "send" | "send-current" }>,
  operationIndex: number,
): Promise<boolean> {
  const { ownerId, epoch, paneId } = sendArguments(model, operation);
  let admissionFence: number | undefined;
  const admission = admissionFor(model, ownerId, epoch, paneId, () => {
    admissionFence = model.fence;
  });
  const recordCountBefore = context.dispatchRecords.length;
  const expectedAccepted = model.ownerId === ownerId
    && model.epoch === epoch
    && model.paneId === paneId
    && model.acknowledgedFence === model.fence;
  const sendResult = context.remote.sendText(
    NODE_ID,
    paneId,
    `property-input-${String(operationIndex)}`,
    admission,
  );
  if (expectedAccepted) {
    await sendResult;
    assert.equal(context.dispatchRecords.length, recordCountBefore + 1);
    const dispatchRecord = context.dispatchRecords.at(-1);
    assert.deepEqual(dispatchRecord, {
      action: "pane.input",
      fence: admissionFence,
      mutation: true,
    });
    return true;
  }
  await assert.rejects(sendResult);
  assert.equal(context.dispatchRecords.length, recordCountBefore);
  return false;
}

void test("remote input preserves lease, pane, and fence invariants across generated traces", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(operationArbitrary, { minLength: 1, maxLength: 60 }),
      async (operations) => {
        await runInputTrace(operations);
      },
    ),
    { numRuns: 20 },
  );
});
