import assert from "node:assert/strict";
import { dirname } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { configuredReviewRoundCheckpoint, FleetConnector, reviewRoundDestination, type UplinkSocket } from "@cairn/connector";
import { DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS } from "@cairn/contract/config";
import {
  CONNECTOR_PROTOCOL_VERSION,
  parseSidecarFrame,
  serializeFrame,
  type ConnectorActionRequestFrame,
  type ConnectorToSidecarFrame,
  type MachineCredential,
  type SidecarToConnectorFrame,
  type UplinkActionName,
} from "@cairn/contract/fleet";
import { Deadline, HerdrDaemonClient } from "@cairn/herdr-client";
import WebSocket from "ws";
import {
  UplinkActionDispatcher,
  type UplinkActionLeg,
  type UplinkActionTimer,
} from "../src/connector-uplink/action-dispatcher.ts";
import { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { sessionTokensAsker } from "../src/tracked-work-build-tokens.ts";
import {
  sendActionOnLeg,
  uplinkLegFromWebSocket,
  type ConnectorUplinkServer,
  observeFrameForLeg,
} from "../src/connector-uplink/server.ts";
import {
  fakeObservations, scriptedFeedSource, startUplink, uplinkUrlFor,
  type ResourceRegistrar,
} from "./connector-uplink-harness.mts";
import { memoryUplink, type MemoryUplink } from "./connector-uplink-memory-transport.mts";
import {
  awaitUplinkOperation,
  waitForUplinkCondition, withBoundedUplinkFixture,
} from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = {
  nodeId: "node-a",
  secret: "node-a-action-secret-value",
};

type MemoryLeg = Readonly<{
  socket: UplinkSocket;
  received: SidecarToConnectorFrame[];
  closed(): boolean;
  send(frame: ConnectorToSidecarFrame): void;
}>;

type ActionRig = Readonly<{
  memory: MemoryUplink;
  server: ConnectorUplinkServer;
  control(capabilities?: readonly UplinkActionName[], hazard?: "none" | "ignores-close"): MemoryLeg;
  leg(capabilities?: readonly UplinkActionName[]): MemoryLeg;
}>;

function openMemoryLeg(
  memory: MemoryUplink,
  capabilities?: readonly UplinkActionName[],
  hazard: "none" | "ignores-close" = "none",
  checkpointVersion?: 1,
  receiptLookup?: 1,
  protocolVersion = CONNECTOR_PROTOCOL_VERSION,
): MemoryLeg {
  const socket = memory.dialRawLeg(CREDENTIAL.secret, hazard);
  if (socket === undefined) {
    throw new Error("the memory transport refused the registered credential");
  }
  const received: SidecarToConnectorFrame[] = [];
  let isClosed = false;
  socket.onMessage((text) => received.push(parseSidecarFrame(text)));
  socket.onClose(() => {
    isClosed = true;
  });
  socket.send(serializeFrame({
    type: "connector.hello",
    protocolVersion,
    forkCommit: "8504e5cf",
    daemonProtocolVersion: 20,
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(checkpointVersion === undefined ? {} : { reviewRoundCheckpoint: checkpointVersion }),
    ...(receiptLookup === undefined ? {} : { reviewRoundReceiptLookup: receiptLookup }),
  }));
  return {
    socket,
    received,
    closed: () => isClosed,
    send: (frame) => socket.send(serializeFrame(frame)),
  };
}

function admitControl(leg: MemoryLeg): void {
  leg.send({ type: "connector.feed.status", status: "feed-available" });
}

function actionRequests(leg: MemoryLeg): ConnectorActionRequestFrame[] {
  return leg.received.filter(
    (frame): frame is ConnectorActionRequestFrame => frame.type === "connector.action.request",
  );
}

async function buildActionRig(
  register: ResourceRegistrar,
  options: Readonly<{
    initialTransitAllowanceMs?: number;
    maxPendingActions?: number;
    onDiagnostic?: (message: string, error?: unknown) => void;
  }> = {},
): Promise<ActionRig> {
  const memory = memoryUplink((secret) =>
    secret === CREDENTIAL.secret ? CREDENTIAL.nodeId : undefined);
  const server = await startUplink(register, {
    bindHost: "127.0.0.1",
    port: 0,
    verifier: new StaticMachineRegistry([CREDENTIAL]),
    helloTimeoutMs: 2_000,
    closeDeadlineMs: 10,
    initialTransitAllowanceMs: options.initialTransitAllowanceMs ?? 0,
    maximumTransitAllowanceMs: 10_000,
    minimumActionBudgetMs: 1,
    lateReplyGraceMs: 1,
    maxPendingActions: options.maxPendingActions ?? 64,
    transportFactory: memory.transportFactory,
    ...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
  });
  return {
    memory,
    server,
    control: (capabilities, hazard) => {
      const leg = openMemoryLeg(memory, capabilities, hazard);
      admitControl(leg);
      return leg;
    },
    leg: (capabilities) => openMemoryLeg(memory, capabilities),
  };
}

function readinessDispatch(
  server: ConnectorUplinkServer,
  options: Readonly<{
    deadline?: Deadline;
    fence?: number;
    mutation?: boolean;
  }> = {},
) {
  return server.actionDispatcher.dispatch(
    CREDENTIAL.nodeId,
    "pane.readiness",
    { paneId: "pane-a" },
    {
      deadline: options.deadline ?? Deadline.after(10_000, Date.now),
      fence: options.fence ?? 3,
      daemonGeneration: 7,
      mutation: options.mutation ?? false,
    },
  );
}

void test("an originating-leg ok reply settles with its typed result while wrong and foreign replies are discarded", async () => {
  await withBoundedUplinkFixture(
    (register) => buildActionRig(register),
    async ({ server, control, leg }) => {
      const controlLeg = control(["pane.readiness"]);
      const foreign = leg(["pane.readiness"]);
      const settlementPromise = readinessDispatch(server);
      const request = actionRequests(controlLeg).at(-1);
      assert.ok(request !== undefined);

      controlLeg.send({
        type: "connector.action.reply",
        requestId: request.requestId,
        action: "pane.occupancy",
        outcome: "ok",
        result: { status: "empty" },
      });
      foreign.send({
        type: "connector.action.reply",
        requestId: request.requestId,
        action: "pane.readiness",
        outcome: "ok",
        result: { ready: false },
      });
      assert.equal(server.actionDispatcher.pendingCount(), 1);
      assert.equal(server.actionDispatcher.rejectedReplyCount(), 2);

      controlLeg.send({
        type: "connector.action.reply",
        requestId: request.requestId,
        action: "pane.readiness",
        outcome: "ok",
        result: { ready: true },
      });
      assert.deepEqual(await awaitUplinkOperation(settlementPromise, "originating reply"), {
        requestId: request.requestId,
        action: "pane.readiness",
        outcome: "ok",
        cause: "reply",
        result: { ready: true },
      });
      assert.equal(server.actionDispatcher.pendingCount(), 0);
      assert.equal(server.actionDispatcher.armedTimerCount(), 0);
    },
    "reply correlation controls",
  );
});

void test("a late reply is discarded after the deadline settles a sent read as unknown", async (context) => {
  let monotonicMs = 0;
  const originalPerformanceNow = performance.now.bind(performance);
  performance.now = () => monotonicMs;
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await withBoundedUplinkFixture(
      (register) => buildActionRig(register),
      async ({ server, control }) => {
        const controlLeg = control(["pane.readiness"]);
        const settlementPromise = readinessDispatch(server, {
          deadline: Deadline.after(20, () => monotonicMs),
        });
        const request = actionRequests(controlLeg).at(-1);
        assert.ok(request !== undefined);
        assert.equal(server.actionDispatcher.pendingCount(), 1);
        assert.equal(server.actionDispatcher.armedTimerCount(), 1);

        monotonicMs = 21;
        context.mock.timers.tick(21);
        assert.deepEqual(await awaitUplinkOperation(settlementPromise, "deadline settlement"), {
          requestId: request.requestId,
          action: "pane.readiness",
          outcome: "unknown",
          cause: "deadline",
        });
        controlLeg.send({
          type: "connector.action.reply",
          requestId: request.requestId,
          action: "pane.readiness",
          outcome: "ok",
          result: { ready: true },
        });
        assert.equal(server.actionDispatcher.rejectedReplyCount(), 1);
        assert.equal(server.actionDispatcher.pendingCount(), 0);
        assert.equal(server.actionDispatcher.armedTimerCount(), 0);
      },
      "late reply control",
    );
  } finally {
    context.mock.timers.reset();
    performance.now = originalPerformanceNow;
  }
});


