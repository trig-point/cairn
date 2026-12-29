import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";

import { parseClientMessage, JOIN_REQUESTS_CAPABILITY, LEASE_RENEW_CAPABILITY, PROMPT_ATTACHMENTS_CAPABILITY } from "@cairn/contract";
import type {
  HelloAckMessage,
  ServerMessage,
} from "@cairn/contract";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  TRANSPORT_DROP_CAPABILITY,
} from "@cairn/contract/protocol";

import {
  classifyClientHelloTransportFailure,
  createClientHelloExchange,
  parseServerMessageFrame,
  type ClientHelloFailure,
} from "../src/features/transport/hello.ts";
import { probeLoginCredential } from "../src/features/transport/loginProbe.ts";
import { createSidecarSocketProtocols } from "../src/features/transport/sidecar.ts";
import {
  useSidecarSocket,
  type SidecarSocketFailure,
  type UseSidecarSocketResult,
} from "../src/features/transport/hooks/useSidecarSocket.ts";

const clientVersions = {
  min: PROTOCOL_VERSION_MIN,
  max: PROTOCOL_VERSION_MAX,
};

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
    this.callbacks.delete(timerId);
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

  get pendingCount(): number {
    return this.callbacks.size;
  }
}

interface HelloHarness {
  readonly exchange: ReturnType<typeof createClientHelloExchange>;
  readonly failures: ClientHelloFailure[];
  readonly sentPayloads: string[];
  readonly authenticatedCount: () => number;
  readonly closeCount: () => number;
  readonly timer: FakeHelloTimer;
}

function createHelloHarness(options: {
  send?: (payload: string) => boolean;
  sendResult?: boolean;
  onAuthenticated?: (send: (payload: string) => boolean) => boolean;
} = {}): HelloHarness {
  const sentPayloads: string[] = [];
  const failures: ClientHelloFailure[] = [];
  const timer = new FakeHelloTimer();
  let authenticatedCallCount = 0;
  let closeCallCount = 0;
  const exchange = createClientHelloExchange({
    send: options.send ?? ((payload: string): boolean => {
      sentPayloads.push(payload);
      return options.sendResult ?? true;
    }),
    markAuthenticated: () => true,
    onAuthenticated: (send) => {
      authenticatedCallCount += 1;
      return options.onAuthenticated?.(send) ?? true;
    },
    closeForReconnect: () => {
      closeCallCount += 1;
    },
    onFailure: (failure) => failures.push(failure),
    setTimeout: (callback, delayMs) => timer.setTimeout(callback, delayMs),
    clearTimeout: (timerId) => timer.clearTimeout(timerId),
  });
  return {
    exchange,
    failures,
    sentPayloads,
    authenticatedCount: () => authenticatedCallCount,
    closeCount: () => closeCallCount,
    timer,
  };
}

function acknowledgementFor(
  harness: HelloHarness,
  overrides: Partial<HelloAckMessage> = {},
): ReturnType<typeof parseServerMessageFrame> {
  const helloPayload = JSON.parse(harness.sentPayloads[0] ?? "null") as {
    requestId: string;
  };
  return parseServerMessageFrame(JSON.stringify({
    type: "hello.ack",
    requestId: helloPayload.requestId,
    protocolVersion: PROTOCOL_VERSION_MAX,
    protocolVersions: clientVersions,
    capabilities: [],
    ownerId: "owner-hello",
    ...overrides,
  }));
}

void test("sends the client hello with the contract protocol range", () => {
  const harness = createHelloHarness();

  assert.equal(harness.exchange.start(), true);
  const helloPayload = JSON.parse(harness.sentPayloads[0] ?? "null") as {
    readonly type: string;
    readonly requestId: string;
    readonly protocolVersions: typeof clientVersions;
    readonly capabilities: string[];
  };
  assert.deepEqual(helloPayload, {
    type: "hello",
    requestId: helloPayload.requestId,
    protocolVersions: clientVersions,
    // Test contract corrected because: CAI-2351 has the browser offer prompt images in its hello.
    capabilities: [PROMPT_ATTACHMENTS_CAPABILITY, JOIN_REQUESTS_CAPABILITY, "fleet.join.answer", "fleet.join.answer.role", "agent.kind.gemini", LEASE_RENEW_CAPABILITY, "update.notice", "local-sign-in-list"],
  });
  assert.deepEqual(harness.failures, []);
  assert.deepEqual(harness.closeCount(), 0);
  assert.deepEqual(harness.timer.delays, [5_000]);
});

