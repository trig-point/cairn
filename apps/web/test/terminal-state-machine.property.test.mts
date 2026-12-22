import assert from "node:assert/strict";
import test from "node:test";
import * as fc from "fast-check";

import {
  createPaneMachineState,
  reducePaneMachine,
  type PaneConnectionConfig,
  type PaneMachineCommand,
  type PaneMachineEvent,
  type PaneMachineFailure,
  type PaneMachineState,
} from "../src/features/terminal/state-machine.ts";
import type { AgentSocketStatus } from "../src/features/transport/hooks/useAgentSocket.ts";

type RequestIdSource = "current" | "stale" | "random";
type PaneIdSource = "current" | "other";
type TestPaneGeometry = Readonly<{
  width: number;
  height: number;
}>;

interface RequestIdSeed {
  readonly source: RequestIdSource;
  readonly randomId: string;
}

type RequestMessageEventSeed = {
  readonly requestId: RequestIdSeed;
  readonly paneId: PaneIdSource;
  readonly sessionId?: string;
};

type MachineEventSeed =
  | { readonly type: "socket-status"; readonly status: AgentSocketStatus }
  | {
      readonly type: "snapshot";
      readonly requestId: RequestIdSeed;
      readonly paneId: PaneIdSource;
      readonly epoch: number;
      readonly sequence: number;
    }
  | {
      readonly type: "output";
      readonly paneId: PaneIdSource;
      readonly epoch: number;
      readonly sequence: number;
    }
  | { readonly type: "resync"; readonly paneId: PaneIdSource }
  | ({ readonly type: "attached" } & RequestMessageEventSeed)
  | ({ readonly type: "detached" } & RequestMessageEventSeed)
  | { readonly type: "config-changed"; readonly config: PaneConnectionConfig }
  | { readonly type: "detach" }
  | { readonly type: "socket-failure"; readonly failure: PaneMachineFailure }
  | {
      readonly type: "command-send-failed";
      readonly commandType: "attach" | "detach" | "resize";
    }
  | { readonly type: "resized"; readonly paneId: PaneIdSource; readonly outcome: "applied" | "reverted" }
  | { readonly type: "lease-changed"; readonly kind: string; readonly epoch: number }
  | { readonly type: "viewed" }
  | { readonly type: "view-focus-changed"; readonly focused: boolean }
  | { readonly type: "fit"; readonly width: number; readonly height: number }
  | { readonly type: "layout-hold"; readonly held: boolean; readonly width: number; readonly height: number };

const baseConfig = {
  nodeId: "node-1",
  sessionId: "session-1",
  paneId: "pane-1",
} as const;

function requestIdSeedArbitrary(): fc.Arbitrary<RequestIdSeed> {
  const randomIdArbitrary = fc.string({ minLength: 1, maxLength: 24 });
  return fc.oneof(
    {
      weight: 6,
      arbitrary: randomIdArbitrary.map((randomId): RequestIdSeed => ({
        source: "current",
        randomId,
      })),
    },
    {
      weight: 2,
      arbitrary: randomIdArbitrary.map((randomId): RequestIdSeed => ({
        source: "stale",
        randomId,
      })),
    },
    {
      weight: 1,
      arbitrary: randomIdArbitrary.map((randomId): RequestIdSeed => ({
        source: "random",
        randomId,
      })),
    },
  );
}

function paneIdSourceArbitrary(): fc.Arbitrary<PaneIdSource> {
  return fc.oneof(
    { weight: 6, arbitrary: fc.constant<PaneIdSource>("current") },
    { weight: 1, arbitrary: fc.constant<PaneIdSource>("other") },
  );
}

