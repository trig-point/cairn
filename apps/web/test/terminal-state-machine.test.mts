import assert from "node:assert/strict";
import test from "node:test";

import type {
  PaneOutputMessage,
  PaneResyncRequiredMessage,
  PaneResizedMessage,
  PaneSnapshotMessage,
} from "@cairn/contract";

import {
  createPaneMachineState,
  formatMachineFailure,
  formatSocketFailure,
  type PaneMachineFailure,
  paneNotConnected,
  reducePaneMachine,
  type PaneMachineCommand,
  type PaneMachineEvent,
  type PaneMachineState,
  type PaneMachineTransition,
} from "../src/features/terminal/state-machine.ts";

void test("each terminal failure has a plain line and only verified reload advice", () => {
  const expected = {
    "hello-send-failed": ["Could not connect to the terminal.", "Hello send failed."],
    "parse-failed": ["Could not read a terminal message.", "Parse failed."],
    "ack-mismatch": ["The terminal sent an unexpected reply.", "Hello acknowledgement mismatch."],
    "version-mismatch": ["This app and the terminal use different versions.", "Hello protocol version mismatch."],
    "server-error": ["The host reported a terminal error.", "Server error."],
    "terminal-creation-failed": ["Could not open the terminal display.", "Terminal creation failed."],
    "attach-send-failed": ["Could not attach to the terminal.", "Attach send failed."],
    "detach-send-failed": ["Could not disconnect from the terminal.", "Detach send failed."],
    "resize-send-failed": ["Could not resize the terminal.", "Resize send failed."],
    "transport-failed": ["Lost connection to the terminal.", "Socket connection failed."],
    "reconnect-disabled": ["The terminal cannot reconnect automatically.", "Reconnect is disabled."],
    "reconnect-exhausted": ["Could not reconnect to the terminal.", "Reconnect attempts exhausted."],
    "frame-too-large": ["The terminal sent too much data at once. Reload to reconnect.", "A frame was too large to send."],
  } satisfies Record<PaneMachineFailure, readonly [string, string]>;
  for (const [failure, [line, details]] of Object.entries(expected)) {
    assert.deepEqual(formatMachineFailure(failure as PaneMachineFailure), { line, details }, failure);
    assert.ok(line.split(/\s+/u).length <= 12, failure);
  }
});

void test("a server error keeps its code and message in the details", () => {
  assert.deepEqual(formatSocketFailure({ type: "server-error", code: "unauthorized", message: "Token expired" }), {
    line: "The host reported a terminal error.",
    details: "Server error (unauthorized): Token expired",
  });
});

type TestPaneGeometry = Readonly<{
  width: number;
  height: number;
}>;

function encodeText(text: string): string {
  return Buffer.from(text).toString("base64");
}

function attachRequestId(state: PaneMachineState): string {
  if (state.activeAttachRequestId === undefined) {
    throw new Error("expected an active attach request");
  }
  return state.activeAttachRequestId;
}

function authenticatedState(): PaneMachineState {
  const state = createPaneMachineState({
    nodeId: "node-1",
    sessionId: "session-1",
    paneId: "pane-1",
  });
  return reducePaneMachine(state, {
    type: "socket-status",
    status: "authenticated",
  }).state;
}

function snapshotMessage(
  requestId: string,
  epoch: number,
  paneId = "pane-1",
  sequence = 0,
  overrides: Partial<PaneSnapshotMessage> = {},
): PaneMachineEvent {
  return {
    type: "server-message",
    message: {
      type: "pane.snapshot",
      full: true,
      geometry: { width: 80, height: 24 },
      epochReason: "resubscribe",
      requestId,
      paneId,
      epoch,
      sequence,
      truncated: false,
      data: encodeText(`snapshot-${epoch}`),
      ...overrides,
    },
  };
}

// A pane.output defaults to a diff here: the producer sends a full one only to re-baseline.
function outputMessage(
  paneId: string,
  epoch: number,
  sequence: number,
  overrides: Partial<PaneOutputMessage> = {},
): PaneMachineEvent {
  return {
    type: "server-message",
    message: {
      type: "pane.output",
      full: false,
      geometry: { width: 80, height: 24 },
      epochReason: "resubscribe",
      paneId,
      epoch,
      sequence,
      data: encodeText(`output-${epoch}-${sequence}`),
      ...overrides,
    },
  };
}

function attachedPaneState(measuredGeometry?: TestPaneGeometry): PaneMachineState {
  let initialState = createPaneMachineState({
    nodeId: "node-1",
    sessionId: "session-1",
    paneId: "pane-1",
  });
  if (measuredGeometry !== undefined) {
    initialState = reducePaneMachine(initialState, {
      type: "browser-resized",
      geometry: measuredGeometry,
    }).state;
  }
  const connectingState = reducePaneMachine(initialState, {
    type: "socket-status",
    status: "authenticated",
  }).state;
  return reducePaneMachine(
    connectingState,
    snapshotMessage(attachRequestId(connectingState), 1),
  ).state;
}

function resyncMessage(
  paneId = "pane-1",
  overrides: Partial<PaneResyncRequiredMessage> = {},
): PaneMachineEvent {
  return {
    type: "server-message",
    message: {
      type: "pane.resync-required",
      epochReason: "resubscribe",
      paneId,
      epoch: 1,
      sequence: 1,
      reason: "slow-consumer",
      ...overrides,
    },
  };
}

