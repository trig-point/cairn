import { DisplayHold } from "../src/shared/fleet/displayHold.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { PERSON_CHECK_KEY_SAVED_SAVE_CANCELLED, PERSON_CHECK_REFUSED, PERSON_CHECK_UNCHANGED, SWITCH_CORPUS_APPROVAL } from "@cairn/contract";
import { emptyInboxText, waitingDocumentsText, waitingListing } from "../src/features/corpus/approval-texts.ts";
import { KeyboardStateStore } from "../src/features/keyboard/state.ts";

import { TRANSPORT_DROP_CAPABILITY } from "@cairn/contract/protocol";
import { createAgentSocketController } from "../src/features/transport/hooks/useAgentSocket.ts";
import { createFleetHealthReader } from "../src/features/transport/fleet-health.ts";
import { registerText } from "../src/features/tracked-work/railText.ts";
import { createTrackedWorkReader, trackedWorkAccess, type TrackedWorkReading } from "../src/features/transport/tracked-work.ts";
import type { TrackedWorkPage, TrackedWorkPageRequest } from "@cairn/contract/tracked-work-page";
import { trackedWorkSamplePage } from "@cairn/contract/tracked-work-page/testing";
import { COMPLETED_REVISION, summaryPage } from "./support/tracked-work-summary.mts";
import {
  createClientHelloExchange,
  createLiveFleetSocketBridge,
  createSidecarSocketProtocols,
  parseServerMessageFrame,
  redactTransportDiagnostic,
  resolveSidecarWebSocketUrl,
  transportStateForSocketStatus,
} from "../src/features/transport/index.ts";
import {
  createSignInExpiryGuard,
  type ClientHelloFailure,
  type ClientHelloFailureType,
  type SidecarReachability,
} from "../src/features/transport/hello.ts";
import {
  AGENT_REPORT_BROWSER_VERSION_MIN,
  parseClientMessage,
  LEASE_RENEW_CAPABILITY,
  MAX_TRACKED_WORK_REPLY_BYTES,
  MAX_USAGE_REPLY_BYTES,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  TRACKED_WORK_REQUEST_DEADLINE_MS,
  USAGE_REQUEST_DEADLINE_MS,
  type AgentSpawnedMessage,
  type FleetHealthSnapshotMessage,
  type ResetNewsStatus,
  type UsageSnapshot,
} from "@cairn/contract";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import { needsYouForDisplay } from "../src/shared/fleet/derive.ts";
import { FixtureFleetSource } from "../src/shared/fleet/fixtureSource.ts";
import { formatTransportNotice, type FleetTransport } from "../src/shared/fleet/transport.ts";
import { visibleTransportNotice } from "../src/shared/fleet/transport.ts";
import { LeaseStateStore } from "../src/features/lease/state.ts";
import { DirectoryListingStore } from "../src/features/spawn/directory.ts";

class FakeHelloTimer {
  private nextTimerId = 1;
  private readonly callbacks = new Map<number, () => void>();
  readonly delays: number[] = [];

  setTimeout(callback: () => void, delayMs: number): number {
    const timerId = this.nextTimerId;
    this.nextTimerId += 1;
    this.callbacks.set(timerId, callback);
    this.delays.push(delayMs);
    return timerId;
  }

  clearTimeout(timerId: number): void {
    if (typeof timerId === "number") {
      this.callbacks.delete(timerId);
    }
  }

  runNext(): void {
    const nextEntry = this.callbacks.entries().next();
    if (nextEntry.done) {
      throw new Error("No fake hello timer is pending");
    }
    const [timerId, callback] = nextEntry.value;
    this.callbacks.delete(timerId);
    callback();
  }

  runAll(): number {
    let callbackCount = 0;
    for (const [timerId, callback] of [...this.callbacks.entries()]) {
      if (!this.callbacks.delete(timerId)) {
        continue;
      }
      callbackCount += 1;
      callback();
    }
    return callbackCount;
  }

  get pendingCount(): number {
    return this.callbacks.size;
  }
}

void test("a failed directory send settles only the new request", () => {
  const source = new LiveFleetSource({ onProtocolError: () => undefined });
  const directoryStore = new DirectoryListingStore();
  directoryStore.begin("existing-directory", "node-b", "projects");
  const bridge = createLiveFleetSocketBridge(
    source,
    {
      sendRef: { current: (): boolean => false },
      closeForReconnectRef: { current: (): void => undefined },
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    directoryStore,
  );

  bridge.listDirectory("node-a", "projects");

  assert.deepEqual(directoryStore.get("node-a", "projects"), {
    kind: "unknown",
    message: "socket was not ready",
  });
  assert.equal(directoryStore.get("node-b", "projects")?.kind, "pending");
});

interface HelloHarness {
  readonly exchange: ReturnType<typeof createClientHelloExchange>;
  readonly failures: ClientHelloFailure[];
  readonly sentPayloads: string[];
  readonly timer: FakeHelloTimer;
  readonly closeCount: () => number;
}

function createHelloHarness(options: {
  send?: (payload: string) => boolean;
  onAuthenticated?: (
    send: (payload: string) => boolean,
    acknowledgement: { readonly nodeId?: string | undefined },
  ) => boolean;
} = {}): HelloHarness {
  const sentPayloads: string[] = [];
  const failures: ClientHelloFailure[] = [];
  const timer = new FakeHelloTimer();
  let closeCallCount = 0;
  const exchange = createClientHelloExchange({
    send: options.send ?? ((payload: string): boolean => {
      sentPayloads.push(payload);
      return true;
    }),
    markAuthenticated: () => true,
    onAuthenticated: options.onAuthenticated ?? (() => true),
    closeForReconnect: () => {
      closeCallCount += 1;
    },
    onFailure: (failure) => failures.push(failure),
    setTimeout: (callback, delayMs) => timer.setTimeout(callback, delayMs),
    clearTimeout: (timerId) => {
      if (typeof timerId === "number") {
        timer.clearTimeout(timerId);
      }
    },
  });
  return {
    exchange,
    failures,
    sentPayloads,
    timer,
    closeCount: () => closeCallCount,
  };
}

function acknowledgementFor(
  harness: HelloHarness,
  overrides: {
    requestId?: string;
    protocolVersion?: number;
    protocolVersions?: { min: number; max: number };
    nodeId?: string;
  } = {},
): ReturnType<typeof parseServerMessageFrame> {
  const helloPayload = JSON.parse(harness.sentPayloads[0] ?? "null") as {
    requestId: string;
  };
  return parseServerMessageFrame(JSON.stringify({
    type: "hello.ack",
    requestId: overrides.requestId ?? helloPayload.requestId,
    protocolVersion: overrides.protocolVersion ?? PROTOCOL_VERSION_MAX,
    protocolVersions: overrides.protocolVersions
      ?? { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    ownerId: "owner-hello",
    ...(overrides.nodeId === undefined ? {} : { nodeId: overrides.nodeId }),
  }));
}

interface FleetHelloHarness {
  readonly source: LiveFleetSource;
  readonly bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  readonly sentPayloads: string[];
  readonly protocolErrors: Error[];
  readonly hostNodeId: () => string | undefined;
  readonly closeState: {
    intentionallyClosed: boolean;
    intentionalCloseCount: number;
    reconnectCloseCount: number;
  };
  readonly closeForReconnect: () => void;
}

function createFleetHelloHarness(usageNow?: () => number, accessRefs: Pick<Parameters<typeof createLiveFleetSocketBridge>[1], "probeReachabilityRef" | "signInExpiry"> = {}, keyboardStore?: KeyboardStateStore): FleetHelloHarness {
  const sentPayloads: string[] = [];
  const protocolErrors: Error[] = [];
  let hostNodeId: string | undefined;
  const closeState = {
    intentionallyClosed: false,
    intentionalCloseCount: 0,
    reconnectCloseCount: 0,
  };
  const source = new LiveFleetSource({
    now: () => "2026-09-10T12:00:00.000Z",
    onProtocolError: (error) => protocolErrors.push(error),
  });
  const closeForReconnect = (): void => {
    if (!closeState.intentionallyClosed) {
      closeState.reconnectCloseCount += 1;
    }
  };
  const refs = {
    ...accessRefs,
    ...(usageNow === undefined ? {} : { usageNow }),
    sendRef: {
      current: (payload: string): boolean => {
        sentPayloads.push(payload);
        return true;
      },
    },
    closeForReconnectRef: { current: closeForReconnect },
    closeRef: {
      current: (): void => {
        closeState.intentionallyClosed = true;
        closeState.intentionalCloseCount += 1;
      },
    },
  };
  const bridge = createLiveFleetSocketBridge(
    source,
    refs,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    keyboardStore,
    undefined,
    (nextNodeId) => {
      hostNodeId = nextNodeId;
    },
  );
  return {
    source,
    bridge,
    sentPayloads,
    protocolErrors,
    hostNodeId: () => hostNodeId,
    closeState,
    closeForReconnect,
  };
}

function openFleetHello(harness: FleetHelloHarness): void {
  harness.bridge.callbacks.onOpen(
    {} as Event,
    () => true,
    harness.closeForReconnect,
  );
}

function acknowledgeFleetHello(harness: FleetHelloHarness, nodeId = "node-a", version = PROTOCOL_VERSION_MAX, capabilities: string[] = []): void {
  const helloPayload = JSON.parse(harness.sentPayloads.at(-1) ?? "null") as {
    requestId: string;
  };
  harness.bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "hello.ack",
      requestId: helloPayload.requestId,
      protocolVersion: version,
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: version },
      capabilities,
      ownerId: "owner-hello",
      nodeId,
    }),
  } as MessageEvent);
}

void test("guarded Stop takes control in the same session keys frame", () => {
  const keyboardStore = new KeyboardStateStore();
  const harness = createFleetHelloHarness(undefined, {}, keyboardStore);
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  harness.bridge.callbacks.onMessage(new MessageEvent("message", { data: JSON.stringify({
    type: "agent.feed.status", nodeId: "node-a", status: "feed-available", guardedStop: true,
  }) }));
  const target = { nodeId: "node-a", sessionId: "session-a", targetOccurrenceId: "occurrence-a" };
  assert.equal(harness.bridge.sendKeys(target, 1, "\x1b", undefined, "stop"), true);
  const frame = parseClientMessage(JSON.parse(harness.sentPayloads.at(-1) ?? "null"));
  assert.equal(frame.type, "session.keys");
  assert.deepEqual([frame.takeover, frame.guardedStop, frame.occurrenceId, frame.data], [true, true, "occurrence-a", "\x1b"]);
  harness.bridge.callbacks.onMessage(new MessageEvent("message", { data: JSON.stringify({
    type: "error", requestId: frame.requestId, code: "validation-failed", message: "A question is open",
  }) }));
  assert.equal(keyboardStore.get(target), "validation-failed: A question is open");
});

void test("a Ctrl+C Stop to a departed launch reports nothing on a late error or a closed connection", () => {
  const keyboardStore = new KeyboardStateStore();
  const harness = createFleetHelloHarness(undefined, {}, keyboardStore);
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const receive = (message: object) => harness.bridge.callbacks.onMessage(new MessageEvent("message", { data: JSON.stringify(message) }));
  receive({ type: "agent.feed.status", nodeId: "node-a", status: "feed-available" });
  const target = { nodeId: "node-a", sessionId: "session-a", targetOccurrenceId: "occurrence-a" };
  assert.equal(harness.bridge.sendKeys(target, 1, "\x03"), true);
  const frame = parseClientMessage(JSON.parse(harness.sentPayloads.at(-1) ?? "null"));
  assert.equal(frame.type, "session.keys");
  assert.equal(keyboardStore.pendingCount(target), 1);

  receive({ type: "agent.feed.status", nodeId: "node-a", status: "feed-available", rosterComplete: true });
  assert.equal(keyboardStore.pendingCount(target), 0);
  receive({ type: "error", requestId: frame.requestId, code: "internal", message: "late" });
  harness.bridge.callbacks.onClose?.({} as CloseEvent);
  assert.equal(keyboardStore.get(target), null);
});

for (const failure of ["close", "deadline"]) {
  void test(`guarded Stop reports ${failure} as unconfirmed`, () => {
    let expire: (() => void) | undefined;
    const keyboardStore = new KeyboardStateStore({ scheduleDeadline: (_delay, callback) => {
      expire = callback;
      return () => undefined;
    } });
    const harness = createFleetHelloHarness(undefined, {}, keyboardStore);
    openFleetHello(harness);
    acknowledgeFleetHello(harness);
    harness.bridge.callbacks.onMessage(new MessageEvent("message", { data: JSON.stringify({
      type: "agent.feed.status", nodeId: "node-a", status: "feed-available", guardedStop: true,
    }) }));
    const target = { nodeId: "node-a", sessionId: "session-a" };
    assert.equal(harness.bridge.sendKeys(target, 1, "\x1b", undefined, "stop"), true);
    if (failure === "close") harness.bridge.callbacks.onClose?.({} as CloseEvent);
    else expire?.();
    assert.equal(keyboardStore.get(target), "Stop unconfirmed", failure);
    assert.equal(keyboardStore.pendingCount(target), 0);
  });
}

void test("fleet offers connection reporting and hands off delivery after subscription", () => {
  const harness = createFleetHelloHarness();
  const subscriptions: Array<[boolean, string | undefined]> = [];
  harness.bridge.callbacks.onOpen(new Event("open"), () => true, harness.closeForReconnect, (capable) => {
    subscriptions.push([capable, parseClientMessage(JSON.parse(harness.sentPayloads.at(-1) ?? "null")).type]);
  });
  const hello = parseClientMessage(JSON.parse(harness.sentPayloads[0] ?? "null"));
  assert.equal(hello.type, "hello");
  assert.ok(hello.capabilities.includes(TRANSPORT_DROP_CAPABILITY));
  acknowledgeFleetHello(harness, "node-a", PROTOCOL_VERSION_MAX, [TRANSPORT_DROP_CAPABILITY]);
  assert.deepEqual(subscriptions, [[true, "agent.feed.subscribe"]]);
});

void test("the fleet consumes a late connection report refusal before publishing to the board", () => {
  const harness = createFleetHelloHarness();
  openFleetHello(harness);
  const lateRefusal = new MessageEvent("message", { data: JSON.stringify({
    type: "error", requestId: "transport-drop-released", code: "unauthorized", message: "late refusal",
  }) });
  harness.bridge.callbacks.onMessage(lateRefusal);
  acknowledgeFleetHello(harness);
  assert.equal(harness.source.snapshot().transport.state, "live");
  harness.bridge.callbacks.onMessage(lateRefusal);
  assert.equal(harness.source.snapshot().transport.state, "live");
});

void test("the fleet handshake rearms the wake probe and resubscribes after a dead socket", (context) => {
  const harness = createFleetHelloHarness();
  context.after(() => harness.bridge.callbacks.onDispose());
  harness.bridge.checkOnWake();
  assert.deepEqual(harness.sentPayloads, []);
  const lastMessage = () => JSON.parse(harness.sentPayloads.at(-1)!) as { type: string; nodeId?: string; requestId: string };
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  assert.equal(lastMessage().type, "agent.feed.subscribe");

  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  harness.bridge.checkOnWake();
  const request = lastMessage();
  assert.equal(request.type, "usage.get");
  harness.bridge.callbacks.onMessage({
    data: JSON.stringify({ type: "error", requestId: request.requestId, code: "not-implemented", message: "Unavailable" }),
  } as MessageEvent);
  context.mock.timers.tick(6_000);
  assert.equal(harness.closeState.reconnectCloseCount, 0);

  harness.bridge.checkOnWake();
  context.mock.timers.tick(6_000);
  assert.equal(harness.closeState.reconnectCloseCount, 1);
  harness.bridge.callbacks.onClose({} as CloseEvent);
  openFleetHello(harness);
  acknowledgeFleetHello(harness, "node-b");
  assert.equal(lastMessage().type, "agent.feed.subscribe");
  harness.bridge.checkOnWake();
  assert.equal(lastMessage().type, "usage.get");
  assert.notEqual(lastMessage().requestId, request.requestId);
});

class ClosingFleetSocket {
  readyState = 0;
  onopen?: (event: Event) => void;
  onclose?: (event: CloseEvent) => void;
  onmessage?: (event: MessageEvent) => void;
  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  close(): void { this.readyState = 2; }
  finishClose(): void {
    this.readyState = 3;
    this.onclose?.(new Event("close") as CloseEvent);
  }
}