function eventSeedArbitrary(): fc.Arbitrary<MachineEventSeed> {
  const otherSocketStatuses = fc.constantFrom<AgentSocketStatus>(
    "idle",
    "connecting",
    "open",
    "reconnecting",
    "closed",
    "disabled",
    "missing-auth",
  );
  const socketStatuses = fc.oneof(
    { weight: 5, arbitrary: fc.constant<AgentSocketStatus>("authenticated") },
    { weight: 2, arbitrary: otherSocketStatuses },
  );
  const requestIdSeeds = requestIdSeedArbitrary();
  const snapshotSeeds = fc.record({
    requestId: requestIdSeeds,
    paneId: paneIdSourceArbitrary(),
    epoch: fc.integer({ min: 1, max: 4 }),
    sequence: fc.integer({ min: 0, max: 4 }),
  });
  const outputSeeds = fc.record({
    paneId: paneIdSourceArbitrary(),
    epoch: fc.integer({ min: 1, max: 4 }),
    sequence: fc.integer({ min: 0, max: 4 }),
  });
  const resyncSeeds = fc.record({
    paneId: paneIdSourceArbitrary(),
  });
  const attachedSeeds = fc.record({
    requestId: requestIdSeeds,
    paneId: paneIdSourceArbitrary(),
    sessionId: fc.constantFrom("session-1", "session-2"),
  });
  const detachedSeeds = fc.record({
    requestId: requestIdSeeds,
    paneId: paneIdSourceArbitrary(),
    sessionId: fc.constantFrom("session-1", "session-2"),
  });
  const configs = fc.constantFrom(
    baseConfig,
    { nodeId: "node-2", sessionId: "session-2", paneId: "pane-2" },
  );
  return fc.oneof(
    { weight: 5, arbitrary: snapshotSeeds.map((snapshot): MachineEventSeed => ({ type: "snapshot", ...snapshot })) },
    { weight: 4, arbitrary: resyncSeeds.map((resync): MachineEventSeed => ({ type: "resync", ...resync })) },
    { weight: 4, arbitrary: socketStatuses.map((status): MachineEventSeed => ({ type: "socket-status", status })) },
    { weight: 3, arbitrary: outputSeeds.map((output): MachineEventSeed => ({ type: "output", ...output })) },
    { weight: 2, arbitrary: attachedSeeds.map((attached): MachineEventSeed => ({ type: "attached", ...attached })) },
    { weight: 2, arbitrary: detachedSeeds.map((detached): MachineEventSeed => ({ type: "detached", ...detached })) },
    { weight: 2, arbitrary: configs.map((config): MachineEventSeed => ({ type: "config-changed", config })) },
    { weight: 1, arbitrary: fc.constant<MachineEventSeed>({ type: "detach" }) },
    {
      weight: 2,
      arbitrary: fc.constantFrom(
        "hello-send-failed",
        "parse-failed",
        "ack-mismatch",
        "version-mismatch",
        "server-error",
        "transport-failed",
        "reconnect-disabled",
        "reconnect-exhausted",
      ).map((failure): MachineEventSeed => ({ type: "socket-failure", failure })),
    },
    {
      weight: 3,
      arbitrary: fc.constantFrom("attach", "detach", "resize")
        .map((commandType): MachineEventSeed => ({ type: "command-send-failed", commandType })),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        paneId: paneIdSourceArbitrary(),
        outcome: fc.constantFrom<"applied" | "reverted">("applied", "reverted"),
      }).map((resized): MachineEventSeed => ({ type: "resized", ...resized })),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constantFrom("yours", "unclaimed", "lease-unknown", "held-by-someone-else", "stale-owner"),
        epoch: fc.integer({ min: 1, max: 3 }),
      }).map((lease): MachineEventSeed => ({ type: "lease-changed", ...lease })),
    },
    { weight: 2, arbitrary: fc.constant<MachineEventSeed>({ type: "viewed" }) },
    {
      weight: 2,
      arbitrary: fc.boolean().map((focused): MachineEventSeed => ({ type: "view-focus-changed", focused })),
    },
    {
      weight: 2,
      arbitrary: fc.record({ width: fc.integer({ min: 20, max: 40 }), height: fc.integer({ min: 10, max: 20 }) })
        .map((fit): MachineEventSeed => ({ type: "fit", ...fit })),
    },
  );
}

function resolvePaneId(paneIdSource: PaneIdSource, state: PaneMachineState): string {
  if (paneIdSource === "current") {
    return state.paneId;
  }
  return state.paneId === "pane-1" ? "pane-2" : "pane-1";
}

function resolveRequestId(
  requestIdSeed: RequestIdSeed,
  state: PaneMachineState,
  issuedAttachRequestIds: readonly string[],
): string {
  if (requestIdSeed.source === "current") {
    return state.activeAttachRequestId ?? `unissued-${requestIdSeed.randomId}`;
  }
  if (requestIdSeed.source === "stale") {
    const staleRequestId = issuedAttachRequestIds.at(-2);
    return staleRequestId ?? `stale-${requestIdSeed.randomId}`;
  }
  const randomRequestId = requestIdSeed.randomId;
  return randomRequestId === state.activeAttachRequestId
    ? `${randomRequestId}-random`
    : randomRequestId;
}

