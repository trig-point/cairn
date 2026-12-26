import assert from "node:assert/strict";
import test from "node:test";

import type { ClientMessage } from "@cairn/contract";
import {
  CONNECT_HANDSHAKE_TIMEOUT_MS,
  createAgentSocketController,
  type AgentSocketEnvironment,
  type AgentSocketStatus,
} from "../src/features/transport/hooks/useAgentSocket.ts";
import {
  createPaneTerminalController,
  shouldForwardTerminalInput,
  type PaneTerminalController,
} from "../src/features/terminal/controller.ts";
import type { TerminalFrameApplication } from "../src/features/terminal/adapter.ts";
import {
  createPaneMachineState,
  visiblePaneSendFailure,
  type PaneConnectionConfig,
  type PaneMachineState,
} from "../src/features/terminal/state-machine.ts";

const paneConfig = {
  nodeId: "node-1",
  sessionId: "session-1",
  paneId: "pane-1",
} as const;

void test("refuses terminal data during a pane rerender until the controller catches up", () => {
  const nextPaneConfig = {
    nodeId: "node-2",
    sessionId: "session-2",
    paneId: "pane-2",
  } as const;
  const currentState = createPaneMachineState(paneConfig);
  const nextState = createPaneMachineState(nextPaneConfig);
  const deliveredInputs: string[] = [];
  const forwardInput = (
    state: PaneMachineState,
    callbackConfig: PaneConnectionConfig,
    input: string,
  ): void => {
    if (shouldForwardTerminalInput(state, callbackConfig)) {
      deliveredInputs.push(input);
    }
  };

  forwardInput(currentState, paneConfig, "\r");
  forwardInput(currentState, nextPaneConfig, "\x1b[B");
  forwardInput(nextState, nextPaneConfig, "\x03");

  assert.deepEqual(deliveredInputs, ["\r", "\x03"]);
});

class FakeTimer {
  private nextTimerId = 1;
  private readonly callbacks = new Map<number, () => void>();
  private readonly delays = new Map<number, number>();

  setTimeout(callback: () => void, delayMs: number): number {
    const timerId = this.nextTimerId;
    this.nextTimerId += 1;
    this.callbacks.set(timerId, callback);
    this.delays.set(timerId, delayMs);
    return timerId;
  }

  clearTimeout(timerId: number): void {
    this.callbacks.delete(timerId);
    this.delays.delete(timerId);
  }

  runNext(): void {
    const nextEntry = this.callbacks.entries().next();
    if (nextEntry.done) {
      throw new Error("No fake timer is pending");
    }
    const [timerId, callback] = nextEntry.value;
    this.callbacks.delete(timerId);
    this.delays.delete(timerId);
    callback();
  }

  get pendingCount(): number {
    return this.callbacks.size;
  }

  get pendingDelays(): number[] {
    return [...this.delays.values()];
  }
}

class FakePaneSocket {
  readyState = 0;
  closeCallCount = 0;
  readonly sentPayloads: string[] = [];
  onopen: (event: Event) => void = () => undefined;
  onmessage: (event: MessageEvent) => void = () => undefined;
  onerror: (event: Event) => void = () => undefined;
  onclose: (event: CloseEvent) => void = () => undefined;

  send(payload: unknown): void {
    this.sentPayloads.push(String(payload));
  }

  close(): void {
    this.closeCallCount += 1;
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen({} as Event);
  }

  emitClose(): void {
    this.readyState = 3;
    this.onclose({} as CloseEvent);
  }
}

interface SocketDrivenPaneHarness {
  readonly controller: PaneTerminalController;
  readonly socketController: ReturnType<typeof createAgentSocketController>;
  readonly timer: FakeTimer;
  readonly sockets: FakePaneSocket[];
  readonly statuses: AgentSocketStatus[];
}