function setupClosingFleet() {
  const harness = createFleetHelloHarness();
  const sockets: ClosingFleetSocket[] = [];
  const socketChanges: Array<WebSocket | null> = [];
  const timer = new FakeHelloTimer();
  const controller = createAgentSocketController({
    url: "ws://127.0.0.1:1/ws",
    token: "test-token",
    callbacks: harness.bridge.callbacks,
    onSocketChange: (socket) => socketChanges.push(socket),
    environment: {
      createSocket: () => {
        const socket = new ClosingFleetSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
      setTimeout: (callback, delay) => timer.setTimeout(callback, delay),
      clearTimeout: (id) => timer.clearTimeout(id),
    },
  });
  controller.start();
  sockets[0]!.open();
  acknowledgeFleetHello(harness);
  return { harness, controller, sockets, socketChanges };
}

function deliverWakeFeed(harness: FleetHelloHarness): void {
  harness.bridge.callbacks.onMessage(new MessageEvent("message", {
    data: JSON.stringify({ type: "agent.feed.status", nodeId: "node-a", status: "feed-available" }),
  }));
}

function lastWakeRequest(harness: FleetHelloHarness): string {
  const request = JSON.parse(harness.sentPayloads.at(-1)!) as { requestId: string; type: string };
  assert.equal(request.type, "usage.get");
  return request.requestId;
}

void test("a buffered feed frame after wake cannot prevent replacement at the deadline", (context) => {
  const fleet = setupClosingFleet();
  context.after(fleet.controller.dispose);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  fleet.controller.recoverOnWake(fleet.harness.bridge.checkOnWake);
  lastWakeRequest(fleet.harness);
  deliverWakeFeed(fleet.harness);
  context.mock.timers.tick(5_999);
  assert.equal(fleet.sockets.length, 1);
  context.mock.timers.tick(1);
  assert.equal(fleet.sockets.length, 2);
});

void test("a buffered feed frame before wake does not skip the probe", (context) => {
  const fleet = setupClosingFleet();
  context.after(fleet.controller.dispose);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  deliverWakeFeed(fleet.harness);
  fleet.controller.recoverOnWake(fleet.harness.bridge.checkOnWake);
  lastWakeRequest(fleet.harness);
});

void test("the retry reply keeps the socket open when the first reply was dropped", (context) => {
  const fleet = setupClosingFleet();
  context.after(fleet.controller.dispose);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  fleet.controller.recoverOnWake(fleet.harness.bridge.checkOnWake);
  const first = lastWakeRequest(fleet.harness);
  context.mock.timers.tick(3_000);
  const retry = lastWakeRequest(fleet.harness);
  assert.notEqual(retry, first);
  fleet.harness.bridge.callbacks.onMessage(new MessageEvent("message", {
    data: JSON.stringify({ type: "usage.snapshot", requestId: retry, snapshot: "{}" }),
  }));
  context.mock.timers.tick(6_000);
  assert.equal(fleet.sockets.length, 1);
  assert.equal(fleet.sockets[0]!.readyState, 1);
});

void test("a correlated wake error after a feed frame is consumed and keeps the socket open", (context) => {
  const fleet = setupClosingFleet();
  context.after(fleet.controller.dispose);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  fleet.controller.recoverOnWake(fleet.harness.bridge.checkOnWake);
  const requestId = lastWakeRequest(fleet.harness);
  deliverWakeFeed(fleet.harness);
  const receive = context.mock.method(fleet.harness.source, "receive");
  fleet.harness.bridge.callbacks.onMessage(new MessageEvent("message", {
    data: JSON.stringify({ type: "error", requestId, code: "not-implemented", message: "Unavailable" }),
  }));
  assert.equal(receive.mock.callCount(), 0);
  context.mock.timers.tick(6_000);
  assert.equal(fleet.sockets.length, 1);
  assert.equal(fleet.sockets[0]!.readyState, 1);
});

void test("a silent wake probe replaces a socket whose close handshake stalls", (context) => {
  const fleet = setupClosingFleet();
  context.after(fleet.controller.dispose);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  fleet.controller.recoverOnWake(fleet.harness.bridge.checkOnWake);
  context.mock.timers.tick(10_000);
  assert.equal(fleet.sockets[0]!.readyState, 2);
  assert.equal(fleet.sockets.length, 2);
});

void test("waking a closing socket settles fleet cleanup once before its replacement", (context) => {
  const fleet = setupClosingFleet();
  context.after(fleet.controller.dispose);
  const settled: boolean[] = [];
  fleet.harness.bridge.saveMachineName("node-a", "Renamed", (saved) => settled.push(saved));
  const stale = fleet.sockets[0]!;
  stale.close();
  fleet.controller.recoverOnWake(fleet.harness.bridge.checkOnWake);
  assert.deepEqual(settled, [false]);
  assert.equal(fleet.harness.hostNodeId(), undefined);
  assert.equal(fleet.sockets.length, 2);
  assert.equal(fleet.socketChanges[1], null);
  fleet.sockets[1]!.open();
  acknowledgeFleetHello(fleet.harness, "node-b");
  const receive = context.mock.method(fleet.harness.source, "receive");
  stale.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify({ type: "agent.feed.status", nodeId: "stale", status: "feed-available" }),
  }));
  assert.equal(receive.mock.callCount(), 0);
  stale.finishClose();
  assert.deepEqual(settled, [false]);
  assert.equal(fleet.harness.hostNodeId(), "node-b");
  assert.equal(fleet.socketChanges.filter(socket => socket === null).length, 1);
});

void test("disposing the fleet bridge cancels a pending wake probe", (context) => {
  const fleet = setupClosingFleet();
  context.mock.timers.enable({ apis: ["setTimeout"] });
  fleet.controller.recoverOnWake(fleet.harness.bridge.checkOnWake);
  assert.match(fleet.harness.sentPayloads.at(-1)!, /"usage.get"/u);
  fleet.controller.dispose();
  context.mock.timers.tick(6_000);
  assert.equal(fleet.sockets.length, 1);
  assert.equal(fleet.sockets[0]!.readyState, 2);
});

void test("a pending wake probe cannot close a replacement socket", (context) => {
  const fleet = setupClosingFleet();
  context.after(fleet.controller.dispose);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  fleet.controller.recoverOnWake(fleet.harness.bridge.checkOnWake);
  assert.match(fleet.harness.sentPayloads.at(-1)!, /"usage.get"/u);
  assert.equal(fleet.controller.reconnectNow(), true);
  context.mock.timers.tick(6_000);
  assert.equal(fleet.sockets.length, 2);
  assert.equal(fleet.sockets[1]!.readyState, 0);
  fleet.sockets[1]!.open();
  acknowledgeFleetHello(fleet.harness, "node-b");
  assert.equal(fleet.harness.hostNodeId(), "node-b");
});

void test("a hello without a node id still arms the fleet wake probe", (context) => {
  const harness = createFleetHelloHarness();
  context.after(() => harness.bridge.callbacks.onDispose());
  openFleetHello(harness);
  harness.bridge.checkOnWake();
  assert.equal(harness.sentPayloads.length, 1);
  harness.bridge.callbacks.onMessage(new MessageEvent("message", {
    data: JSON.stringify({
      type: "hello.ack",
      requestId: (JSON.parse(harness.sentPayloads[0]!) as { requestId: string }).requestId,
      protocolVersion: PROTOCOL_VERSION_MIN,
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MIN },
      capabilities: [],
      ownerId: "owner-hello",
    }),
  }));
  assert.equal(harness.source.snapshot().transport.state, "live");
  harness.bridge.checkOnWake();
  lastWakeRequest(harness);
});

const usageObservedAt = "2026-11-22T12:00:00.000Z";
const noSources: UsageSnapshot["providers"] = {
  claude: { status: "unconfigured" }, codex: { status: "unconfigured" },
};

function usageReply(harness: FleetHelloHarness, nextFreshnessInMs: number | null, resetNews?: ResetNewsStatus): string {
  const request = JSON.parse(harness.sentPayloads.at(-1)!) as { type: string; requestId: string; version: number };
  assert.deepEqual(request, { type: "usage.get", requestId: request.requestId, version: 2, resetNews: true, museResetNews: true });
  assert.match(request.requestId, /^web-usage-/u);
  const snapshot: UsageSnapshot = {
    version: 2, evaluatedAt: usageObservedAt, nextFreshnessInMs,
    ...(resetNews === undefined ? {} : { resetNews }),
    providers: nextFreshnessInMs === null ? noSources : {
      claude: { status: "fresh", observedAt: usageObservedAt, accounts: [{
        provider: "claude", displayLabel: "Work", observedAt: usageObservedAt, accountState: "active",
        fiveHour: { status: "available", percentUsed: 42, measuredAt: usageObservedAt, resetAt: null, stale: false },
        weekly: { status: "unavailable" },
      }] },
      codex: noSources.codex,
    },
  };
  return JSON.stringify({ type: "usage.snapshot", requestId: request.requestId, snapshot: JSON.stringify(snapshot) });
}

void test("a Usage page reply leaves the wake probe pending for its own snapshot", (context) => {
  const fleet = setupClosingFleet();
  context.after(fleet.controller.dispose);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { usage } = fleet.harness.bridge;
  context.after(usage.activate());
  const pageReply = usageReply(fleet.harness, null);
  fleet.controller.recoverOnWake(fleet.harness.bridge.checkOnWake);
  const requestId = lastWakeRequest(fleet.harness);
  fleet.sockets[0]!.onmessage?.(new MessageEvent("message", { data: pageReply }));
  assert.deepEqual(usage.read(), { kind: "ready", providers: noSources });
  context.mock.timers.tick(3_000);
  assert.notEqual(lastWakeRequest(fleet.harness), requestId, "the probe retries while awaiting its own reply");
  const snapshot = { version: 2, evaluatedAt: usageObservedAt, nextFreshnessInMs: null, providers: noSources };
  fleet.sockets[0]!.onmessage?.(new MessageEvent("message", {
    data: JSON.stringify({ type: "usage.snapshot", requestId, snapshot: JSON.stringify(snapshot) }),
  }));
  assert.deepEqual(usage.read(), { kind: "ready", providers: noSources });
  context.mock.timers.tick(6_000);
  assert.equal(fleet.sockets.length, 1);
});

void test("snapshot and error replies from an earlier wake probe cannot settle the current probe", (context) => {
  const fleet = setupClosingFleet();
  context.after(fleet.controller.dispose);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const socket = fleet.sockets[0]!;
  const { usage } = fleet.harness.bridge;
  const snapshot = { version: 2, evaluatedAt: usageObservedAt, nextFreshnessInMs: null, providers: noSources };
  const deliver = (frame: object) => socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));

  fleet.controller.recoverOnWake(fleet.harness.bridge.checkOnWake);
  const requestId = lastWakeRequest(fleet.harness);
  const oldSnapshot = { type: "usage.snapshot", requestId, snapshot: JSON.stringify(snapshot) };
  deliver(oldSnapshot);

  context.after(usage.activate());
  const pendingUsage = usage.read();
  const receive = context.mock.method(fleet.harness.source, "receive");
  fleet.controller.recoverOnWake(fleet.harness.bridge.checkOnWake);
  const currentRequestId = lastWakeRequest(fleet.harness);
  assert.notEqual(currentRequestId, requestId);

  deliver(oldSnapshot);
  assert.equal(usage.read(), pendingUsage);
  deliver({ type: "error", requestId, code: "not-implemented", message: "Unavailable" });
  assert.equal(usage.read(), pendingUsage);
  assert.equal(receive.mock.callCount(), 0);
  context.mock.timers.tick(5_999);
  assert.equal(fleet.sockets.length, 1);
  context.mock.timers.tick(1);
  assert.equal(fleet.sockets.length, 2);
});

void test("the balancers' machines reach the page with the snapshot, and a reply without them says nothing of them", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = createFleetHelloHarness();
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const { usage, callbacks } = harness.bridge;
  context.after(usage.activate());
  const balancers = { codex: { machine: "gateway-box" } };
  const reply = JSON.parse(usageReply(harness, null)) as object;
  callbacks.onMessage({ data: JSON.stringify({ ...reply, balancers }) } as MessageEvent);
  assert.deepEqual(usage.read(), { kind: "ready", providers: noSources, balancers });
  usage.refresh();
  callbacks.onMessage({ data: usageReply(harness, null) } as MessageEvent);
  assert.deepEqual(usage.read(), { kind: "ready", providers: noSources });
});

void test("reset news reaches the reading, and a reply without it leaves no key", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = createFleetHelloHarness();
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const { usage, callbacks } = harness.bridge;
  context.after(usage.activate());
  const resetNews: ResetNewsStatus = { si: "read", when: "read", announced: ["codex"] };
  callbacks.onMessage({ data: usageReply(harness, null, resetNews) } as MessageEvent);
  assert.deepEqual(usage.read(), { kind: "ready", providers: noSources, resetNews });
  usage.refresh();
  callbacks.onMessage({ data: usageReply(harness, null) } as MessageEvent);
  const reading = usage.read();
  assert.deepEqual(reading, { kind: "ready", providers: noSources });
  assert.equal("resetNews" in reading, false);
});

void test("reset news stays on the reading after the freshness cutoff", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const harness = createFleetHelloHarness();
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const { usage, callbacks } = harness.bridge;
  context.after(usage.activate());
  const balancers = { claude: {} };
  const resetNews: ResetNewsStatus = { si: "read", when: "read", announced: ["codex"] };
  const reply = { ...JSON.parse(usageReply(harness, 60_000, resetNews)) as object, balancers };
  callbacks.onMessage({ data: JSON.stringify(reply) } as MessageEvent);
  context.mock.timers.setTime(15 * 60_000);
  usage.refresh();
  const current = usage.read();
  assert.ok(current.kind === "ready");
  assert.equal(current.providers.claude.status, "unavailable");
  assert.deepEqual(current.balancers, balancers);
  assert.deepEqual(current.resetNews, resetNews);
});

void test("an already-expired snapshot still carries its reset news", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const harness = createFleetHelloHarness(() => now);
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const { usage, callbacks } = harness.bridge;
  const release = usage.activate();
  const resetNews: ResetNewsStatus = { si: "unread", when: "read", announced: ["gemini"] };
  const reply = usageReply(harness, 100, resetNews);
  now = 500;
  callbacks.onMessage({ data: reply } as MessageEvent);
  assert.deepEqual(usage.read(), { kind: "ready", providers: {
    claude: { status: "unavailable", reason: "stale", lastObservedAt: usageObservedAt }, codex: noSources.codex,
  }, resetNews });
  release();
});

void test("an already-expired refresh applies the new reset news to a ready reading", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const harness = createFleetHelloHarness(() => now);
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const { usage, callbacks } = harness.bridge;
  const release = usage.activate();
  const announced: ResetNewsStatus = { si: "read", when: "read", announced: ["codex"] };
  const updated: ResetNewsStatus = { si: "unread", when: "read", announced: ["gemini"] };
  callbacks.onMessage({ data: usageReply(harness, 60_000, announced) } as MessageEvent);
  const first = usage.read();
  assert.ok(first.kind === "ready");
  assert.deepEqual(first.resetNews, announced);

  now = 1_000;
  usage.refresh();
  const updatedReply = usageReply(harness, 20, updated);
  now = 2_000;
  callbacks.onMessage({ data: updatedReply } as MessageEvent);
  const afterUpdate = usage.read();
  assert.ok(afterUpdate.kind === "ready");
  assert.deepEqual(afterUpdate.resetNews, updated);
  assert.equal(afterUpdate.providers.claude.status, "fresh");

  usage.refresh();
  const sameReply = usageReply(harness, 20, updated);
  now = 3_000;
  callbacks.onMessage({ data: sameReply } as MessageEvent);
  assert.equal(usage.read(), afterUpdate);

  usage.refresh();
  const posts: ResetNewsStatus = { ...updated, posts: "unpaid" };
  const postsReply = usageReply(harness, 20, posts);
  now += 20;
  callbacks.onMessage({ data: postsReply } as MessageEvent);
  assert.deepEqual(usage.read(), { ...afterUpdate, resetNews: posts });

  usage.refresh();
  const clearedReply = usageReply(harness, 20);
  now = 4_000;
  callbacks.onMessage({ data: clearedReply } as MessageEvent);
  const cleared = usage.read();
  assert.ok(cleared.kind === "ready");
  assert.equal("resetNews" in cleared, false);
  assert.equal(cleared.providers.claude.status, "fresh");
  release();
});

void test("readings read as old after the computer slept, and what is installed stays", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const harness = createFleetHelloHarness();
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const { usage, callbacks } = harness.bridge;
  context.after(usage.activate());
  const balancers = { claude: {} };
  callbacks.onMessage({ data: JSON.stringify({ ...JSON.parse(usageReply(harness, 60_000)) as object, balancers }) } as MessageEvent);
  // Sleep moves the wall clock and fires no timer.
  context.mock.timers.setTime(15 * 60_000);
  usage.refresh();
  const current = usage.read();
  assert.ok(current.kind === "ready");
  assert.equal(current.providers.claude.status, "unavailable");
  assert.deepEqual(current.balancers, balancers);
});

void test("usage refresh shares the authenticated socket and clears on close", () => {
  const harness = createFleetHelloHarness();
  const { usage, callbacks } = harness.bridge;
  const release = usage.activate();
  assert.equal(harness.sentPayloads.length, 0);
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const firstReply = usageReply(harness, null);
  usage.refresh();
  assert.equal(harness.sentPayloads.length, 3);
  callbacks.onMessage({ data: firstReply } as MessageEvent);
  assert.deepEqual(usage.read(), { kind: "ready", providers: noSources });

  usage.refresh();
  const lateReply = usageReply(harness, 1_000);
  callbacks.onClose({} as CloseEvent);
  assert.deepEqual(usage.read(), { kind: "disconnected" });
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const replacement = usageReply(harness, null);
  callbacks.onMessage({ data: lateReply } as MessageEvent);
  assert.deepEqual(usage.read(), { kind: "loading" });
  callbacks.onMessage({ data: replacement } as MessageEvent);
  assert.deepEqual(usage.read(), { kind: "ready", providers: noSources });
  release();
});

void test("usage withdraws fresh provider rows at the snapshot cutoff on an open socket", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 100;
  const harness = createFleetHelloHarness(() => now);
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const { usage, callbacks } = harness.bridge;
  const release = usage.activate();
  const atCutoff = usageReply(harness, 100);
  const expired = { kind: "ready", providers: {
    claude: { status: "unavailable", reason: "stale", lastObservedAt: usageObservedAt }, codex: noSources.codex,
  } };
  now = 200;
  callbacks.onMessage({ data: atCutoff } as MessageEvent);
  assert.deepEqual(usage.read(), expired);

  usage.refresh();
  const beforeCutoff = usageReply(harness, 100);
  now = 250;
  callbacks.onMessage({ data: beforeCutoff } as MessageEvent);
  const current = usage.read();
  assert.equal(current.kind === "ready" && current.providers.claude.status, "fresh");
  usage.refresh();
  const expiredRefresh = usageReply(harness, 20);
  now = 270;
  callbacks.onMessage({ data: expiredRefresh } as MessageEvent);
  assert.equal(usage.read(), current);
  now = 300;
  context.mock.timers.tick(50);
  assert.deepEqual(usage.read(), expired);
  assert.equal(harness.source.snapshot().transport.state, "live");
  release();
});

void test("usage rejects replies at the request deadline before the timeout callback", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const harness = createFleetHelloHarness(() => now);
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const { usage, callbacks } = harness.bridge;
  const release = usage.activate();
  const lateReply = usageReply(harness, null);
  now = USAGE_REQUEST_DEADLINE_MS;
  callbacks.onMessage({ data: lateReply } as MessageEvent);
  assert.deepEqual(usage.read(), { kind: "unavailable" });
  usage.refresh();
  callbacks.onMessage({ data: usageReply(harness, null) } as MessageEvent);
  assert.deepEqual(usage.read(), { kind: "ready", providers: noSources });
  release();
});

void test("usage bounds the original reply in UTF-8 before accepting its snapshot", () => {
  const harness = createFleetHelloHarness();
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const { usage, callbacks } = harness.bridge;
  const release = usage.activate();
  const reply = usageReply(harness, null);
  const oversized = reply.slice(0, -1) + ',"padding":"' + "界".repeat(Math.ceil(MAX_USAGE_REPLY_BYTES / 3)) + '"}';
  assert.ok(oversized.length < MAX_USAGE_REPLY_BYTES);
  callbacks.onMessage({ data: oversized } as MessageEvent);
  assert.deepEqual(usage.read(), { kind: "unavailable" });
  assert.deepEqual(harness.protocolErrors, []);
  release();
});

