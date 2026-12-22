import assert from "node:assert/strict";
import test, { after } from "node:test";
import type { AgentStateMessage, PaneResizeMessage, ServerMessage } from "@cairn/contract";
import { type ConnectorActionRequestFrame } from "@cairn/contract/fleet";
import { UplinkActionDispatcher } from "../src/connector-uplink/action-dispatcher.ts";
import {
  MachineAuthorityRegistry,
  type AuthorityDispatcherPort,
} from "../src/connector-uplink/machine-authority.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { PaneResizeHandler, PaneSizeReconciler, type PaneSizeFeed } from "../src/resize/index.ts";

const NODE_ID = "jetliner";
const SESSION_ID = "session-1";
const HOLDER = "viewer-holding-the-lease";
const OTHER_VIEWER = "viewer-without-the-lease";
const RESIZE_LOG = `pane.resize requestId="resize-1" paneId="w1D:p1" nodeId="${NODE_ID}"`;

function resizeMessage(epoch: number): PaneResizeMessage {
  return {
    type: "pane.resize",
    requestId: "resize-1",
    nodeId: NODE_ID,
    sessionId: SESSION_ID,
    paneId: "w1D:p1",
    epoch,
    geometry: { width: 185, height: 52 },
  };
}

// A claimed lease arms a real expiry timer that would hold the test process open for its whole TTL.
const registries: LeaseRegistry[] = [];
after(() => {
  for (const registry of registries) registry.disconnect(HOLDER);
});

function world() {
  const sentFrames: ConnectorActionRequestFrame[] = [];
  const diagnostics: string[] = [];
  let now = 0;
  let deadline: (() => void) | undefined;
  const actionLeg = { nodeId: NODE_ID, credentialGeneration: 1 };
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => actionLeg,
    trySend: (_leg, frame) => {
      sentFrames.push(frame);
      return { sent: true };
    },
    initialTransitAllowanceMs: 1_000,
    maxPendingActions: 4,
    now: () => now,
    schedule: (callback, delay) => {
      deadline = () => { now += delay; callback(); };
      return { cancel: () => { deadline = undefined; } };
    },
  });
  dispatcher.controlAdmitted(actionLeg, ["pane.resize"]);
  const authority = new MachineAuthorityRegistry({
    dispatcher: dispatcher as unknown as AuthorityDispatcherPort,
    sendOnControlLeg: () => true,
  });
  const authorityLeg = {};
  authority.controlAdmitted(NODE_ID, authorityLeg);
  const leases = new LeaseRegistry({ ttlMs: 60_000 });
  registries.push(leases);
  // The authority keeps its own holder table, fed from the registry's events exactly as compose
  // wires it; without this every dispatch refuses not-authorized before any fence is consulted.
  authority.observeLeases(leases);
  const feed: PaneSizeFeed = {
    locateSession: (nodeId, sessionId) =>
      nodeId === NODE_ID && sessionId === SESSION_ID ? { paneId: "w1D:p1", occurrenceId: "occ-1", agentId: "terminal-1" } : undefined,
    locateOccurrence: () => undefined,
  };
  const offeredCapabilitiesFor = (): readonly string[] => ["pane.resize"];
  const reconciler = new PaneSizeReconciler({
    authority,
    leases,
    feed,
    offeredCapabilitiesFor,
    callDeadlineMs: 5_000,
    clock: () => now,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  authority.onFenceAcknowledged((nodeId) => reconciler.readinessChanged(nodeId));
  leases.onLeaseEvent(event => { if (event.kind !== "transferred") reconciler.leaseChanged(event.key); });
  // The pane sits at 80x24 before any resize, so every size below differs from it.
  reconciler.observeFeed({
    nodeId: NODE_ID,
    message: {
      type: "agent.state",
      agentId: "agent-1",
      name: "agent-1",
      sessionId: SESSION_ID,
      paneId: "w1D:p1",
      occurrenceId: "occ-1",
      state: "waiting",
      nativeRows: 24,
      nativeColumns: 80,
    } as unknown as AgentStateMessage,
  });
  const handler = new PaneResizeHandler({ leases, feed, offeredCapabilitiesFor, reconciler });
  const replies: ServerMessage[] = [];
  const handle = (message: PaneResizeMessage, ownerId: string): ServerMessage | undefined =>
    handler.handle(message, ownerId, (reply) => replies.push(reply));
  const acknowledgeFence = (): void => {
    const fence = authority.inspect(NODE_ID).fence;
    authority.fenceAcknowledged(NODE_ID, authorityLeg, {
      type: "connector.fence.ack",
      fence,
      legId: "leg-1",
      daemonGeneration: 1,
    });
  };
  return { acknowledgeFence, actionLeg, diagnostics, dispatcher, handle, leases, reconciler, replies, sentFrames,
    expire: () => { assert.ok(deadline, "the resize armed a deadline"); deadline(); } };
}

void test("a viewer without the lease is refused and nothing reaches the connector", () => {
  const { acknowledgeFence, diagnostics, handle, leases, sentFrames } = world();
  const granted = leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, HOLDER, "claim-1");
  assert.equal(granted.type, "lease.granted");
  const epoch = granted.type === "lease.granted" ? granted.epoch : 0;
  acknowledgeFence();

  const response = handle(resizeMessage(epoch), OTHER_VIEWER);

  assert.equal(response?.type, "error");
  if (response?.type !== "error") {
    throw new Error("expected a typed refusal");
  }
  assert.equal(response.code, "no-lease");
  assert.equal(response.requestId, "resize-1");
  assert.deepEqual(sentFrames, [], "a non-holder never reaches the connector at all");
  assert.deepEqual(diagnostics, [`${RESIZE_LOG} outcome=refused reason="no-lease"`]);
});