function eventFromSeed(
  eventSeed: MachineEventSeed,
  state: PaneMachineState,
  issuedAttachRequestIds: readonly string[],
): PaneMachineEvent {
  if (eventSeed.type === "socket-status") {
    return { type: "socket-status", status: eventSeed.status };
  }
  if (eventSeed.type === "snapshot") {
    return {
      type: "server-message",
      message: {
        type: "pane.snapshot",
        full: true,
        geometry: { width: 80, height: 24 },
        epochReason: "resubscribe",
        requestId: resolveRequestId(eventSeed.requestId, state, issuedAttachRequestIds),
        paneId: resolvePaneId(eventSeed.paneId, state),
        epoch: eventSeed.epoch,
        sequence: eventSeed.sequence,
        truncated: false,
        data: "cHJvcGVydHktc25hcHNob3Q=",
      },
    };
  }
  if (eventSeed.type === "output") {
    return {
      type: "server-message",
      message: {
        type: "pane.output",
        full: true,
        geometry: { width: 80, height: 24 },
        epochReason: "resubscribe",
        paneId: resolvePaneId(eventSeed.paneId, state),
        epoch: eventSeed.epoch,
        sequence: eventSeed.sequence,
        data: "cHJvcGVydHktb3V0cHV0",
      },
    };
  }
  if (eventSeed.type === "resync") {
    return {
      type: "server-message",
      message: {
        type: "pane.resync-required",
        epochReason: "resubscribe",
        paneId: resolvePaneId(eventSeed.paneId, state),
        epoch: 1,
        sequence: 1,
        reason: "slow-consumer",
      },
    };
  }
  if (eventSeed.type === "attached") {
    return {
      type: "server-message",
      message: {
        type: "pane.attached",
        requestId: resolveRequestId(eventSeed.requestId, state, issuedAttachRequestIds),
        paneId: resolvePaneId(eventSeed.paneId, state),
        sessionId: eventSeed.sessionId ?? "session-1",
        epoch: 1,
        sequence: 0,
      },
    };
  }
  if (eventSeed.type === "detached") {
    return {
      type: "server-message",
      message: {
        type: "pane.detached",
        requestId: resolveRequestId(eventSeed.requestId, state, issuedAttachRequestIds),
        paneId: resolvePaneId(eventSeed.paneId, state),
        sessionId: eventSeed.sessionId ?? "session-1",
      },
    };
  }
  if (eventSeed.type === "config-changed") {
    return { type: "config-changed", config: eventSeed.config };
  }
  if (eventSeed.type === "detach") {
    return { type: "detach" };
  }
  if (eventSeed.type === "socket-failure") {
    return { type: "socket-failure", failure: eventSeed.failure };
  }
  if (eventSeed.type === "resized") {
    return {
      type: "server-message",
      message: {
        type: "pane.resized",
        // A reply to the latest send when there is one, so the revert path is reached.
        requestId: state.latestResizeSend?.requestId ?? "property-resize",
        nodeId: state.nodeId,
        paneId: resolvePaneId(eventSeed.paneId, state),
        geometry: { width: 80, height: eventSeed.outcome === "reverted" ? 30 : 24 },
        outcome: eventSeed.outcome,
        requested: { width: 80, height: 24 },
        confirmed: "rows",
      },
    };
  }
  if (eventSeed.type === "lease-changed") {
    return { type: "lease-changed", authority: { kind: eventSeed.kind, epoch: eventSeed.epoch } };
  }
  if (eventSeed.type === "viewed" || eventSeed.type === "view-focus-changed") {
    return eventSeed;
  }
  if (eventSeed.type === "layout-hold") {
    const fit = { width: eventSeed.width, height: eventSeed.height };
    return eventSeed.held
      ? { type: "layout-hold-changed", held: true }
      : { type: "layout-hold-changed", held: false, geometry: fit, resizeTarget: fit, ownFit: fit };
  }
  if (eventSeed.type === "fit") {
    const fit = { width: eventSeed.width, height: eventSeed.height };
    return { type: "browser-resized", geometry: fit, resizeTarget: fit, ownFit: fit };
  }
  return { type: "command-send-failed", commandType: eventSeed.commandType };
}

function attachCommands(
  commands: readonly PaneMachineCommand[],
): Array<Extract<PaneMachineCommand, { readonly type: "attach" }>> {
  return commands.filter(
    (command): command is Extract<PaneMachineCommand, { readonly type: "attach" }> => (
      command.type === "attach"
    ),
  );
}