void test("closes after every pre-authentication failure", () => {
  const failureCases: Array<{
    readonly name: string;
    readonly sendResult?: boolean;
    readonly message?: ServerMessage | ((harness: HelloHarness) => ServerMessage);
    readonly invokeFailure?: boolean;
    readonly expectedFailure: ClientHelloFailure["type"];
  }> = [
    {
      name: "hello send failure",
      sendResult: false,
      expectedFailure: "send-failure",
    },
    {
      name: "ack request mismatch",
      message: {
        type: "hello.ack",
        requestId: "other-request",
        protocolVersion: PROTOCOL_VERSION_MAX,
        protocolVersions: clientVersions,
        capabilities: [],
        ownerId: "owner-hello",
      },
      expectedFailure: "malformed-ack",
    },
    {
      name: "version below client range",
      message: (harness) => acknowledgementFor(harness, {
        protocolVersion: PROTOCOL_VERSION_MIN - 1,
        protocolVersions: { min: PROTOCOL_VERSION_MIN - 1, max: PROTOCOL_VERSION_MIN - 1 },
      }),
      expectedFailure: "version-mismatch",
    },
    {
      name: "version outside the advertised range",
      message: (harness) => acknowledgementFor(harness, {
        protocolVersions: { min: PROTOCOL_VERSION_MAX + 1, max: PROTOCOL_VERSION_MAX + 2 },
      }),
      expectedFailure: "version-mismatch",
    },
    {
      name: "unauthorized server error",
      message: {
        type: "error",
        code: "unauthorized",
        message: "token rejected",
      },
      expectedFailure: "credential-refusal",
    },
    {
      name: "other server error",
      message: {
        type: "error",
        code: "not-implemented",
        message: "hello is unavailable",
      },
      expectedFailure: "server-refusal",
    },
    {
      name: "non-acknowledgement frame before acknowledgement",
      message: {
        type: "pane.output",
        full: true,
        geometry: { width: 80, height: 24 },
        epochReason: "resubscribe",
        paneId: "pane-1",
        epoch: 1,
        sequence: 1,
        data: "bG93",
      },
      expectedFailure: "malformed-ack",
    },
    {
      name: "parse failure",
      invokeFailure: true,
      expectedFailure: "parse-failed",
    },
  ];

  for (const failureCase of failureCases) {
    const harness = createHelloHarness(
      failureCase.sendResult === undefined ? {} : { sendResult: failureCase.sendResult },
    );
    if (failureCase.sendResult === false) {
      assert.equal(harness.exchange.start(), false, failureCase.name);
    } else {
      assert.equal(harness.exchange.start(), true, failureCase.name);
    }
    if (failureCase.invokeFailure === true) {
      harness.exchange.fail({
        type: "parse-failed",
        error: new Error("invalid sidecar frame"),
      });
    } else if (failureCase.message !== undefined) {
      const message = typeof failureCase.message === "function"
        ? failureCase.message(harness)
        : failureCase.message;
      harness.exchange.handleMessage(message);
    }

    assert.equal(harness.failures.length, 1, failureCase.name);
    assert.equal(harness.failures[0]?.type, failureCase.expectedFailure, failureCase.name);
    assert.equal(harness.closeCount(), 1, failureCase.name);
  }
});

void test("classifies surfaced HTTP upgrade refusals as credential failures", () => {
  const statusFailure = classifyClientHelloTransportFailure(
    Object.assign(new Error("WebSocket upgrade rejected"), { status: 403 }),
  );
  assert.equal(statusFailure.type, "credential-refusal");

  const messageFailure = classifyClientHelloTransportFailure(
    new Error("Unexpected server response: 401"),
  );
  assert.equal(messageFailure.type, "credential-refusal");

  const networkFailure = classifyClientHelloTransportFailure(
    new Error("connect ECONNREFUSED 127.0.0.1:8420"),
  );
  assert.equal(networkFailure.type, "transport-failed");
});