function commandDescriptions(transition: PaneMachineTransition): string[] {
  return transition.commands.map((command) => (
    command.type === "reset-terminal"
      ? command.type
      : command.message.type
  ));
}

function wireCommands(
  transition: PaneMachineTransition,
): Array<Extract<PaneMachineCommand, { readonly type: "attach" | "detach" }>> {
  return transition.commands.filter(
    (command): command is Extract<PaneMachineCommand, { readonly type: "attach" | "detach" }> => (
      command.type !== "reset-terminal"
    ),
  );
}

void test("the watchdog detaches before attaching and ignores a stale deadline", () => {
  const attached = attachedPaneState();
  const recovery = reducePaneMachine(attached, { type: "stream-stalled", requestId: undefined });
  assert.deepEqual(commandDescriptions(recovery), ["pane.detach", "pane.attach"]);
  assert.equal(recovery.state.connectionState, "resyncing");
  const stale = reducePaneMachine(recovery.state, { type: "stream-stalled", requestId: undefined });
  assert.deepEqual(stale.commands, []);
  assert.equal(stale.state, recovery.state);
});

void test("silent active attaches exhaust the configured retry budget", () => {
  const initial = createPaneMachineState({
    nodeId: "node-1", sessionId: "session-1", paneId: "pane-1", maxReconnectAttempts: 1,
  });
  const connecting = reducePaneMachine(initial, { type: "socket-authenticated" }).state;
  const firstId = attachRequestId(connecting);
  const firstTimeout = reducePaneMachine(connecting, { type: "stream-stalled", requestId: firstId });
  assert.equal(firstTimeout.state.connectionState, "backing-off");
  assert.deepEqual(commandDescriptions(firstTimeout), ["pane.detach"]);
  const retry = reducePaneMachine(firstTimeout.state, { type: "attach-retry-ready" });
  assert.deepEqual(commandDescriptions(retry), ["pane.attach"]);
  const retryId = attachRequestId(retry.state);
  assert.notEqual(retryId, firstId);
  const staleTimeout = reducePaneMachine(retry.state, { type: "stream-stalled", requestId: firstId });
  assert.equal(staleTimeout.state, retry.state);
  const exhausted = reducePaneMachine(retry.state, { type: "stream-stalled", requestId: retryId });
  assert.equal(exhausted.state.connectionState, "detached");
  assert.equal(exhausted.state.reason, "reconnect-exhausted");
  assert.deepEqual(commandDescriptions(exhausted), ["pane.detach"]);
  assert.deepEqual(reducePaneMachine(exhausted.state, { type: "attach-retry-ready" }).commands, []);
});

void test("a pending watchdog detach ignores only the matching not-found reply", () => {
  const connecting = authenticatedState();
  const waiting = reducePaneMachine(connecting, { type: "stream-stalled", requestId: attachRequestId(connecting) });
  const retry = reducePaneMachine(waiting.state, { type: "attach-retry-ready" });
  const detachId = waiting.state.activeDetachRequestId;
  assert.ok(detachId);
  assert.deepEqual(commandDescriptions(waiting), ["pane.detach"]);
  assert.deepEqual(commandDescriptions(retry), ["pane.attach"]);
  const reply = {
    type: "socket-failure", failure: "server-error", code: "not-found", requestId: detachId,
  } as const;
  const unrelated = reducePaneMachine(retry.state, { ...reply, requestId: "another-request" });
  assert.equal(unrelated.state.note, "server-error");
  const recovered = reducePaneMachine(retry.state, reply);
  assert.equal(recovered.state.activeDetachRequestId, undefined);
  assert.equal(recovered.state.activeAttachRequestId, retry.state.activeAttachRequestId);
  assert.equal(recovered.state.connectionState, "resyncing");
  assert.equal(recovered.state.note, undefined);
});

void test("a fixed pane frame keeps the new viewer fit for lease acquisition", () => {
  const geometry = { width: 201, height: 63 };
  const ownFit = { width: 60, height: 45 };
  const fitted = reducePaneMachine(attachedPaneState(geometry), {
    type: "browser-resized", geometry, resizeTarget: ownFit, ownFit,
  });
  assert.deepEqual(fitted.commands, []);
  const claimed = reducePaneMachine(fitted.state, {
    type: "lease-changed", authority: { kind: "yours", epoch: 1 },
  });
  assert.deepEqual(claimed.commands.map((command) => command.type === "resize" && command.message.geometry), [ownFit]);
  const nextFit = { width: 68, height: 45 };
  const moved = reducePaneMachine(claimed.state, {
    type: "browser-resized", geometry, resizeTarget: nextFit, ownFit: nextFit,
  });
  assert.deepEqual(moved.commands.map((command) => command.type === "resize" && command.message.geometry), [nextFit]);
});