void test("control replacement settles only predecessor requests and publishes successor capabilities", async () => {
  await withBoundedUplinkFixture(
    (register) => buildActionRig(register),
    async ({ server, control }) => {
      const predecessor = control(["pane.readiness"]);
      const predecessorSettlement = readinessDispatch(server);
      const predecessorRequest = actionRequests(predecessor).at(-1);
      assert.ok(predecessorRequest !== undefined);

      const successor = control(["pane.input"]);
      assert.deepEqual(await awaitUplinkOperation(predecessorSettlement, "replaced predecessor"), {
        requestId: predecessorRequest.requestId,
        action: "pane.readiness",
        outcome: "unknown",
        cause: "replaced",
      });
      const unsupported = await awaitUplinkOperation(readinessDispatch(server), "unsupported successor");
      assert.deepEqual(unsupported, {
        requestId: unsupported.requestId,
        action: "pane.readiness",
        outcome: "unsupported",
        cause: "unsupported",
        reason: "unsupported",
      });

      const successorSettlement = server.actionDispatcher.dispatch(
        CREDENTIAL.nodeId,
        "pane.input",
        { paneId: "pane-a", text: "hello" },
        {
          deadline: Deadline.after(10_000, Date.now),
          fence: 4,
          daemonGeneration: 7,
          mutation: true,
        },
      );
      const successorRequest = actionRequests(successor).at(-1);
      assert.ok(successorRequest !== undefined);
      assert.equal(server.actionDispatcher.pendingCount(), 1);
      successor.send({
        type: "connector.action.reply",
        requestId: successorRequest.requestId,
        action: "pane.input",
        outcome: "ok",
        result: { accepted: true },
      });
      assert.equal((await awaitUplinkOperation(successorSettlement, "successor reply")).outcome, "ok");
      assert.deepEqual(server.actionDispatcher.unresolvedMutations(CREDENTIAL.nodeId), []);
    },
    "replacement controls",
  );
});

void test("no control and omitted capabilities refuse without action sends", async () => {
  await withBoundedUplinkFixture(
    (register) => buildActionRig(register),
    async ({ server, control }) => {
      const noControl = await awaitUplinkOperation(readinessDispatch(server), "no-control refusal");
      assert.equal(noControl.outcome, "refused");
      assert.equal(noControl.cause, "no-control-connection");
      const createWorkspace = "workspace.create";
      const omittedCapabilities = control([createWorkspace]);
      const omitted = await awaitUplinkOperation(readinessDispatch(server), "omitted capability refusal");
      assert.equal(omitted.outcome, "unsupported");
      assert.equal(omitted.cause, "unsupported");
      const protectedStart = server.actionDispatcher.dispatch(
        CREDENTIAL.nodeId, createWorkspace,
        { workingDirectory: "/work", label: "guarded", attemptId: "a0000000-0000-4000-8000-000000000000" },
        { deadline: Deadline.after(10_000, Date.now), fence: 3, daemonGeneration: 7, mutation: true });
      assert.equal(actionRequests(omittedCapabilities).length, 0);
      assert.equal((await protectedStart).outcome, "unsupported");
      const profile = { harness: "codex", identity: { hostId: "host", epoch: "a0000000-0000-4000-8000-000000000000", revision: "a".repeat(64) } };
      const ungranted = server.actionDispatcher.dispatch(CREDENTIAL.nodeId, createWorkspace, { workingDirectory: "/work", label: "profiled", profile },
        { deadline: Deadline.after(10_000, Date.now), fence: 3, daemonGeneration: 7, mutation: true });
      omittedCapabilities.send({ type: "connector.action.reply", requestId: actionRequests(omittedCapabilities).at(-1)!.requestId, action: createWorkspace,
        outcome: "ok", result: { workspaceId: "workspace-a", paneId: "pane-a", terminalId: "terminal-a" } });
      assert.equal((await ungranted).outcome, "unknown");
    },
    "local refusal controls",
  );
});

void test("a lease write is registered before transport can observe a release", async () => {
  const nodeId = CREDENTIAL.nodeId;
  const sessionKey = { nodeId, sessionId: "lease-session" };
  const leases = new LeaseRegistry({ ttlMs: 1_000, schedule: () => () => undefined });
  const leg = { nodeId, credentialGeneration: 1 };
  const caller = { sessionKey, ownerId: "lease-owner", epoch: 1 };
  const authority = new MachineAuthorityRegistry({ sendOnControlLeg: () => true });
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => leg, initialTransitAllowanceMs: 0, maxPendingActions: 4,
    trySend: (_leg, _frame, beforeSend) => {
      leases.release(sessionKey, caller.ownerId, caller.epoch, "release");
      const reason = beforeSend?.();
      return reason === undefined ? { sent: true } : { sent: false, reason };
    },
  });
  dispatcher.controlAdmitted(leg, ["pane.input"]);
  authority.bindDispatcher(dispatcher);
  authority.observeLeases(leases);
  const fence = authority.controlAdmitted(nodeId, leg);
  authority.fenceAcknowledged(nodeId, leg, { type: "connector.fence.ack", fence, daemonGeneration: 1, legId: "leg" });
  assert.equal(leases.claim(sessionKey, caller.ownerId, "claim").type, "lease.granted");
  const outcome = authority.dispatch(nodeId, caller, "pane.input", { paneId: "pane", text: "input" },
    { deadline: Deadline.after(1_000, Date.now), mutation: true });
  assert.equal(outcome.kind, "dispatched");
  assert.equal(authority.announcedFence(nodeId), fence + 1);
  assert.equal((await outcome.settled).settlement.outcome, "refused");
  assert.deepEqual(dispatcher.unresolvedMutations(nodeId), []);
});

