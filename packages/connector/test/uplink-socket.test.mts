import assert from "node:assert/strict";
import test from "node:test";
import { Duplex } from "node:stream";
import { WebSocket } from "ws";
import { boundCloseReason, WEBSOCKET_CLOSE_REASON_LIMIT_BYTES } from "@cairn/contract/fleet";
import { OwnedSocket, webSocketUplink } from "../src/index.ts";
import { ManualTimer } from "./support/manual-timer.mts";
import { waitUntil } from "./support/settle.mts";

const CLOSE_NORMAL = 1000;
const CLOSE_GRACE_MS = 25;

/** ws publishes no type for attaching a stream by hand, which is the only way to skip a real dial. */
type AttachableWebSocket = WebSocket & {
  setSocket(stream: Duplex, head: Buffer, options: Readonly<Record<string, never>>): void;
};

const AttachableWebSocket = WebSocket as unknown as new (
  address: null,
  protocols: undefined,
  options: Readonly<{ autoPong: boolean }>,
) => AttachableWebSocket;

/**
 * A real ws socket over a stream that answers nothing, so the library's own serialization and its
 * close-reason validation run against the version this workspace has installed.
 */
function unansweredWebSocket(): WebSocket {
  const stream = new Duplex({
    read() {
      return undefined;
    },
    write(_chunk: unknown, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
      done();
    },
  });
  const socket = new AttachableWebSocket(null, undefined, { autoPong: true });
  socket.on("error", () => undefined);
  socket.setSocket(stream, Buffer.alloc(0), {});
  return socket;
}

void test("the bounded form of the same reason is accepted by the real socket", () => {
  const socket = unansweredWebSocket();
  try {
    const overlong = `machine control connection lost: ${"r".repeat(100)}`;
    const bounded = boundCloseReason(overlong);
    assert.ok(
      Buffer.byteLength(bounded, "utf8") <= WEBSOCKET_CLOSE_REASON_LIMIT_BYTES,
      "the bound is measured in bytes",
    );
    socket.close(CLOSE_NORMAL, bounded);
    assert.equal(socket.readyState, WebSocket.CLOSING, "the close frame went out");
  } finally {
    socket.terminate();
  }
});

void test("an owned real socket whose peer never answers is terminated when the grace elapses", async () => {
  const socket = unansweredWebSocket();
  const diagnostics: string[] = [];
  const timer = new ManualTimer();
  const owned = new OwnedSocket(webSocketUplink(socket), "session leg over real ws", {
    closeGraceMs: CLOSE_GRACE_MS,
    onDiagnostic: (message) => diagnostics.push(message),
    onLeaked: (label, reason) => diagnostics.push(`${label} leaked: ${reason}`),
    timer,
  });
  try {
    owned.release(`machine control connection lost: ${"r".repeat(100)}`);
    assert.equal(owned.outcome.kind, "released", "the close was accepted rather than refused");
    assert.equal(socket.readyState, WebSocket.CLOSING);
    assert.equal(timer.countDelay(CLOSE_GRACE_MS), 1, "the backstop was armed for the grace");

    timer.runDelay(CLOSE_GRACE_MS);

    assert.equal(owned.outcome.kind, "terminated", "the backstop fired on the silent peer");
    await waitUntil(() => socket.readyState === WebSocket.CLOSED, 5_000);
    assert.equal(socket.readyState, WebSocket.CLOSED);
    assert.ok(
      diagnostics.some((message) => message.includes("did not answer its close")),
      "the termination is reported rather than silent",
    );
  } finally {
    socket.terminate();
  }
});