void test("renders every connection state and maps every socket status honestly", () => {
  const initialState = createPaneMachineState({
    nodeId: "node-1",
    sessionId: "session-1",
    paneId: "pane-1",
  });
  assert.equal(initialState.connectionState, "connecting");
  assert.equal(initialState.socketStatus, "idle");

  const statuses = [
    ["connecting", "connecting", undefined, 0],
    ["open", "connecting", undefined, 0],
    ["authenticated", "connecting", undefined, 1],
    ["reconnecting", "backing-off", undefined, 0],
    ["closed", "detached", "socket-closed", 0],
    ["missing-auth", "detached", "missing-auth", 0],
    ["disabled", "detached", "disabled", 0],
  ] as const;
  for (const [status, connectionState, reason, commandCount] of statuses) {
    const changed = reducePaneMachine(initialState, { type: "socket-status", status });
    assert.equal(changed.state.connectionState, connectionState, status);
    assert.equal(changed.state.socketStatus, status, status);
    assert.equal(changed.state.reason, reason, status);
    assert.equal(changed.commands.length, commandCount, status);
  }
});

void test("a pre-session terminal attaches and detaches by occurrence", () => {
  const initialState = createPaneMachineState({
    nodeId: "node-1",
    sessionId: "occurrence/occurrence-1",
    occurrenceId: "occurrence-1",
    paneId: "pane-1",
  });
  const authenticated = reducePaneMachine(initialState, {
    type: "socket-status",
    status: "authenticated",
  });
  const attach = wireCommands(authenticated)[0];
  assert.equal(attach?.type, "attach");
  if (attach?.type !== "attach") {
    throw new Error("expected an occurrence attach command");
  }
  assert.deepEqual(attach.message, {
    type: "pane.attach",
    requestId: attach.message.requestId,
    nodeId: "node-1",
    occurrenceId: "occurrence-1",
    paneId: "pane-1",
  });

  const detachTransition = reducePaneMachine(authenticated.state, { type: "detach" });
  const detach = wireCommands(detachTransition)[0];
  assert.equal(detach?.type, "detach");
  if (detach?.type !== "detach") {
    throw new Error("expected an occurrence detach command");
  }
  assert.deepEqual(detach.message, {
    type: "pane.detach",
    requestId: detach.message.requestId,
    nodeId: "node-1",
    occurrenceId: "occurrence-1",
    paneId: "pane-1",
  });
});

void test("the newer resized attach wins when its snapshot arrives before the original reply", () => {
  const firstAttach = authenticatedState();
  const firstRequestId = attachRequestId(firstAttach);
  const resized = reducePaneMachine(firstAttach, {
    type: "browser-resized",
    geometry: { width: 100, height: 40 },
  });
  const secondRequestId = attachRequestId(resized.state);
  assert.notEqual(secondRequestId, firstRequestId);

  const newerSnapshot = reducePaneMachine(
    resized.state,
    snapshotMessage(secondRequestId, 1, "pane-1", 0, {
      geometry: { width: 100, height: 40 },
      data: encodeText("newer"),
    }),
  );
  assert.equal(newerSnapshot.frame?.outcome, "applied");
  assert.equal(newerSnapshot.state.connectionState, "attached");

  const staleSnapshot = reducePaneMachine(
    newerSnapshot.state,
    snapshotMessage(firstRequestId, 1, "pane-1", 0, { data: encodeText("stale") }),
  );
  assert.deepEqual(staleSnapshot.state, newerSnapshot.state);
  assert.equal(staleSnapshot.frame, undefined);
});

void test("reconnects from a fresh epoch one and resets position on every attach", () => {
  let state = authenticatedState();
  const firstRequestId = attachRequestId(state);
  state = reducePaneMachine(state, snapshotMessage(firstRequestId, 1)).state;
  state = reducePaneMachine(state, outputMessage("pane-1", 1, 1)).state;
  assert.deepEqual(state.reducerState, {
    paneId: "pane-1",
    epoch: 1,
    sequence: 1,
    sawFullFrameThisEpoch: true,
  });

  state = reducePaneMachine(state, {
    type: "socket-status",
    status: "reconnecting",
  }).state;
  const reconnectTransition = reducePaneMachine(state, {
    type: "socket-status",
    status: "authenticated",
  });
  assert.equal(reconnectTransition.state.connectionState, "connecting");
  assert.deepEqual(reconnectTransition.state.reducerState, {
    paneId: "pane-1",
    epoch: 0,
    sequence: 0,
    sawFullFrameThisEpoch: false,
  });
  state = reconnectTransition.state;

  const secondRequestId = attachRequestId(state);
  assert.notEqual(secondRequestId, firstRequestId);
  const secondSnapshot = reducePaneMachine(state, snapshotMessage(secondRequestId, 1));
  assert.equal(secondSnapshot.frame?.outcome, "applied");
  assert.equal(secondSnapshot.state.connectionState, "attached");
  assert.equal(secondSnapshot.state.reducerState.epoch, 1);
});

void test("does not issue a duplicate attach for an authenticated in-flight request", () => {
  const state = authenticatedState();
  const repeated = reducePaneMachine(state, {
    type: "socket-status",
    status: "authenticated",
  });
  assert.deepEqual(repeated.state, state);
  assert.equal(repeated.commands.length, 0);
});

