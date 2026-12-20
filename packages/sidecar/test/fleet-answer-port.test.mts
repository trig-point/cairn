import assert from "node:assert/strict";
import test from "node:test";
import type { Deadline } from "@cairn/herdr-client";
import { DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS } from "@cairn/contract/config";
import {
  UPLINK_ACTION_NAMES,
  type ConnectorActionRequestFrame,
  type UplinkActionName,
} from "@cairn/contract/fleet";
import {
  QuestionAnswerHandler,
  type AgentStateReader,
} from "../src/answer/index.ts";
import {
  RemoteAnswerPort,
  RemoteAnswerPortError,
  type RemoteAnswerPortOptions,
} from "../src/answer/remote-port.ts";
import { createRemoteAnswerPort } from "../src/answer/remote-port.ts";
import {
  type AuthorityOutcome,
  MachineAuthorityRegistry,
  type AuthorityCaller,
  type LeaseTransition,
} from "../src/connector-uplink/machine-authority.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
import {
  fenceHarness,
  HARNESS_NODE_ID,
  HARNESS_PANE_TEXT,
  type FenceHarness,
} from "./fleet-fence-harness.mts";

const REMOTE_SESSION_ID = "answer-session";
const REMOTE_OWNER_ID = "answer-owner";
const REMOTE_PANE_ID = "answer-pane";
const REMOTE_CALL_DEADLINE_MILLISECONDS = DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS;
const REAL_SET_TIMEOUT = globalThis.setTimeout.bind(globalThis);
const REAL_CLEAR_TIMEOUT = globalThis.clearTimeout.bind(globalThis);