function eventIsMismatchedSnapshot(
  event: PaneMachineEvent,
  state: PaneMachineState,
): boolean {
  return event.type === "server-message"
    && event.message.type === "pane.snapshot"
    && (
      !("paneId" in event.message) || event.message.paneId !== state.paneId
      || event.message.requestId !== state.activeAttachRequestId
    );
}

function attachedPaneStateAtGeometry(measuredGeometry: TestPaneGeometry): PaneMachineState {
  const measuredState = reducePaneMachine(createPaneMachineState(baseConfig), {
    type: "browser-resized",
    geometry: measuredGeometry,
  }).state;
  const attachedTransition = reducePaneMachine(measuredState, {
    type: "socket-status",
    status: "authenticated",
  });
  const issuedAttachRequestIds = attachCommands(attachedTransition.commands)
    .map((command) => command.message.requestId);
  return reducePaneMachine(
    attachedTransition.state,
    eventFromSeed(
      {
        type: "snapshot",
        requestId: { source: "current", randomId: "property-snapshot" },
        paneId: "current",
        epoch: 1,
        sequence: 0,
      },
      attachedTransition.state,
      issuedAttachRequestIds,
    ),
  ).state;
}

type PaneMachineResult = ReturnType<typeof reducePaneMachine>;

function assertIssuedCommands(
  result: PaneMachineResult,
  issuedAttachRequestIds: string[],
): void {
  for (const command of result.commands) {
    if (command.type === "reset-terminal") {
      continue;
    }
    assert.notEqual(command.message.requestId, "");
    if (command.type === "attach") {
      issuedAttachRequestIds.push(command.message.requestId);
      assert.match(command.message.requestId, /^.+-attach-[1-9][0-9]*$/u);
    }
  }
}

function assertResyncResult(
  event: PaneMachineEvent,
  previousState: PaneMachineState,
  result: PaneMachineResult,
): void {
  if (!(event.type === "server-message" && event.message.type === "pane.resync-required")) {
    return;
  }
  const resyncWasAllowed = "paneId" in event.message && event.message.paneId === previousState.paneId
    && (
      previousState.connectionState === "connecting"
      || previousState.connectionState === "attached"
      || previousState.connectionState === "resyncing"
    );
  if (resyncWasAllowed) {
    assert.equal(result.resyncAccepted, true);
    assert.equal(result.state.connectionState, "resyncing");
    assert.equal(result.state.droppedOutput, true);
    assert.equal(attachCommands(result.commands).length, 1);
    return;
  }
  assert.equal(result.resyncAccepted, false);
  assert.equal(result.state, previousState);
  assert.equal(result.commands.length, 0);
}

function assertSnapshotResult(
  event: PaneMachineEvent,
  previousState: PaneMachineState,
  result: PaneMachineResult,
): boolean {
  if (!(event.type === "server-message" && event.message.type === "pane.snapshot")) {
    return false;
  }
  if (result.frame?.outcome !== "applied") {
    return false;
  }
  assert.equal(event.message.requestId, previousState.activeAttachRequestId);
  assert.equal("paneId" in event.message ? event.message.paneId : undefined, previousState.paneId);
  assert.equal(result.state.connectionState, "attached");
  assert.equal(result.state.droppedOutput, false);
  return true;
}

function assertCommandSendFailure(
  event: PaneMachineEvent,
  previousState: PaneMachineState,
  result: PaneMachineResult,
): void {
  if (event.type !== "command-send-failed") {
    return;
  }
  assert.equal(result.state.connectionState, previousState.connectionState);
  assert.equal(result.state.socketStatus, previousState.socketStatus);
  assert.equal(result.state.reducerState, previousState.reducerState);
  assert.equal(result.state.activeAttachRequestId, previousState.activeAttachRequestId);
  assert.equal(result.state.note, `${event.commandType}-send-failed`);
  // A refused resize is the one arm that also forgets the size it optimistically recorded as sent;
  // the other two leave every field but the note alone.
  assert.equal(
    result.state.sentResizeGeometry,
    event.commandType === "resize" ? undefined : previousState.sentResizeGeometry,
  );
}

function assertFailedSendRetry(
  event: PaneMachineEvent,
  previousState: PaneMachineState,
  result: PaneMachineResult,
): boolean {
  if (
    event.type !== "socket-status"
    || event.status !== "authenticated"
    || previousState.note !== "attach-send-failed"
    || previousState.connectionState === "attached"
    || previousState.reason === "requested"
    || previousState.reason === "server-detached"
    || previousState.reason === "terminal-creation-failed"
  ) {
    return false;
  }
  assert.equal(attachCommands(result.commands).length, 1);
  assert.notEqual(
    attachCommands(result.commands)[0]?.message.requestId,
    previousState.activeAttachRequestId,
  );
  return true;
}