void test("a satisfied resize is acknowledged and logged without forwarding it", () => {
  const { acknowledgeFence, diagnostics, handle, leases, replies, sentFrames } = world();
  const grant = leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, HOLDER, "claim-1");
  assert.equal(grant.type, "lease.granted");
  acknowledgeFence();
  const geometry = { width: 80, height: 24 };
  assert.equal(handle({ ...resizeMessage(grant.epoch), geometry }, HOLDER), undefined);

  assert.deepEqual(replies, [{
    type: "pane.resized", requestId: "resize-1", nodeId: NODE_ID, paneId: "w1D:p1", geometry, outcome: "applied",
  }]);
  assert.deepEqual(sentFrames, []);
  assert.deepEqual(diagnostics, [`${RESIZE_LOG} outcome=already-satisfied`]);
});

void test("the lease holder is forwarded once, and the reply carries the daemon's geometry", async () => {
  const { acknowledgeFence, actionLeg, diagnostics, dispatcher, handle, leases, replies, sentFrames } = world();
  const granted = leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, HOLDER, "claim-1");
  const epoch = granted.type === "lease.granted" ? granted.epoch : 0;
  acknowledgeFence();

  assert.equal(handle(resizeMessage(epoch), HOLDER), undefined, "an admitted resize is answered later");
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sentFrames.length, 1, "exactly one action leaves for the connector");
  const frame = sentFrames[0];
  if (frame === undefined) {
    throw new Error("expected one action frame");
  }
  assert.equal(frame.action, "pane.resize");
  assert.deepEqual(frame.payload, {
    paneId: "w1D:p1",
    columns: 185,
    rows: 52,
    occupant: { terminalId: "terminal-1", sessionId: SESSION_ID },
  });

  // The daemon restored a narrower size than the viewer asked for, which the reply must carry.
  dispatcher.replyReceived(actionLeg, {
    type: "connector.action.reply",
    requestId: frame.requestId,
    action: "pane.resize",
    outcome: "ok",
    result: { columns: 120, rows: 40 },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const response = replies[0];
  assert.equal(response?.type, "pane.resized");
  if (response?.type !== "pane.resized") {
    throw new Error("expected a pane.resized reply");
  }
  assert.deepEqual(response.geometry, { width: 120, height: 40 });
  assert.equal(response.outcome, "applied", "a reply with no outcome is an older connector's applied");
  assert.equal(sentFrames.length, 1, "still exactly one, the holder is not forwarded twice");
  assert.deepEqual(diagnostics, [
    `${RESIZE_LOG} connectorRequestId="${frame.requestId}" outcome=applied`,
  ]);
});

void test("releasing the pane lease retries a refused resize on the same fence", async () => {
  const { acknowledgeFence, actionLeg, diagnostics, dispatcher, expire, handle, leases, sentFrames } = world();
  const key = { nodeId: NODE_ID, sessionId: SESSION_ID };
  const grant = leases.claim(key, HOLDER, "claim");
  assert.equal(grant.type, "lease.granted");
  acknowledgeFence();
  handle(resizeMessage(grant.epoch), HOLDER);
  const first = sentFrames[0]!;
  dispatcher.replyReceived(actionLeg, { type: "connector.action.reply", requestId: first.requestId,
    action: "pane.resize", outcome: "refused", reason: { code: "daemon-refused" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sentFrames.length, 1);
  leases.release(key, HOLDER, grant.epoch, "release");
  assert.deepEqual(sentFrames.map(frame => frame.fence), [first.fence, first.fence]);
  expire();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(diagnostics, [
    `${RESIZE_LOG} connectorRequestId="${first.requestId}" outcome=refused reason="daemon-refused"`,
    `${RESIZE_LOG} connectorRequestId="${sentFrames[1]?.requestId}" outcome=timed-out reason="deadline"`,
  ]);
  dispatcher.closeAll("shutdown");
});

void test("a forgotten pane's stored size is not applied again when the feed reports another size", async () => {
  const { acknowledgeFence, actionLeg, dispatcher, handle, leases, reconciler, sentFrames } = world();
  const granted = leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, HOLDER, "claim-1");
  acknowledgeFence();
  handle(resizeMessage(granted.type === "lease.granted" ? granted.epoch : 0), HOLDER);
  await new Promise((resolve) => setImmediate(resolve));
  dispatcher.replyReceived(actionLeg, { type: "connector.action.reply", requestId: sentFrames[0]!.requestId,
    action: "pane.resize", outcome: "ok", result: { columns: 185, rows: 52 } });
  await new Promise((resolve) => setImmediate(resolve));
  reconciler.forgetPane(NODE_ID, "w1D:p1");
  reconciler.observeFeed({ nodeId: NODE_ID, message: { type: "agent.state", paneId: "w1D:p1", occurrenceId: "occ-1",
    nativeRows: 30, nativeColumns: 100 } as unknown as AgentStateMessage });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sentFrames.length, 1);
});