function withRealTestDeadline<TValue>(
  operation: Promise<TValue>,
  operationName: string,
): Promise<TValue> {
  return new Promise<TValue>((resolveValue, rejectError) => {
    const timeout = REAL_SET_TIMEOUT(
      () => rejectError(new Error(`${operationName} timed out`)),
      TEST_HANG_CEILING_MILLISECONDS,
    );
    operation.then(
      (value) => {
        REAL_CLEAR_TIMEOUT(timeout);
        resolveValue(value);
      },
      (error: unknown) => {
        REAL_CLEAR_TIMEOUT(timeout);
        rejectError(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

type AnswerActionPayload<TAction extends UplinkActionName> = Extract<
  ConnectorActionRequestFrame,
  Readonly<{ action: TAction }>
>["payload"];

type AnswerDispatchOptions = Readonly<{ deadline: Deadline; mutation: boolean }>;

type RemoteWorld = Readonly<{
  harness: FenceHarness;
  authority: MachineAuthorityRegistry;
  dispatchedActions: UplinkActionName[];
  emitLease(event: LeaseTransition): void;
  remote: RemoteAnswerPort;
  caller: AuthorityCaller;
}>;

async function remoteWorld(
  callDeadlineMs = REMOTE_CALL_DEADLINE_MILLISECONDS,
): Promise<RemoteWorld> {
  const harness = await fenceHarness({ withActionExecutor: true });
  await harness.settle();
  const leaseListeners = new Set<(event: LeaseTransition) => void>();
  const authority = new MachineAuthorityRegistry({
    dispatcher: harness.server.actionDispatcher,
    sendOnControlLeg: (nodeId, frame) => harness.server.sendOnControlLeg(nodeId, frame),
  });
  authority.observeLeases({
    onLeaseEvent: (listener) => {
      leaseListeners.add(listener);
      return () => leaseListeners.delete(listener);
    },
  });
  const dispatchedActions: UplinkActionName[] = [];
  const remoteAuthority: RemoteAnswerPortOptions["authority"] = {
    dispatch<TAction extends UplinkActionName>(
      nodeId: string,
      caller: AuthorityCaller,
      action: TAction,
      payload: AnswerActionPayload<TAction>,
      options: AnswerDispatchOptions,
    ): AuthorityOutcome<TAction> {
      dispatchedActions.push(action);
      return authority.dispatch(nodeId, caller, action, payload, options);
    },
  };
  const leg = {};
  authority.controlAdmitted(HARNESS_NODE_ID, leg);
  acknowledgeAuthority(harness, authority, leg);
  const caller: AuthorityCaller = {
    sessionKey: { nodeId: HARNESS_NODE_ID, sessionId: REMOTE_SESSION_ID },
    ownerId: REMOTE_OWNER_ID,
    epoch: 1,
  };
  const remote = createRemoteAnswerPort({
    authority: remoteAuthority,
    capabilitiesFor: () => [...UPLINK_ACTION_NAMES],
    callDeadlineMs,
    clock: harness.clock.now,
  });
  return {
    harness,
    authority,
    dispatchedActions,
    emitLease: (event) => {
      for (const listener of [...leaseListeners]) {
        listener(event);
      }
      acknowledgeAuthority(harness, authority, leg);
    },
    remote,
    caller,
  };
}

function acknowledgeAuthority(
  harness: FenceHarness,
  authority: MachineAuthorityRegistry,
  leg: object,
): void {
  const state = authority.inspect(HARNESS_NODE_ID);
  const verdict = authority.fenceAcknowledged(HARNESS_NODE_ID, leg, {
    type: "connector.fence.ack",
    fence: state.fence,
    legId: "answer-test-leg",
    daemonGeneration: harness.daemon.generation(),
  });
  assert.equal(verdict.accepted, true);
}

function assertRemoteError(
  error: unknown,
  routerCode: RemoteAnswerPortError["routerCode"],
  uplinkReason: string,
): boolean {
  assert.ok(error instanceof RemoteAnswerPortError);
  assert.equal(error.routerCode, routerCode);
  assert.equal(error.uplinkReason, uplinkReason);
  return true;
}

type DaemonRequest = Readonly<{
  id: string;
  method: string;
  params: Readonly<Record<string, unknown>>;
}>;

function daemonRequests(harness: FenceHarness): DaemonRequest[] {
  return harness.daemon.methodWrites().map((frame) => JSON.parse(frame) as DaemonRequest);
}

function daemonMethods(harness: FenceHarness): Array<Readonly<{ method: string }>> {
  return daemonRequests(harness).map((request) => ({ method: request.method }));
}

void test("C3: a pane.read settlement from a replaced leg is stale-leg and never reaches the handler", async () => {
  const world = await remoteWorld();
  try {
    world.harness.daemon.pause();
    const handler = new QuestionAnswerHandler({
      reader: new AnswerReader(),
      leases: new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined }),
      port: world.remote,
    });
    const pendingRead = handler.questionIdFor(HARNESS_NODE_ID, "answer-agent");
    await world.harness.settle();
    assert.equal(world.harness.server.actionDispatcher.pendingCount(), 1);
    assert.equal(world.harness.uplink.dropControlLink(), true);
    await assert.rejects(
      pendingRead,
      (error: unknown) => assertRemoteError(error, "machine-not-connected", "stale-leg"),
    );
    assert.equal(
      handler.identityTracker.observation(HARNESS_NODE_ID, REMOTE_PANE_ID),
      undefined,
    );
    world.harness.daemon.resume();
    await world.harness.settle();
    assert.equal(world.harness.server.actionDispatcher.pendingCount(), 0);
  } finally {
    await world.harness.stop();
  }
});

void test("remote answer prompt and option keys settle under the live session lease", async () => {
  const world = await remoteWorld();
  try {
    world.emitLease({
      key: world.caller.sessionKey,
      kind: "granted",
      ownerId: world.caller.ownerId,
      epoch: world.caller.epoch,
    });
    const request = {
      nodeId: HARNESS_NODE_ID,
      paneId: REMOTE_PANE_ID,
      caller: world.caller,
      admission: { admit: () => ({ kind: "ok" as const }) },
    } as const;
    assert.deepEqual(await world.remote.submitPrompt(request, "answer text"), { kind: "written" });
    assert.deepEqual(await world.remote.sendKeys(request, ["Enter"]), { kind: "written" });
    assert.deepEqual(
      daemonMethods(world.harness)
        .filter((request) => request.method === "agent.prompt" || request.method === "pane.send_text" || request.method === "pane.send_keys")
        .map((request) => request.method),
      ["agent.prompt", "pane.send_keys"],
    );
  } finally {
    await world.harness.stop();
  }
});

class AnswerReader implements AgentStateReader {
  public current(
    nodeId: string,
    agentId: string,
  ): { paneId: string; sessionId: string; status: "blocked"; agentKind: undefined; inputState: "question" } {
    void nodeId;
    void agentId;
    // Test contract corrected because: the reader now carries the published input state, and an
    // answer is admitted only while the feed shows the parsed question it answers (CAI-2040).
    return {
      paneId: REMOTE_PANE_ID,
      sessionId: REMOTE_SESSION_ID,
      status: "blocked",
      agentKind: undefined,
      inputState: "question",
    };
  }
}

void test("read seat: lost reply and concurrent retry dispatch text exactly once", async (testContext) => {
  const world = await remoteWorld(5_000);
  world.harness.clock.advance(Math.max(0, performance.now() - world.harness.clock.now()));
  let timersEnabled = false;
  try {
    const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
    const leaseResult = leases.claim(world.caller.sessionKey, world.caller.ownerId, "read-seat-replay");
    assert.equal(leaseResult.type, "lease.granted");
    world.emitLease({
      key: world.caller.sessionKey,
      kind: "granted",
      ownerId: world.caller.ownerId,
      epoch: world.caller.epoch,
    });
    const handler = new QuestionAnswerHandler({
      reader: new AnswerReader(),
      leases,
      port: world.remote,
    });
    const questionId = handler.observeQuestion(
      HARNESS_NODE_ID,
      REMOTE_PANE_ID,
      HARNESS_PANE_TEXT,
      "blocked",
    );
    assert.notEqual(questionId, undefined);
    const message = {
      type: "agent.question.answer" as const,
      requestId: "first",
      nodeId: HARNESS_NODE_ID,
      sessionId: REMOTE_SESSION_ID,
      agentId: "read-seat-agent",
      questionId: questionId ?? "",
      epoch: world.caller.epoch,
      answer: "read-seat-answer",
    };
    const dispatcher = world.harness.server.actionDispatcher;
    const originalReply = dispatcher.replyReceived.bind(dispatcher);
    const paneInputReplyCaptured = Promise.withResolvers<
      Parameters<typeof dispatcher.replyReceived>
    >();
    dispatcher.replyReceived = (leg, frame) => {
      if (frame.action === "agent.prompt") {
        paneInputReplyCaptured.resolve([leg, frame]);
        return;
      }
      originalReply(leg, frame);
    };
    testContext.mock.timers.enable({ apis: ["setTimeout"] });
    timersEnabled = true;
    const first = handler.handleClientMessage(message, world.caller.ownerId);
    const withheldReply = await withRealTestDeadline(
      paneInputReplyCaptured.promise,
      "actual agent.prompt reply captured and withheld",
    );
    const pendingRetry = handler.handleClientMessage(
      { ...message, requestId: "pending-retry" },
      world.caller.ownerId,
    );
    await world.harness.settle();
    assert.equal(
      world.dispatchedActions.filter((action) => action === "agent.prompt").length,
      1,
    );
    assert.equal(
      world.dispatchedActions.filter((action) => action === "pane.keys").length,
      0,
    );
    const deadlineStepMilliseconds = 5_001;
    world.harness.clock.advance(deadlineStepMilliseconds);
    testContext.mock.timers.tick(deadlineStepMilliseconds);
    const outcomes = await withRealTestDeadline(
      Promise.all([first, pendingRetry]),
      "lost-reply outcomes after the deadline step",
    );
    console.log("LOST REPLY OUTCOMES", JSON.stringify(outcomes));
    for (const outcome of outcomes) {
      assert.equal(outcome.type, "question.answer.accepted");
      assert.equal(outcome.outcome, "partial-delivery");
    }
    const settledRetry = await handler.handleClientMessage(
      { ...message, requestId: "settled-retry" },
      world.caller.ownerId,
    );
    assert.equal(settledRetry.type, "question.answer.accepted");
    assert.equal(
      world.dispatchedActions.filter((action) => action === "agent.prompt").length,
      1,
    );
    assert.equal(
      world.dispatchedActions.filter((action) => action === "pane.keys").length,
      0,
    );
    const rejectedBefore = dispatcher.rejectedReplyCount();
    originalReply(...withheldReply);
    originalReply(...withheldReply);
    const rejectedReplyCount = dispatcher.rejectedReplyCount() - rejectedBefore;
    const pendingCount = dispatcher.pendingCount();
    assert.equal(rejectedReplyCount, 1);
    assert.equal(pendingCount, 0);
    console.log(
      "LOST REPLY COUNTS",
      JSON.stringify({
        textDispatches: world.dispatchedActions.filter((action) => action === "agent.prompt").length,
        enterDispatches: world.dispatchedActions.filter((action) => action === "pane.keys").length,
        pendingCount,
        rejectedReplyCount,
      }),
    );
  } finally {
    if (timersEnabled) {
      testContext.mock.timers.reset();
    }
    await world.harness.stop();
  }
});