// The pane is only shown as held by a desktop window while this viewer can still see the pane.
function assertHeldOnlyWhileSeen(state: PaneMachineState, event: PaneMachineEvent): void {
  if (state.resizeReverted !== true) {
    return;
  }
  assert.ok(
    state.socketStatus === "authenticated"
      && ["yours", "unclaimed", "lease-unknown"].includes(state.resizeAuthority?.kind ?? ""),
    `resizeReverted held after ${JSON.stringify(event)} with socket ${state.socketStatus} and authority ${JSON.stringify(state.resizeAuthority)}`,
  );
}

function isAcceptedResync(
  event: PaneMachineEvent,
  result: PaneMachineResult,
): boolean {
  return event.type === "server-message"
    && event.message.type === "pane.resync-required"
    && result.resyncAccepted === true;
}

void test("property: state-machine laws stay live for current, stale, and random request IDs", () => {
  const eventSeeds = eventSeedArbitrary();
  const runCount = 100;
  let generatedStreamCount = 0;
  let acceptedSnapshotCount = 0;
  let resyncAttachCount = 0;
  let failedSendRetryCount = 0;
  let heldStateCount = 0;

  fc.assert(
      fc.property(fc.array(eventSeeds, { minLength: 30, maxLength: 60 }), (generatedEvents) => {
      generatedStreamCount += 1;
      let state = createPaneMachineState(baseConfig);
      const issuedAttachRequestIds: string[] = [];

      for (const eventSeed of generatedEvents) {
        const previousState = state;
        const event = eventFromSeed(eventSeed, state, issuedAttachRequestIds);
        const result = reducePaneMachine(state, event);

        assertIssuedCommands(result, issuedAttachRequestIds);

        if (eventIsMismatchedSnapshot(event, previousState)) {
          assert.equal(result.state, previousState);
          assert.equal(result.frame, undefined);
        }

        assertResyncResult(event, previousState, result);
        if (assertSnapshotResult(event, previousState, result)) {
          acceptedSnapshotCount += 1;
        }
        assertCommandSendFailure(event, previousState, result);
        if (assertFailedSendRetry(event, previousState, result)) {
          failedSendRetryCount += 1;
        }

        state = result.state;
        assertHeldOnlyWhileSeen(state, event);
        if (state.resizeReverted === true) {
          heldStateCount += 1;
        }

        if (isAcceptedResync(event, result)) {
          resyncAttachCount += 1;
        }
      }
    }),
    { numRuns: runCount, seed: 1387, includeErrorInReport: true },
  );

  assert.ok(acceptedSnapshotCount > 0, "generated streams must accept a snapshot");
  assert.ok(resyncAttachCount > 0, "generated streams must issue a resync attach");
  assert.ok(failedSendRetryCount > 0, "generated streams must retry a failed attach send");
  assert.ok(heldStateCount > 0, "generated streams must reach a desktop-held pane");
  console.log(
    `state-machine property generated streams=${generatedStreamCount}`
      + ` accepted snapshots=${acceptedSnapshotCount}`
      + ` resync attaches=${resyncAttachCount}`
      + ` failed-send retries=${failedSendRetryCount}`
      + ` held states=${String(heldStateCount)}`,
  );
});

function resizeGeometries(commands: readonly PaneMachineCommand[]): readonly unknown[] {
  return commands.flatMap((command) => command.type === "resize" ? [command.message.geometry] : []);
}