void test("only an unknown write counts toward the unresolved limit", async () => {
  const leg: UplinkActionLeg = { nodeId: CREDENTIAL.nodeId, credentialGeneration: 1 };
  const flushes: string[] = [];
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => leg,
    trySend: () => ({ sent: true }),
    initialTransitAllowanceMs: 0,
    maxPendingActions: 1,
    now: () => 0,
    schedule: inertSchedule,
    onUnresolvedLimit: (nodeId, limit) => { flushes.push(`${nodeId} ${limit}`); },
  });
  dispatcher.controlAdmitted(leg, ["pane.input"]);
  const pending = dispatcher.dispatch(leg.nodeId, "pane.input", { paneId: "pane-a", text: "input" }, {
    deadline: Deadline.after(1_000, () => 0), fence: 3, daemonGeneration: 7, mutation: true,
  });
  assert.deepEqual(flushes, []);
  const [write] = dispatcher.unresolvedMutations(leg.nodeId);
  assert.ok(write);
  dispatcher.replyReceived(leg, {
    type: "connector.action.reply", requestId: write.requestId, action: "pane.input", outcome: "unknown",
  });
  assert.equal((await pending).outcome, "unknown");
  assert.deepEqual(flushes, [`${leg.nodeId} count-limit`]);
});

for (const outcome of ["ok", "refused", "unsupported", "no reply"] as const) {
  void test(`a deadline with ${outcome} flushes only an unresolved write`, async () => {
    let now = 0;
    const timers: Array<() => void> = [];
    const flushes: string[] = [];
    const leg = { nodeId: CREDENTIAL.nodeId, credentialGeneration: 1 };
    const dispatcher = new UplinkActionDispatcher({
      resolveControlLeg: () => leg,
      trySend: () => ({ sent: true }),
      initialTransitAllowanceMs: 0,
      maxPendingActions: 1,
      now: () => now,
      schedule: (callback) => { timers.push(callback); return inertSchedule(); },
      onUnresolvedLimit: (nodeId) => { flushes.push(nodeId); },
    });
    dispatcher.controlAdmitted(leg, ["pane.input"]);
    const pending = dispatcher.dispatch(leg.nodeId, "pane.input", { paneId: "pane-a", text: "input" }, {
      deadline: Deadline.after(100, () => now), fence: 3, daemonGeneration: 7, mutation: true,
    });
    const [write] = dispatcher.unresolvedMutations(leg.nodeId);
    assert.ok(write);
    assert.deepEqual(flushes, []);

    now = 101;
    if (outcome === "no reply") {
      assert.ok(timers[0]);
      timers[0]();
    } else {
      const reply = { type: "connector.action.reply", requestId: write.requestId, action: "pane.input" } as const;
      dispatcher.replyReceived(leg, outcome === "ok"
        ? { ...reply, outcome, result: { accepted: true } }
        : { ...reply, outcome, reason: outcome });
    }

    assert.deepEqual(await awaitUplinkOperation(pending, "write deadline"), {
      requestId: write.requestId, action: "pane.input", outcome: "unknown", cause: "deadline",
    });
    assert.deepEqual(dispatcher.unresolvedMutations(leg.nodeId), outcome === "no reply" ? [write] : []);
    assert.deepEqual(flushes, outcome === "no reply" ? [leg.nodeId] : []);
  });
}

void test("a same-fence acknowledgement keeps unknown writes until a terminal reply or newer fence", async () => {
  await withBoundedUplinkFixture(
    (register) => buildActionRig(register, { initialTransitAllowanceMs: 100 }),
    async ({ server, control }) => {
      const controlLeg = control(["pane.input"]);
      const older = server.actionDispatcher.dispatch(
        CREDENTIAL.nodeId,
        "pane.input",
        { paneId: "pane-a", text: "under the old daemon" },
        {
          deadline: Deadline.after(10_000, Date.now),
          fence: 5,
          daemonGeneration: 1,
          mutation: true,
        },
      );
      const newer = server.actionDispatcher.dispatch(
        CREDENTIAL.nodeId,
        "pane.input",
        { paneId: "pane-a", text: "under the new daemon" },
        {
          deadline: Deadline.after(10_000, Date.now),
          fence: 5,
          daemonGeneration: 2,
          mutation: true,
        },
      );
      assert.deepEqual(
        server.actionDispatcher
          .unresolvedMutations(CREDENTIAL.nodeId)
          .map((entry) => entry.daemonGeneration),
        [1, 2],
      );

      const request = actionRequests(controlLeg)[0]!;
      controlLeg.send({ type: "connector.action.reply", requestId: request.requestId, action: "pane.input", outcome: "unknown" });
      assert.equal((await awaitUplinkOperation(older, "unknown reply")).outcome, "unknown");
      server.actionDispatcher.resolveMutations(CREDENTIAL.nodeId, 5);
      assert.deepEqual(
        server.actionDispatcher
          .unresolvedMutations(CREDENTIAL.nodeId)
          .map((entry) => entry.daemonGeneration),
        [1, 2],
        "a same-fence acknowledgement cannot clear either mutation",
      );
      controlLeg.send({ type: "connector.action.reply", requestId: request.requestId, action: "pane.input",
        outcome: "refused", reason: { code: "stale-fence" } });
      assert.deepEqual(server.actionDispatcher.unresolvedMutations(CREDENTIAL.nodeId).map(entry => entry.daemonGeneration), [2]);
      server.actionDispatcher.resolveMutations(CREDENTIAL.nodeId, 6);
      assert.deepEqual(server.actionDispatcher.unresolvedMutations(CREDENTIAL.nodeId), []);

      server.closeRevokedLegs(new Map());
      assert.equal((await awaitUplinkOperation(newer, "newer entry drain")).outcome, "unknown");
    },
    "strictly newer fence resolution",
  );
});

for (const timing of ["initial", "late"] as const) {
  void test(`a validated ${timing} unsupported reply clears a sent mutation`, async () => {
    await withBoundedUplinkFixture(
      (register) => buildActionRig(register),
      async ({ server, control }) => {
        const controlLeg = control(["pane.input"]);
        let now = 0;
        const dispatcher = server.actionDispatcher;
        const pending = dispatcher.dispatch(CREDENTIAL.nodeId, "pane.input", { paneId: "pane-a", text: "input" }, {
          deadline: Deadline.after(10_000, () => now), fence: 3, daemonGeneration: 7, mutation: true,
        });
        const [request] = actionRequests(controlLeg);
        assert.ok(request);
        assert.deepEqual(dispatcher.unresolvedMutations(CREDENTIAL.nodeId).map(entry => entry.requestId), [request.requestId]);
        if (timing === "late") now = 10_000;
        controlLeg.send({
          type: "connector.action.reply", requestId: request.requestId, action: "pane.input",
          outcome: "unsupported", reason: { code: "unsupported-action" },
        });
        const settlement = await awaitUplinkOperation(pending, "unsupported mutation reply");
        assert.equal(settlement.outcome, timing === "late" ? "unknown" : "unsupported");
        assert.deepEqual(dispatcher.unresolvedMutations(CREDENTIAL.nodeId), []);
      },
      "unsupported mutation reply",
    );
  });
}

type MutableWebSocket = WebSocket & {
  _readyState: number;
  send(text: string): void;
};

function constructedWebSocket(readyState: number, enqueued: string[]): WebSocket {
  const socket = new WebSocket(null as never, undefined, {}) as MutableWebSocket;
  socket._readyState = readyState;
  socket.send = (text) => {
    enqueued.push(text);
  };
  return socket;
}