void test("usage retains valid readings on refresh failure and clears them on access denial", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const harness = createFleetHelloHarness(() => now);
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const { usage, callbacks } = harness.bridge;
  const release = usage.activate();
  callbacks.onMessage({ data: usageReply(harness, 60_000) } as MessageEvent);
  const current = usage.read();
  assert.equal(current.kind === "ready" && current.providers.claude.status, "fresh");

  usage.refresh();
  const malformed = JSON.parse(usageReply(harness, null)) as { requestId: string; snapshot: string };
  callbacks.onMessage({ data: JSON.stringify({ ...malformed, snapshot: "invalid" }) } as MessageEvent);
  assert.equal(usage.read(), current);

  usage.refresh();
  const request = JSON.parse(usageReply(harness, null)) as { requestId: string };
  now = USAGE_REQUEST_DEADLINE_MS;
  callbacks.onMessage({ data: JSON.stringify({
    type: "error", requestId: request.requestId, code: "unauthorized", message: "Usage access denied",
  }) } as MessageEvent);
  assert.deepEqual(usage.read(), { kind: "denied" });
  assert.deepEqual(harness.protocolErrors, []);
  release();
});

function fleetHealthSnapshot(requestId: string): FleetHealthSnapshotMessage {
  return {
    type: "fleet.health.snapshot", version: "1", requestId,
    readings: [{ kind: "host", nodeId: "node-a", source: "host-reply", state: "live", ageMs: 0, expiresInMs: 15_000 }],
  };
}

const legacyAgentState = { type: "agent.state", agentId: "agent-1", name: "lane-1", sessionId: "session-1",
  paneId: "pane-1", parentAgentId: null, questionId: null, occurrenceId: "occurrence-1",
  state: "unknown", unknownReason: "not-observed" };

void test("v47 browser ingress rejects malformed legacy fields", () => {
  const parse = (message: unknown) => parseServerMessageFrame(JSON.stringify(message), 47);
  assert.throws(() => parse({ ...fleetHealthSnapshot("read-1"), readings: [], agentReportDiagnostics: {} }),
    { name: "ZodError", message: /"readings"/ });
  assert.throws(() => parse({ ...legacyAgentState, paneId: false, modelObservation: { value: "model" } }),
    { name: "ZodError", message: /"paneId"/ });
});

for (const [version, label] of [[PROTOCOL_VERSION_MAX, "negotiated"], [AGENT_REPORT_BROWSER_VERSION_MIN, "staged"],
  [undefined, "missing"], [AGENT_REPORT_BROWSER_VERSION_MIN + 0.5, "invalid"]] as const) {
  const expectsReports = label === "staged";
  for (const [shape, diagnostics] of [["valid", []], ["malformed", {}]] as const) {
    void test(`browser snapshot parser handles ${shape} diagnostics at ${label}`, () => {
      const legacy = fleetHealthSnapshot("read-1");
      const staged = { ...legacy, agentReportDiagnostics: diagnostics };
      const parse = () => parseServerMessageFrame(JSON.stringify(staged), version);
      if (expectsReports && shape === "malformed") assert.throws(parse, { name: "ZodError" });
      else assert.deepEqual(parse(), expectsReports ? staged : legacy);
    });
    void test(`Fleet Health reader handles ${shape} diagnostics at ${label}`, context => {
      let requestId = "";
      const health = createFleetHealthReader(payload => {
        requestId = (JSON.parse(payload) as { requestId: string }).requestId;
        return true;
      }, () => 0);
      health.connect("node-a");
      context.after(health.reader.activate());
      const legacy = fleetHealthSnapshot(requestId);
      const frame = JSON.parse(JSON.stringify({ ...legacy, agentReportDiagnostics: diagnostics })) as unknown;
      assert.equal(health.receive(frame, version), true);
      const reading = health.reader.read();
      if (expectsReports && shape === "malformed") assert.deepEqual(reading, { kind: "unavailable" });
      else assert.deepEqual(reading.kind === "ready" && reading.value, expectsReports ? frame : legacy);
    });
  }

  void test(`browser agent.state handles observations at ${label}`, () => {
    const staged = { ...legacyAgentState, unknownReason: "record-gap", modelObservation: { value: "model", source: "live" },
      effortObservation: { value: "high", source: "at-start" } };
    // The observations are published to every version; only the record reason still waits for one.
    assert.deepEqual(parseServerMessageFrame(JSON.stringify(staged), version),
      expectsReports ? staged : { ...staged, unknownReason: "not-observed" });
    assert.throws(() => parseServerMessageFrame(JSON.stringify({ ...staged, modelObservation: { value: "model" } }), version), { name: "ZodError" });
    assert.throws(() => parseServerMessageFrame(JSON.stringify({ ...staged, unknownReason: "record-other" }), version), { name: "ZodError" });
  });
}

void test("Fleet Health correlates replies across authenticated reconnects", context => {
  let now = 0;
  const harness = createFleetHelloHarness(() => now);
  const { fleetHealth, callbacks } = harness.bridge;
  context.after(fleetHealth.activate());
  const request = () => JSON.parse(harness.sentPayloads.at(-1) ?? "null") as { type: string; requestId: string };
  const receive = (message: object) => callbacks.onMessage({ data: JSON.stringify(message) } as MessageEvent);
  const snapshot = fleetHealthSnapshot;

  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  assert.equal(request().type, "fleet.health.get");
  const count = harness.sentPayloads.length;
  fleetHealth.refresh();
  assert.equal(harness.sentPayloads.length, count);
  const wrongHost = snapshot(request().requestId);
  receive({ ...wrongHost, readings: [{ ...wrongHost.readings[0], nodeId: "not-the-host" }] });
  assert.equal(fleetHealth.read().kind, "unavailable");
  fleetHealth.refresh();
  const legacy = snapshot(request().requestId);
  receive({ ...legacy, agentReportDiagnostics: [] });
  const reading = fleetHealth.read();
  assert.deepEqual(reading.kind === "ready" && reading.value, legacy);

  fleetHealth.refresh();
  const oldReply = snapshot(request().requestId);
  callbacks.onClose({} as CloseEvent);
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const stale = fleetHealth.read();
  assert.equal(stale.kind === "ready" && stale.connected, false);
  receive(oldReply);
  assert.equal(fleetHealth.read(), stale);
  now = 4_000;
  receive({ type: "error", requestId: request().requestId, code: "unauthorized", message: "Operator required" });
  assert.deepEqual(fleetHealth.read(), { kind: "denied" });

  callbacks.onClose({} as CloseEvent);
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const expired = request().requestId;
  now = 8_000;
  fleetHealth.refresh();
  assert.notEqual(request().requestId, expired);
  receive(snapshot(request().requestId));
  assert.equal(fleetHealth.read().kind, "ready");
  callbacks.onClose({} as CloseEvent);
  openFleetHello(harness);
  acknowledgeFleetHello(harness, "next-host");
  assert.deepEqual(fleetHealth.read(), { kind: "loading" });
});

void test("join snapshots stay separate from agents and clear on disconnect, host change and unsupported negotiation", () => {
  const request = { requestId: "a".repeat(32), nodeId: "new-node", machineName: "New Machine", os: "darwin", comparisonValue: "0123-4567-89ab-cdef", firstSeen: "2026-11-01T12:00:00.000Z", lastSeen: "2026-11-01T12:00:00.000Z" };
  for (const [version, capabilities, supported] of [[PROTOCOL_VERSION_MIN, [], false], [PROTOCOL_VERSION_MIN, ["fleet.join.requests"], true]] as const) {
    const harness = createFleetHelloHarness();
    openFleetHello(harness);
    assert.ok((JSON.parse(harness.sentPayloads[0]!) as { capabilities: string[] }).capabilities.includes("fleet.join.requests"));
    acknowledgeFleetHello(harness, "host-a", version, [...capabilities]);
    assert.deepEqual(harness.source.snapshot().joinRequests, { state: supported ? "loading" : "unsupported", requests: [] });
    const receive = (requests: readonly object[]): void => harness.bridge.callbacks.onMessage({ data: JSON.stringify({ type: "fleet.join.requests", requests }) } as MessageEvent);
    if (supported) harness.source.setTransportState("connecting");
    receive([request]);
    assert.deepEqual(harness.source.snapshot().joinRequests, { state: supported ? "ready" : "unsupported", requests: supported ? [request] : [] });
    harness.source.receive({ type: "agent.feed.status", nodeId: "host-a", status: "feed-available" });
    assert.deepEqual(harness.source.snapshot().agents, []);
    if (supported) {
      const detached = harness.source.snapshot();
      detached.joinRequests!.requests[0]!.machineName = "changed outside source";
      assert.equal(harness.source.snapshot().joinRequests!.requests[0]!.machineName, "New Machine");
      receive([]);
      assert.deepEqual(harness.source.snapshot().joinRequests, { state: "ready", requests: [] });
      receive([request]);
    }
    harness.bridge.callbacks.onClose({} as CloseEvent);
    assert.deepEqual(harness.source.snapshot().joinRequests, { state: "disconnected", requests: [] });
    openFleetHello(harness);
    acknowledgeFleetHello(harness, "host-b", version, [...capabilities]);
    assert.deepEqual(harness.source.snapshot().joinRequests, { state: supported ? "loading" : "unsupported", requests: [] });
    harness.source.reset();
    assert.deepEqual(harness.source.snapshot().joinRequests, { state: "disconnected", requests: [] });
    assert.deepEqual(harness.protocolErrors, []);
  }
});

void test("join answers require negotiation and retain admission through late replies", () => {
  const joinRequests = ["fleet.join.requests"];
  const legacyAnswers = [...joinRequests, "fleet.join.answer"];
  const roleAnswers = [...legacyAnswers, "fleet.join.answer.role"];
  for (const [answerCapability, capabilities, decision, expectedRole] of [
    [false, joinRequests, "approve", undefined],
    [true, legacyAnswers, "approve", undefined],
    [true, roleAnswers, "approve", "member"],
    [true, roleAnswers, "deny", undefined],
  ] as const) {
    const harness = createFleetHelloHarness();
    openFleetHello(harness);
    const hello = JSON.parse(harness.sentPayloads[0]!) as { protocolVersions: { max: number }; capabilities: string[] };
    assert.equal(hello.protocolVersions.max, PROTOCOL_VERSION_MAX);
    assert.ok(hello.capabilities.includes("fleet.join.answer"));
    acknowledgeFleetHello(harness, "host-a", PROTOCOL_VERSION_MIN, capabilities);
    const joinRequestId = "b".repeat(32);
    const receive = (message: object): void => harness.bridge.callbacks.onMessage({ data: JSON.stringify(message) } as MessageEvent);
    const pending = { type: "fleet.join.requests", requests: [{ requestId: joinRequestId, nodeId: "new-node", machineName: "New Machine", os: "darwin", comparisonValue: "0123-4567-89ab-cdef", firstSeen: "2026-11-01T12:00:00.000Z", lastSeen: "2026-11-01T12:00:00.000Z" }] };
    receive(pending);
    const before = harness.sentPayloads.length;
    assert.equal(harness.bridge.answerJoin(joinRequestId, decision), answerCapability);
    if (!answerCapability) { assert.equal(harness.sentPayloads.length, before); continue; }
    let answer = JSON.parse(harness.sentPayloads.at(-1)!) as { type: string; joinRequestId: string; requestId: string; decision: string; role?: string };
    assert.deepEqual([answer.type, answer.joinRequestId, answer.decision], ["fleet.join.answer", joinRequestId, decision]);
    assert.equal(answer.role, expectedRole);
    assert.equal(harness.bridge.answerJoin(joinRequestId, "deny"), false);
    receive({ type: "fleet.join.result", requestId: "unrelated", joinRequestId, status: "denied" });
    receive({ type: "fleet.join.result", requestId: answer.requestId, joinRequestId, status: "failed", reason: "Admission failed", refusal: "/fixture/host.json" });
    assert.deepEqual(harness.source.snapshot().joinAnswers, { sending: [joinRequestId], notices: [] });
    for (const failure of ["host", "send"]) {
      if (failure === "host") receive({ type: "fleet.join.result", requestId: answer.requestId, joinRequestId, status: "failed", reason: "Host unavailable" });
      else harness.source.failJoinAnswer(joinRequestId);
      assert.equal(harness.source.snapshot().joinAnswers?.notices[0]?.text, "Could not admit: Host unavailable");
      harness.source.dismissJoinNotice(joinRequestId);
      assert.equal(harness.bridge.answerJoin(joinRequestId, decision), true);
      answer = JSON.parse(harness.sentPayloads.at(-1)!) as typeof answer;
    }
    receive({ type: "fleet.join.requests", requests: [] });
    receive({ type: "fleet.join.result", requestId: answer.requestId, joinRequestId, status: "approved" });
    assert.equal(harness.source.snapshot().joinAnswers?.notices[0]?.text, "Approved");
    harness.source.dismissJoinNotice(joinRequestId);
    const admitted = { type: "fleet.join.result", joinRequestId, status: "admitted" };
    for (const [status, reason, text, refusal] of [["denied", undefined, "Denied"], ["failed", "Request expired", "Could not admit: Request expired"], ["failed", "Admission failed", "Unsafe protected file", "Unsafe protected file"], ["failed", undefined, "Could not admit: Admission unconfirmed"], ["incomplete", "Host setup unconfirmed", "Admission incomplete: Host setup unconfirmed"]]) {
      receive({ type: "fleet.join.result", requestId: status === "incomplete" ? undefined : answer.requestId, joinRequestId, status, reason, refusal });
      if (status === "incomplete") receive({ ...admitted, status: "failed", reason: "Admission failed" });
      assert.equal(harness.source.snapshot().joinAnswers?.notices[0]?.text, text);
    }
    receive(admitted);
    receive({ ...admitted, requestId: answer.requestId, status: "approved" });
    receive({ ...admitted, status: "failed", reason: "Admission failed" });
    assert.equal(harness.source.snapshot().joinAnswers?.notices[0]?.text, "Admitted");
    harness.bridge.callbacks.onClose({} as CloseEvent);
    assert.deepEqual(harness.source.snapshot().joinAnswers, { sending: [], notices: [{ joinRequestId, text: "Admitted" }] });
    harness.source.dismissJoinNotice(joinRequestId);
    assert.deepEqual(harness.source.snapshot().joinAnswers?.notices, []);
    assert.equal(harness.bridge.answerJoin("c".repeat(32), "deny"), false);
    assert.equal(harness.source.beginJoinAnswer("c".repeat(32), "missing"), false);
    harness.bridge.callbacks.onClose({} as CloseEvent);
    assert.deepEqual(harness.source.snapshot().joinAnswers, { sending: [], notices: [] });
    harness.source.setNegotiatedVersion(PROTOCOL_VERSION_MIN, ["fleet.join.requests", "fleet.join.answer"]);
    receive(pending);
    assert.equal(harness.source.beginJoinAnswer(joinRequestId, "reset-pending"), true);
    harness.source.reset();
    assert.deepEqual(harness.source.snapshot().joinAnswers, { sending: [], notices: [] });
    assert.equal(harness.protocolErrors.length, 1);
  }
});

void test("renders refused transport differently from a quiet live fleet", () => {
  const refusedSource = new LiveFleetSource();
  refusedSource.setTransportState("unauthenticated");
  const refusedTransport = (refusedSource.snapshot() as unknown as { transport: FleetTransport }).transport;
  const quietTransport = (new FixtureFleetSource("allLive").snapshot() as unknown as { transport: FleetTransport }).transport;

  assert.match(formatTransportNotice(refusedTransport) ?? "", /transport unauthenticated since/u);
  assert.notEqual(formatTransportNotice(refusedTransport), formatTransportNotice(quietTransport));
});

void test("maps socket lifecycle states to honest transport states", () => {
  assert.equal(transportStateForSocketStatus("connecting"), "connecting");
  assert.equal(transportStateForSocketStatus("reconnecting"), "connecting");
  assert.equal(transportStateForSocketStatus("authenticated"), "live");
  assert.equal(transportStateForSocketStatus("closed"), "down");
  assert.equal(transportStateForSocketStatus("missing-auth"), "unauthenticated");
});

void test("sends hello and subscribes only after a validated hello acknowledgement", () => {
  const sentPayloads: string[] = [];
  let markAuthenticatedCount = 0;
  let closeCount = 0;
  const exchange = createClientHelloExchange({
    send: (payload) => {
      sentPayloads.push(payload);
      return true;
    },
    markAuthenticated: () => {
      markAuthenticatedCount += 1;
      return true;
    },
    onAuthenticated: (send) => send(JSON.stringify({
      type: "agent.feed.subscribe",
      requestId: "web-feed-test",
    })),
    closeForReconnect: () => {
      closeCount += 1;
    },
  });

  assert.equal(exchange.start(), true);
  const helloPayload = JSON.parse(sentPayloads[0] ?? "null") as {
    type: string;
    requestId: string;
  };
  assert.equal(helloPayload.type, "hello");
  assert.equal(sentPayloads.length, 1);

  const acknowledgement = parseServerMessageFrame(JSON.stringify({
    type: "hello.ack",
    requestId: helloPayload.requestId,
    protocolVersion: PROTOCOL_VERSION_MAX,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    ownerId: "owner-hello",
  }));
  assert.equal(exchange.handleMessage(acknowledgement), true);
  assert.equal(markAuthenticatedCount, 1);
  assert.equal(closeCount, 0);
  assert.equal(sentPayloads.length, 2);
});