// A question box or soft keyboard holding the page: CAI-4035.
void test("property: a held page sends no resize, and the hold's end sends at most one, at the fit it carries", () => {
  const holdSeeds = fc.record({ held: fc.boolean(), width: fc.integer({ min: 20, max: 40 }), height: fc.integer({ min: 10, max: 20 }) })
    .map((hold): MachineEventSeed => ({ type: "layout-hold", ...hold }));
  const seeds = fc.oneof({ weight: 6, arbitrary: eventSeedArbitrary() }, { weight: 1, arbitrary: holdSeeds });
  let heldSends = 0;
  let heldWhileSendable = 0;
  fc.assert(
    fc.property(fc.constantFrom("yours", "unclaimed"), fc.array(seeds, { maxLength: 80 }), (leaseKind, eventSeeds) => {
      // Starts attached and sendable, so the random events reach the holder and view paths.
      let state = createPaneMachineState(baseConfig);
      const issuedAttachRequestIds: string[] = [];
      const start: readonly MachineEventSeed[] = [
        { type: "fit", width: 30, height: 15 },
        { type: "view-focus-changed", focused: true },
        { type: "socket-status", status: "authenticated" },
        { type: "snapshot", requestId: { source: "current", randomId: "start" }, paneId: "current", epoch: 1, sequence: 0 },
        { type: "lease-changed", kind: leaseKind, epoch: 1 },
      ];
      for (const eventSeed of start) {
        const result = reducePaneMachine(state, eventFromSeed(eventSeed, state, issuedAttachRequestIds));
        issuedAttachRequestIds.push(...attachCommands(result.commands).map((command) => command.message.requestId));
        state = result.state;
      }
      for (const eventSeed of eventSeeds) {
        const wasHeld = state.layoutHeld;
        const result = reducePaneMachine(state, eventFromSeed(eventSeed, state, issuedAttachRequestIds));
        issuedAttachRequestIds.push(...attachCommands(result.commands).map((command) => command.message.requestId));
        const sent = resizeGeometries(result.commands);
        if (result.state.layoutHeld) {
          heldSends += sent.length;
          const kind = result.state.resizeAuthority?.kind;
          heldWhileSendable += result.state.connectionState === "attached" && (kind === "yours" || kind === "unclaimed") ? 1 : 0;
          assert.deepEqual(sent, [], `a resize left while held after ${eventSeed.type}`);
        } else if (wasHeld) {
          assert.ok(sent.length <= 1, "the hold's end sent more than one resize");
          const carried = eventSeed.type === "layout-hold" ? { width: eventSeed.width, height: eventSeed.height } : undefined;
          for (const geometry of sent) {
            assert.deepEqual(geometry, carried, "the hold's end sent a fit other than the fresh one it carried");
          }
        }
        state = result.state;
      }
    }),
    { numRuns: 300 },
  );
  assert.equal(heldSends, 0);
  assert.ok(heldWhileSendable > 0, "no generated sequence held an attached pane that could be resized");
});

void test("property: an unchanged measured geometry emits no reattach command", () => {
  const geometryArbitrary = fc.record({
    width: fc.integer({ min: 1, max: 240 }),
    height: fc.integer({ min: 1, max: 120 }),
  });

  fc.assert(
    fc.property(geometryArbitrary, (measuredGeometry) => {
      const state = attachedPaneStateAtGeometry(measuredGeometry);
      const result = reducePaneMachine(state, {
        type: "browser-resized",
        geometry: { ...measuredGeometry },
      });

      assert.equal(result.state, state);
      assert.deepEqual(attachCommands(result.commands), []);
    }),
    { numRuns: 50 },
  );
});

void test("attach recovery permits exactly the configured retries between successful snapshots", () => {
  fc.assert(fc.property(
    fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
    fc.array(fc.constantFrom("connecting" as const, "reconnecting" as const, "authenticated" as const)),
    (configuredCap, socketStatuses) => {
      const cap = configuredCap ?? 5;
      let state = reducePaneMachine(createPaneMachineState({
        ...baseConfig,
        ...(configuredCap === undefined ? {} : { maxReconnectAttempts: configuredCap }),
      }), {
        type: "socket-authenticated",
      }).state;
      for (let attempt = 0; attempt <= cap; attempt += 1) {
        const failed = reducePaneMachine(state, {
          type: "socket-failure", failure: "server-error", code: "resync-required",
          ...(state.activeAttachRequestId === undefined ? {} : { requestId: state.activeAttachRequestId }),
        });
        assert.equal(failed.state.connectionState, attempt < cap ? "backing-off" : "detached");
        assert.equal(failed.commands.length, 0);
        state = reducePaneMachine(failed.state, { type: "attach-retry-ready" }).state;
        assert.equal(state.activeAttachRequestId !== undefined, attempt < cap);
      }
      assert.equal(state.note, "reconnect-exhausted");
      for (const status of socketStatuses) {
        const changed = reducePaneMachine(state, { type: "socket-status", status });
        assert.deepEqual(changed.commands, []);
        const retry = reducePaneMachine(changed.state, { type: "attach-retry-ready" });
        assert.deepEqual(retry.commands, []);
        assert.equal(retry.state.connectionState, "detached");
        assert.equal(retry.state.reason, "reconnect-exhausted");
        assert.equal(retry.state.attachFailureCount, cap + 1);
        state = retry.state;
      }
    },
  ));
});
