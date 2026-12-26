import assert from "node:assert/strict";
import test from "node:test";

import {
  CONNECT_HANDSHAKE_TIMEOUT_MS,
  createAgentSocketController,
  type AgentSocketStatus,
} from "../src/features/transport/hooks/useAgentSocket.ts";

/** A socket the test opens, errors or closes by hand; `close()` only starts closing, like a browser socket on a dead edge. */
class StallableSocket {
  readyState = 0;
  closeCalls = 0;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;

  close(): void {
    this.closeCalls += 1;
    this.readyState = 2;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }

  fail(): void {
    this.onerror?.(new Event("error"));
  }

  finishClose(): void {
    this.readyState = 3;
    this.onclose?.(new Event("close") as CloseEvent);
  }
}

interface PendingTimer {
  readonly callback: () => void;
  readonly delayMs: number;
}

function setup(options: Pick<Parameters<typeof createAgentSocketController>[0], "maxReconnectAttempts" | "reporter" | "reportTransport"> = {}) {
  const sockets: StallableSocket[] = [];
  const statuses: AgentSocketStatus[] = [];
  const closes: Array<CloseEvent | undefined> = [];
  const timers = new Map<number, PendingTimer>();
  let nextTimer = 0;
  const controller = createAgentSocketController({
    url: "ws://127.0.0.1:1/ws",
    token: "test-token",
    reconnectDelayMs: 1_000,
    ...options,
    onStatusChange: (status) => statuses.push(status),
    callbacks: { onClose: (event) => closes.push(event) },
    environment: {
      createSocket: () => {
        const socket = new StallableSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
      setTimeout: (callback, delayMs) => {
        timers.set(++nextTimer, { callback, delayMs });
        return nextTimer;
      },
      clearTimeout: (id) => { timers.delete(id); },
    },
  });
  const pending = (delayMs: number): number => [...timers.values()].filter((timer) => timer.delayMs === delayMs).length;
  /** Fires every pending timer with this delay, as a stepped clock reaching it would. */
  const fire = (delayMs: number): void => {
    for (const [id, timer] of [...timers]) {
      if (timer.delayMs !== delayMs) continue;
      timers.delete(id);
      timer.callback();
    }
  };
  controller.start();
  return { controller, sockets, statuses, closes, pending, fire, timerCount: () => timers.size };
}

void test("a throwing loss reporter cannot stop immediate reconnect", (context) => {
  const log = context.mock.method(console, "error", () => undefined);
  const reporter = {
    signOut: () => undefined, receive: () => undefined,
    socket: () => ({
      authenticated: () => undefined, subscribed: () => undefined, answered: () => undefined, discard: () => undefined,
      lost: () => { throw new Error("test reporter failure"); },
    }),
  };
  const harness = setup({ reporter, reportTransport: "terminal" });
  harness.sockets[0]!.open();
  harness.controller.markAuthenticated();
  assert.equal(harness.controller.reconnectNow(), true);
  harness.sockets[0]!.finishClose();
  assert.equal(harness.sockets.length, 2);
  assert.equal(log.mock.callCount(), 1);
  harness.controller.dispose();
});

void test("the handshake timeout sits within the 6 to 8 second window", () => {
  assert.ok(CONNECT_HANDSHAKE_TIMEOUT_MS >= 6_000 && CONNECT_HANDSHAKE_TIMEOUT_MS <= 8_000, String(CONNECT_HANDSHAKE_TIMEOUT_MS));
});

void test("a socket that never opens is closed after the handshake timeout and retried through the reconnect path", () => {
  const harness = setup();
  assert.equal(harness.pending(CONNECT_HANDSHAKE_TIMEOUT_MS), 1);
  harness.fire(CONNECT_HANDSHAKE_TIMEOUT_MS);
  assert.equal(harness.sockets[0]!.closeCalls, 1);
  assert.deepEqual(harness.closes, [undefined]);
  assert.equal(harness.statuses.at(-1), "reconnecting");
  assert.equal(harness.pending(1_000), 1, "one reconnect waits on the backoff");
  harness.fire(1_000);
  assert.equal(harness.sockets.length, 2);
  assert.equal(harness.pending(CONNECT_HANDSHAKE_TIMEOUT_MS), 1, "the retry has its own handshake timeout");
  harness.sockets[1]!.open();
  assert.equal(harness.statuses.at(-1), "open");
  harness.controller.dispose();
});

void test("a socket that opens within the timeout is not closed", () => {
  const harness = setup();
  harness.sockets[0]!.open();
  assert.equal(harness.pending(CONNECT_HANDSHAKE_TIMEOUT_MS), 0);
  harness.fire(CONNECT_HANDSHAKE_TIMEOUT_MS);
  assert.equal(harness.sockets[0]!.closeCalls, 0);
  assert.equal(harness.sockets.length, 1);
  assert.equal(harness.statuses.at(-1), "open");
  harness.controller.dispose();
});

void test("the stalled socket's late close and error after a timeout schedule no second reconnect", () => {
  const harness = setup();
  harness.fire(CONNECT_HANDSHAKE_TIMEOUT_MS);
  const stale = harness.sockets[0]!;
  stale.fail();
  stale.finishClose();
  stale.open();
  assert.equal(harness.pending(1_000), 1);
  assert.deepEqual(harness.closes, [undefined]);
  harness.fire(1_000);
  assert.equal(harness.sockets.length, 2);
  harness.controller.dispose();
});

void test("an error or a close before the timeout clears it, and only the close schedules the reconnect", () => {
  const harness = setup();
  harness.sockets[0]!.fail();
  assert.equal(harness.pending(CONNECT_HANDSHAKE_TIMEOUT_MS), 0);
  harness.sockets[0]!.finishClose();
  assert.equal(harness.pending(1_000), 1);
  assert.equal(harness.sockets[0]!.closeCalls, 0);
  harness.fire(1_000);
  harness.sockets[1]!.finishClose();
  assert.equal(harness.pending(CONNECT_HANDSHAKE_TIMEOUT_MS), 0);
  assert.equal(harness.pending(1_000), 1);
  harness.controller.dispose();
});

void test("dispose, an intentional close and a replacement socket each clear the handshake timeout", () => {
  const disposed = setup();
  disposed.controller.dispose();
  assert.equal(disposed.timerCount(), 0);

  const closed = setup();
  closed.controller.close();
  assert.equal(closed.timerCount(), 0);
  assert.equal(closed.statuses.at(-1), "closed");

  const replaced = setup();
  assert.equal(replaced.controller.reconnectNow(), true);
  assert.equal(replaced.sockets.length, 2);
  assert.equal(replaced.pending(CONNECT_HANDSHAKE_TIMEOUT_MS), 1, "only the replacement's timeout is pending");
  replaced.fire(CONNECT_HANDSHAKE_TIMEOUT_MS);
  assert.equal(replaced.sockets[1]!.closeCalls, 1);
  assert.equal(replaced.pending(1_000), 1);
  replaced.controller.dispose();
  assert.equal(replaced.timerCount(), 0);
});

void test("repeated stalls count against the reconnect budget and stop when it runs out", () => {
  const harness = setup({ maxReconnectAttempts: 1 });
  harness.fire(CONNECT_HANDSHAKE_TIMEOUT_MS);
  harness.fire(1_000);
  harness.fire(CONNECT_HANDSHAKE_TIMEOUT_MS);
  assert.equal(harness.sockets.length, 2);
  assert.equal(harness.sockets[1]!.closeCalls, 1);
  assert.equal(harness.statuses.at(-1), "closed");
  assert.equal(harness.timerCount(), 0);
  harness.controller.dispose();
});