void test("an explicit upgrade refusal bypasses the opaque reachability gate", () => {
  const harness = createSidecarHookHarness();
  try {
    harness.render();
    const socket = harness.sockets[0];
    assert.ok(socket);
    socket.emitOpen();
    socket.emitError(new Error("Unexpected server response: 401"));
    assert.equal(harness.failures.length, 1);
    assert.equal(harness.failures[0]?.type, "transport-failed");
    assert.equal(harness.render().status, "closed");
  } finally {
    harness.dispose();
  }
});

// Node has no CloseEvent global; this provides the same code and reason fields as the browser.

void test("builds the sidecar auth protocol list from UTF-8 token bytes", () => {
  const token = "opaque-token-✓";
  assert.deepEqual(createSidecarSocketProtocols(token), [
    "cairn-auth-v1",
    `cairn-token.${Buffer.from(token, "utf8").toString("base64url")}`,
  ]);
  assert.deepEqual(createSidecarSocketProtocols(undefined), ["cairn-auth-v1"]);
  assert.deepEqual(createSidecarSocketProtocols(token, "the-sign-in"), ["cairn-auth-v1", "cairn.sign-in.the-sign-in"], "the host takes one credential");
});

type HookCleanup = () => void;

interface HookStateSlot {
  kind: "effect" | "memo" | "ref" | "state";
  value: unknown;
  dependencies?: readonly unknown[];
  cleanup: HookCleanup | undefined;
}

interface ReactClientInternals {
  H: unknown;
}

const reactClientInternals = (React as unknown as Record<string, unknown>)[
  "__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE"
] as ReactClientInternals;

class FakeBrowserSocket {
  readyState = 0;
  closeCallCount = 0;
  readonly sentPayloads: string[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly url: string;
  readonly protocols: string | string[] | undefined;

  constructor(
    url: string,
    protocols: string | string[] | undefined,
  ) {
    this.url = url;
    this.protocols = protocols;
  }

  send(payload: string): void {
    this.sentPayloads.push(payload);
  }

  close(): void {
    this.closeCallCount += 1;
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.(this.event("open"));
  }

  emitError(error: Event | Error = this.event("error")): void {
    this.onerror?.(error as Event);
  }

  emitClose(): void {
    this.readyState = 3;
    this.onclose?.(this.event("close") as unknown as CloseEvent);
  }

  emitMessage(data: string): void {
    const messageEvent = { data, target: this } as unknown as MessageEvent;
    this.onmessage?.(messageEvent);
  }

  private event(type: string): Event {
    const event = new Event(type);
    Object.defineProperty(event, "currentTarget", { configurable: true, value: this });
    Object.defineProperty(event, "target", { configurable: true, value: this });
    return event;
  }
}

void test("accepts a credential only after the probe hello acknowledgement", async () => {
  const socket = new FakeBrowserSocket("ws://127.0.0.1:1/ws", []);
  const protocols: string[] = [];
  const resultPromise = probeLoginCredential({
    url: socket.url,
    token: "fixture-token-accepted",
    environment: {
      createSocket: (url, socketProtocols) => {
        assert.equal(url, socket.url);
        protocols.push(...socketProtocols);
        return socket as unknown as WebSocket;
      },
    },
  });

  socket.emitOpen();
  const helloPayload = JSON.parse(socket.sentPayloads[0] ?? "null") as { requestId: string };
  socket.emitMessage(JSON.stringify({
    type: "hello.ack",
    requestId: helloPayload.requestId,
    protocolVersion: PROTOCOL_VERSION_MAX,
    protocolVersions: clientVersions,
    capabilities: [],
    ownerId: "owner-hello",
  }));

  assert.deepEqual(await resultPromise, { accepted: true });
  assert.deepEqual(protocols, [
    "cairn-auth-v1",
    `cairn-token.${Buffer.from("fixture-token-accepted", "utf8").toString("base64url")}`,
  ]);
  assert.equal(socket.closeCallCount, 1);
});

void test("returns the sidecar refusal reason without accepting the credential", async () => {
  const socket = new FakeBrowserSocket("ws://127.0.0.1:1/ws", []);
  const resultPromise = probeLoginCredential({
    url: socket.url,
    token: "fixture-token-refused",
    environment: {
      createSocket: () => socket as unknown as WebSocket,
    },
  });

  socket.emitOpen();
  const helloPayload = JSON.parse(socket.sentPayloads[0] ?? "null") as { requestId: string };
  socket.emitMessage(JSON.stringify({
    type: "error",
    requestId: helloPayload.requestId,
    code: "unauthorized",
    message: "fixture credential rejected",
  }));

  const result = await resultPromise;
  assert.equal(result.accepted, false);
  if (result.accepted) {
    throw new Error("credential refusal unexpectedly returned an accepted result");
  }
  assert.equal(result.failure.type, "credential-refusal");
  assert.equal(result.failure.error.message, "The sidecar refused this sign-in (unauthorized).");
  assert.equal(socket.closeCallCount, 1);
});

interface SidecarHookHarness {
  readonly sockets: FakeBrowserSocket[];
  readonly failures: SidecarSocketFailure[];
  readonly timer: FakeHookTimer;
  render: () => UseSidecarSocketResult;
  dispose: () => void;
}

class FakeHookTimer {
  private nextTimerId = 1;
  private currentTime = 0;
  private readonly callbacks = new Map<number, { callback: () => void; runAt: number }>();

