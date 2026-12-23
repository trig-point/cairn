import assert from "node:assert/strict";
import test from "node:test";

import { createAgentSocketController } from "../src/features/transport/hooks/useAgentSocket.ts";
import { createFleetWakeProbe, listenForPageWake } from "../src/features/transport/page-wake.ts";

class TestPage extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";

  setVisibility(state: DocumentVisibilityState): void {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

function pageshow(persisted: boolean): Event {
  return Object.assign(new Event("pageshow"), { persisted });
}

class FakeSocket {
  readyState = 0;
  onclose?: (event: CloseEvent) => void;
  readonly sent: string[] = [];

  send(payload: string): void {
    this.sent.push(payload);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.(new Event("close") as CloseEvent);
  }
}

function setupRecovery(maxReconnectAttempts: number) {
  const sockets: FakeSocket[] = [];
  const page = new TestPage();
  const browser = new EventTarget();
  const retries = new Map<number, () => void>();
  let nextRetry = 0;
  const runRetries = (): void => {
    for (const [id, retry] of [...retries]) {
      retries.delete(id);
      retry();
    }
  };
  const controller = createAgentSocketController({
    url: "ws://127.0.0.1:1/ws",
    token: "test-token",
    maxReconnectAttempts,
    environment: {
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
      setTimeout: (retry) => {
        retries.set(++nextRetry, retry);
        return nextRetry;
      },
      clearTimeout: (id) => { retries.delete(id); },
    },
  });
  const probe = createFleetWakeProbe(controller.send, "wake-request");
  const stop = listenForPageWake(
    () => controller.recoverOnWake(() => probe.start(() => controller.closeForReconnect(true))),
    page,
    browser,
  );
  controller.start();
  return { sockets, page, browser, probe, runRetries, dispose: () => { stop(); probe.reset(); controller.dispose(); } };
}

void test("showing a hidden page immediately replaces a socket waiting on backoff", (context) => {
  const recovery = setupRecovery(1);
  context.after(recovery.dispose);
  recovery.page.setVisibility("hidden");
  recovery.sockets[0]!.close();
  assert.equal(recovery.sockets.length, 1);
  recovery.page.setVisibility("visible");
  assert.equal(recovery.sockets.length, 2);
  recovery.runRetries();
  assert.equal(recovery.sockets.length, 2);
});

void test("waking after retry exhaustion restores the reconnect budget", (context) => {
  const recovery = setupRecovery(1);
  context.after(recovery.dispose);
  recovery.sockets[0]!.close();
  recovery.runRetries();
  recovery.sockets[1]!.close();
  recovery.runRetries();
  assert.equal(recovery.sockets.length, 2);
  recovery.browser.dispatchEvent(new Event("focus"));
  assert.equal(recovery.sockets.length, 3);
  recovery.sockets[2]!.close();
  recovery.runRetries();
  assert.equal(recovery.sockets.length, 4);
});

void test("a persisted pageshow and a later online event each wake the page", () => {
  const page = new TestPage();
  const browser = new EventTarget();
  let now = 0;
  let count = 0;
  const stop = listenForPageWake(() => { count += 1; }, page, browser, () => now);
  browser.dispatchEvent(pageshow(false));
  assert.equal(count, 0);
  browser.dispatchEvent(pageshow(true));
  assert.equal(count, 1);
  now += 1_000;
  browser.dispatchEvent(new Event("online"));
  assert.equal(count, 2);
  stop();
  now += 1_000;
  browser.dispatchEvent(new Event("focus"));
  assert.equal(count, 2);
});

void test("visibility, focus and pageshow in one return trigger one wake", () => {
  const page = new TestPage();
  const browser = new EventTarget();
  let count = 0;
  let now = 0;
  const stop = listenForPageWake(() => { count += 1; }, page, browser, () => now);
  page.setVisibility("hidden");
  browser.dispatchEvent(new Event("focus"));
  assert.equal(count, 0);
  page.setVisibility("visible");
  now += 10;
  browser.dispatchEvent(new Event("focus"));
  now += 10;
  browser.dispatchEvent(pageshow(true));
  assert.equal(count, 1);
  page.setVisibility("hidden");
  page.setVisibility("visible");
  assert.equal(count, 2);
  stop();
});

void test("an open socket without a correlated reply closes at the deadline", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const recovery = setupRecovery(1);
  context.after(recovery.dispose);
  const socket = recovery.sockets[0]!;
  socket.readyState = 1;
  recovery.page.setVisibility("hidden");
  recovery.page.setVisibility("visible");
  assert.deepEqual(socket.sent.map((payload): unknown => JSON.parse(payload)), [{
    type: "usage.get", requestId: "wake-request-0", version: 2,
  }]);
  context.mock.timers.tick(5_999);
  assert.equal(socket.readyState, 1);
  context.mock.timers.tick(1);
  assert.equal(socket.readyState, 3);
  recovery.runRetries();
  assert.equal(recovery.sockets.length, 2);
});

void test("a correlated usage reply keeps the original socket open", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const recovery = setupRecovery(1);
  context.after(recovery.dispose);
  const socket = recovery.sockets[0]!;
  socket.readyState = 1;
  recovery.page.setVisibility("hidden");
  recovery.page.setVisibility("visible");
  assert.equal(socket.sent.length, 1);
  context.mock.timers.tick(5_999);
  assert.equal(recovery.probe.receive({
    type: "usage.snapshot", requestId: "wake-request-0", snapshot: "",
  }), true);
  context.mock.timers.tick(6_000);
  assert.equal(socket.readyState, 1);
  assert.equal(recovery.sockets.length, 1);
});

void test("a pane frame before the probe retry leaves the reconnect deadline active", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const recovery = setupRecovery(1);
  context.after(recovery.dispose);
  const socket = recovery.sockets[0]!;
  socket.readyState = 1;
  recovery.browser.dispatchEvent(new Event("focus"));
  context.mock.timers.tick(2_999);
  recovery.probe.noteLiveFrame();
  context.mock.timers.tick(3_000);
  assert.equal(socket.sent.length, 2);
  assert.equal(socket.readyState, 1);
  context.mock.timers.tick(1);
  assert.equal(socket.readyState, 3);
  assert.equal(recovery.sockets.length, 2);
});

void test("a pane frame after the probe retry cancels the reconnect deadline", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const recovery = setupRecovery(1);
  context.after(recovery.dispose);
  const socket = recovery.sockets[0]!;
  socket.readyState = 1;
  recovery.browser.dispatchEvent(new Event("focus"));
  context.mock.timers.tick(3_001);
  assert.equal(socket.sent.length, 2);
  recovery.probe.noteLiveFrame();
  context.mock.timers.tick(2_999);
  assert.equal(socket.readyState, 1);
  assert.equal(recovery.sockets.length, 1);
});