void test("the ws adapter refuses CONNECTING, CLOSING, and CLOSED without enqueueing", async () => {
  for (const readyState of [WebSocket.CONNECTING, WebSocket.CLOSING, WebSocket.CLOSED]) {
    const enqueued: string[] = [];
    const socket = constructedWebSocket(readyState, enqueued);
    const leg = {
      nodeId: CREDENTIAL.nodeId,
      credentialGeneration: 11,
      socket: uplinkLegFromWebSocket(socket),
    };
    const dispatcher = new UplinkActionDispatcher({
      resolveControlLeg: () => leg,
      trySend: sendActionOnLeg,
      initialTransitAllowanceMs: 0,
      maxPendingActions: 64,
      requestId: () => `request-${String(readyState)}`,
    });
    dispatcher.controlAdmitted(leg, ["pane.input"]);
    const settlement = await awaitUplinkOperation(dispatcher.dispatch(
      CREDENTIAL.nodeId,
      "pane.input",
      { paneId: "pane-a", text: "hello" },
      {
        deadline: Deadline.after(10_000, Date.now),
        fence: 3,
        daemonGeneration: 7,
        mutation: true,
      },
    ), "closed websocket refusal");
    assert.equal(settlement.outcome, "refused");
    assert.equal(settlement.cause, "socket-not-open");
    assert.equal(enqueued.length, 0);
    assert.deepEqual(dispatcher.unresolvedMutations(CREDENTIAL.nodeId), []);
    assert.equal(dispatcher.pendingCount(), 0);
    assert.equal(dispatcher.armedTimerCount(), 0);
  }
});

function inertSchedule(): UplinkActionTimer {
  return { cancel: () => undefined };
}

void test("reply outcomes retain their exact outcome and refusal reason", async () => {
  const leg: UplinkActionLeg = { nodeId: CREDENTIAL.nodeId, credentialGeneration: 11 };
  const sentFrames: ConnectorActionRequestFrame[] = [];
  let requestSequence = 0;
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => leg,
    trySend: (_leg, frame) => {
      sentFrames.push(frame);
      return { sent: true };
    },
    initialTransitAllowanceMs: 0,
    maxPendingActions: 64,
    schedule: inertSchedule,
    requestId: () => {
      requestSequence += 1;
      return `request-reply-${String(requestSequence)}`;
    },
  });
  dispatcher.controlAdmitted(leg, ["pane.readiness"]);

  for (const outcome of ["unknown", "refused", "unsupported"] as const) {
    const settlementPromise = readinessDispatch({ actionDispatcher: dispatcher } as ConnectorUplinkServer);
    const request = sentFrames.at(-1);
    assert.ok(request !== undefined);
    dispatcher.replyReceived(leg, outcome === "unknown" ? {
      type: "connector.action.reply",
      requestId: request.requestId,
      action: "pane.readiness",
      outcome,
    } : {
      type: "connector.action.reply",
      requestId: request.requestId,
      action: "pane.readiness",
      outcome,
      reason: { code: "busy" },
    });
    const settlement = await awaitUplinkOperation(settlementPromise, `${outcome} reply`);
    assert.equal(settlement.outcome, outcome);
    assert.equal(settlement.cause, "reply");
    if (outcome === "unknown") {
      assert.deepEqual(settlement, {
        requestId: request.requestId,
        action: "pane.readiness",
        outcome: "unknown",
        cause: "reply",
      });
    } else {
      assert.deepEqual(settlement.reason, { code: "busy" });
    }
  }
});

void test("a refused agent.prompt logs its action id, outcome, refusal code and browser request, never its text", async () => {
  const leg: UplinkActionLeg = { nodeId: CREDENTIAL.nodeId, credentialGeneration: 11 };
  const sentFrames: ConnectorActionRequestFrame[] = [];
  const diagnostics: string[] = [];
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => leg,
    trySend: (_leg, frame) => {
      sentFrames.push(frame);
      return { sent: true };
    },
    initialTransitAllowanceMs: 0,
    maxPendingActions: 64,
    schedule: inertSchedule,
    requestId: () => "request-prompt-refused",
    onDiagnostic: (message) => diagnostics.push(message),
  });
  dispatcher.controlAdmitted(leg, ["agent.prompt"]);
  const settlementPromise = dispatcher.dispatch(
    CREDENTIAL.nodeId,
    "agent.prompt",
    { paneId: "pane-a", text: "secret prompt words", composerGuard: true },
    {
      deadline: Deadline.after(10_000, Date.now),
      fence: 3,
      daemonGeneration: 7,
      mutation: true,
      correlationId: "browser-request-7",
    },
  );
  dispatcher.replyReceived(leg, {
    type: "connector.action.reply",
    requestId: "request-prompt-refused",
    action: "agent.prompt",
    outcome: "refused",
    reason: { code: "prompt-composer-unconfirmed" },
  });
  await awaitUplinkOperation(settlementPromise, "refused prompt");
  const settledLines = diagnostics.filter((line) => line.includes("request-prompt-refused settled"));
  assert.equal(settledLines.length, 1);
  assert.match(settledLines[0] ?? "", /^action agent\.prompt request-prompt-refused settled refused code prompt-composer-unconfirmed after \d+ ms browser request browser-request-7$/u);
  assert.ok(diagnostics.every((line) => !line.includes("secret prompt words")));
});

void test("pane.read logs its reduced budget once until the budget changes", async () => {
  const leg: UplinkActionLeg = { nodeId: CREDENTIAL.nodeId, credentialGeneration: 11 };
  const diagnostics: string[] = [];
  const budgets: number[] = [];
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => leg,
    trySend: (_leg, frame) => {
      budgets.push(frame.budgetMs);
      dispatcher.replyReceived(leg, {
        type: "connector.action.reply", requestId: frame.requestId, action: "pane.read", outcome: "refused", reason: { code: "busy" },
      });
      return { sent: true };
    },
    initialTransitAllowanceMs: 25,
    maxPendingActions: 64,
    now: () => 0,
    schedule: inertSchedule,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  dispatcher.controlAdmitted(leg, ["pane.read"]);

  for (const duration of [500, 500, 500, 750, 750, 500]) {
    const result = await dispatcher.dispatch(CREDENTIAL.nodeId, "pane.read", { paneId: "pane-a", source: "visible", lines: 1 }, {
      deadline: Deadline.after(duration, () => 0), fence: 3, daemonGeneration: 7, mutation: false,
    });
    assert.equal(result.cause, "reply");
  }
  assert.deepEqual(budgets, [475, 475, 475, 725, 725, 475]);
  assert.deepEqual(diagnostics.flatMap((line) => line.match(/budget reduced to \d+ ms/u)?.[0] ?? []), [
    "budget reduced to 475 ms", "budget reduced to 725 ms", "budget reduced to 475 ms",
  ]);
});