  setTimeout(callback: () => void, delayMs: number): number {
    const timerId = this.nextTimerId;
    this.nextTimerId += 1;
    this.callbacks.set(timerId, {
      callback,
      runAt: this.currentTime + Math.max(0, delayMs),
    });
    return timerId;
  }

  clearTimeout(timerId: number): void {
    this.callbacks.delete(timerId);
  }

  tick(durationMs: number): void {
    const targetTime = this.currentTime + durationMs;
    while (true) {
      const dueEntry = [...this.callbacks.entries()]
        .filter(([, timer]) => timer.runAt <= targetTime)
        .sort((firstEntry, secondEntry) => firstEntry[1].runAt - secondEntry[1].runAt)[0];
      if (dueEntry === undefined) {
        break;
      }
      const [timerId, timer] = dueEntry;
      this.callbacks.delete(timerId);
      this.currentTime = timer.runAt;
      timer.callback();
    }
    this.currentTime = targetTime;
  }
}

function dependenciesChanged(
  previousDependencies: readonly unknown[] | undefined,
  nextDependencies: readonly unknown[] | undefined,
): boolean {
  if (previousDependencies === undefined || nextDependencies === undefined) {
    return true;
  }
  if (previousDependencies.length !== nextDependencies.length) {
    return true;
  }
  return nextDependencies.some((dependency, dependencyIndex) => (
    !Object.is(dependency, previousDependencies[dependencyIndex])
  ));
}

function createSidecarHookHarness(): SidecarHookHarness {
  const sockets: FakeBrowserSocket[] = [];
  const failures: SidecarSocketFailure[] = [];
  const timer = new FakeHookTimer();
  const hookSlots: HookStateSlot[] = [];
  let hookIndex = 0;
  let pendingEffects: Array<() => void> = [];
  let latestResult: UseSidecarSocketResult | undefined;

  const getSlot = (kind: HookStateSlot["kind"], initialValue: unknown): HookStateSlot => {
    const existingSlot = hookSlots[hookIndex];
    if (existingSlot === undefined) {
      const createdSlot: HookStateSlot = { kind, value: initialValue, cleanup: undefined };
      hookSlots[hookIndex] = createdSlot;
      hookIndex += 1;
      return createdSlot;
    }
    assert.equal(existingSlot.kind, kind);
    hookIndex += 1;
    return existingSlot;
  };

  const dispatcher = {
    useRef: (initialValue: unknown): { current: unknown } => {
      const slot = getSlot("ref", { current: initialValue });
      return slot.value as { current: unknown };
    },
    useMemo: <TValue,>(factory: () => TValue, dependencies: readonly unknown[]): TValue => {
      const slot = getSlot("memo", undefined);
      if (slot.dependencies === undefined || dependenciesChanged(slot.dependencies, dependencies)) {
        slot.value = factory();
        slot.dependencies = dependencies;
      }
      return slot.value as TValue;
    },
    useCallback: <TCallback,>(callback: TCallback, dependencies: readonly unknown[]): TCallback => (
      dispatcher.useMemo(() => callback, dependencies)
    ),
    useState: <TValue,>(initialValue: TValue | (() => TValue)): readonly [
      TValue,
      (nextValue: TValue | ((previousValue: TValue) => TValue)) => void,
    ] => {
      const resolvedInitialValue = typeof initialValue === "function"
        ? (initialValue as () => TValue)()
        : initialValue;
      const slot = getSlot("state", resolvedInitialValue);
      const setValue = (
        nextValue: TValue | ((previousValue: TValue) => TValue),
      ): void => {
        const currentValue = slot.value as TValue;
        slot.value = typeof nextValue === "function"
          ? (nextValue as (previousValue: TValue) => TValue)(currentValue)
          : nextValue;
      };
      return [slot.value as TValue, setValue];
    },
    useEffect: (effect: () => HookCleanup | undefined, dependencies: readonly unknown[]): void => {
      const slot = getSlot("effect", undefined);
      if (slot.dependencies !== undefined && !dependenciesChanged(slot.dependencies, dependencies)) {
        return;
      }
      const previousCleanup = slot.cleanup;
      slot.dependencies = dependencies;
      pendingEffects.push(() => {
        previousCleanup?.();
        slot.cleanup = effect();
      });
    },
  };

  const originalWebSocketDescriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalSetTimeoutDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setTimeout");
  const originalClearTimeoutDescriptor = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout");
  class TestWebSocket extends FakeBrowserSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols);
      sockets.push(this);
    }
  }
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    value: TestWebSocket,
    writable: true,
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: globalThis,
    writable: true,
  });
  Object.defineProperty(globalThis, "setTimeout", {
    configurable: true,
    value: (callback: () => void, delayMs: number): number => timer.setTimeout(callback, delayMs),
    writable: true,
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    configurable: true,
    value: (timerId: number): void => timer.clearTimeout(timerId),
    writable: true,
  });

  const render = (): UseSidecarSocketResult => {
    hookIndex = 0;
    pendingEffects = [];
    const previousDispatcher = reactClientInternals.H;
    reactClientInternals.H = dispatcher;
    try {
      latestResult = useSidecarSocket({
        url: "/socket",
        token: "opaque-token",
        reconnectDelayMs: 0,
        onFailure: (failure) => failures.push(failure),
      });
    } finally {
      reactClientInternals.H = previousDispatcher;
    }
    const effectsToRun = pendingEffects;
    pendingEffects = [];
    for (const runEffect of effectsToRun) {
      runEffect();
    }
    if (latestResult === undefined) {
      throw new Error("sidecar hook did not render");
    }
    return latestResult;
  };

  const dispose = (): void => {
    for (const slot of hookSlots) {
      slot.cleanup?.();
      slot.cleanup = undefined;
    }
    if (originalWebSocketDescriptor === undefined) {
      delete (globalThis as unknown as Record<string, unknown>).WebSocket;
    } else {
      Object.defineProperty(globalThis, "WebSocket", originalWebSocketDescriptor);
    }
    if (originalWindowDescriptor === undefined) {
      delete (globalThis as unknown as Record<string, unknown>).window;
    } else {
      Object.defineProperty(globalThis, "window", originalWindowDescriptor);
    }
    if (originalSetTimeoutDescriptor === undefined) {
      delete (globalThis as unknown as Record<string, unknown>).setTimeout;
    } else {
      Object.defineProperty(globalThis, "setTimeout", originalSetTimeoutDescriptor);
    }
    if (originalClearTimeoutDescriptor === undefined) {
      delete (globalThis as unknown as Record<string, unknown>).clearTimeout;
    } else {
      Object.defineProperty(globalThis, "clearTimeout", originalClearTimeoutDescriptor);
    }
  };

  return { sockets, failures, timer, render, dispose };
}