void test("types every hello failure and closes through reconnect", () => {
  const failureTypes: ClientHelloFailureType[] = [];

  const credentialHarness = createHelloHarness();
  credentialHarness.exchange.start();
  credentialHarness.exchange.handleMessage(parseServerMessageFrame(JSON.stringify({
    type: "error",
    code: "unauthorized",
    message: "token rejected",
  })));
  failureTypes.push(credentialHarness.failures[0]?.type as ClientHelloFailureType);

  const versionHarness = createHelloHarness();
  versionHarness.exchange.start();
  versionHarness.exchange.handleMessage(acknowledgementFor(versionHarness, {
    protocolVersion: PROTOCOL_VERSION_MAX + 1,
    protocolVersions: { min: PROTOCOL_VERSION_MAX + 1, max: PROTOCOL_VERSION_MAX + 1 },
  }));
  failureTypes.push(versionHarness.failures[0]?.type as ClientHelloFailureType);

  const malformedHarness = createHelloHarness();
  malformedHarness.exchange.start();
  malformedHarness.exchange.handleMessage(acknowledgementFor(malformedHarness, {
    requestId: "wrong-request",
  }));
  failureTypes.push(malformedHarness.failures[0]?.type as ClientHelloFailureType);

  const sendHarness = createHelloHarness({ send: () => false });
  assert.equal(sendHarness.exchange.start(), false);
  failureTypes.push(sendHarness.failures[0]?.type as ClientHelloFailureType);

  const timeoutHarness = createHelloHarness();
  timeoutHarness.exchange.start();
  assert.deepEqual(timeoutHarness.timer.delays, [5_000]);
  timeoutHarness.timer.runNext();
  failureTypes.push(timeoutHarness.failures[0]?.type as ClientHelloFailureType);

  const subscribeHarness = createHelloHarness({ onAuthenticated: () => false });
  subscribeHarness.exchange.start();
  subscribeHarness.exchange.handleMessage(acknowledgementFor(subscribeHarness));
  failureTypes.push(subscribeHarness.failures[0]?.type as ClientHelloFailureType);

  assert.deepEqual(failureTypes, [
    "credential-refusal",
    "version-mismatch",
    "malformed-ack",
    "send-failure",
    "timeout",
    "subscribe-failure",
  ]);
  for (const harness of [
    credentialHarness,
    versionHarness,
    malformedHarness,
    sendHarness,
    timeoutHarness,
    subscribeHarness,
  ]) {
    assert.equal(harness.closeCount(), 1);
  }
});

void test("maps only credential and access refusal to unauthenticated with a plain reason", () => {
  const createBridge = (getToken?: () => string | undefined): {
    source: LiveFleetSource;
    bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  } => {
    const source = new LiveFleetSource({
      initialSnapshot: {
        agents: [],
        feeds: [],
        departures: [],
        transport: { state: "live", since: null, reason: null },
      },
      now: () => "2026-09-05T12:00:00.000Z",
      onProtocolError: () => undefined,
    });
    const refs = {
      sendRef: { current: (payload: string): boolean => {
        void payload;
        return true;
      } },
      closeForReconnectRef: { current: (): void => undefined },
    };
    return { source, bridge: createLiveFleetSocketBridge(source, refs, undefined, getToken) };
  };

  const credentialBridge = createBridge();
  credentialBridge.bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
  credentialBridge.bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "error",
      code: "unauthorized",
      message: "token rejected",
    }),
  } as MessageEvent);
  assert.deepEqual(credentialBridge.source.snapshot().transport, {
    state: "unauthenticated",
    since: "2026-09-05T12:00:00.000Z",
    reason: "The sidecar refused this sign-in (unauthorized).",
  });

  const accessBridge = createBridge();
  accessBridge.bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
  accessBridge.bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "error",
      code: "access-assertion-invalid",
      message: "assertion audience mismatch",
    }),
  } as MessageEvent);
  assert.deepEqual(accessBridge.source.snapshot().transport, {
    state: "unauthenticated",
    since: "2026-09-05T12:00:00.000Z",
    reason: "The sidecar refused this sign-in (access-assertion-invalid).",
  });

  const protocolBridge = createBridge();
  protocolBridge.bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
  protocolBridge.bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "hello.ack",
      requestId: "wrong-request",
      protocolVersion: PROTOCOL_VERSION_MAX,
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      ownerId: "owner-hello",
    }),
  } as MessageEvent);
  assert.equal(protocolBridge.source.snapshot().transport.state, "down");
  assert.match(protocolBridge.source.snapshot().transport.reason ?? "", /request/u);
});

void test("keeps reconnecting after three opaque failures and signs out on the next", async () => {
  const harness = createFleetHelloHarness();

  for (let attemptIndex = 0; attemptIndex < 3; attemptIndex += 1) {
    openFleetHello(harness);
    harness.bridge.callbacks.onError(new Event("error"));
    if (attemptIndex < 2) {
      harness.bridge.callbacks.onClose({} as CloseEvent);
    }
  }
  // The verdict waits on the reachability probe, which this harness resolves as up.
  await new Promise((wake) => setImmediate(wake));

  assert.equal(harness.closeState.intentionalCloseCount, 0);
  assert.equal(harness.closeState.reconnectCloseCount, 3);
  assert.notEqual(harness.source.snapshot().transport.state, "unauthenticated");

  openFleetHello(harness);
  harness.bridge.callbacks.onError(new Event("error"));

  assert.equal(harness.closeState.intentionalCloseCount, 1);
  assert.equal(harness.closeState.reconnectCloseCount, 3);
  assert.deepEqual(harness.source.snapshot().transport, {
    state: "unauthenticated",
    since: "2026-09-10T12:00:00.000Z",
    reason: "The connection was refused 4 times. Check the token.",
  });
});

void test("intentionally closes on a version refusal instead of retrying", () => {
  const harness = createFleetHelloHarness();
  openFleetHello(harness);

  harness.bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "error",
      code: "version-mismatch",
      message: "client version is unsupported",
    }),
  } as MessageEvent);

  assert.equal(harness.closeState.intentionalCloseCount, 1);
  assert.equal(harness.closeState.reconnectCloseCount, 0);
  assert.deepEqual(harness.source.snapshot().transport, {
    state: "down",
    since: "2026-09-10T12:00:00.000Z",
    reason: "Sidecar hello refused: version-mismatch: client version is unsupported",
  });
});

void test("clears a prior hello reason after success and reconnects after an authenticated failure", () => {
  const harness = createFleetHelloHarness();
  openFleetHello(harness);
  harness.bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "error",
      code: "internal",
      message: "temporary hello failure",
    }),
  } as MessageEvent);
  harness.bridge.callbacks.onClose({} as CloseEvent);

  openFleetHello(harness);
  acknowledgeFleetHello(harness, "node-acknowledged");
  harness.source.receive({ type: "agent.feed.status", nodeId: "node-acknowledged", status: "feed-available" });

  assert.deepEqual([harness.hostNodeId(), harness.source.snapshot().feeds[0]?.isHost], ["node-acknowledged", true]);

  assert.deepEqual(harness.source.snapshot().transport, {
    state: "live",
    since: null,
    reason: null,
  });

  harness.bridge.callbacks.onClose({} as CloseEvent);
  assert.deepEqual([harness.hostNodeId(), harness.source.snapshot().feeds[0]?.isHost], [undefined, true]);

  harness.source.setTransportState("connecting");
  openFleetHello(harness);
  assert.deepEqual([harness.hostNodeId(), harness.source.snapshot().feeds[0]?.isHost], [undefined, true]);
  acknowledgeFleetHello(harness, "node-replacement");
  assert.equal(harness.source.snapshot().feeds[0]?.isHost, undefined);

  harness.bridge.callbacks.onConnectionFailure(new Error("authenticated socket dropped"));

  assert.equal(harness.closeState.intentionalCloseCount, 0);
  assert.deepEqual(harness.source.snapshot().transport, {
    state: "down",
    since: "2026-09-10T12:00:00.000Z",
    reason: "authenticated socket dropped",
    noticeDelay: "waiting",
    displayGrace: { drop: 2, active: [1, 2] },
  });
});

void test("routes correlated lease claim and release messages through the live bridge", () => {
  const sentPayloads: string[] = [];
  const refs = {
    sendRef: {
      current: (payload: string): boolean => {
        sentPayloads.push(payload);
        return true;
      },
    },
    closeForReconnectRef: { current: (): void => undefined },
  };
  const source = new LiveFleetSource();
  const leaseStore = new LeaseStateStore({
    now: () => "2026-09-05T12:00:00.000Z",
  });
  const bridge = createLiveFleetSocketBridge(source, refs, leaseStore);

  bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
  const helloPayload = JSON.parse(sentPayloads[0] ?? "null") as { requestId: string };
  bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "hello.ack",
      requestId: helloPayload.requestId,
      protocolVersion: PROTOCOL_VERSION_MAX,
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [LEASE_RENEW_CAPABILITY],
      ownerId: "owner-hello",
    }),
  } as MessageEvent);
  assert.equal(leaseStore.ownerId, "owner-hello");

  const leaseKey = { nodeId: "node-a", sessionId: "session-a" };
  assert.equal(bridge.claimLease(leaseKey), true);
  const claimPayload = JSON.parse(sentPayloads.at(-1) ?? "null") as {
    type: string;
    requestId: string;
    nodeId: string;
    sessionId: string;
  };
  assert.deepEqual(claimPayload, {
    type: "lease.claim",
    requestId: claimPayload.requestId,
    nodeId: leaseKey.nodeId,
    sessionId: leaseKey.sessionId,
  });
  bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "lease.granted",
      nodeId: leaseKey.nodeId,
      requestId: claimPayload.requestId,
      sessionId: leaseKey.sessionId,
      ownerId: "owner-hello",
      epoch: 1,
      expiresAt: "2026-09-05T12:05:00.000Z",
    }),
  } as MessageEvent);
  assert.equal(leaseStore.get(leaseKey).kind, "yours");

  assert.equal(bridge.releaseLease(leaseKey, 1), true);
  const releasePayload = JSON.parse(sentPayloads.at(-1) ?? "null") as {
    type: string;
    requestId: string;
    nodeId: string;
    sessionId: string;
    epoch: number;
  };
  assert.equal(releasePayload.type, "lease.release");
  assert.equal(releasePayload.nodeId, leaseKey.nodeId);
  assert.equal(releasePayload.sessionId, leaseKey.sessionId);
  assert.equal(releasePayload.epoch, 1);
  bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "lease.released",
      nodeId: leaseKey.nodeId,
      requestId: releasePayload.requestId,
      sessionId: leaseKey.sessionId,
      epoch: 1,
      reason: "released",
    }),
  } as MessageEvent);
  assert.equal(leaseStore.get(leaseKey).kind, "unclaimed");
});

void test("an expired release immediately removes displayed ownership", () => {
  const sentPayloads: string[] = [];
  const leaseStore = new LeaseStateStore({
    now: () => "2026-09-05T12:00:00.000Z",
  });
  leaseStore.setConnectionIdentity("owner-live");
  const bridge = createLiveFleetSocketBridge(
    new LiveFleetSource(),
    {
      sendRef: {
        current: (payload: string): boolean => {
          sentPayloads.push(payload);
          return true;
        },
      },
      closeForReconnectRef: { current: (): void => undefined },
    },
    leaseStore,
  );
  const leaseKey = { nodeId: "node-a", sessionId: "session-a" };
  assert.equal(bridge.claimLease(leaseKey), true);
  const claim = JSON.parse(sentPayloads[0] ?? "null") as { requestId: string };
  bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "lease.granted",
      nodeId: leaseKey.nodeId,
      requestId: claim.requestId,
      sessionId: leaseKey.sessionId,
      ownerId: "owner-live",
      epoch: 1,
      expiresAt: "2026-09-05T12:01:00.000Z",
    }),
  } as MessageEvent);
  assert.equal(leaseStore.get(leaseKey).kind, "yours");

  bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "lease.released",
      nodeId: leaseKey.nodeId,
      sessionId: leaseKey.sessionId,
      epoch: 1,
      reason: "expired",
    }),
  } as MessageEvent);

  assert.equal(leaseStore.get(leaseKey).kind, "stale-owner");
  assert.equal(leaseStore.get(leaseKey).reason, "expired");
});

void test("keeps raw credentials out of hello payloads and transport diagnostics", () => {
  const rawCredential = "opaque-credential-123456";
  const protocols = createSidecarSocketProtocols(rawCredential);
  const encodedCredential = protocols[1];
  assert.equal(protocols.some((protocol) => protocol.includes(rawCredential)), false);
  assert.notEqual(encodedCredential, undefined);

  const sentPayloads: string[] = [];
  const source = new LiveFleetSource();
  const refs = {
    sendRef: {
      current: (payload: string): boolean => {
        sentPayloads.push(payload);
        return true;
      },
    },
    closeForReconnectRef: { current: (): void => undefined },
  };
  const bridge = createLiveFleetSocketBridge(source, refs);
  bridge.callbacks.onOpen({} as Event, () => true, () => undefined);

  assert.equal(sentPayloads[0]?.includes(rawCredential), false);
  assert.equal(
    redactTransportDiagnostic(
      `sidecar rejected ${rawCredential} and ${encodedCredential}`,
      rawCredential,
    ),
    "sidecar rejected [REDACTED] and [REDACTED]",
  );
  assert.equal(
    redactTransportDiagnostic("cairn-token.dG9rZW4", "token"),
    "[REDACTED]",
  );
});

void test("redacts encoded credentials from hello failure reasons before transport state", () => {
  const rawCredential = "opaque-credential-123456";
  const encodedCredential = createSidecarSocketProtocols(rawCredential)[1];
  const source = new LiveFleetSource({ onProtocolError: () => undefined });
  const refs = {
    sendRef: { current: (): boolean => true },
    closeForReconnectRef: { current: (): void => undefined },
  };
  const serverBridge = createLiveFleetSocketBridge(
    source,
    refs,
    new LeaseStateStore(),
    () => rawCredential,
  );
  serverBridge.callbacks.onOpen({} as Event, () => true, () => undefined);
  serverBridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "error",
      code: "internal",
      message: `encoded=${encodedCredential} raw=${rawCredential}`,
    }),
  } as MessageEvent);

  assert.equal(
    source.snapshot().transport.reason,
    "Sidecar hello refused: internal: encoded=[REDACTED] raw=[REDACTED]",
  );
});

void test("a credential refusal reason names the code and drops the sidecar's message", () => {
  const rawCredential = "opaque-credential-123456";
  const source = new LiveFleetSource({ onProtocolError: () => undefined });
  const refs = {
    sendRef: { current: (): boolean => true },
    closeForReconnectRef: { current: (): void => undefined },
  };
  const credentialBridge = createLiveFleetSocketBridge(
    source,
    refs,
    new LeaseStateStore(),
    () => rawCredential,
  );
  credentialBridge.callbacks.onOpen({} as Event, () => true, () => undefined);
  credentialBridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "error",
      code: "unauthorized",
      message: `token rejected raw=${rawCredential}`,
    }),
  } as MessageEvent);

  assert.equal(source.snapshot().transport.reason, "The sidecar refused this sign-in (unauthorized).");
});

void test("does not repopulate lease state after an intentional session close", () => {
  const leaseKey = { nodeId: "node-a", sessionId: "session-a" };
  const leaseStore = new LeaseStateStore();
  leaseStore.setConnectionIdentity("owner-a");
  leaseStore.beginClaim(leaseKey, "claim-a");
  leaseStore.receive({
    type: "lease.granted",
    nodeId: leaseKey.nodeId,
    requestId: "claim-a",
    sessionId: leaseKey.sessionId,
    ownerId: "owner-a",
    epoch: 1,
    expiresAt: "2026-09-05T12:05:00.000Z",
  });
  const source = new LiveFleetSource({ onProtocolError: () => undefined });
  const refs = {
    sendRef: { current: (): boolean => true },
    closeForReconnectRef: { current: (): void => undefined },
  };
  const bridge = createLiveFleetSocketBridge(
    source,
    refs,
    leaseStore,
    undefined,
    () => false,
  );

  bridge.callbacks.onClose({} as CloseEvent);

  assert.equal(leaseStore.get(leaseKey).kind, "yours");
});

void test("restores connection-loss handling after a second login", () => {
  const leaseKey = { nodeId: "node-a", sessionId: "session-a" };
  let suppressConnectionLoss = false;
  let currentToken = "first-session-token";
  const sentPayloads: string[] = [];
  const source = new LiveFleetSource({
    initialSnapshot: {
      agents: [],
      feeds: [],
      departures: [],
      transport: { state: "live", since: null, reason: null },
    },
    onProtocolError: () => undefined,
  });
  const leaseStore = new LeaseStateStore();
  const refs = {
    sendRef: {
      current: (payload: string): boolean => {
        sentPayloads.push(payload);
        return true;
      },
    },
    closeForReconnectRef: { current: (): void => undefined },
  };
  const bridge = createLiveFleetSocketBridge(
    source,
    refs,
    leaseStore,
    () => currentToken,
    () => !suppressConnectionLoss,
    () => {
      suppressConnectionLoss = false;
    },
  );

  // Each connection is a new lease owner, and its handshake says so.
  let connectionOwnerId = "owner-hello";
  const openAuthenticatedSocket = (): void => {
    bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
    const helloPayload = JSON.parse(sentPayloads.at(-1) ?? "null") as { requestId: string };
    bridge.callbacks.onMessage({
      data: JSON.stringify({
        type: "hello.ack",
        requestId: helloPayload.requestId,
        protocolVersion: PROTOCOL_VERSION_MAX,
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
        capabilities: [],
        ownerId: connectionOwnerId,
      }),
    } as MessageEvent);
  };

  openAuthenticatedSocket();
  suppressConnectionLoss = true;
  bridge.callbacks.onClose({} as CloseEvent);

  currentToken = "second-session-token";
  connectionOwnerId = "owner-second-session";
  openAuthenticatedSocket();
  assert.equal(bridge.claimLease(leaseKey), true);
  const claimPayload = JSON.parse(sentPayloads.at(-1) ?? "null") as { requestId: string };
  bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "lease.granted",
      nodeId: leaseKey.nodeId,
      requestId: claimPayload.requestId,
      sessionId: leaseKey.sessionId,
      ownerId: "owner-second-session",
      epoch: 1,
      expiresAt: "2026-09-05T12:05:00.000Z",
    }),
  } as MessageEvent);

  bridge.callbacks.onClose({} as CloseEvent);

  assert.equal(leaseStore.get(leaseKey).kind, "lease-unknown");
  assert.equal(source.snapshot().transport.state, "down");
});

void test("resolves an explicit sidecar URL or the same-origin WebSocket path", () => {
  assert.equal(
    resolveSidecarWebSocketUrl({
      protocol: "https:",
      host: ["cairn", "example"].join("."),
    }),
    ["wss://cairn", "example/ws"].join("."),
  );
  assert.equal(
    resolveSidecarWebSocketUrl({ protocol: "http:", host: "localhost:6000" }),
    "ws://localhost:6000/ws",
  );
});