void test("a pane.read the transport refuses does not use up its reduced budget notice", async () => {
  const leg: UplinkActionLeg = { nodeId: CREDENTIAL.nodeId, credentialGeneration: 11 };
  const diagnostics: string[] = [];
  const sent: string[] = [];
  let refuse = true;
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => leg,
    trySend: (_leg, frame) => {
      if (refuse) return { sent: false, reason: "socket-not-open" };
      sent.push(frame.requestId);
      dispatcher.replyReceived(leg, {
        type: "connector.action.reply", requestId: frame.requestId, action: "pane.read", outcome: "refused", reason: { code: "busy" },
      });
      return { sent: true };
    },
    initialTransitAllowanceMs: 25,
    maxPendingActions: 64,
    now: () => 0,
    schedule: inertSchedule,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  dispatcher.controlAdmitted(leg, ["pane.read"]);
  const read = () => dispatcher.dispatch(CREDENTIAL.nodeId, "pane.read", { paneId: "pane-a", source: "visible", lines: 1 }, {
    deadline: Deadline.after(500, () => 0), fence: 3, daemonGeneration: 7, mutation: false,
  });

  assert.equal((await read()).cause, "socket-not-open");
  refuse = false;
  assert.equal((await read()).cause, "reply");
  assert.deepEqual(diagnostics.filter((line) => line.includes("budget reduced")), [
    `action pane.read ${sent[0]!} budget reduced to 475 ms by 25 ms transit allowance on leg ${leg.nodeId} generation 11`,
  ]);
});

void test("a pane.read reply with more rows than its source's cap is refused as reply-over-cap, whatever its truncated flag says", async () => {
  const rows = (count: number) => Array.from({ length: count }, (_unused, index) => `row ${String(index + 1)}`).join("\n");
  await withBoundedUplinkFixture(
    (register) => buildActionRig(register),
    async ({ server, control }) => {
      const controlLeg = control(["pane.read"]);
      const cases = [
        { source: "visible", lines: 200, text: rows(201), expected: "refused" },
        { source: "recent", lines: 1_000, text: rows(1_001), expected: "refused" },
        { source: "recent", lines: 1_000, text: `${rows(1_000)}\n`, expected: "ok" },
      ] as const;
      for (const readCase of cases) {
        const settlementPromise = server.actionDispatcher.dispatch(
          CREDENTIAL.nodeId,
          "pane.read",
          { paneId: "pane-a", source: readCase.source, lines: readCase.lines },
          { deadline: Deadline.after(10_000, Date.now), fence: 3, daemonGeneration: 7, mutation: false },
        );
        const request = actionRequests(controlLeg).at(-1);
        assert.ok(request !== undefined);
        controlLeg.send({
          type: "connector.action.reply",
          requestId: request.requestId,
          action: "pane.read",
          outcome: "ok",
          result: { text: readCase.text, truncated: false },
        });
        const settlement = await awaitUplinkOperation(settlementPromise, `${readCase.source} reply`);
        assert.equal(settlement.outcome, readCase.expected, `${readCase.source} ${readCase.text.length}`);
        if (settlement.outcome === "refused") {
          assert.equal(settlement.reason, "reply-over-cap");
        }
      }
    },
    "pane.read reply cap",
  );
});

void test("a hello's agentRename flag offers agent.rename on that machine, and its absence does not", async () => {
  await withBoundedUplinkFixture(
    (register) => buildActionRig(register),
    async ({ server, memory }) => {
      const untilOffered = async (): Promise<readonly UplinkActionName[]> => {
        while (server.offeredCapabilitiesFor(CREDENTIAL.nodeId).length === 0) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        return server.offeredCapabilitiesFor(CREDENTIAL.nodeId);
      };
      const socket = memory.dialRawLeg(CREDENTIAL.secret, "none");
      assert.ok(socket !== undefined);
      socket.send(serializeFrame({
        type: "connector.hello",
        protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        forkCommit: "8504e5cf",
        daemonProtocolVersion: 20,
        capabilities: ["pane.readiness"],
        agentRename: true,
      }));
      socket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
      assert.deepEqual(await untilOffered(), ["pane.readiness", "agent.rename"]);
    },
    "rename flag offered",
  );
  await withBoundedUplinkFixture(
    (register) => buildActionRig(register),
    async ({ server, control }) => {
      const offeredWithoutFlag: readonly UplinkActionName[] = ["pane.readiness"];
      control(offeredWithoutFlag);
      while (server.offeredCapabilitiesFor(CREDENTIAL.nodeId).length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.deepEqual(server.offeredCapabilitiesFor(CREDENTIAL.nodeId), offeredWithoutFlag);
    },
    "rename flag absent",
  );
});

void test("a prompt settles even when the log sink throws, and a request id shaped like text logs as invalid", async () => {
  const leg: UplinkActionLeg = { nodeId: CREDENTIAL.nodeId, credentialGeneration: 11 };
  const logged: string[] = [];
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => leg,
    trySend: () => ({ sent: true }),
    initialTransitAllowanceMs: 0,
    maxPendingActions: 64,
    schedule: inertSchedule,
    requestId: () => "request-sink-throws",
    onDiagnostic: (message) => {
      logged.push(message);
      throw new Error("log sink is full");
    },
  });
  dispatcher.controlAdmitted(leg, ["agent.prompt"]);
  const settlementPromise = dispatcher.dispatch(
    CREDENTIAL.nodeId,
    "agent.prompt",
    { paneId: "pane-a", text: "secret prompt words" },
    { deadline: Deadline.after(10_000, Date.now), fence: 3, daemonGeneration: 7, mutation: true, correlationId: "forged\naction agent.prompt x settled accepted" },
  );
  dispatcher.replyReceived(leg, {
    type: "connector.action.reply",
    requestId: "request-sink-throws",
    action: "agent.prompt",
    outcome: "refused",
    reason: { code: "prompt-menu-open" },
  });
  const settlement = await awaitUplinkOperation(settlementPromise, "prompt with a throwing log sink");
  assert.equal(settlement.outcome, "refused");
  assert.match(logged.at(-1) ?? "", /settled refused code prompt-menu-open after \d+ ms browser request invalid$/u);
});

void test("prompt receipts survive the action deadline for the configured grace", async () => {
  const leg: UplinkActionLeg = { nodeId: CREDENTIAL.nodeId, credentialGeneration: 11 };
  let now = 0;
  for (const settlement of ["unknown-reply", "deadline-timer", "reply-before-timer"]) {
    now = 0;
    const timers: Array<() => void> = [];
    const dispatcher = new UplinkActionDispatcher({
      resolveControlLeg: () => leg,
      trySend: () => ({ sent: true }),
      initialTransitAllowanceMs: 0,
      lateReplyGraceMs: 30,
      maxPendingActions: 64,
      now: () => now,
      schedule: callback => { timers.push(callback); return inertSchedule(); },
      requestId: () => settlement,
    });
    dispatcher.controlAdmitted(leg, ["agent.prompt"]);
    let receipts = 0;
    const pending = dispatcher.dispatch(CREDENTIAL.nodeId, "agent.prompt", { paneId: "pane-a", text: "Continue" }, {
      deadline: Deadline.after(100, () => now), fence: 3, daemonGeneration: 7, mutation: true,
      onLateOk: () => { receipts++; },
    });
    if (settlement === "unknown-reply") {
      now = 99;
      dispatcher.replyReceived(leg, {
        type: "connector.action.reply", requestId: settlement, action: "agent.prompt", outcome: "unknown",
      });
    } else if (settlement === "deadline-timer") {
      now = 100;
      assert.ok(timers[0]);
      timers[0]();
    }
    now = 101;
    dispatcher.replyReceived(leg, {
      type: "connector.action.reply", requestId: settlement, action: "agent.prompt", outcome: "ok", result: { accepted: true },
    });
    assert.equal((await pending).outcome, "unknown", settlement);
    assert.equal(receipts, 1, settlement);
  }
});