function createSocketDrivenPaneHarness(options: {
  readonly reconnect?: boolean;
  readonly maxReconnectAttempts?: number;
} = {}): SocketDrivenPaneHarness {
  const timer = new FakeTimer();
  const sockets: FakePaneSocket[] = [];
  const statuses: AgentSocketStatus[] = [];
  const paneControllerRef: { current: PaneTerminalController | undefined } = {
    current: undefined,
  };
  let failNextAttachSend = true;
  const environment: AgentSocketEnvironment = {
    createSocket: () => {
      const socket = new FakePaneSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    setTimeout: (callback, delayMs) => timer.setTimeout(callback, delayMs),
    clearTimeout: (timerId) => timer.clearTimeout(timerId),
  };
  const socketControllerOptions = {
    url: "/socket",
    token: "opaque-token",
    reconnectDelayMs: 0,
    environment,
    onStatusChange: (status: AgentSocketStatus) => {
      statuses.push(status);
      if (status === "authenticated" && failNextAttachSend) {
        failNextAttachSend = false;
        const currentSocket = sockets.at(-1);
        if (currentSocket === undefined) {
          throw new Error("expected a socket during authentication");
        }
        currentSocket.readyState = 2;
      }
      if (status !== "authenticated") {
        paneControllerRef.current?.handle({ type: "socket-status", status });
      }
    },
    callbacks: {
      onAuthenticated: () => {
        paneControllerRef.current?.handle({ type: "socket-authenticated" });
      },
      onReconnectDisabled: () => {
        paneControllerRef.current?.handle({
          type: "socket-failure",
          failure: "reconnect-disabled",
        });
      },
      onReconnectExhausted: () => {
        paneControllerRef.current?.handle({
          type: "socket-failure",
          failure: "reconnect-exhausted",
        });
      },
    },
    ...(options.reconnect === undefined ? {} : { reconnect: options.reconnect }),
    ...(options.maxReconnectAttempts === undefined
      ? {}
      : { maxReconnectAttempts: options.maxReconnectAttempts }),
  };
  const socketController = createAgentSocketController(socketControllerOptions);
  const paneController = createPaneTerminalController({
    ...paneConfig,
    send: (message) => socketController.send(JSON.stringify(message)),
    closeForReconnect: () => socketController.closeForReconnect(),
    writeFrame: () => undefined,
    resetTerminal: () => undefined,
  });
  paneControllerRef.current = paneController;
  return { controller: paneController, socketController, timer, sockets, statuses };
}

function encodeText(text: string): string {
  return Buffer.from(text).toString("base64");
}

function createControllerHarness(send: (message: ClientMessage) => boolean = () => true): {
  readonly controller: PaneTerminalController;
  readonly sentMessages: ClientMessage[];
  readonly adapterCalls: string[];
  readonly closeCalls: number[];
} {
  const sentMessages: ClientMessage[] = [];
  const adapterCalls: string[] = [];
  const closeCalls: number[] = [];
  const controllerOptions = {
    ...paneConfig,
    send: (message: ClientMessage) => {
      sentMessages.push(message);
      return send(message);
    },
    writeFrame: (application: TerminalFrameApplication) => {
      const geometryLabel = application.geometry === undefined
        ? "no-resize"
        : `${application.geometry.width}x${application.geometry.height}`;
      const frameShape = application.reset ? "reset" : "append";
      adapterCalls.push(
        `write:${frameShape}:${geometryLabel}:${new TextDecoder().decode(application.bytes)}`,
      );
    },
    resetTerminal: () => {
      adapterCalls.push("reset");
    },
    closeForReconnect: () => {
      closeCalls.push(1);
    },
  };
  const controller = createPaneTerminalController(controllerOptions);
  return { controller, sentMessages, adapterCalls, closeCalls };
}

function attachRequestId(controller: PaneTerminalController): string {
  const activeAttachRequestId = controller.getState().activeAttachRequestId;
  if (activeAttachRequestId === undefined) {
    throw new Error("expected an active attach request");
  }
  return activeAttachRequestId;
}

void test("reconnects through a fake socket after an attach send failure", () => {
  const harness = createSocketDrivenPaneHarness();
  harness.socketController.start();
  const firstSocket = harness.sockets[0];
  assert.ok(firstSocket);
  firstSocket.emitOpen();
  assert.equal(harness.socketController.markAuthenticated(), true);
  assert.equal(firstSocket.closeCallCount, 1);
  assert.equal(harness.controller.getState().note, "attach-send-failed");

  firstSocket.emitClose();
  assert.equal(harness.controller.getState().connectionState, "backing-off");
  harness.timer.runNext();

  const secondSocket = harness.sockets[1];
  assert.ok(secondSocket);
  secondSocket.emitOpen();
  assert.equal(harness.socketController.markAuthenticated(), true);
  assert.deepEqual(
    secondSocket.sentPayloads.map((payload) => JSON.parse(payload) as ClientMessage),
    [{
      type: "pane.attach",
      requestId: "pane-1-attach-2",
      nodeId: "node-1",
      sessionId: "session-1",
      paneId: "pane-1",
    }],
  );
  assert.equal(harness.controller.getState().connectionState, "connecting");
  harness.socketController.dispose();
});

void test("a closed socket cannot leave a detach warning on the next pane", () => {
  const harness = createSocketDrivenPaneHarness({ reconnect: false });
  harness.socketController.start();
  const socket = harness.sockets[0];
  assert.ok(socket);
  socket.emitOpen();
  socket.emitClose();

  const transition = harness.controller.handle({
    type: "config-changed",
    config: { ...paneConfig, paneId: "pane-2" },
  });

  assert.equal(transition.commands[0]?.type, "detach");
  assert.equal(transition.state.paneId, "pane-2");
  assert.equal(transition.state.note, "detach-send-failed");
  assert.equal(visiblePaneSendFailure(transition.state), undefined);
  harness.socketController.dispose();
});

void test("switches panes with a reset before new bytes and fences old output", () => {
  const harness = createControllerHarness();
  let transition = harness.controller.handle({
    type: "socket-status",
    status: "authenticated",
  });
  const firstRequestId = attachRequestId(harness.controller);
  transition = harness.controller.handle({
    type: "server-message",
    message: {
      type: "pane.snapshot",
      full: true,
      geometry: { width: 80, height: 24 },
      epochReason: "resubscribe",
      requestId: firstRequestId,
      paneId: "pane-1",
      epoch: 1,
      sequence: 0,
      truncated: false,
      data: encodeText("A bytes"),
    },
  });
  assert.equal(transition.state.connectionState, "attached");

  const switchTransition = harness.controller.handle({
    type: "config-changed",
    config: {
      nodeId: "node-2",
      sessionId: "session-2",
      paneId: "pane-2",
    },
  });
  assert.deepEqual(
    switchTransition.commands.map((command) => command.type),
    ["detach", "reset-terminal", "attach"],
  );

  const callsBeforeLateOutput = [...harness.adapterCalls];
  const lateOutput = harness.controller.handle({
    type: "server-message",
    message: {
      type: "pane.output",
      full: true,
      geometry: { width: 80, height: 24 },
      epochReason: "resubscribe",
      paneId: "pane-1",
      epoch: 1,
      sequence: 1,
      data: encodeText("late A bytes"),
    },
  });
  assert.equal(lateOutput.state, switchTransition.state);
  assert.deepEqual(harness.adapterCalls, callsBeforeLateOutput);

  const secondRequestId = attachRequestId(harness.controller);
  const secondSnapshot = harness.controller.handle({
    type: "server-message",
    message: {
      type: "pane.snapshot",
      full: true,
      geometry: { width: 80, height: 24 },
      epochReason: "resubscribe",
      requestId: secondRequestId,
      paneId: "pane-2",
      epoch: 1,
      sequence: 0,
      truncated: false,
      data: encodeText("B bytes"),
    },
  });
  assert.equal(secondSnapshot.state.connectionState, "attached");
  assert.deepEqual(harness.adapterCalls, [
    "write:reset:80x24:A bytes",
    "reset",
    "write:reset:80x24:B bytes",
  ]);
  assert.deepEqual(harness.sentMessages.map((message) => message.type), [
    "pane.attach",
    "pane.detach",
    "pane.attach",
  ]);
});

void test("reconnectNow opens a socket without waiting for the backoff timer, restarts the attempt count, and drops a stalled socket", () => {
  const timer = new FakeTimer();
  const sockets: FakePaneSocket[] = [];
  const attempts: number[] = [];
  const socketController = createAgentSocketController({
    url: "/socket",
    token: "opaque-token",
    environment: {
      createSocket: () => sockets[sockets.push(new FakePaneSocket()) - 1] as unknown as WebSocket,
      setTimeout: (callback, delayMs) => timer.setTimeout(callback, delayMs),
      clearTimeout: (timerId) => timer.clearTimeout(timerId),
    },
    callbacks: { onReconnectAttempt: (attempt) => attempts.push(attempt) },
  });
  socketController.start();
  sockets[0]?.emitClose();
  timer.runNext();
  sockets[1]?.emitClose();
  assert.deepEqual([attempts, timer.pendingCount], [[1, 2], 1]);
  socketController.reconnectNow();
  assert.deepEqual([sockets.length, timer.pendingDelays], [3, [CONNECT_HANDSHAKE_TIMEOUT_MS]]);
  socketController.reconnectNow();
  assert.deepEqual([sockets.length, sockets[2]?.closeCallCount], [4, 1]);
  sockets[2]?.emitClose();
  assert.deepEqual([timer.pendingDelays, attempts], [[CONNECT_HANDSHAKE_TIMEOUT_MS], [1, 2]]);
});

void test("reconnectNow declines after a deliberate close and reports that it opened a socket otherwise", () => {
  const timer = new FakeTimer();
  const sockets: FakePaneSocket[] = [];
  const socketController = createAgentSocketController({
    url: "/socket",
    token: "opaque-token",
    environment: {
      createSocket: () => sockets[sockets.push(new FakePaneSocket()) - 1] as unknown as WebSocket,
      setTimeout: (callback, delayMs) => timer.setTimeout(callback, delayMs),
      clearTimeout: (timerId) => timer.clearTimeout(timerId),
    },
    callbacks: {},
  });
  socketController.start();
  assert.equal(socketController.reconnectNow(), true);
  socketController.close();
  assert.deepEqual([socketController.reconnectNow(), sockets.length], [false, 2]);
});