void test("holds a pending row for a null-session agent.spawned", () => {
  // Red: restore the hasSession guard in registerPendingAgent and the acknowledged
  // spawn shows nothing on the board until its session arrives.
  const startingSpawn: AgentSpawnedMessage = {
    type: "agent.spawned",
    occurrenceId: "occurrence-agent-starting",
    requestId: "request-starting",
    nodeId: "machine-a",
    agentId: "agent-starting",
    name: "agent-starting",
    sessionId: null,
    paneId: "pane-starting",
    parentAgentId: null,
  };
  const source = new LiveFleetSource();
  const publishedSnapshots: ReturnType<LiveFleetSource["snapshot"]>[] = [];
  source.subscribe((snapshot) => publishedSnapshots.push(snapshot));

  source.registerPendingAgent(startingSpawn);

  assert.equal(publishedSnapshots.length, 1);
  assert.deepEqual(
    source.snapshot().agents.map((agent) => ({
      id: agent.id,
      liveness: agent.liveness,
      sessionId: agent.sessionId,
    })),
    [{ id: "agent-starting", liveness: "pending", sessionId: null }],
  );
  assert.deepEqual(source.snapshot().feeds.map((feed) => feed.machine), ["machine-a"]);
});

function approvalHarness() {
  const harness = createFleetHelloHarness();
  const { publishApproval } = harness.bridge;
  const receive = (message: object) => harness.bridge.callbacks.onMessage({ data: JSON.stringify(message) } as MessageEvent);
  const offer = (controlEpoch?: string, nodeId = "host-a") => receive({
    type: "agent.feed.status", nodeId, status: controlEpoch === undefined ? "feed-unavailable" : "feed-available",
    corpusApprovalEpoch: controlEpoch,
  });
  const requests = () => harness.sentPayloads.map(payload => JSON.parse(payload) as import("@cairn/contract").ClientMessage)
    .filter(message => message.type === "corpus.approval");
  const reply = (request: ReturnType<typeof requests>[number], outcome: "state" | "unknown" | "refused", approvalRequired = true) => receive({
    type: "corpus.approval.result", requestId: request.requestId, nodeId: request.nodeId, controlEpoch: request.controlEpoch,
    result: outcome === "unknown" ? { outcome } : outcome === "refused" ? { outcome, reason: PERSON_CHECK_REFUSED } : { outcome, rootId: "a".repeat(64), approvalRequired },
  });
  openFleetHello(harness);
  acknowledgeFleetHello(harness, "host-a");
  return { harness, publishApproval, offer, requests, reply };
}

void test("publish approval waits for confirmation and keeps the old setting when cancelled", async context => {
  const { harness, publishApproval, offer, requests, reply } = approvalHarness();
  context.after(() => harness.bridge.callbacks.onClose({} as CloseEvent));
  offer("active");
  context.after(publishApproval.activate());
  reply(requests()[0]!, "state");

  const answer = Promise.withResolvers<{ kind: "cancelled"; notice: string }>();
  publishApproval.save(false, (text, action, fields) => {
    assert.match(text, /without approval/u);
    assert.equal(action, SWITCH_CORPUS_APPROVAL);
    assert.ok("approvalRequired" in fields && fields.approvalRequired === false);
    return answer.promise;
  });
  assert.equal(requests().length, 1);
  answer.resolve({ kind: "cancelled", notice: PERSON_CHECK_UNCHANGED });
  await answer.promise;
  assert.equal(requests().length, 1);
  assert.equal(publishApproval.read().approvalRequired, true);
  assert.equal(publishApproval.read().notice, PERSON_CHECK_UNCHANGED);
});

void test("publish approval explains when a confirmed save loses its reading", async context => {
  const { harness, publishApproval, offer, requests, reply } = approvalHarness();
  context.after(() => harness.bridge.callbacks.onClose({} as CloseEvent));
  offer("first");
  context.after(publishApproval.activate());
  reply(requests()[0]!, "state");
  const answer = Promise.withResolvers<{ kind: "passed"; proof: string }>();
  publishApproval.save(false, () => answer.promise);
  offer("changed");
  answer.resolve({ kind: "passed", proof: "answer" });
  await answer.promise;
  reply(requests()[1]!, "state");
  assert.equal(requests().length, 2);
  assert.equal(publishApproval.read().notice, PERSON_CHECK_UNCHANGED);
});

void test("an older corpus confirmation cannot interrupt a newer save", async context => {
  const { harness, publishApproval, offer, requests, reply } = approvalHarness();
  context.after(() => harness.bridge.callbacks.onClose({} as CloseEvent));
  offer("first");
  context.after(publishApproval.activate());
  reply(requests()[0]!, "state");
  const old = Promise.withResolvers<{ kind: "passed"; proof: string }>();
  const current = Promise.withResolvers<{ kind: "passed"; proof: string }>();
  publishApproval.save(false, () => old.promise);
  offer("second");
  reply(requests()[1]!, "state");
  publishApproval.save(false, () => current.promise);
  old.resolve({ kind: "passed", proof: "old" });
  await old.promise;
  current.resolve({ kind: "passed", proof: "current" });
  await current.promise;
  assert.equal(requests().length, 3);
  const sent = requests()[2]?.request;
  assert.equal(sent?.op, "save");
  assert.equal(sent.personProof, "current");
  assert.equal(publishApproval.read().notice, undefined);
});

void test("stale corpus confirmation notices end on cleanup and disconnect", async context => {
  for (const leave of ["cleanup", "disconnect", "target change"]) {
    const { harness, publishApproval, offer, requests, reply } = approvalHarness();
    context.after(() => harness.bridge.callbacks.onClose({} as CloseEvent));
    offer("first");
    const deactivate = publishApproval.activate();
    context.after(deactivate);
    reply(requests()[0]!, "state");
    const answer = Promise.withResolvers<{ kind: "passed" }>();
    publishApproval.save(false, () => answer.promise);
    offer("second");
    answer.resolve({ kind: "passed" });
    await answer.promise;
    reply(requests()[1]!, "state");
    assert.equal(publishApproval.read().notice, PERSON_CHECK_UNCHANGED);
    if (leave === "cleanup") deactivate();
    else if (leave === "disconnect") harness.bridge.callbacks.onClose({} as CloseEvent);
    else {
      offer("third");
      reply(requests()[2]!, "state");
    }
    assert.equal(publishApproval.read().notice, undefined, leave);
  }
});

void test("corpus confirmation that settles after cleanup or disconnect sends no save or notice", async context => {
  for (const leave of ["cleanup", "disconnect"]) {
    const { harness, publishApproval, offer, requests, reply } = approvalHarness();
    context.after(() => harness.bridge.callbacks.onClose({} as CloseEvent));
    offer("first");
    const deactivate = publishApproval.activate();
    reply(requests()[0]!, "state");
    const answer = Promise.withResolvers<{ kind: "passed"; proof: string; enrolled: boolean }>();
    publishApproval.save(false, () => answer.promise);
    if (leave === "cleanup") {
      deactivate();
      context.after(publishApproval.activate());
      reply(requests()[1]!, "state");
    } else {
      context.after(deactivate);
      harness.bridge.callbacks.onClose({} as CloseEvent);
    }
    answer.resolve({ kind: "passed", proof: "old", enrolled: true });
    await answer.promise;
    assert.equal(requests().some(({ request }) => request.op === "save"), false, leave);
    assert.equal(publishApproval.read().notice, undefined, leave);
  }
});

void test("corpus confirmation reports a saved device key when the setting save stops", async context => {
  for (const stop of ["changed reading", "person refusal"]) {
    const { harness, publishApproval, offer, requests, reply } = approvalHarness();
    context.after(() => harness.bridge.callbacks.onClose({} as CloseEvent));
    offer("first");
    context.after(publishApproval.activate());
    reply(requests()[0]!, "state");
    const answer = Promise.withResolvers<{ kind: "passed"; proof: string; enrolled: boolean }>();
    publishApproval.save(false, () => answer.promise);
    if (stop === "changed reading") offer("second");
    answer.resolve({ kind: "passed", proof: "answer", enrolled: true });
    await answer.promise;
    reply(requests()[1]!, stop === "person refusal" ? "refused" : "state");
    assert.equal(publishApproval.read().approvalRequired, true, stop);
    assert.equal(publishApproval.read().notice, PERSON_CHECK_KEY_SAVED_SAVE_CANCELLED, stop);
  }
});

void test("publish approval keeps why a setting could not be proved, and why a save was refused", (context) => {
  const { harness, publishApproval, offer, requests } = approvalHarness();
  context.after(() => harness.bridge.callbacks.onClose({} as CloseEvent));
  offer("first");
  context.after(publishApproval.activate());
  const answer = (result: object) => {
    const request = requests().at(-1)!;
    harness.bridge.callbacks.onMessage({ data: JSON.stringify({ type: "corpus.approval.result", requestId: request.requestId,
      nodeId: request.nodeId, controlEpoch: request.controlEpoch, result }) } as MessageEvent);
  };
  const rootId = "a".repeat(64);
  answer({ outcome: "state", rootId, approvalRequired: false, unproved: "rights unproven" });
  assert.deepEqual(publishApproval.read(), { kind: "ready", rootId, approvalRequired: false, unproved: "rights unproven" });
  publishApproval.save(true);
  assert.deepEqual(publishApproval.read(), { kind: "saving", rootId, approvalRequired: false, unproved: "rights unproven" });
  answer({ outcome: "refused", reason: "The policy directory is unsafe" });
  assert.deepEqual(publishApproval.read(), { kind: "failed", approvalRequired: true, reason: "The policy directory is unsafe" });
});

void test("Settings counts every waiting document and never reads an unread inbox as none", () => {
  assert.equal(waitingDocumentsText("listed", 0), undefined);
  assert.equal(waitingDocumentsText("listed", 1), "1 document still waits in the inbox");
  assert.equal(waitingDocumentsText("listed", 3), "3 documents still wait in the inbox");
  assert.equal(waitingDocumentsText("pending", 0), undefined);
  for (const unread of ["refused", "unknown", "unsent"] as const) assert.equal(waitingDocumentsText(unread, 0), "Could not list the inbox");
});

void test("Settings says nothing about the inbox until the machines are known", () => {
  assert.equal(waitingDocumentsText(waitingListing(false, undefined, undefined, "idle"), 0), undefined);
  assert.equal(waitingDocumentsText(waitingListing(true, undefined, undefined, "idle"), 0), "Could not list the inbox");
  assert.equal(waitingDocumentsText(waitingListing(true, "host-a", undefined, "refused"), 0), undefined);
  assert.equal(waitingDocumentsText(waitingListing(true, "host-b", { nodeId: "host-a", sent: true }, "listed"), 2), undefined);
  assert.equal(waitingDocumentsText(waitingListing(true, "host-a", { nodeId: "host-a", sent: true }, "listed"), 2), "2 documents still wait in the inbox");
});

void test("the empty inbox says where agent documents go only when the setting is known", () => {
  const ready = { kind: "ready", rootId: "root" } as const;
  assert.equal(emptyInboxText({ ...ready, approvalRequired: true }), "Nothing waits. Agent documents land here for your approval.");
  assert.equal(emptyInboxText({ ...ready, approvalRequired: false }), "Nothing waits. Agent documents are published at once.");
  assert.equal(emptyInboxText({ ...ready, approvalRequired: false, unproved: "x" }), "Nothing waits. Agent documents land here for your approval.");
  assert.equal(emptyInboxText({ kind: "loading", approvalRequired: true }), "Nothing waits.");
});

void test("publish approval keeps why documents still wait while a save runs", (context) => {
  const { harness, publishApproval, offer, requests } = approvalHarness();
  context.after(() => harness.bridge.callbacks.onClose({} as CloseEvent));
  offer("first");
  context.after(publishApproval.activate());
  const { requestId, nodeId, controlEpoch } = requests()[0]!;
  harness.bridge.callbacks.onMessage({ data: JSON.stringify({ type: "corpus.approval.result", requestId, nodeId, controlEpoch,
    result: { outcome: "state", rootId: "a".repeat(64), approvalRequired: false, unproved: "rights unproven" } }) } as MessageEvent);

  publishApproval.save(true);

  const saving = publishApproval.read();
  assert.equal(saving.kind, "saving");
  assert.equal(emptyInboxText(saving), "Nothing waits. Agent documents land here for your approval.");
});

void test("publish approval waits for current state and disables across both disconnects", (context) => {
  const { harness, publishApproval, offer, requests, reply } = approvalHarness();
  context.after(() => harness.bridge.callbacks.onClose({} as CloseEvent));
  assert.deepEqual(publishApproval.read(), { kind: "unavailable", approvalRequired: true });
  offer("another-connector", "member");
  assert.deepEqual(requests(), []);
  offer("first");
  assert.deepEqual(requests(), []);
  context.after(publishApproval.activate());
  const initial = requests()[0]!;
  publishApproval.save(false);
  assert.equal(requests().length, 1);
  assert.equal(publishApproval.read().kind, "loading");

  offer();
  reply(initial, "state", false);
  assert.equal(publishApproval.read().kind, "unavailable");
  offer("second");
  const current = requests()[1]!;
  reply({ ...current, controlEpoch: "first" }, "state", false);
  assert.equal(publishApproval.read().kind, "loading");
  reply(current, "state");
  assert.equal(publishApproval.read().kind, "ready");

  publishApproval.save(false);
  const save = requests()[2]!;
  assert.equal(publishApproval.read().kind, "saving");
  assert.deepEqual(save.request, {
    op: "save", rootId: "a".repeat(64), approvalRequired: false,
    saveId: save.request.op === "save" ? save.request.saveId : assert.fail("expected a save"),
  });
  harness.bridge.callbacks.onClose({} as CloseEvent);
  assert.equal(publishApproval.read().kind, "unavailable");
  openFleetHello(harness);
  acknowledgeFleetHello(harness, "host-a");
  offer("second");
  reply(save, "state", false);
  assert.equal(publishApproval.read().kind, "loading");
  reply(requests()[3]!, "state", false);
  assert.equal(publishApproval.read().approvalRequired, false);
});

void test("an unknown approval save reads the policy once without retrying the save", (context) => {
  const { harness, publishApproval, offer, requests, reply } = approvalHarness();
  context.after(() => harness.bridge.callbacks.onClose({} as CloseEvent));
  context.after(publishApproval.activate());
  offer("first");
  reply(requests()[0]!, "state");
  publishApproval.save(false);
  const save = requests()[1]!;
  reply(save, "unknown");
  assert.equal(publishApproval.read().kind, "loading");
  reply(save, "state", true);
  offer("first");
  assert.deepEqual(requests().map(message => message.request.op), ["read", "save", "read"]);
  reply(requests()[2]!, "state", false);
  assert.equal(publishApproval.read().kind, "ready");
  assert.equal(publishApproval.read().approvalRequired, false);
});

const trackedRequestIdOf = (payloads: readonly string[]) =>
  (JSON.parse(payloads.findLast((payload) => payload.includes('"tracked-work.page.get"')) ?? "{}") as { requestId?: string }).requestId ?? "";
const trackedReply = (requestId: string, page: unknown) =>
  JSON.stringify({ type: "tracked-work.page.snapshot", requestId, page: typeof page === "string" ? page : JSON.stringify(page) });
const trackedError = (requestId: string, code: string, message = "Refused") => JSON.stringify({ type: "error", requestId, code, message });

function connectedTrackedWork(now = () => 0, slices = false) {
  const sent: string[] = [];
  const parts = createTrackedWorkReader((payload) => { sent.push(payload); return true; }, now);
  const leave = parts.reader.activate();
  parts.connect(undefined, slices);
  const deliver = (text: string) => parts.receive(JSON.parse(text), text);
  return { ...parts, sent, deliver, leave, requestId: () => trackedRequestIdOf(sent) };
}
const select = (project: string | null): TrackedWorkPageRequest => ({ directors: { scope: "all" }, project });

const lastSent = (sent: readonly string[], type: string) =>
  JSON.parse(sent.findLast((payload) => payload.includes(`"${type}"`)) ?? "{}") as { requestId: string; registration: string; request: string };
const registered = (requestId: string, itemId: string, created: boolean) => JSON.stringify({ type: "tracked-work.registered", requestId, itemId, created });
const stillPending = (outcome: Promise<unknown>) => Promise.race([outcome, Promise.resolve("pending")]);

void test("CAI-5482: from an empty page, a project URL is sent by its slug, says Tracking and is read again selected", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  tracked.deliver(trackedReply(tracked.requestId(), { ...trackedWorkSamplePage(), rail: [], selection: { kind: "none" } }));
  const outcome = tracked.reader.register(" https://linear.app/cairn/project/Tracked-Work-8A3F2C1B9D0E/issues?layout=board#top ");
  const message = lastSent(tracked.sent, "tracked-work.register");
  assert.match(message.requestId, /^web-tracked-register-/u);
  const slug = "8a3f2c1b9d0e";
  assert.deepEqual(JSON.parse(message.registration), { projectRef: { externalId: slug }, words: slug, tier: "now", doneCheck: { kind: "merged-prs" }, workspace: "cairn" });
  assert.equal(tracked.deliver(registered(message.requestId, "muse", true)), true);
  assert.equal(registerText(await outcome), "Tracking");
  assert.deepEqual(JSON.parse(lastSent(tracked.sent, "tracked-work.page.get").request), select("muse"));
  tracked.deliver(trackedReply(tracked.requestId(), trackedWorkSamplePage("muse")));
  const shown = tracked.reader.read();
  assert.equal(shown.kind === "ready" && shown.page.request.project, "muse");
});

void test("CAI-5732: an initiative URL is sent as an initiative and the page is read again with no project selected, and removing it drops the projects the host deleted and ungroups the one that stays", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  const sample = trackedWorkSamplePage();
  const grouped = { ...sample, initiatives: [{ id: "launch", name: "Launch 1.0" }], rail: sample.rail.map((entry, index) => (index < 2 ? { ...entry, initiative: { id: "launch", name: "Launch 1.0" } } : entry)) };
  tracked.deliver(trackedReply(tracked.requestId(), grouped));
  const outcome = tracked.reader.register("https://linear.app/cairn/initiative/Tare-1-0-A1B2C3D4E5F6/overview");
  const message = lastSent(tracked.sent, "tracked-work.register");
  assert.deepEqual(JSON.parse(message.registration), { initiativeRef: { externalId: "a1b2c3d4e5f6" }, tier: "now", workspace: "cairn" });
  tracked.deliver(registered(message.requestId, "launch", true));
  assert.equal(registerText(await outcome), "Tracking");
  assert.deepEqual(JSON.parse(lastSent(tracked.sent, "tracked-work.page.get").request), select(null), "an initiative has no page to select");
  tracked.deliver(trackedReply(tracked.requestId(), grouped));
  const removal = tracked.reader.remove("launch");
  tracked.deliver(JSON.stringify({ type: "tracked-work.removed", requestId: lastSent(tracked.sent, "tracked-work.remove").requestId, removed: true, itemIds: [sample.rail[0]!.itemId] }));
  assert.deepEqual(await removal, [sample.rail[0]!.itemId]);
  const shown = tracked.reader.read();
  assert.deepEqual(shown.kind === "ready" && [shown.page.rail.map((entry) => [entry.itemId, entry.initiative]), shown.page.initiatives], [sample.rail.slice(1).map((entry) => [entry.itemId, undefined]), []]);
});