void test("a late no-write refusal settles its image answer attempt", async () => {
  const leg: UplinkActionLeg = { nodeId: CREDENTIAL.nodeId, credentialGeneration: 11 };
  let now = 0;
  for (const imageAnswer of [true, false]) {
    now = 0;
    const dispatcher = new UplinkActionDispatcher({ resolveControlLeg: () => leg, trySend: () => ({ sent: true }),
      initialTransitAllowanceMs: 0, lateReplyGraceMs: 30, maxPendingActions: 64, now: () => now,
      schedule: inertSchedule, requestId: () => "late-image-attempt" });
    dispatcher.controlAdmitted(leg, ["agent.prompt"]);
    const outcomes: string[] = [];
    const pending = dispatcher.dispatch(CREDENTIAL.nodeId, "agent.prompt", { paneId: "pane-a", text: "Continue",
      ...(imageAnswer ? { attachments: [{ data: "iVBORw0KGgo=" }], verifySubmission: true as const } : {}) }, {
      deadline: Deadline.after(100, () => now), fence: 3, daemonGeneration: 7, mutation: true,
      onLateOk: receipt => outcomes.push(receipt.outcome),
    });
    now = 101;
    dispatcher.replyReceived(leg, { type: "connector.action.reply", requestId: "late-image-attempt", action: "agent.prompt",
      outcome: "refused", reason: { code: "prompt-pane-unread" } });
    assert.equal((await pending).outcome, "unknown");
    assert.deepEqual(outcomes, imageAnswer ? ["refused"] : []);
  }
});

void test("a checkpoint answer belongs to the admitted member", async () => {
  await withBoundedUplinkFixture(register => buildActionRig(register, { maxPendingActions: 1 }), async ({ server, control, memory }) => {
    const authority = new MachineAuthorityRegistry({ sendOnControlLeg: server.sendOnControlLeg.bind(server) });
    authority.bindDispatcher(server.actionDispatcher);
    server.useAuthority(authority);
    const nodeId = CREDENTIAL.nodeId;
    const caller = { ownerId: "review-poster", epoch: 0, sessionKey: { nodeId, sessionId: "review-round" } };
    const request = { repository: "trig-point/cairn", pr: 114 };
    const legacy = control(["pane.readiness", "review-round.checkpoint"]);
    const offered = server.offeredCapabilitiesFor(nodeId);
    assert.deepEqual(offered, ["pane.readiness"]);
    const legacyFence = legacy.received.find((frame) => frame.type === "connector.fence");
    assert.ok(legacyFence);
    legacy.send({ type: "connector.fence.ack", legId: "legacy-member", fence: legacyFence.fence, daemonGeneration: 7 });
    const unsupported = await server.reviewRoundCheckpoint(nodeId, caller, request, Deadline.after(1_000, Date.now));
    assert.deepEqual(unsupported, { refused: "not-supported", detail: "Member does not support review round checkpoint queries" });
    assert.deepEqual(actionRequests(legacy), []);
    legacy.socket.close(1000, "Fixture replaced");
    const member = openMemoryLeg(memory, undefined, "none", 1);
    admitControl(member);
    const fence = member.received.find((frame) => frame.type === "connector.fence");
    assert.ok(fence);
    member.send({ type: "connector.fence.ack", legId: "checkpoint-leg", fence: fence.fence, daemonGeneration: 7 });
    const lookup = { ...request,
      receipt: { round: 2, checkpoint: 1, askId: "original", answeredAt: 2, destinationDigest: "ab".repeat(32) },
    };
    const receiptLookup = server.reviewRoundCheckpoint(nodeId, caller, lookup, Deadline.after(1_000, Date.now), 0);
    assert.partialDeepStrictEqual(await receiptLookup, { refused: "not-supported" });
    assert.deepEqual(actionRequests(member), []);
    for (const answerNode of ["foreign", nodeId]) {
      const result = server.reviewRoundCheckpoint(nodeId, caller, request, Deadline.after(1_000, Date.now));
      const sent = actionRequests(member).at(-1);
      assert.equal(sent?.action, "review-round.checkpoint");
      assert.deepEqual(sent.payload, request);
      assert.partialDeepStrictEqual(await server.reviewRoundCheckpoint(nodeId, caller, request, Deadline.after(1_000, Date.now)),
        { refused: "temporarily-unavailable", cause: "pending-set-full" });
      const answer = { nodeId: answerNode, round: 1, checkpoint: 0, destinationDigest: "ab".repeat(32) };
      member.send({ type: "connector.action.reply", requestId: sent.requestId, action: sent.action, outcome: "ok", result: answer });
      assert.deepEqual(await result, answerNode === nodeId ? answer : {
        refused: "not-review-member", detail: "Checkpoint answer named a different member",
      });
    }
    member.socket.close(1000, "Fixture replaced");
    const reader = openMemoryLeg(memory, undefined, "none", 1, 1);
    admitControl(reader);
    const readerFence = reader.received.find(frame => frame.type === "connector.fence");
    assert.ok(readerFence);
    reader.send({ type: "connector.fence.ack", legId: "lookup-member", fence: readerFence.fence, daemonGeneration: 7 });
    assert.partialDeepStrictEqual(await server.reviewRoundCheckpoint(nodeId, caller, lookup, Deadline.after(1_000, Date.now), 1),
      { refused: "temporarily-unavailable" });
    assert.deepEqual(actionRequests(reader), []);
    const interrupted = server.reviewRoundCheckpoint(nodeId, caller, lookup, Deadline.after(1_000, Date.now), 0);
    assert.partialDeepStrictEqual(actionRequests(reader).at(-1), { payload: lookup });
    reader.socket.close(1000, "Lookup disconnected");
    assert.partialDeepStrictEqual(await interrupted, { refused: "temporarily-unavailable" });
  }, "checkpoint admission");
});