void test("resyncs from connecting, attached, and resyncing exactly once per signal", () => {
  let state = authenticatedState();
  const connectingResync = reducePaneMachine(state, resyncMessage());
  assert.equal(connectingResync.resyncAccepted, true);
  assert.equal(connectingResync.state.connectionState, "resyncing");
  assert.equal(connectingResync.state.droppedOutput, true);
  assert.equal(wireCommands(connectingResync).length, 1);

  const firstResyncRequestId = attachRequestId(connectingResync.state);
  const repeatedResync = reducePaneMachine(connectingResync.state, resyncMessage());
  assert.equal(repeatedResync.resyncAccepted, true);
  assert.equal(wireCommands(repeatedResync).length, 1);
  assert.notEqual(attachRequestId(repeatedResync.state), firstResyncRequestId);

  state = reducePaneMachine(
    repeatedResync.state,
    snapshotMessage(attachRequestId(repeatedResync.state), 1),
  ).state;
  assert.equal(state.connectionState, "attached");
  const attachedResync = reducePaneMachine(state, resyncMessage());
  assert.equal(attachedResync.state.connectionState, "resyncing");
  assert.equal(wireCommands(attachedResync).length, 1);

  const detached = reducePaneMachine(state, {
    type: "socket-status",
    status: "closed",
  });
  const rejected = reducePaneMachine(detached.state, resyncMessage());
  assert.deepEqual(rejected.state, detached.state);
  assert.equal(rejected.command, undefined);
  assert.equal(rejected.resyncAccepted, false);
  assert.equal(rejected.state.droppedOutput, false);
});

void test("ignores a server error for the old pane detach during a config switch", () => {
  const state = authenticatedState();
  const switched = reducePaneMachine(state, {
    type: "config-changed",
    config: {
      nodeId: "node-2",
      sessionId: "session-2",
      paneId: "pane-2",
    },
  });
  const currentAttachRequestId = switched.state.activeAttachRequestId;
  if (currentAttachRequestId === undefined) {
    throw new Error("expected a current attach request for pane-2");
  }

  const oldDetachRequest = switched.commands[0];
  if (oldDetachRequest?.type !== "detach") {
    throw new Error("expected the old pane detach command");
  }
  const staleError = reducePaneMachine(switched.state, {
    type: "socket-failure",
    failure: "server-error",
    requestId: oldDetachRequest.message.requestId,
  });

  assert.equal(staleError.state.connectionState, "connecting");
  assert.equal(staleError.state.activeAttachRequestId, currentAttachRequestId);
  assert.equal(staleError.state.note, "server-error");

  const acceptedSnapshot = reducePaneMachine(staleError.state, {
    type: "server-message",
    message: {
      type: "pane.snapshot",
      full: true,
      geometry: { width: 80, height: 24 },
      epochReason: "resubscribe",
      requestId: currentAttachRequestId,
      paneId: "pane-2",
      epoch: 1,
      sequence: 0,
      truncated: false,
      data: encodeText("B bytes"),
    },
  });
  assert.equal(acceptedSnapshot.state.connectionState, "attached");
  assert.equal(acceptedSnapshot.state.note, undefined);
});

void test("retains terminal creation failure through reconnection and config changes", () => {
  const state = authenticatedState();
  const failed = reducePaneMachine(state, { type: "terminal-creation-failed" });
  assert.equal(failed.state.connectionState, "detached");
  assert.equal(failed.state.reason, "terminal-creation-failed");
  const repeatedAuth = reducePaneMachine(failed.state, {
    type: "socket-status",
    status: "authenticated",
  });
  assert.deepEqual(repeatedAuth.state, failed.state);
  assert.deepEqual(repeatedAuth.commands, []);
  const reconnecting = reducePaneMachine(failed.state, {
    type: "socket-status",
    status: "reconnecting",
  });
  assert.equal(reconnecting.state.connectionState, "backing-off");
  assert.equal(reconnecting.state.reason, "terminal-creation-failed");

  const authenticatedAgain = reducePaneMachine(reconnecting.state, {
    type: "socket-status",
    status: "authenticated",
  });
  assert.equal(authenticatedAgain.state.reason, "terminal-creation-failed");
  assert.equal(authenticatedAgain.state.activeAttachRequestId, undefined);
  assert.equal(authenticatedAgain.commands.length, 0);

  const missingAuth = reducePaneMachine(failed.state, {
    type: "socket-status",
    status: "missing-auth",
  });
  assert.equal(missingAuth.state.reason, "terminal-creation-failed");
  const recoveredAfterMissingAuth = reducePaneMachine(missingAuth.state, {
    type: "socket-status",
    status: "authenticated",
  });
  assert.equal(recoveredAfterMissingAuth.state.reason, "terminal-creation-failed");
  assert.equal(recoveredAfterMissingAuth.commands.length, 0);

  const changedConfig = reducePaneMachine(failed.state, {
    type: "config-changed",
    config: {
      nodeId: "node-2",
      sessionId: "session-2",
      paneId: "pane-2",
    },
  });
  assert.equal(changedConfig.state.connectionState, "detached");
  assert.equal(changedConfig.state.reason, "terminal-creation-failed");
  assert.deepEqual(changedConfig.commands.map((command) => command.type), [
    "detach",
    "reset-terminal",
  ]);
});