void test("CAI-5729: a registration carries only the project, never a keel source, and a repeat says nothing changed", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  const outcome = tracked.reader.register("project-8a3f2c1b9d0e");
  const { requestId, registration } = lastSent(tracked.sent, "tracked-work.register");
  assert.equal("keelSource" in JSON.parse(registration), false);
  tracked.deliver(registered(requestId, "muse", false));
  assert.equal(registerText(await outcome), "Already tracked, nothing changed");
});

void test("CAI-5482: a duplicate says nothing changed and reads its page again, and a repeat submit while pending sends nothing", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  tracked.reader.select(select("muse"));
  tracked.deliver(trackedReply(tracked.requestId(), trackedWorkSamplePage("muse")));
  const sentBefore = tracked.sent.length;
  const outcome = tracked.reader.register("tracked-work-8a3f2c1b9d0e");
  assert.equal(tracked.reader.register("tracked-work-8a3f2c1b9d0e"), outcome);
  assert.equal(tracked.sent.length, sentBefore + 1);
  assert.equal("workspace" in JSON.parse(lastSent(tracked.sent, "tracked-work.register").registration), false, "a bare slug names no workspace");
  tracked.deliver(registered(lastSent(tracked.sent, "tracked-work.register").requestId, "muse", false));
  assert.equal(registerText(await outcome), "Already tracked, nothing changed");
  assert.equal(tracked.sent.length, sentBefore + 2, "the same selection is read again");
});

void test("CAI-5482: each refusal reads as its own line by code and field, never by message", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  for (const input of ["8a3f2c1b-9d0e-4f00-a000-0123456789ab", "https://linear.app/cairn/project/8A3F2C1B-9D0E-4F00-A000-0123456789AB", "https://example.com/project/x-8a3f2c1b9d0e"]) {
    assert.equal(registerText(await tracked.reader.register(input)), "Not a Linear project or initiative", input);
  }
  assert.equal(tracked.sent.filter((payload) => payload.includes('"tracked-work.register"')).length, 0, "nothing is sent for bad input");
  const replied = async (reply: Record<string, string>) => {
    const outcome = tracked.reader.register("project-8a3f2c1b9d0e");
    const { requestId } = lastSent(tracked.sent, "tracked-work.register");
    tracked.deliver(JSON.stringify({ type: "error", requestId, message: "Tracking", ...reply }));
    return registerText(await outcome);
  };
  const cases: readonly [Record<string, string>, string][] = [
    [{ code: "validation-failed", fieldPath: "registration.projectRef.connectionId" }, "No single Linear connection"],
    [{ code: "validation-failed", fieldPath: "registration.workspace" }, "Paste the URL from a connected Linear workspace"],
    [{ code: "validation-failed", fieldPath: "registration.projectRef.externalId" }, "Not a Linear project or initiative"],
    [{ code: "unauthorized" }, "Access denied"],
    [{ code: "not-configured" }, "Linear not set up"],
    [{ code: "operation-capacity-exhausted" }, "Not saved"],
  ];
  for (const [reply, line] of cases) assert.equal(await replied(reply), line, reply.code);
  const timedOut = tracked.reader.register("project-8a3f2c1b9d0e");
  context.mock.timers.tick(TRACKED_WORK_REQUEST_DEADLINE_MS);
  assert.equal(registerText(await timedOut), "Not known if saved");
  const lost = tracked.reader.register("project-8a3f2c1b9d0e");
  tracked.disconnect();
  assert.equal(registerText(await lost), "Not known if saved");
});

void test("CAI-5482: a register reply after the page is left neither selects nor reads, and the submit ends not known", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  tracked.deliver(trackedReply(tracked.requestId(), trackedWorkSamplePage()));
  const outcome = tracked.reader.register("project-8a3f2c1b9d0e");
  const { requestId } = lastSent(tracked.sent, "tracked-work.register");
  tracked.leave();
  const sentBefore = tracked.sent.length;
  assert.equal(tracked.deliver(registered(requestId, "muse", true)), true);
  assert.equal(registerText(await outcome), "Not known if saved");
  assert.equal(tracked.sent.length, sentBefore, "no page read for a page no longer shown");
});

void test("CAI-5482: interleaved page and register replies each settle only their own request", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  const firstRead = tracked.requestId();
  const outcome = tracked.reader.register("project-8a3f2c1b9d0e");
  const { requestId } = lastSent(tracked.sent, "tracked-work.register");
  tracked.deliver(trackedReply(firstRead, trackedWorkSamplePage()));
  assert.equal(tracked.reader.read().kind, "ready");
  tracked.reader.refresh();
  const secondRead = tracked.requestId();
  tracked.deliver(trackedError(secondRead, "internal"));
  assert.equal(tracked.reader.read().kind, "failed", "the page read settles on its own refusal");
  assert.equal(await stillPending(outcome), "pending", "a page refusal does not settle the register");
  tracked.deliver(registered(requestId, "muse", true));
  assert.equal(registerText(await outcome), "Tracking");
  assert.equal(tracked.deliver(trackedError(requestId, "internal")), true, "a late register reply is taken and ignored");
  tracked.deliver(trackedReply(tracked.requestId(), trackedWorkSamplePage("muse")));
  const shown = tracked.reader.read();
  assert.equal(shown.kind === "ready" && shown.page.request.project, "muse");
});

void test("tracked work tells each refusal apart by its error code, never by its message", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const cases = [
    ["unknown-message-type", "unsupported"], ["not-implemented", "unsupported"], ["not-configured", "unconfigured"],
    ["unauthorized", "denied"], ["reply-over-cap", "oversized"], ["validation-failed", "invalid"], ["internal", "transient"],
  ] as const;
  for (const [code, failure] of cases) {
    for (const message of ["Refused", "Tracked work not configured", "Message type is not implemented"]) {
      const tracked = connectedTrackedWork();
      assert.equal(tracked.deliver(trackedError(tracked.requestId(), code, message)), true);
      assert.deepEqual(tracked.reader.read(), { kind: "failed", failure, last: null }, `${code}: ${message}`);
    }
  }
  const older = connectedTrackedWork();
  older.deliver(trackedError(older.requestId(), "unknown-message-type"));
  older.reader.refresh();
  assert.equal(older.sent.length, 1, "an older sidecar is not polled again on this connection");
  older.connect();
  assert.equal(older.sent.length, 2);
});

void test("tracked work reads a missing Linear key from the host's not-configured answer with the Linear config key", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  tracked.deliver(JSON.stringify({ type: "error", requestId: tracked.requestId(), code: "not-configured", message: "Linear is not connected", configKey: "sidecar.linear" }));
  assert.deepEqual(tracked.reader.read(), { kind: "failed", failure: "no-linear", last: null });
});

void test("tracked work refuses an invalid, mismatched or oversized reply and passes on frames that are not its own", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const sample = trackedWorkSamplePage();
  const failureOf = (reply: (requestId: string) => string) => {
    const tracked = connectedTrackedWork();
    tracked.deliver(reply(tracked.requestId()));
    const reading = tracked.reader.read();
    return reading.kind === "failed" ? reading.failure : reading.kind;
  };
  assert.equal(failureOf((requestId) => trackedReply(requestId, sample)), "ready");
  assert.equal(failureOf((requestId) => trackedReply(requestId, { ...sample, readAt: "yesterday" })), "invalid");
  assert.equal(failureOf((requestId) => trackedReply(requestId, "{")), "invalid");
  assert.equal(failureOf((requestId) => trackedReply(requestId, trackedWorkSamplePage("muse"))), "invalid");
  const padded = (text: string) => `${text.slice(0, -1)},"padding":"${"界".repeat(Math.ceil(MAX_TRACKED_WORK_REPLY_BYTES / 3))}"}`;
  assert.ok(padded(trackedReply("x", sample)).length < MAX_TRACKED_WORK_REPLY_BYTES);
  assert.equal(failureOf((requestId) => padded(trackedReply(requestId, sample))), "oversized");
  assert.equal(failureOf((requestId) => padded(trackedError(requestId, "internal"))), "oversized");

  const tracked = connectedTrackedWork();
  const large = JSON.stringify({ type: "usage.snapshot", requestId: "web-usage-1", snapshot: "u".repeat(MAX_TRACKED_WORK_REPLY_BYTES) });
  assert.equal(tracked.deliver(large), false);
  assert.equal(tracked.deliver(trackedError("web-usage-1", "internal")), false);
  assert.equal(tracked.reader.read().kind, "loading");
});

void test("CAI-5559: a page from a newer server still shows, without the sections and fields this page does not know", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const sample = trackedWorkSamplePage();
  const newer = JSON.parse(JSON.stringify({ ...sample, notSetUp: ["keel", "deploys"] })) as {
    sources: { github: Record<string, unknown> };
    selection: { detail: { pullRequests: [Record<string, unknown>] } };
  };
  newer.sources.github.noAccess = "none";
  newer.selection.detail.pullRequests[0].futureField = "A value";
  const tracked = connectedTrackedWork();
  tracked.deliver(trackedReply(tracked.requestId(), newer));
  assert.deepEqual(tracked.reader.read(), { kind: "ready", page: { ...sample, notSetUp: ["keel"] }, selecting: false });
});

void test("CAI-5530: a connection that acknowledged slices reads a summary, one that did not reads the page, and each new connection decides again", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork(() => 0, true);
  assert.equal(tracked.sent.some((payload) => payload.includes('"tracked-work.page.get"')), false);
  const summary = JSON.stringify({ ...summaryPage("tracker"), request: select(null), future: true });
  tracked.deliver(JSON.stringify({ type: "tracked-work.summary.snapshot", requestId: lastSent(tracked.sent, "tracked-work.summary.get").requestId, summary }));
  assert.equal(tracked.reader.read().kind, "ready", "a summary from a newer server with an unknown key still shows");
  tracked.disconnect();
  tracked.connect(undefined, false);
  assert.match(tracked.sent.at(-1) ?? "", /"type":"tracked-work.page.get"/u);
});

void test("CAI-5530: a slice read resolves with the slice that echoes it and fails on anything else, a disconnect, a missed deadline or an unacknowledged capability", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const request = { directors: { scope: "all" }, project: "tracker", list: "completed", revision: COMPLETED_REVISION } as const;
  const failed = { kind: "failed" };
  const none = connectedTrackedWork();
  assert.deepEqual(await none.reader.readSlice(request), failed);
  assert.equal(none.sent.some((payload) => payload.includes("slice.get")), false, "nothing is sent without the capability");
  let clock = 0;
  const tracked = connectedTrackedWork(() => clock, true);
  const result = { kind: "completed", rows: [], nextCursor: null };
  const ask = () => [tracked.reader.readSlice(request), lastSent(tracked.sent, "tracked-work.slice.get").requestId] as const;
  const answer = (requestId: string, echo: unknown) => tracked.deliver(JSON.stringify({
    type: "tracked-work.slice.snapshot", requestId, slice: JSON.stringify({ request: echo, readAt: "2026-12-06T13:00:00Z", result }),
  }));
  let [read, id] = ask();
  answer(id, { ...request, project: "muse" });
  assert.deepEqual(await read, failed, "a slice for another request is refused");
  [read, id] = ask();
  answer(id, request);
  assert.deepEqual(await read, result);
  [read, id] = ask();
  clock = TRACKED_WORK_REQUEST_DEADLINE_MS;
  answer(id, request);
  assert.deepEqual(await read, failed, "a reply that settles after the deadline is refused");
  clock = 0;
  [read, id] = ask();
  tracked.deliver(trackedError(id, "not-configured"));
  assert.deepEqual(await read, failed);
  [read] = ask();
  tracked.disconnect();
  assert.deepEqual(await read, failed);
  tracked.connect(undefined, true);
  [read] = ask();
  context.mock.timers.tick(TRACKED_WORK_REQUEST_DEADLINE_MS);
  assert.deepEqual(await read, failed);
});

void test("CAI-5530: a slice read is refused while another selection is pending, and a selection change ends the reads in flight", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork(() => 0, true);
  const summary = JSON.stringify({ ...summaryPage("tracker"), request: select(null) });
  tracked.deliver(JSON.stringify({ type: "tracked-work.summary.snapshot", requestId: lastSent(tracked.sent, "tracked-work.summary.get").requestId, summary }));
  const request = { directors: { scope: "all" }, project: "tracker", list: "completed", revision: COMPLETED_REVISION } as const;
  const inFlight = tracked.reader.readSlice(request);
  tracked.reader.select(select("muse"));
  assert.deepEqual(await stillPending(inFlight), { kind: "failed" }, "the selection change ended the read in flight");
  const sent = tracked.sent.length;
  assert.deepEqual(await tracked.reader.readSlice(request), { kind: "failed" });
  assert.equal(tracked.sent.length, sent, "the page still showing the old project asks for nothing more");
});

void test("CAI-7088: a slice read is refused from a failed read or a disconnect until the project's read answers", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork(() => 0, true);
  const summaryId = () => lastSent(tracked.sent, "tracked-work.summary.get").requestId;
  const answer = () => tracked.deliver(JSON.stringify({ type: "tracked-work.summary.snapshot", requestId: summaryId(), summary: JSON.stringify({ ...summaryPage("tracker"), request: select(null) }) }));
  const request = { directors: { scope: "all" }, project: "tracker", list: "completed", revision: COMPLETED_REVISION } as const;
  const slicesSent = () => tracked.sent.filter((payload) => payload.includes('"tracked-work.slice.get"')).length;
  const ask = () => { const before = slicesSent(); void tracked.reader.readSlice(request); return slicesSent() - before; };
  answer();
  assert.equal(ask(), 1, "the summary is current");
  tracked.reader.refresh();
  tracked.deliver(trackedError(summaryId(), "internal"));
  tracked.reader.refresh();
  assert.equal(ask(), 0, "read again after a failure");
  answer();
  assert.equal(ask(), 1);
  tracked.disconnect();
  tracked.connect(undefined, true);
  assert.equal(ask(), 0, "read again after a reconnect");
  answer();
  assert.equal(ask(), 1);
});

void test("a changed selection keeps the shown page, drops the earlier reply and shows only the newer one", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  const first = trackedWorkSamplePage();
  tracked.deliver(trackedReply(tracked.requestId(), first));
  tracked.reader.select(select("muse"));
  const museId = tracked.requestId();
  assert.deepEqual(tracked.reader.read(), { kind: "ready", page: first, selecting: true });
  tracked.reader.select(select("installer"));
  tracked.reader.select(select("installer"));
  assert.equal(tracked.sent.length, 3, "the same selection again sends nothing");
  assert.equal(tracked.deliver(trackedReply(museId, trackedWorkSamplePage("muse"))), true);
  assert.deepEqual(tracked.reader.read(), { kind: "ready", page: first, selecting: true });
  tracked.deliver(trackedReply(tracked.requestId(), trackedWorkSamplePage("installer")));
  const shown = tracked.reader.read();
  assert.equal(shown.kind === "ready" && !shown.selecting && shown.page.request.project, "installer");
  tracked.reader.select({ directors: { scope: "unassigned" }, project: "installer" });
  assert.deepEqual(tracked.reader.read(), { kind: "loading" }, "another director scope never shows the last scope's page");
});

/** The project a reading shows, with its read time and the rail's length. */
function shownOf(reading: TrackedWorkReading) {
  const page = reading.kind === "ready" ? reading.page : reading.kind === "loading" ? null : reading.last;
  return page === null ? null : { project: page.selection.kind === "project" ? page.selection.detail.itemId : null, asked: page.request.project, readAt: page.readAt, rail: page.rail.length };
}
const readAt = (project: string | null, hour: number) => ({ ...trackedWorkSamplePage(project), readAt: `2026-12-06T${hour}:00:00.000Z` });

void test("CAI-7088: a project read before shows its last content with its own read time under the newest rail, online and offline", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  const answer = (page: TrackedWorkPage) => tracked.deliver(trackedReply(tracked.requestId(), page));
  const first = readAt(null, 10);
  assert.ok(first.selection.kind === "project");
  const { itemId } = first.selection.detail;
  answer(first);
  tracked.reader.select(select("muse"));
  const newest = readAt("muse", 11);
  answer({ ...newest, rail: newest.rail.filter((entry) => entry.itemId !== "installer") });
  const again = { project: itemId, asked: itemId, readAt: first.readAt, rail: newest.rail.length - 1 };
  tracked.reader.select(select(itemId));
  assert.deepEqual([tracked.reader.read().kind, shownOf(tracked.reader.read())], ["ready", again], "the default project is found by its own ID");
  assert.equal(tracked.sent.length, 3, "and it is read again");
  tracked.reader.select(select("antigravity"));
  assert.equal(shownOf(tracked.reader.read())?.readAt, newest.readAt, "a project not read yet has the newest page behind it");
  tracked.disconnect();
  tracked.reader.select(select(itemId));
  assert.deepEqual([tracked.reader.read().kind, shownOf(tracked.reader.read())], ["disconnected", again]);
});

void test("CAI-7088: a request without a project shows what is kept of the rail's first row, read by its own ID before, and of the next row once that one is removed", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  const [first, second] = trackedWorkSamplePage().rail.map((entry) => entry.itemId);
  assert.ok(first && second);
  for (const project of [first, second]) {
    tracked.reader.select(select(project));
    tracked.deliver(trackedReply(tracked.requestId(), trackedWorkSamplePage(project)));
  }
  tracked.reader.select(select(null));
  assert.equal(shownOf(tracked.reader.read())?.project, first);
  tracked.deliver(trackedReply(tracked.requestId(), trackedWorkSamplePage()));
  const removal = tracked.reader.remove(first);
  tracked.deliver(JSON.stringify({ type: "tracked-work.removed", requestId: lastSent(tracked.sent, "tracked-work.remove").requestId, removed: true, itemIds: [first] }));
  await removal;
  assert.equal(shownOf(tracked.reader.read())?.project, second);
});