void test("the connector answers a checkpoint over the admitted uplink", async () => {
  const installed = process.env.CAIRN_CHECKPOINT_SMOKE;
  const smoke = installed === undefined ? undefined : JSON.parse(installed) as {
    repository: string; pr: number; round: number; checkpoint: number; receiptPath: string; directory?: string;
  };
  const releaseConnector = process.env.CAIRN_CHECKPOINT_CONNECTOR;
  const connectorModule = smoke === undefined || releaseConnector === undefined
    ? { FleetConnector, configuredReviewRoundCheckpoint }
    : await import(pathToFileURL(releaseConnector).href) as typeof import("@cairn/connector");
  const nodeId = CREDENTIAL.nodeId;
  const request = { repository: smoke?.repository ?? "trig-point/cairn", pr: smoke?.pr ?? 114 };
  const checkpoint = { round: smoke?.round ?? 7, checkpoint: smoke?.checkpoint ?? 1_700_000_000_000 };
  await withBoundedUplinkFixture(async (register) => ({
    register, server: await startUplink(register, { bindHost: "127.0.0.1", port: 0,
      verifier: new StaticMachineRegistry([CREDENTIAL]), helloTimeoutMs: 2_000 }),
  }), async ({ server, register }) => {
    const authority = new MachineAuthorityRegistry({ sendOnControlLeg: server.sendOnControlLeg.bind(server) });
    authority.bindDispatcher(server.actionDispatcher);
    server.useAuthority(authority);
    const connector = new connectorModule.FleetConnector({
      uplinkUrl: uplinkUrlFor(server.address().port), credential: CREDENTIAL,
      daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
      session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 1_024,
        reobserveBudget: 2, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
      feedSource: scriptedFeedSource(nodeId).source, observationFactory: fakeObservations().factory,
      daemonClient: new HerdrDaemonClient({ nodeId, stateFeedUrl: "unix:/unused", callDeadlineMs: 1_000, maxReplyFrameBytes: 65_536 }),
      reconnectInitialDelayMs: 60_000, reconnectMaxDelayMs: 60_000,
      reviewRoundCheckpoint: smoke === undefined ? (payload) => {
        assert.deepEqual(payload, request);
        return Promise.resolve({ ...checkpoint, destinationDigest: "ab".repeat(32) });
      } : connectorModule.configuredReviewRoundCheckpoint(smoke.directory, process.env),
    });
    register(() => connector.stop());
    connector.daemonGenerationChanged(7);
    connector.start();
    const checkpointAction = "review-round.checkpoint";
    await waitForUplinkCondition(() => authority.controlReadiness(nodeId).acknowledgedFence !== undefined
      && server.actionCapabilitiesFor(nodeId).includes(checkpointAction), "checkpoint member admitted and ready");
    const caller = { ownerId: "review-poster", epoch: 0, sessionKey: { nodeId, sessionId: "review-round" } };
    const budget = smoke === undefined ? 5_000 : DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS;
    const result = await server.reviewRoundCheckpoint(nodeId, caller, request, Deadline.after(budget, Date.now));
    assert.ok(!("refused" in result), JSON.stringify(result));
    assert.deepEqual({ round: result.round, checkpoint: result.checkpoint, nodeId: result.nodeId }, { ...checkpoint, nodeId });
    assert.match(result.destinationDigest, /^[a-f0-9]{64}$/u);
    if (smoke !== undefined) {
      const destination = reviewRoundDestination(dirname(smoke.receiptPath));
      assert.equal(destination.kind, "resolved");
      assert.equal(result.destinationDigest, destination.digest);
      console.log(JSON.stringify(result));
    }
  }, "checkpoint connector round trip");
});

void test("a connector with a token reader offers it in its hello and answers over the admitted uplink", async () => {
  const nodeId = CREDENTIAL.nodeId;
  const spans = [{ from: "2026-12-01T02:00:00.000Z", to: "2026-12-01T03:00:00.000Z" }];
  const sessions = [{ kind: "claude" as const, sessionId: "session-one", spans }, { kind: "muse" as const, sessionId: "session-two", spans }];
  const answer = [{ state: "counted" as const, newInput: 1, cachedInput: 2, output: 3, lastWrittenAt: "2026-12-01T03:00:00.000Z" },
    { state: "not-counted" as const, reason: "no-reader" as const }];
  await withBoundedUplinkFixture(async (register) => ({
    register, server: await startUplink(register, { bindHost: "127.0.0.1", port: 0,
      verifier: new StaticMachineRegistry([CREDENTIAL]), helloTimeoutMs: 2_000 }),
  }), async ({ server, register }) => {
    const authority = new MachineAuthorityRegistry({ sendOnControlLeg: server.sendOnControlLeg.bind(server) });
    authority.bindDispatcher(server.actionDispatcher);
    server.useAuthority(authority);
    const asked: unknown[] = [];
    const ask = sessionTokensAsker({ authority, capabilitiesFor: (node) => server.actionCapabilitiesFor(node) });
    assert.equal(await ask(nodeId, sessions), "off", "the machine is not connected yet");
    const connector = new FleetConnector({
      uplinkUrl: uplinkUrlFor(server.address().port), credential: CREDENTIAL,
      daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
      session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 1_024,
        reobserveBudget: 2, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
      feedSource: scriptedFeedSource(nodeId).source, observationFactory: fakeObservations().factory,
      daemonClient: new HerdrDaemonClient({ nodeId, stateFeedUrl: "unix:/unused", callDeadlineMs: 1_000, maxReplyFrameBytes: 65_536 }),
      reconnectInitialDelayMs: 60_000, reconnectMaxDelayMs: 60_000,
      sessionTokens: (queries) => {
        asked.push(queries);
        return Promise.resolve(answer);
      },
    });
    register(() => connector.stop());
    connector.daemonGenerationChanged(7);
    connector.start();
    await waitForUplinkCondition(() => authority.controlReadiness(nodeId).acknowledgedFence !== undefined, "the connector admitted");
    const action = "agent.sessions.tokens";
    assert.ok(server.actionCapabilitiesFor(nodeId).includes(action), "the hello offers the token count");
    assert.deepEqual(await ask(nodeId, sessions), answer);
    assert.deepEqual(asked, [sessions]);
  }, "session tokens round trip");
});

void test("an old connector is never sent a terminal action or an expected terminal id", async () => {
  await withBoundedUplinkFixture(
    (register) => buildActionRig(register),
    async ({ server, control }) => {
      const oldConnector = control(["pane.input"]);
      const dispatcher = server.actionDispatcher;
      const options = { deadline: Deadline.after(10_000, Date.now), fence: 3, daemonGeneration: 7, mutation: true };
      for (const settlement of [
        dispatcher.dispatch(CREDENTIAL.nodeId, "terminal.open", { id: "one", workingDirectory: "/work" }, options),
        dispatcher.dispatch(CREDENTIAL.nodeId, "pane.input", { paneId: "pane-a", text: "ls", expectedTerminalId: "term-a" }, options),
      ]) {
        const refused = await awaitUplinkOperation(settlement, "old connector");
        assert.equal(refused.outcome, "unsupported");
        assert.equal(refused.outcome === "unsupported" ? refused.message : undefined, `Update Harborwall on ${CREDENTIAL.nodeId}`);
      }
      assert.equal(actionRequests(oldConnector).length, 0);
      const observe = { type: "connector.observe.open", observationId: "o", sessionId: "s", paneId: "p" } as const;
      assert.equal(observeFrameForLeg({}, { ...observe, expectedTerminalId: "term-a" }), undefined);
      assert.deepEqual(observeFrameForLeg({}, observe), observe);
    },
    "terminal support absent",
  );
});