void test("does not reattach an intentionally or server-detached pane", () => {
  const initialState = createPaneMachineState({
    nodeId: "node-1",
    sessionId: "session-1",
    paneId: "pane-1",
  });
  const requested = reducePaneMachine(initialState, { type: "detach" });
  const requestedAuthenticated = reducePaneMachine(requested.state, {
    type: "socket-status",
    status: "authenticated",
  });
  assert.equal(requestedAuthenticated.commands.length, 0);
  assert.equal(requestedAuthenticated.state.reason, "requested");

  const detachedAck = reducePaneMachine(requested.state, {
    type: "server-message",
    message: {
      type: "pane.detached",
      requestId: requested.state.activeDetachRequestId ?? "missing",
      sessionId: "session-1",
      paneId: "pane-1",
    },
  });
  const serverDetachedAuthenticated = reducePaneMachine(detachedAck.state, {
    type: "socket-status",
    status: "authenticated",
  });
  assert.equal(serverDetachedAuthenticated.commands.length, 0);
  assert.equal(serverDetachedAuthenticated.state.reason, "server-detached");
});

void test("records an uncorrelated post-attach server error without detaching", () => {
  let state = authenticatedState();
  state = reducePaneMachine(state, snapshotMessage(attachRequestId(state), 1)).state;
  const failed = reducePaneMachine(state, {
    type: "socket-failure",
    failure: "server-error",
  });
  assert.equal(failed.state.connectionState, "attached");
  assert.equal(failed.state.reason, undefined);
  assert.equal(failed.state.note, "server-error");
  assert.equal(failed.state.socketStatus, "authenticated");

  const configChange = reducePaneMachine(failed.state, {
    type: "config-changed",
    config: {
      nodeId: "node-2",
      sessionId: "session-2",
      paneId: "pane-2",
    },
  });
  assert.equal(wireCommands(configChange).at(-1)?.message.type, "pane.attach");
  assert.equal(configChange.state.paneId, "pane-2");
});

void test("config identity changes replace the pane and unchanged config sends nothing", () => {
  const state = authenticatedState();
  const sameConfig = reducePaneMachine(state, {
    type: "config-changed",
    config: {
      nodeId: "node-1",
      sessionId: "session-1",
      paneId: "pane-1",
    },
  });
  assert.deepEqual(sameConfig.state, state);
  assert.equal(sameConfig.commands.length, 0);

  const changedConfigs = [
    { nodeId: "node-2", sessionId: "session-1", paneId: "pane-1" },
    { nodeId: "node-1", sessionId: "session-2", paneId: "pane-1" },
    { nodeId: "node-1", sessionId: "session-1", paneId: "pane-2" },
  ];
  for (const config of changedConfigs) {
    const changed = reducePaneMachine(state, {
      type: "config-changed",
      config,
    });
    assert.equal(changed.commands.length, 3);
    assert.equal(changed.state.nodeId, config.nodeId);
    assert.equal(changed.state.sessionId, config.sessionId);
    assert.equal(changed.state.paneId, config.paneId);
  }
});

void test("reattaches when output has no usable baseline", () => {
  const attached = attachedPaneState();
  const cases = [
    {
      name: "sequence gap",
      state: reducePaneMachine(attached, outputMessage("pane-1", 1, 1)).state,
      event: outputMessage("pane-1", 1, 4),
    },
    { name: "unbaselined epoch", state: attached, event: outputMessage("pane-1", 2, 1) },
  ];
  for (const row of cases) {
    const reattached = reducePaneMachine(row.state, row.event);
    assert.equal(reattached.state.connectionState, "resyncing", row.name);
    assert.equal(reattached.resyncAccepted, true, row.name);
    assert.equal(reattached.state.droppedOutput, true, row.name);
    assert.deepEqual(commandDescriptions(reattached), ["pane.attach"], row.name);
  }
});

void test("carries the epoch reason of every baseline that resets the renderer", () => {
  const state = attachedPaneState();

  const reBaseline = reducePaneMachine(
    state,
    outputMessage("pane-1", 2, 0, { full: true, epochReason: "overflow" }),
  );

  assert.equal(reBaseline.frame?.outcome, "applied");
  assert.equal(reBaseline.state.epochReason, "overflow");
  assert.equal(reBaseline.state.connectionState, "attached");
  assert.equal(reBaseline.state.reducerState.epoch, 2);
});

void test("re-observes through pane.attach with changed measured browser geometry", () => {
  const state = attachedPaneState({ width: 80, height: 24 });

  const resized = reducePaneMachine(state, {
    type: "browser-resized",
    geometry: { width: 132, height: 50 },
  });

  assert.equal(resized.state.connectionState, "resyncing");
  assert.equal(resized.state.droppedOutput, false);
  assert.equal(resized.state.epochReason, undefined);
  assert.deepEqual(resized.commands, [{
    type: "attach",
    message: {
      type: "pane.attach",
      requestId: attachRequestId(resized.state),
      nodeId: "node-1",
      sessionId: "session-1",
      paneId: "pane-1",
      geometry: { width: 132, height: 50 },
    },
  }]);
});