void test("CAI-7088: a failed read of a new selection never passes the old project off as it, and selecting it again reads", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  const first = { ...trackedWorkSamplePage("tracker"), freeLanes: { kind: "known" as const, count: 3 } };
  tracked.reader.select(select("tracker"));
  tracked.deliver(trackedReply(tracked.requestId(), first));
  tracked.reader.select(select("muse"));
  tracked.deliver(trackedError(tracked.requestId(), "internal"));
  const failed = tracked.reader.read();
  assert.deepEqual([failed.kind, shownOf(failed)?.asked], ["failed", "tracker"], "the kept page names its own selection");
  const sent = tracked.sent.length;
  tracked.reader.select(select("muse"));
  assert.equal(tracked.sent.length, sent + 1);
  tracked.reader.select(select("muse"));
  assert.equal(tracked.sent.length, sent + 1, "one click, one read");
  const retried = tracked.reader.read();
  assert.ok(retried.kind === "ready" && retried.selecting, "the failure leaves the screen");
  assert.deepEqual(retried.page.freeLanes, { kind: "unknown" }, "free lanes from before the failure are not current");
  tracked.deliver(trackedError(tracked.requestId(), "validation-failed"));
  tracked.reader.select(select("tracker"));
  assert.deepEqual(tracked.reader.read(), { kind: "loading" }, "a refused reply drops every kept project, and its failure stays with its selection");
});

void test("CAI-7088: a kept project is forgotten once it leaves the rail or is removed, and all are with another host, another scope or a closed page", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const visit = () => {
    const tracked = connectedTrackedWork();
    for (const project of ["tracker", "muse"]) {
      tracked.reader.select(select(project));
      tracked.deliver(trackedReply(tracked.requestId(), trackedWorkSamplePage(project)));
    }
    return tracked;
  };
  const keeps = (tracked: ReturnType<typeof visit>) => {
    tracked.reader.select(select("tracker"));
    return shownOf(tracked.reader.read())?.project === "tracker";
  };
  /** Another page read under the rail as it is now, so only a kept project can bring "tracker" back. */
  const readMuse = (tracked: ReturnType<typeof visit>) => {
    tracked.reader.select(select("muse"));
    tracked.deliver(trackedReply(tracked.requestId(), trackedWorkSamplePage("muse")));
  };
  assert.equal(keeps(visit()), true);
  const unlisted = visit();
  const muse = trackedWorkSamplePage("muse");
  unlisted.reader.refresh();
  unlisted.deliver(trackedReply(unlisted.requestId(), { ...muse, rail: muse.rail.filter((entry) => entry.itemId !== "tracker") }));
  assert.equal(keeps(unlisted), false, "it left the rail");
  const removed = visit();
  const removal = removed.reader.remove("tracker");
  removed.deliver(JSON.stringify({ type: "tracked-work.removed", requestId: lastSent(removed.sent, "tracked-work.remove").requestId, removed: true, itemIds: ["tracker"] }));
  await removal;
  assert.equal(keeps(removed), false, "it was removed");
  const otherHost = visit();
  otherHost.disconnect();
  otherHost.connect("node-b");
  readMuse(otherHost);
  assert.equal(keeps(otherHost), false, "another host");
  const otherScope = visit();
  otherScope.reader.select({ directors: { scope: "unassigned" }, project: "muse" });
  readMuse(otherScope);
  assert.equal(keeps(otherScope), false, "another scope");
  const closed = visit();
  closed.leave();
  closed.reader.activate();
  readMuse(closed);
  assert.equal(keeps(closed), false, "a closed page");
});

void test("a transient failure keeps the last page and its read time, and access denial clears it", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const tracked = connectedTrackedWork(() => now);
  const page = trackedWorkSamplePage();
  tracked.deliver(trackedReply(tracked.requestId(), page));
  tracked.reader.refresh();
  now = TRACKED_WORK_REQUEST_DEADLINE_MS;
  context.mock.timers.tick(TRACKED_WORK_REQUEST_DEADLINE_MS);
  assert.deepEqual(tracked.reader.read(), { kind: "failed", failure: "transient", last: page }, "no answer by the deadline");
  tracked.reader.refresh();
  tracked.deliver(trackedReply(tracked.requestId(), page));
  assert.equal(tracked.reader.read().kind, "ready");
  tracked.reader.refresh();
  const late = trackedReply(tracked.requestId(), page);
  now = 2 * TRACKED_WORK_REQUEST_DEADLINE_MS;
  tracked.deliver(late);
  assert.deepEqual(tracked.reader.read(), { kind: "failed", failure: "transient", last: page }, "an answer at the deadline");
  tracked.reader.refresh();
  tracked.deliver(trackedError(tracked.requestId(), "unauthorized"));
  assert.deepEqual(tracked.reader.read(), { kind: "failed", failure: "denied", last: null });
});

void test("a late error settles as a missed deadline, never as a refusal", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const tracked = connectedTrackedWork(() => now);
  const page = trackedWorkSamplePage();
  tracked.deliver(trackedReply(tracked.requestId(), page));
  for (const code of ["unauthorized", "unknown-message-type"]) {
    tracked.reader.refresh();
    now += TRACKED_WORK_REQUEST_DEADLINE_MS;
    tracked.deliver(trackedError(tracked.requestId(), code));
    assert.deepEqual(tracked.reader.read(), { kind: "failed", failure: "transient", last: page }, code);
  }
  const sent = tracked.sent.length;
  tracked.reader.refresh();
  assert.equal(tracked.sent.length, sent + 1, "a late refusal does not stop refresh");
});

void test("a director scope change while offline shows Disconnected, and before the first connection shows loading", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  tracked.deliver(trackedReply(tracked.requestId(), trackedWorkSamplePage()));
  tracked.disconnect();
  tracked.reader.select({ directors: { scope: "unassigned" }, project: null });
  assert.deepEqual(tracked.reader.read(), { kind: "disconnected", last: null });
  const fresh = createTrackedWorkReader(() => true);
  fresh.reader.activate();
  fresh.reader.select({ directors: { scope: "unassigned" }, project: null });
  assert.deepEqual(fresh.reader.read(), { kind: "loading" });
});

void test("a refused reconnect stays denied through close, a scope change and a reopened page, and reads nothing until a hello", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = createFleetHelloHarness();
  const { trackedWork, callbacks } = harness.bridge;
  const access = () => trackedWorkAccess(harness.source.snapshot().transport.state, false);
  let release = trackedWork.activate();
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  callbacks.onMessage({ data: trackedReply(trackedRequestIdOf(harness.sentPayloads), trackedWorkSamplePage()) } as MessageEvent);
  callbacks.onClose({} as CloseEvent);
  openFleetHello(harness);
  callbacks.onMessage({ data: JSON.stringify({ type: "error", code: "access-assertion-invalid", message: "Your Cloudflare sign-in was not accepted." }) } as MessageEvent);
  assert.equal(access(), "denied");
  release();
  assert.deepEqual(trackedWork.read(), { kind: "loading" }, "the page stops the reader, which drops the last page");
  callbacks.onClose({} as CloseEvent);
  const sent = harness.sentPayloads.length;
  trackedWork.select({ directors: { scope: "unassigned" }, project: null });
  trackedWork.refresh();
  openFleetHello(harness);
  assert.equal(access(), "denied", "a scope change, a reopened page and a new socket keep the denial");
  assert.equal(harness.sentPayloads.filter((payload) => payload.includes('"tracked-work.page.get"')).length, 1);
  assert.ok(harness.sentPayloads.length > sent, "the new socket sent its hello");
  acknowledgeFleetHello(harness);
  assert.equal(access(), "open");
  release = trackedWork.activate();
  assert.match(harness.sentPayloads.at(-1) ?? "", /tracked-work\.page\.get.*unassigned/u);
  release();
});

void test("a confirmed Access expiry stops tracked work, drops its last page and leaves reconnect on", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let expired = false;
  const probe = Promise.withResolvers<SidecarReachability>();
  const harness = createFleetHelloHarness(undefined, {
    probeReachabilityRef: { current: () => probe.promise },
    signInExpiry: createSignInExpiryGuard((next = true) => { expired = next; }),
  });
  const { trackedWork, callbacks } = harness.bridge;
  const access = () => trackedWorkAccess(harness.source.snapshot().transport.state, expired);
  let release = trackedWork.activate();
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const page = trackedWorkSamplePage();
  callbacks.onMessage({ data: trackedReply(trackedRequestIdOf(harness.sentPayloads), page) } as MessageEvent);
  callbacks.onClose({} as CloseEvent);
  for (const error of [new Event("error"), new Event("error"), new Event("error")]) callbacks.onError(error);
  probe.resolve("sign-in-expired");
  await new Promise((wake) => setImmediate(wake));
  assert.equal(access(), "expired");
  release();
  assert.deepEqual(trackedWork.read(), { kind: "loading" }, "the page stops the reader, which drops the last page");
  const sent = harness.sentPayloads.length;
  trackedWork.select({ directors: { scope: "unassigned" }, project: null });
  assert.equal(harness.sentPayloads.length, sent);
  assert.equal(harness.closeState.intentionalCloseCount, 0, "expiry never closes the socket for good");
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  assert.equal(access(), "open", "an authenticated hello ends the expiry");
  release = trackedWork.activate();
  assert.match(harness.sentPayloads.at(-1) ?? "", /tracked-work\.page\.get/u);
  release();
});

void test("a same-host reconnect while the first read is pending asks again and never shows the first reply", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = createFleetHelloHarness();
  const { trackedWork, callbacks } = harness.bridge;
  const release = trackedWork.activate();
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const firstId = trackedRequestIdOf(harness.sentPayloads);
  callbacks.onClose({} as CloseEvent);
  assert.deepEqual(trackedWork.read(), { kind: "disconnected", last: null });
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const secondId = trackedRequestIdOf(harness.sentPayloads);
  assert.notEqual(secondId, firstId);
  assert.deepEqual(trackedWork.read(), { kind: "loading" });
  callbacks.onMessage({ data: trackedReply(firstId, trackedWorkSamplePage()) } as MessageEvent);
  assert.deepEqual(trackedWork.read(), { kind: "loading" });
  const page = trackedWorkSamplePage();
  callbacks.onMessage({ data: trackedReply(secondId, page) } as MessageEvent);
  assert.deepEqual(trackedWork.read(), { kind: "ready", page, selecting: false });
  release();
});

void test("a reconnect to another host clears the last host's tracked work page before its first read", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = createFleetHelloHarness();
  const { trackedWork, callbacks } = harness.bridge;
  const release = trackedWork.activate();
  openFleetHello(harness);
  acknowledgeFleetHello(harness, "node-a");
  callbacks.onMessage({ data: trackedReply(trackedRequestIdOf(harness.sentPayloads), trackedWorkSamplePage()) } as MessageEvent);
  callbacks.onClose({} as CloseEvent);
  openFleetHello(harness);
  acknowledgeFleetHello(harness, "node-b");
  callbacks.onMessage({ data: trackedError(trackedRequestIdOf(harness.sentPayloads), "internal") } as MessageEvent);
  assert.deepEqual(trackedWork.read(), { kind: "failed", failure: "transient", last: null });
  release();
});

void test("tracked work shares the authenticated socket, keeps its last page through a disconnect and reads again on reconnect", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = createFleetHelloHarness();
  const { trackedWork, callbacks } = harness.bridge;
  const release = trackedWork.activate();
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const page: TrackedWorkPage = trackedWorkSamplePage();
  callbacks.onMessage({ data: trackedReply(trackedRequestIdOf(harness.sentPayloads), page) } as MessageEvent);
  assert.deepEqual(trackedWork.read(), { kind: "ready", page, selecting: false });
  trackedWork.refresh();
  const late = trackedReply(trackedRequestIdOf(harness.sentPayloads), page);
  callbacks.onClose({} as CloseEvent);
  assert.deepEqual(trackedWork.read(), { kind: "disconnected", last: page });
  callbacks.onMessage({ data: late } as MessageEvent);
  assert.deepEqual(trackedWork.read(), { kind: "disconnected", last: page });
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  const fresh = { ...page, readAt: "2026-12-06T14:00:00Z" };
  callbacks.onMessage({ data: trackedReply(trackedRequestIdOf(harness.sentPayloads), fresh) } as MessageEvent);
  assert.deepEqual(trackedWork.read(), { kind: "ready", page: fresh, selecting: false });
  assert.deepEqual(harness.protocolErrors, []);
  release();
});

void test("CAI-5522: a removal acknowledged, then a disconnect before the fresh page, leaves the removed project out of the disconnected view", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  const page = trackedWorkSamplePage();
  assert.ok(page.selection.kind === "project");
  const gone = page.selection.detail.itemId;
  tracked.deliver(trackedReply(tracked.requestId(), page));
  const removal = tracked.reader.remove(gone);
  const { requestId } = lastSent(tracked.sent, "tracked-work.remove");
  assert.equal(tracked.deliver(JSON.stringify({ type: "tracked-work.removed", requestId, removed: true, itemIds: [gone] })), true);
  assert.deepEqual(await removal, [gone]);
  tracked.disconnect();
  const view = tracked.reader.read();
  assert.ok(view.kind === "disconnected" && view.last !== null);
  assert.deepEqual(view.last.rail.map((entry) => entry.itemId), page.rail.map((entry) => entry.itemId).filter((itemId) => itemId !== gone), "the other projects stay");
  assert.equal(view.last.selection.kind, "none", "no detail for the removed project");
});

void test("removing the final project clears both cached source indicators before a refresh timeout", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const tracked = connectedTrackedWork(() => now);
  const sample = trackedWorkSamplePage();
  assert.ok(sample.selection.kind === "project");
  const gone = sample.selection.detail.itemId;
  const connected = { state: "connected", oldestConfirmedAt: sample.readAt, lastReadAt: sample.readAt, failedOrUnread: 0 } as const;
  const page = { ...sample, rail: sample.rail.filter(({ itemId }) => itemId === gone), sources: { linear: connected, github: connected } };
  assert.equal(page.rail.length, 1);
  tracked.deliver(trackedReply(tracked.requestId(), page));
  const removal = tracked.reader.remove(gone);
  const { requestId } = lastSent(tracked.sent, "tracked-work.remove");
  tracked.deliver(JSON.stringify({ type: "tracked-work.removed", requestId, removed: true, itemIds: [gone] }));
  assert.deepEqual(await removal, [gone]);
  now = TRACKED_WORK_REQUEST_DEADLINE_MS;
  context.mock.timers.tick(TRACKED_WORK_REQUEST_DEADLINE_MS);
  const view = tracked.reader.read();
  assert.ok(view.kind === "failed" && view.failure === "transient" && view.last !== null);
  assert.deepEqual(view.last.rail, []);
  assert.equal(view.last.selection.kind, "none");
  const empty = { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 0 };
  assert.deepEqual(view.last.sources, { linear: empty, github: empty });
});

void test("CAI-5428: naming an orchestrator reads the page again once saved or unanswered, and a refusal or a lost connection before sending reads nothing", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  tracked.deliver(trackedReply(tracked.requestId(), trackedWorkSamplePage()));
  const reads = () => tracked.sent.filter((payload) => payload.includes('"tracked-work.page.get"')).length;
  const answer = (reply: object) => tracked.deliver(JSON.stringify({ ...reply, requestId: lastSent(tracked.sent, "tracked-work.orchestrator.set").requestId }));
  const saved = tracked.reader.setOrchestrator("tracker", "providers-orch");
  const { requestId, ...message } = lastSent(tracked.sent, "tracked-work.orchestrator.set");
  assert.deepEqual(message, { type: "tracked-work.orchestrator.set", version: "1", itemId: "tracker", name: "providers-orch" });
  answer({ type: "tracked-work.orchestrator.saved", itemId: "tracker" });
  assert.deepEqual([await saved, reads()], ["saved", 2]);
  const refused = tracked.reader.setOrchestrator("tracker", null);
  assert.equal(answer({ type: "error", code: "unauthorized", message: "denied" }), true);
  assert.deepEqual([await refused, reads()], ["refused", 2]);
  const unanswered = tracked.reader.setOrchestrator("tracker", null);
  context.mock.timers.tick(TRACKED_WORK_REQUEST_DEADLINE_MS);
  assert.deepEqual([await unanswered, reads()], ["unknown", 3]);
  tracked.disconnect();
  assert.equal(await tracked.reader.setOrchestrator("tracker", null), "refused");
  assert.match(requestId, /^web-tracked-orchestrator-/u);
});

void test("naming an orchestrator carries roleMissing as saved-role-missing and still refreshes the page", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  tracked.deliver(trackedReply(tracked.requestId(), trackedWorkSamplePage()));
  const reads = () => tracked.sent.filter((payload) => payload.includes('"tracked-work.page.get"')).length;
  const saved = tracked.reader.setOrchestrator("tracker", "saved-lane");
  const sent = lastSent(tracked.sent, "tracked-work.orchestrator.set");
  tracked.deliver(JSON.stringify({ type: "tracked-work.orchestrator.saved", requestId: sent.requestId, itemId: "tracker", roleMissing: true }));
  assert.deepEqual([await saved, reads()], ["saved-role-missing", 2]);
});

void test("setting a project workflow reads the page again once saved or unanswered, keeps a refusal reason, and refuses unsent when offline", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  tracked.deliver(trackedReply(tracked.requestId(), trackedWorkSamplePage()));
  const reads = () => tracked.sent.filter((payload) => payload.includes('"tracked-work.page.get"')).length;
  const answer = (reply: object) => tracked.deliver(JSON.stringify({ ...reply, requestId: lastSent(tracked.sent, "tracked-work.workflow.set").requestId }));
  const repo = { kind: "repository", repository: "example/repo" } as const;
  const saved = tracked.reader.setWorkflow("tracker", repo);
  const { requestId, ...message } = lastSent(tracked.sent, "tracked-work.workflow.set");
  assert.deepEqual(message, { type: "tracked-work.workflow.set", version: "1", itemId: "tracker", value: JSON.stringify(repo) });
  answer({ type: "tracked-work.workflow.saved", itemId: "tracker" });
  assert.deepEqual([await saved, reads()], [{ kind: "saved" }, 2]);
  const refused = tracked.reader.setWorkflow("tracker", repo);
  assert.equal(answer({ type: "error", code: "validation-failed", message: "bad repository", fieldPath: "repository" }), true);
  assert.deepEqual([await refused, reads()], [{ kind: "refused", reason: "bad repository", fieldPath: "repository" }, 2]);
  const unanswered = tracked.reader.setWorkflow("tracker", null);
  assert.equal((lastSent(tracked.sent, "tracked-work.workflow.set") as { value?: string | null }).value, null);
  context.mock.timers.tick(TRACKED_WORK_REQUEST_DEADLINE_MS);
  assert.deepEqual([await unanswered, reads()], [{ kind: "unknown" }, 3]);
  tracked.disconnect();
  assert.deepEqual(await tracked.reader.setWorkflow("tracker", null), { kind: "refused", reason: null, fieldPath: null });
  assert.match(requestId, /^web-tracked-workflow-/u);
});