function helloAcknowledgementForSocket(socket: FakeBrowserSocket): string {
  const helloPayload = JSON.parse(socket.sentPayloads[0] ?? "null") as { requestId: string };
  return JSON.stringify({
    type: "hello.ack",
    requestId: helloPayload.requestId,
    protocolVersion: PROTOCOL_VERSION_MAX,
    protocolVersions: clientVersions,
    capabilities: [],
    ownerId: "owner-hello",
  });
}

void test("a reachable probe waits for one more opaque failure through useSidecarSocket", async () => {
  const harness = createSidecarHookHarness();
  const originalFetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const originalLocationDescriptor = Object.getOwnPropertyDescriptor(globalThis, "location");
  const harnessOrigin = `http://${["harness", "test"].join(".")}`;
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { origin: harnessOrigin, href: `${harnessOrigin}/` },
  });
  const probedUrls: string[] = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: (url: string): Promise<Response> => {
      probedUrls.push(url);
      return Promise.resolve(new Response("{\"status\":\"ok\"}", { status: 200 }));
    },
  });
  try {
    harness.render();
    for (let attemptIndex = 0; attemptIndex < 3; attemptIndex += 1) {
      const currentSocket = harness.sockets.at(-1);
      assert.ok(currentSocket);
      currentSocket.emitError();
      currentSocket.emitClose();
      harness.render();
      if (attemptIndex < 2) {
        harness.timer.tick(0);
        harness.render();
      }
    }

    // The verdict waits on the health probe, which a running sidecar answers.
    await new Promise((wake) => setImmediate(wake));
    const latestResult = harness.render();
    assert.deepEqual(probedUrls, [`${harnessOrigin}/healthz`]);
    assert.equal(harness.sockets.length, 3);
    assert.equal(latestResult.status, "reconnecting");
    harness.timer.tick(0);
    const postProbeSocket = harness.sockets.at(-1);
    assert.ok(postProbeSocket);
    postProbeSocket.emitError();
    postProbeSocket.emitClose();
    const refusedResult = harness.render();
    assert.equal(refusedResult.status, "closed");
    assert.deepEqual(harness.failures.at(-1), {
      type: "server-error",
      code: "unauthorized",
      message: "The connection was refused 4 times. Check the token.",
    });
  } finally {
    harness.dispose();
    for (const [name, descriptor] of [
      ["fetch", originalFetchDescriptor],
      ["location", originalLocationDescriptor],
    ] as const) {
      if (descriptor === undefined) {
        Reflect.deleteProperty(globalThis, name);
      } else {
        Object.defineProperty(globalThis, name, descriptor);
      }
    }
  }
});