void test("sends measured geometry on the initial pane.attach", () => {
  const initialState = reducePaneMachine(
    createPaneMachineState({
      nodeId: "node-1",
      sessionId: "session-1",
      paneId: "pane-1",
    }),
    {
      type: "browser-resized",
      geometry: { width: 100, height: 30 },
    },
  ).state;

  const attached = reducePaneMachine(initialState, {
    type: "socket-status",
    status: "authenticated",
  });

  assert.deepEqual(attached.commands, [{
    type: "attach",
    message: {
      type: "pane.attach",
      requestId: attachRequestId(attached.state),
      nodeId: "node-1",
      sessionId: "session-1",
      paneId: "pane-1",
      geometry: { width: 100, height: 30 },
    },
  }]);
});

void test("fails the pane when a resync names an oversized frame, instead of reattaching into a loop", () => {
  const state = attachedPaneState();

  const oversized = reducePaneMachine(state, resyncMessage("pane-1", {
    epochReason: "frame-too-large",
    reason: "frame-too-large",
  }));

  assert.equal(oversized.state.connectionState, "detached");
  assert.equal(oversized.state.note, "frame-too-large");
  assert.equal(oversized.state.reason, "frame-too-large");
  assert.equal(oversized.state.epochReason, "frame-too-large");
  assert.deepEqual(commandDescriptions(oversized), []);
});

// A holder whose fitted resize herdr reverted to the desktop window's rows.
function desktopHeldState(): PaneMachineState {
  const measured = reducePaneMachine(createPaneMachineState({
    nodeId: "node-1",
    sessionId: "session-1",
    paneId: "pane-1",
  }), {
    type: "browser-resized",
    geometry: { width: 120, height: 24 },
    resizeTarget: { width: 120, height: 40 },
  }).state;
  const connecting = reducePaneMachine(measured, { type: "socket-status", status: "authenticated" }).state;
  const attached = reducePaneMachine(connecting, snapshotMessage(attachRequestId(connecting), 1)).state;
  const holding = reducePaneMachine(attached, {
    type: "lease-changed",
    authority: { kind: "yours", epoch: 1 },
  });
  assert.deepEqual(holding.commands.map((command) => command.type), ["resize"]);
  return reducePaneMachine(holding.state, {
    type: "server-message",
    message: {
      type: "pane.resized",
      requestId: holding.state.latestResizeSend?.requestId ?? "no resize was sent",
      nodeId: "node-1",
      paneId: "pane-1",
      geometry: { width: 120, height: 24 },
      outcome: "reverted",
      requested: { width: 120, height: 40 },
      confirmed: "rows",
    },
  }).state;
}

function sentResizes(transition: PaneMachineTransition): readonly unknown[] {
  return transition.commands.flatMap((command) => command.type === "resize" ? [command.message.geometry] : []);
}

function resizeReply(requestId: string, geometry: TestPaneGeometry, overrides: Partial<PaneResizedMessage> = {}): PaneMachineEvent {
  return { type: "server-message", message: {
    type: "pane.resized", requestId, nodeId: "node-1", paneId: "pane-1", geometry, outcome: "applied", ...overrides,
  } };
}

const FIRST_FIT = { width: 120, height: 40 };
const NEXT_FIT = { width: 100, height: 30 };
const NATIVE_SIZE = { width: 132, height: 50 };

function resizeAt(state: PaneMachineState, geometry: TestPaneGeometry): PaneMachineState {
  const resized = reducePaneMachine(state, { type: "browser-resized", geometry, ownFit: geometry });
  assert.deepEqual(sentResizes(resized), [geometry]);
  return resized.state;
}

function pendingResizeId(state: PaneMachineState): string {
  assert.ok(state.latestResizeSend, "expected a pending resize");
  return state.latestResizeSend.requestId;
}

function settledHolderState(): PaneMachineState {
  const holding = reducePaneMachine(attachedPaneState(FIRST_FIT), {
    type: "lease-changed", authority: { kind: "yours", epoch: 1 },
  }).state;
  return reducePaneMachine(holding, resizeReply(pendingResizeId(holding), FIRST_FIT)).state;
}

void test("resize timeout reattaches at the latest native frame size", () => {
  const pending = resizeAt(settledHolderState(), NEXT_FIT);
  const attached = reducePaneMachine(pending,
    snapshotMessage(attachRequestId(pending), 2, "pane-1", 0, { geometry: FIRST_FIT })).state;
  const current = reducePaneMachine(attached, outputMessage("pane-1", 2, 1, { geometry: NATIVE_SIZE })).state;
  const recovered = reducePaneMachine(current, { type: "resize-timed-out", requestId: pendingResizeId(current) });
  const command = recovered.command;
  assert.equal(command?.type, "attach");
  assert.deepEqual(command.message.geometry, NATIVE_SIZE);
  assert.deepEqual(commandDescriptions(recovered), ["pane.attach"]);
});