void test("CAI-6971: a board read outlives a change of selection, and ends with null on an error reply, a lost connection or a left page", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const tracked = connectedTrackedWork();
  const list = { readAt: "2026-12-25T18:06:00.000Z", unreadable: [], skipped: [], projects: [], stops: [], damaged: [], damagedLeftOut: 0 };
  const sentId = () => lastSent(tracked.sent, "tracked-work.slice.get").requestId;
  const answered = tracked.reader.readBoard("muse");
  assert.deepEqual(JSON.parse(lastSent(tracked.sent, "tracked-work.slice.get").request), { list: "board", project: "muse" });
  tracked.reader.select(select("nova"));
  tracked.deliver(JSON.stringify({ type: "tracked-work.slice.snapshot", requestId: sentId(), slice: JSON.stringify(list) }));
  assert.deepEqual(await answered, list);
  const refused = tracked.reader.readBoard();
  tracked.deliver(trackedError(sentId(), "internal"));
  assert.equal(await refused, null);
  const lost = tracked.reader.readBoard();
  tracked.disconnect();
  assert.equal(await lost, null);
  tracked.connect();
  const left = tracked.reader.readBoard();
  tracked.leave();
  assert.equal(await left, null);
});
void test("a planned host update is visible immediately during a browser drop", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const source = new LiveFleetSource();
  source.setTransportState("live");
  source.receive({ type: "update.notice", state: "begins" });
  source.setTransportState("down");
  assert.equal(visibleTransportNotice(source.snapshot().transport), "Updating");
});

void test("a browser drop withdraws actions and refuses a prompt before the notice appears", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const harness = createFleetHelloHarness();
  openFleetHello(harness);
  acknowledgeFleetHello(harness);
  harness.bridge.callbacks.onMessage(new MessageEvent("message", { data: JSON.stringify({
    type: "agent.feed.status", nodeId: "node-a", status: "feed-available", actionCapabilities: ["transcript.read"],
  }) }));
  harness.bridge.callbacks.onClose({} as CloseEvent);
  const sentBefore = harness.sentPayloads.length;
  assert.deepEqual(harness.source.snapshot().feeds[0]?.actionCapabilities, []);
  assert.equal(harness.bridge.sendPrompt({ nodeId: "node-a", sessionId: "session-a" }, 1, "hello"), false);
  assert.equal(harness.sentPayloads.length, sentBefore);
  assert.equal(visibleTransportNotice(harness.source.snapshot().transport), null);
});

void test("the fleet picture follows fresh rows and remains through repeated drops", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const original = new FixtureFleetSource("allLive").snapshot();
  const agents = original.agents.filter((agent) => ["atlas-orch", "billing-webhooks", "lattice-orch"].includes(agent.id))
    .map((agent) => ({ ...agent, occurrenceId: `occurrence-${agent.id}`, assignment: "question" as const, questionId: `question-${agent.id}` }));
  const source = new LiveFleetSource({ initialSnapshot: { ...original, agents, feeds: original.feeds.map((feed) => ({ ...feed, actionCapabilities: ["cancel"] })) }, requireInputInference: true, monotonicNow: () => Date.now() });
  source.setNegotiatedVersion(PROTOCOL_VERSION_MAX);
  source.setTransportState("live");
  const bridge = createLiveFleetSocketBridge(source, { sendRef: { current: () => false }, closeForReconnectRef: { current: () => undefined } });
  const published: ReturnType<LiveFleetSource["snapshot"]>[] = [];
  source.subscribe((snapshot) => published.push(snapshot));
  bridge.callbacks.onClose({} as CloseEvent); source.receive({ type: "update.notice", state: "ended" });
  assert.deepEqual([published[0]?.transport.state, published[0]?.feeds.find((feed) => feed.machine === "orbit")?.actionCapabilities, published[0]?.agents[0]?.inputUnknownReason], ["down", [], "inference-unavailable"]);
  assert.equal(source.snapshot().display?.agents.find((agent) => agent.id === "atlas-orch")?.questionId, "question-atlas-orch");
  context.mock.timers.tick(2_000);
  source.beginTransportRecovery();
  source.setNegotiatedVersion(PROTOCOL_VERSION_MAX);
  source.setTransportState("live");
  assert.equal(source.snapshot().agents.find((agent) => agent.id === "atlas-orch")?.questionId, null);
  source.receive({ type: "agent.state", nodeId: "orbit", agentId: "atlas-orch", name: "atlas-orch", sessionId: "session-atlas-orch",
    paneId: "pane-atlas-orch", parentAgentId: null, occurrenceId: "occurrence-atlas-orch", questionId: null, state: "waiting" });
  assert.equal(source.snapshot().display?.agents.find((agent) => agent.id === "atlas-orch")?.questionId, null);
  source.markTransportUnavailable();
  assert.equal(source.snapshot().display?.agents.find((agent) => agent.id === "atlas-orch")?.assignment, "waiting");
  source.beginTransportRecovery(); source.setNegotiatedVersion(PROTOCOL_VERSION_MAX); source.setTransportState("live");
  source.receive({ type: "agent.state", nodeId: "orbit", agentId: "atlas-orch", name: "atlas-orch", sessionId: "session-atlas-orch",
    paneId: "pane-atlas-orch", parentAgentId: null, occurrenceId: "occurrence-atlas-orch", questionId: null, state: "waiting" });
  const secondIndex = agents.findIndex((agent) => agent.id === "billing-webhooks");
  assert.deepEqual([source.snapshot().display?.agents[secondIndex]?.id, source.snapshot().display?.agents[secondIndex]?.questionId,
    source.snapshot().display?.agents[secondIndex]?.assignment, source.snapshot().display?.feeds.find((feed) => feed.machine === "orbit")?.actionCapabilities, source.snapshot().feeds.find((feed) => feed.machine === "orbit")?.actionCapabilities], ["billing-webhooks", "question-billing-webhooks", "question", ["cancel"], []]);
  source.receive({ type: "agent.state", nodeId: "orbit", agentId: "billing-webhooks", name: "billing-webhooks", sessionId: "session-billing-webhooks", paneId: "pane-billing-webhooks", parentAgentId: null, occurrenceId: "occurrence-billing-webhooks", questionId: null, state: "waiting" });
  assert.deepEqual([source.snapshot().display?.agents[secondIndex]?.assignment, source.snapshot().display?.heldMachines.includes("orbit")], ["waiting", true]);
  source.receive({ type: "agent.gone", nodeId: "orbit", agentId: "billing-webhooks", sessionId: "session-billing-webhooks",
    paneId: "pane-billing-webhooks", occurrenceId: "occurrence-billing-webhooks", reason: "pane-closed" });
  assert.deepEqual([source.snapshot().display?.heldMachines.includes("orbit"), source.snapshot().display?.agents.some((agent) => agent.id === "billing-webhooks")], [true, false]);
  source.receive({ type: "agent.feed.status", nodeId: "orbit", status: "feed-available" });
  assert.deepEqual(needsYouForDisplay(source.snapshot()).map((item) => [item.id, item.stale]), [["lattice-orch", false]]);
  source.receive({ type: "agent.state", nodeId: "orbit", agentId: "atlas-orch", name: "atlas-orch", sessionId: "session-atlas-orch",
    paneId: "pane-atlas-orch", parentAgentId: null, occurrenceId: "occurrence-atlas-orch", questionId: "question-two", state: "question" });
  source.markTransportUnavailable();
  assert.equal(source.snapshot().display?.agents.find((agent) => agent.id === "atlas-orch")?.questionId, "question-two");
  const unavailable = new LiveFleetSource({ initialSnapshot: { ...original, agents } });
  unavailable.markTransportUnavailable(); unavailable["beginFeedRecovery"]("orbit");
  unavailable.receive({ type: "agent.state", nodeId: "orbit", agentId: "atlas-orch", name: "atlas-orch", sessionId: "session-atlas-orch", paneId: "pane-atlas-orch", parentAgentId: null, occurrenceId: "occurrence-atlas-orch", questionId: null, state: "waiting" });
  assert.equal(unavailable.snapshot().display?.agents.find((agent) => agent.id === "atlas-orch")?.questionId, "question-atlas-orch");
  unavailable.receive({ type: "agent.feed.status", nodeId: "orbit", status: "feed-unavailable" });
  assert.equal(unavailable.snapshot().display?.feeds.find((feed) => feed.machine === "orbit")?.feed, "unreachable");
  unavailable.receive({ type: "agent.feed.status", nodeId: "orbit", status: "feed-available" }); assert.equal(unavailable.snapshot().agents.find((agent) => agent.id === "atlas-orch")?.questionId, null);
});

void test("a long drop holds the picture until five seconds after reconnect", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const original = new FixtureFleetSource("allLive").snapshot();
  const agents = original.agents.map((agent) => agent.id === "atlas-orch"
    ? { ...agent, assignment: "question" as const, questionId: "question-atlas-orch" } : agent.id === "lattice-orch" ? { ...agent, feed: "dropped" as const, assignment: "question" as const, questionId: "question-lattice-orch" } : agent);
  const source = new LiveFleetSource({ initialSnapshot: { ...original, agents }, requireInputInference: true, monotonicNow: () => Date.now() });
  source.setNegotiatedVersion(PROTOCOL_VERSION_MAX);
  source.markTransportUnavailable();
  assert.deepEqual(needsYouForDisplay(source.snapshot()).map((item) => [item.id, item.stale]), [["atlas-orch", false], ["lattice-orch", true]]);
  context.mock.timers.tick(5_000);
  assert.equal(source.snapshot().transport.noticeDelay, "finished");
  assert.equal(needsYouForDisplay(source.snapshot()).find((item) => item.id === "atlas-orch")?.stale, true);
  context.mock.timers.tick(15_000);
  assert.equal(source.snapshot().display?.agents.find((agent) => agent.id === "atlas-orch")?.questionId, "question-atlas-orch");
  source.beginTransportRecovery(); source.setNegotiatedVersion(PROTOCOL_VERSION_MAX); source.setTransportState("live");
  context.mock.timers.tick(4_999);
  assert.notEqual(source.snapshot().display, undefined);
  context.mock.timers.tick(1);
  assert.equal(source.snapshot().display, undefined);
  assert.equal(source.snapshot().agents.find((agent) => agent.id === "atlas-orch")?.questionId, null);
});

void test("a second drop keeps the first notice clock and cancels reconnect cleanup", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const source = new LiveFleetSource({ initialSnapshot: new FixtureFleetSource("allLive").snapshot(), monotonicNow: () => Date.now() });
  source.markTransportUnavailable(); context.mock.timers.tick(2_000);
  assert.equal(visibleTransportNotice(source.snapshot().transport), null);
  source.beginTransportRecovery(); source.setTransportState("live"); context.mock.timers.tick(1_000);
  source.markTransportUnavailable(); context.mock.timers.tick(1_999);
  assert.equal(visibleTransportNotice(source.snapshot().transport), null);
  context.mock.timers.tick(1);
  assert.match(visibleTransportNotice(source.snapshot().transport) ?? "", /^transport down/u);
  context.mock.timers.tick(18_000); assert.notEqual(source.snapshot().display, undefined);
  source.beginTransportRecovery(); source.setTransportState("live");
  for (const feed of source.snapshot().feeds) source.receive({ type: "agent.feed.status", nodeId: feed.machine, status: "feed-available" });
  assert.equal(source.snapshot().display, undefined);
  source.markTransportUnavailable(); context.mock.timers.tick(4_999);
  assert.equal(visibleTransportNotice(source.snapshot().transport), null);
  context.mock.timers.tick(1); assert.match(visibleTransportNotice(source.snapshot().transport) ?? "", /^transport down/u);
});

void test("a signed-out close does not hold a fleet picture", () => {
  const original = new FixtureFleetSource("allLive").snapshot();
  const source = new LiveFleetSource({ initialSnapshot: { ...original, agents: original.agents.map((agent) => agent.id === "atlas-orch" ? { ...agent, assignment: "question", questionId: "question-atlas-orch" } : agent) }, requireInputInference: true });
  source.setNegotiatedVersion(PROTOCOL_VERSION_MAX);
  source.markTransportUnavailable(); source.beginTransportRecovery(); source.setNegotiatedVersion(PROTOCOL_VERSION_MAX); source.setTransportState("live");
  const bridge = createLiveFleetSocketBridge(source, { sendRef: { current: () => false }, closeForReconnectRef: { current: () => undefined } }, undefined, undefined, () => false);
  bridge.callbacks.onClose({ code: 1008, reason: "signed-out" } as CloseEvent);
  assert.equal(source.snapshot().display, undefined);
  assert.equal(source.snapshot().agents.find((agent) => agent.id === "atlas-orch")?.questionId, null);
});

void test("held needs-you rows use their last reading time when known", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let observedAt = "2027-01-01T20:00:00.000Z";
  const original = new FixtureFleetSource("allLive").snapshot();
  const agents = original.agents.map((agent) => ["atlas-orch", "lattice-orch"].includes(agent.id)
    ? { ...agent, occurrenceId: `occurrence-${agent.id}`, assignment: "question" as const, questionId: `question-${agent.id}` } : agent);
  const source = new LiveFleetSource({ initialSnapshot: { ...original, agents }, now: () => observedAt, monotonicNow: () => Date.now() });
  source.receive({ type: "agent.state", nodeId: "orbit", agentId: "atlas-orch", name: "atlas-orch", sessionId: "session-atlas-orch", paneId: "pane-atlas-orch", parentAgentId: null, occurrenceId: "occurrence-atlas-orch", questionId: "question-atlas-orch", state: "question" });
  observedAt = "2027-01-01T20:05:00.000Z";
  source.markTransportUnavailable(); context.mock.timers.tick(5_000);
  assert.deepEqual(needsYouForDisplay(source.snapshot()).filter((item) => ["atlas-orch", "lattice-orch"].includes(item.id)).map((item) => [item.id, item.asOf]), [["atlas-orch", "2027-01-01T20:00:00.000Z"], ["lattice-orch", null]]);
});

void test("list display grace keeps each drop deadline across reconnects", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const source = new LiveFleetSource({ initialSnapshot: new FixtureFleetSource("allLive").snapshot(), monotonicNow: () => Date.now() });
  source.markTransportUnavailable();
  const first = source.snapshot().transport.displayGrace?.drop;
  assert.ok(typeof first === "number");
  context.mock.timers.tick(4_000);
  source.beginTransportRecovery(); source.setTransportState("live");
  context.mock.timers.tick(500);
  source.markTransportUnavailable();
  const second = source.snapshot().transport.displayGrace?.drop;
  assert.ok(typeof second === "number");
  assert.notEqual(second, first);
  const cases = [{ held: first, atFirstDeadline: false }, { held: second, atFirstDeadline: true }];
  context.mock.timers.tick(500);
  for (const entry of cases) assert.equal(source.snapshot().transport.displayGrace?.active.includes(entry.held), entry.atFirstDeadline);
  context.mock.timers.tick(4_500);
  assert.deepEqual(source.snapshot().transport.displayGrace?.active, []);
  source.reset();
});

void test("a signed-out close clears the list display grace", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const source = new LiveFleetSource({ initialSnapshot: new FixtureFleetSource("allLive").snapshot(), monotonicNow: () => Date.now() });
  source.markTransportUnavailable();
  const originalDrop = source.snapshot().transport.displayGrace?.drop;
  assert.notEqual(originalDrop, undefined);
  source.markTransportUnavailable(false);
  assert.equal(source.snapshot().transport.displayGrace, undefined);
  source.setTransportState("live");
  source.markTransportUnavailable();
  assert.notEqual(source.snapshot().transport.displayGrace?.drop, originalDrop);
  source.reset();
  const empty = new LiveFleetSource({ initialSnapshot: { agents: [], feeds: [], departures: [], transport: { state: "live", since: null, reason: null } }, monotonicNow: () => Date.now() });
  empty.markTransportUnavailable();
  let publications = 0;
  empty.subscribe(() => { publications += 1; });
  empty.markTransportUnavailable(false);
  assert.equal(publications, 1);
  assert.equal(empty.snapshot().transport.displayGrace, undefined);
  empty.reset();
});

void test("lists hold their own loss deadline and preserve fresh empty values", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const source = new LiveFleetSource({ initialSnapshot: new FixtureFleetSource("allLive").snapshot(), monotonicNow: () => Date.now() });
  const groups = new DisplayHold<readonly string[]>();
  const terminals = new DisplayHold<readonly string[]>();
  const asks = new DisplayHold<number>();
  const transport = () => source.snapshot().transport;
  groups.read(["group"], transport()); terminals.read(["terminal"], transport()); asks.read(0, transport());
  source.markTransportUnavailable();
  assert.deepEqual(groups.read(undefined, transport()), { value: ["group"], held: true });
  assert.deepEqual(terminals.read(undefined, transport()), { value: ["terminal"], held: true });
  assert.deepEqual(asks.read(undefined, transport()), { value: 0, held: true });
  context.mock.timers.tick(4_000);
  source.beginTransportRecovery(); source.setTransportState("live");
  assert.deepEqual(terminals.read([], transport()), { value: [], held: false });
  context.mock.timers.tick(500);
  source.markTransportUnavailable();
  assert.deepEqual(groups.read(undefined, transport()), { value: ["group"], held: true });
  assert.deepEqual(terminals.read(undefined, transport()), { value: [], held: true });
  context.mock.timers.tick(500);
  assert.deepEqual(groups.read(undefined, transport()), { value: undefined, held: false });
  assert.deepEqual(terminals.read(undefined, transport()), { value: [], held: true });
  assert.deepEqual(asks.read(undefined, transport()), { value: undefined, held: false });
  context.mock.timers.tick(4_500);
  assert.deepEqual(terminals.read(undefined, transport()), { value: undefined, held: false });
  source.reset();
});