void test("the terminal consumes a late connection report refusal", () => {
  const harness = createSidecarHookHarness();
  try {
    harness.render();
    const socket = harness.sockets[0]!;
    socket.emitOpen();
    const hello = parseClientMessage(JSON.parse(socket.sentPayloads[0] ?? "null"));
    assert.equal(hello.type, "hello");
    assert.ok(!hello.capabilities.includes(TRANSPORT_DROP_CAPABILITY));
    socket.emitMessage(helloAcknowledgementForSocket(socket));
    socket.emitMessage(JSON.stringify({
      type: "error", requestId: "transport-drop-released", code: "unauthorized", message: "late refusal",
    }));
    assert.deepEqual(harness.failures, []);
  } finally {
    harness.dispose();
  }
});

void test("reconnects after an authenticated socket emits a transport failure", () => {
  const harness = createSidecarHookHarness();
  try {
    harness.render();
    const firstSocket = harness.sockets[0];
    assert.ok(firstSocket);
    firstSocket.emitOpen();
    firstSocket.emitMessage(helloAcknowledgementForSocket(firstSocket));
    const authenticatedResult = harness.render();
    assert.equal(authenticatedResult.status, "authenticated");

    firstSocket.emitError();
    firstSocket.emitClose();
    assert.equal(harness.render().status, "reconnecting");
    harness.timer.tick(0);
    assert.equal(harness.render().status, "reconnecting");
    assert.equal(harness.sockets.length, 2);
    assert.deepEqual(harness.failures, [{ type: "transport-failed" }]);
  } finally {
    harness.dispose();
  }
});

void test("cancels an abandoned hello timer through useSidecarSocket", () => {
  const harness = createSidecarHookHarness();
  try {
    harness.render();
    const firstSocket = harness.sockets[0];
    assert.ok(firstSocket);
    firstSocket.emitOpen();
    firstSocket.emitClose();
    harness.render();
    harness.timer.tick(0);
    harness.render();

    const replacementSocket = harness.sockets[1];
    assert.ok(replacementSocket);
    replacementSocket.emitOpen();
    replacementSocket.emitMessage(helloAcknowledgementForSocket(replacementSocket));
    const authenticatedResult = harness.render();
    assert.equal(authenticatedResult.status, "authenticated");

    harness.timer.tick(5_000);
    const finalResult = harness.render();
    assert.deepEqual(harness.failures, []);
    assert.equal(finalResult.status, "authenticated");
    assert.equal(replacementSocket.readyState, 1);
  } finally {
    harness.dispose();
  }
});