void test("resize recovery ignores a stale reply and accepts the next fit's reply", () => {
  const pending = resizeAt(settledHolderState(), NEXT_FIT);
  const requestId = pendingResizeId(pending);
  const recover = reducePaneMachine(pending, { type: "resize-timed-out", requestId });
  assert.deepEqual(commandDescriptions(recover), ["pane.attach"]);
  const attached = reducePaneMachine(recover.state,
    snapshotMessage(attachRequestId(recover.state), 2, "pane-1", 0, { geometry: FIRST_FIT })).state;
  const newerFit = { width: 110, height: 32 };
  const newer = resizeAt(attached, newerFit);
  const stale = reducePaneMachine(newer, resizeReply(requestId, NEXT_FIT, { outcome: "reverted" }));
  assert.deepEqual(commandDescriptions(stale), []);
  assert.equal(stale.state, newer);
  const settled = reducePaneMachine(stale.state, resizeReply(pendingResizeId(newer), newerFit));
  assert.deepEqual(commandDescriptions(settled), []);
  assert.equal(settled.state.latestResizeSend, undefined);
  assert.equal(settled.state.resizeRecovery, false);
  const next = resizeAt(settled.state, NEXT_FIT);
  const recovered = reducePaneMachine(next, { type: "resize-timed-out", requestId: pendingResizeId(next) });
  assert.ok(recovered.command?.type === "attach");
  assert.deepEqual(recovered.command.message.geometry, newerFit);
});

void test("repeated resize refusals recover once per request and leave the terminal usable", () => {
  let state = settledHolderState();
  for (const fit of [NEXT_FIT, FIRST_FIT]) {
    const pending = resizeAt(state, fit);
    const refusal = { type: "socket-failure", failure: "server-error", code: "stale-owner",
      requestId: pendingResizeId(pending) } as const;
    const recovered = reducePaneMachine(pending, refusal);
    assert.deepEqual(commandDescriptions(recovered), ["pane.attach"]);
    assert.deepEqual(commandDescriptions(reducePaneMachine(recovered.state, refusal)), []);
    state = reducePaneMachine(recovered.state, snapshotMessage(attachRequestId(recovered.state), 2)).state;
    assert.equal(state.connectionState, "attached");
    assert.equal(state.note, undefined);
  }
});

void test("regaining the lease after a reverted resize sends exactly one resize at the fit", () => {
  const recovering = desktopHeldState();
  assert.equal(recovering.resizeReverted, true);
  const held = reducePaneMachine(recovering,
    snapshotMessage(attachRequestId(recovering), 2, "pane-1", 0, { geometry: { width: 120, height: 24 } })).state;
  const released = reducePaneMachine(held, {
    type: "lease-changed",
    authority: { kind: "held-by-someone-else", epoch: 1 },
  }).state;
  assert.equal(released.resizeReverted, false);

  const regained = reducePaneMachine(released, {
    type: "lease-changed",
    authority: { kind: "yours", epoch: 2 },
  });
  const renewed = reducePaneMachine(regained.state, {
    type: "lease-changed",
    authority: { kind: "yours", epoch: 2 },
  });

  assert.deepEqual(sentResizes(regained), [{ width: 120, height: 40 }]);
  assert.deepEqual(sentResizes(renewed), []);
});

void test("a reverted reply that lands after the lease is released is ignored, and the next lease gain resizes once", () => {
  const measured = reducePaneMachine(createPaneMachineState({
    nodeId: "node-1",
    sessionId: "session-1",
    paneId: "pane-1",
  }), {
    type: "browser-resized",
    geometry: { width: 120, height: 24 },
    resizeTarget: { width: 120, height: 40 },
  }).state;
  const connecting = reducePaneMachine(measured, { type: "socket-status", status: "authenticated" }).state;
  const attached = reducePaneMachine(connecting, snapshotMessage(attachRequestId(connecting), 1)).state;
  const holding = reducePaneMachine(attached, { type: "lease-changed", authority: { kind: "yours", epoch: 1 } }).state;
  const released = reducePaneMachine(holding, { type: "lease-changed", authority: { kind: "held-by-someone-else", epoch: 1 } }).state;

  const lateReply = reducePaneMachine(released, {
    type: "server-message",
    message: {
      type: "pane.resized",
      requestId: holding.latestResizeSend?.requestId ?? "no resize was sent",
      nodeId: "node-1",
      paneId: "pane-1",
      geometry: { width: 120, height: 24 },
      outcome: "reverted",
      requested: { width: 120, height: 40 },
      confirmed: "rows",
    },
  }).state;
  const regained = reducePaneMachine(lateReply, { type: "lease-changed", authority: { kind: "yours", epoch: 2 } });

  assert.notEqual(lateReply.resizeReverted, true);
  assert.deepEqual(sentResizes(regained), [{ width: 120, height: 40 }]);
});

function sendsAcross(state: PaneMachineState, events: readonly PaneMachineEvent[]): Readonly<{ state: PaneMachineState; sent: readonly unknown[] }> {
  let current = state;
  const sent: unknown[] = [];
  for (const event of events) {
    const next = reducePaneMachine(current, event);
    sent.push(...sentResizes(next));
    current = next.state;
  }
  return { state: current, sent };
}

