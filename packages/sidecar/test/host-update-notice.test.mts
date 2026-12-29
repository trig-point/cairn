import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, UPDATE_NOTICE_CAPABILITY } from "@cairn/contract";
import { UPDATE_NOTICE_FILE_NAME } from "@cairn/contract/host-state-list";
import { WebSocket, WebSocketServer } from "ws";

import { runClientHello } from "../src/handshake/hello.ts";
import { HostUpdateNotice } from "../src/host-update-notice.ts";
import { MessageRouter } from "../src/router/router.ts";
import { serveBrowserSocket } from "../src/sidecar.ts";

const STARTED = Date.parse("2026-01-02T00:00:00.000Z");

void test("a notice written since the sidecar started reaches pages, late ones included, and its removal ends it", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-update-notice-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, UPDATE_NOTICE_FILE_NAME);
  const write = (body: string) => writeFileSync(file, body);
  const notice = new HostUpdateNotice(directory, (error) => problems.push(error), STARTED);
  const first: unknown[] = [], late: unknown[] = [], problems: unknown[] = [];
  notice.subscribe((message) => first.push(message));

  write(JSON.stringify({ writtenAt: "2026-01-01T23:59:59.000Z", usualSeconds: 60 }));
  notice.refresh();
  assert.deepEqual(first, [], "the update that started this sidecar is over");

  write(JSON.stringify({ writtenAt: "2026-01-02T01:00:00.000Z", usualSeconds: 90 }));
  notice.refresh();
  write("{");
  notice.refresh();
  notice.subscribe((message) => late.push(message));
  const begins = { type: "update.notice", state: "begins", usualSeconds: 90 };
  assert.deepEqual([first, late], [[begins], [begins]]);
  assert.equal(problems.length, 1, "the half-written file is reported");

  rmSync(file);
  notice.refresh();
  notice.refresh();
  assert.deepEqual(first, [begins, { type: "update.notice", state: "ended" }]);
});

void test("a page that offers update.notice in its hello receives host update notices through the router", async () => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-update-notice-hello-"));
  const notice = new HostUpdateNotice(directory, () => undefined, STARTED);
  const router = new MessageRouter({ nodeIdDefault: "host", hostUpdate: notice });
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  let client: WebSocket | undefined;
  try {
    await once(server, "listening");
    const attached = new Promise<void>((resolve) => {
      server.on("connection", (socket) => serveBrowserSocket(socket, {
        browserSocket: true, helloTimeoutMilliseconds: 5_000, nodeId: "host", inputOrigin: "operator",
        onConnection: (connection) => { router.onConnection(connection); resolve(); },
      }));
    });
    client = new WebSocket(`ws://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    await once(client, "open");
    const hello = await runClientHello(client, {
      requestId: "page-hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [UPDATE_NOTICE_CAPABILITY], timeoutMilliseconds: 5_000,
    });
    await attached;
    assert.equal(hello.peerCapabilities.includes(UPDATE_NOTICE_CAPABILITY), true, "the host negotiates update.notice in hello");

    const socket = client;
    const nextFrame = () => new Promise<unknown>((resolve) => {
      socket.once("message", (data) => resolve(JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : "")));
    });
    const file = join(directory, UPDATE_NOTICE_FILE_NAME);
    const beginsFrame = nextFrame();
    writeFileSync(file, JSON.stringify({ writtenAt: "2026-01-02T01:00:00.000Z", usualSeconds: 120 }));
    notice.refresh();
    assert.deepEqual(await beginsFrame, { type: "update.notice", state: "begins", usualSeconds: 120 });

    const endedFrame = nextFrame();
    rmSync(file);
    notice.refresh();
    assert.deepEqual(await endedFrame, { type: "update.notice", state: "ended" });
  } finally {
    client?.terminate();
    router.closeConnections();
    router.close();
    notice.close();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    rmSync(directory, { recursive: true, force: true });
  }
});