void test("a connector with terminals but no terminalClose refuses terminal.close by name", async () => {
  await withBoundedUplinkFixture(
    (register) => buildActionRig(register),
    async ({ server, memory }) => {
      const socket = memory.dialRawLeg(CREDENTIAL.secret, "none");
      assert.ok(socket !== undefined);
      socket.send(serializeFrame({
        type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf",
        daemonProtocolVersion: 20, capabilities: ["pane.input"], terminals: true,
      }));
      socket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
      while (server.offeredCapabilitiesFor(CREDENTIAL.nodeId).length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const dispatcher = server.actionDispatcher;
      const refused = await awaitUplinkOperation(dispatcher.dispatch(CREDENTIAL.nodeId, "terminal.close",
        { id: "one", paneId: "pane-a", expectedTerminalId: "term-a" },
        { deadline: Deadline.after(10_000, Date.now), fence: 3, daemonGeneration: 7, mutation: true }), "close on a connector without it");
      assert.equal(refused.outcome, "unsupported");
      assert.equal(refused.outcome === "unsupported" ? refused.message : undefined, `Update Harborwall on ${CREDENTIAL.nodeId}`);
      for (const action of ["terminal.run", "terminal.run.read"] as const) {
        const run = await awaitUplinkOperation(dispatcher.dispatch(CREDENTIAL.nodeId, action,
          { paneId: "pane-a", expectedTerminalId: "term-a", folder: "/w", command: "true", nonce: "abc123def456" },
          { deadline: Deadline.after(10_000, Date.now), fence: 3, daemonGeneration: 7, mutation: action === "terminal.run" }), action);
        const expected = action === "terminal.run" ? "Can't run commands" : `Update Harborwall on ${CREDENTIAL.nodeId}`;
        assert.equal(run.outcome === "unsupported" ? run.message : run.outcome, expected, action);
      }
    },
    "terminal close absent",
  );
});

void test("a hello's terminals flag offers the terminal actions on that machine", async () => {
  await withBoundedUplinkFixture(
    (register) => buildActionRig(register),
    async ({ server, memory }) => {
      const socket = memory.dialRawLeg(CREDENTIAL.secret, "none");
      assert.ok(socket !== undefined);
      socket.send(serializeFrame({
        type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf",
        daemonProtocolVersion: 20, capabilities: ["pane.input"], terminals: true, terminalClose: true, terminalRun: true,
      }));
      socket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
      while (server.offeredCapabilitiesFor(CREDENTIAL.nodeId).length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const offered = server.offeredCapabilitiesFor(CREDENTIAL.nodeId);
      assert.deepEqual(offered, ["pane.input", "terminal.open", "terminal.list", "terminal.close", "terminal.run", "terminal.run.read"]);
    },
    "terminals flag offered",
  );
});

void test("an observe.open with an expected terminal id fails at once on a connector without the flag", async () => {
  await withBoundedUplinkFixture(
    (register) => buildActionRig(register),
    async ({ server, control }) => {
      const oldConnector = control(["pane.input"]);
      const target = { nodeId: CREDENTIAL.nodeId, sessionId: "session-a", paneId: "pane-a", expectedTerminalId: "term-a" };
      let opened = server.open(target, 1_024);
      while (opened.kind !== "opened") {
        await new Promise((resolve) => setImmediate(resolve));
        opened = server.open(target, 1_024);
      }
      opened.source.subscribe(() => undefined);
      await assert.rejects(awaitUplinkOperation(opened.source.readSnapshot(), "withheld observation"),
        { message: `Update Harborwall on ${CREDENTIAL.nodeId}` });
      assert.deepEqual(oldConnector.received.filter((frame) => frame.type.startsWith("connector.observe.")), []);
      const other = server.open({ ...target, expectedTerminalId: "term-b" }, 1_024);
      assert.ok(other.kind === "opened" && other.source !== opened.source, "another expected terminal gets its own stream");
    },
    "observation withheld",
  );
});

void test("a write unanswered for a minute reaches the age limit, and a start refused late is logged", async () => {
  let now = 0;
  const flushes: string[] = [];
  const lines: string[] = [];
  const leg = { nodeId: CREDENTIAL.nodeId, credentialGeneration: 1 };
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => leg,
    trySend: () => ({ sent: true }),
    initialTransitAllowanceMs: 0,
    maxPendingActions: 4,
    now: () => now,
    schedule: inertSchedule,
    onDiagnostic: (message) => lines.push(message),
    onUnresolvedLimit: (_nodeId, limit) => { flushes.push(limit); },
  });
  dispatcher.controlAdmitted(leg, ["pane.input", "agent.start"]);
  const input = dispatcher.dispatch(leg.nodeId, "pane.input", { paneId: "pane-a", text: "input" }, {
    deadline: Deadline.after(120_000, () => now), fence: 3, daemonGeneration: 7, mutation: true,
  });
  const [write] = dispatcher.unresolvedMutations(leg.nodeId);
  assert.ok(write);
  now = 60_000;
  dispatcher.replyReceived(leg, { type: "connector.action.reply", requestId: write.requestId, action: "pane.input", outcome: "unknown" });
  await input;
  assert.deepEqual(flushes, ["age-limit"]);

  const start = dispatcher.dispatch(leg.nodeId, "agent.start",
    { paneId: "pane-b", kind: "claude", name: "late", args: [], workingDirectory: "/work" },
    { deadline: Deadline.after(100, () => now), fence: 3, daemonGeneration: 7, mutation: true });
  const sent = dispatcher.unresolvedMutations(leg.nodeId).find((entry) => entry.action === "agent.start");
  assert.ok(sent);
  now += 101;
  dispatcher.replyReceived(leg, { type: "connector.action.reply", requestId: sent.requestId, action: "agent.start",
    outcome: "refused", reason: { code: "stale-fence" } });
  await start;
  assert.match(lines.join("\n"), new RegExp(`agent\\.start refused late: stale-fence request=${sent.requestId}`, "u"));
});

void test("a hello's agentSettingsRead flag offers the settings read on that machine", async () => {
  await withBoundedUplinkFixture(
    (register) => buildActionRig(register),
    async ({ server, memory }) => {
      const socket = memory.dialRawLeg(CREDENTIAL.secret, "none");
      assert.ok(socket !== undefined);
      socket.send(serializeFrame({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf",
        daemonProtocolVersion: 20, capabilities: ["pane.readiness"], agentSettingsRead: true }));
      socket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
      while (server.offeredCapabilitiesFor(CREDENTIAL.nodeId).length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const offered: readonly UplinkActionName[] = [
        "pane.readiness",
        "agent.settings.read",
      ];
      assert.deepEqual(server.offeredCapabilitiesFor(CREDENTIAL.nodeId), offered);
    },
    "settings read flag offered",
  );
});

void test("harness end requires the connector version and advertised action before a write", async () => {
  await withBoundedUplinkFixture(register => buildActionRig(register), async ({ server, memory }) => {
    const payload = { step: "check", paneId: "pane-a", terminalId: "terminal-a", sessionId: "session-a",
      cairnAgentId: "ca4e860d-b5d9-4a8d-a9ca-a40768eeab82", switchId: "be2b7f37-fa79-441c-b942-148bd1c14adc",
      process: { pid: 10, startedAtMs: 100 } } as const;
    for (const [version, advertised, accepted] of [
      [CONNECTOR_PROTOCOL_VERSION - 1, true, false],
      [CONNECTOR_PROTOCOL_VERSION, false, false],
      [CONNECTOR_PROTOCOL_VERSION, true, true],
    ] as const) {
      const leg = openMemoryLeg(memory, advertised ? ["agent.harness.end"] : [], "none", undefined, undefined, version);
      admitControl(leg);
      const pending = server.actionDispatcher.dispatch(CREDENTIAL.nodeId, "agent.harness.end", payload,
        { deadline: Deadline.after(1_000, Date.now), fence: 1, daemonGeneration: 1, mutation: true });
      const requests = actionRequests(leg);
      if (accepted) {
        assert.equal(requests.length, 1);
        assert.partialDeepStrictEqual(requests[0], { action: "agent.harness.end", payload });
        leg.send({ type: "connector.action.reply", requestId: requests[0]!.requestId,
          action: "agent.harness.end", outcome: "ok", result: { kind: "no-marker" } });
      } else assert.deepEqual(requests, []);
      assert.equal((await pending).outcome, accepted ? "ok" : "unsupported");
      leg.socket.close(1000, "Fixture complete");
    }
  }, "harness end admission");
});