// The question box or soft keyboard shrinks the measured fit; a send at that fit pushes the question off the agent's screen. CAI-4035.
void test("a page that mounts under a hold attaches without a covered fit, keeps its output, and takes its first fit from the release", () => {
  const underCover = { width: 100, height: 18 };
  const fresh = { width: 100, height: 30 };
  const mounted = sendsAcross(createPaneMachineState({ nodeId: "node-1", sessionId: "session-1", paneId: "pane-1" }), [
    { type: "layout-hold-changed", held: true },
    { type: "browser-resized", geometry: underCover, resizeTarget: underCover, ownFit: underCover },
    { type: "socket-status", status: "authenticated" },
  ]);
  assert.equal(mounted.state.geometry, undefined, "a fit measured under the cover was taken");
  const attached = sendsAcross(mounted.state, [
    snapshotMessage(attachRequestId(mounted.state), 1),
    { type: "lease-changed", authority: { kind: "yours", epoch: 1 } },
  ]);
  assert.deepEqual([...mounted.sent, ...attached.sent], [], "a resize left while the page was held");
  const output = reducePaneMachine(attached.state, outputMessage("pane-1", 1, 1));
  assert.equal(output.frame?.outcome, "applied", "output stopped while the page was held");

  const released = sendsAcross(output.state, [
    { type: "layout-hold-changed", held: false, geometry: fresh, resizeTarget: fresh, ownFit: fresh },
  ]);
  assert.deepEqual(released.sent, [fresh]);
});

function resyncAttachFailure(state: PaneMachineState): PaneMachineTransition {
  return reducePaneMachine(state, {
    type: "socket-failure", failure: "server-error", code: "resync-required",
    requestId: attachRequestId(state),
  });
}

void test("a matching resync attach error retries after backoff and resets its cap on a snapshot", () => {
  let state = reducePaneMachine(createPaneMachineState({
    nodeId: "node-1", sessionId: "session-1", paneId: "pane-1", maxReconnectAttempts: 1,
  }), { type: "socket-authenticated" }).state;
  const retry = resyncAttachFailure(state);
  assert.equal(retry.state.connectionState, "backing-off");
  assert.deepEqual(retry.commands, []);
  state = retry.state;
  const ready = reducePaneMachine(state, { type: "attach-retry-ready" });
  assert.equal(ready.commands.length, 1);
  assert.equal(ready.commands[0]?.type, "attach");
  state = ready.state;
  const successful = reducePaneMachine(state, snapshotMessage(attachRequestId(state), 1));
  state = successful.state;
  state = reducePaneMachine(state, resyncMessage()).state;
  assert.equal(resyncAttachFailure(state).state.connectionState, "backing-off");
});

void test("a pane that keeps failing reads as not connected, and Retry attaches again with a fresh budget", () => {
  let state = reducePaneMachine(createPaneMachineState({
    nodeId: "node-1", sessionId: "session-1", paneId: "pane-1", maxReconnectAttempts: 2,
  }), { type: "socket-authenticated" }).state;
  const seen: boolean[] = [];
  for (let failure = 0; failure < 3; failure += 1) {
    state = resyncAttachFailure(state).state;
    seen.push(paneNotConnected(state, 0));
    state = reducePaneMachine(state, { type: "attach-retry-ready" }).state;
  }
  assert.deepEqual(seen, [false, false, true]);
  assert.equal(paneNotConnected({ ...state, connectionState: "backing-off", attachFailureCount: 0 }, 3), true, "socket attempts count too");
  const retried = reducePaneMachine({ ...state, connectionState: "detached", reason: "reconnect-exhausted", attachFailureCount: 3 }, { type: "retry" });
  assert.deepEqual([retried.state.connectionState, retried.state.attachFailureCount, retried.commands.map((command) => command.type)], ["connecting", 0, ["attach"]]);
  const requested = reducePaneMachine(authenticatedState(), { type: "detach" }).state;
  assert.deepEqual([paneNotConnected(requested, 0), reducePaneMachine(requested, { type: "retry" }).state], [false, requested]);
});

void test("a view switched off detaches the pane it leaves and attaches to nothing until it is on again", () => {
  const attached = attachedPaneState();
  const config = { nodeId: attached.nodeId, sessionId: attached.sessionId, paneId: attached.paneId };
  const empty = reducePaneMachine(attached, { type: "config-changed", config: { nodeId: "", sessionId: "", paneId: "", enabled: false } });
  assert.deepEqual(empty.commands.map((command) => command.type), ["detach", "reset-terminal"]);
  const back = reducePaneMachine(empty.state, { type: "config-changed", config: { ...config, enabled: true } });
  assert.deepEqual(back.commands.map((command) => command.type), ["reset-terminal", "attach"]);
  const off = reducePaneMachine(attached, { type: "config-changed", config: { ...config, enabled: false } });
  assert.deepEqual(off.commands.map((command) => command.type), ["detach"]);
  const on = reducePaneMachine(off.state, { type: "config-changed", config: { ...config, enabled: true } });
  assert.deepEqual(on.commands.map((command) => command.type), ["attach"]);
  const grid = { width: 90, height: 55 };
  const kept = reducePaneMachine(off.state, { type: "config-changed", config: { ...config, enabled: true, fixedSize: true, fixedGrid: grid } });
  assert.deepEqual([kept.state.fixedSize, kept.state.fixedGrid], [true, grid]);
  assert.deepEqual(kept.commands.map((command) => command.type === "attach" && command.message.geometry), [grid]);
  const offAgain = reducePaneMachine(kept.state, { type: "config-changed", config: { ...config, enabled: false, fixedSize: false } });
  assert.deepEqual([offAgain.state.fixedSize, offAgain.state.fixedGrid, offAgain.state.viewPending], [false, undefined, true]);
});
