#!/usr/bin/env node

import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  type ServerMessage,
} from "@cairn/contract";
import { configSchema } from "@cairn/contract/config";
import { type RawData } from "ws";
import {
  PaneFrameRing,
  type PaneFrame,
  type PaneFrameListener,
  type PaneFrameSource,
} from "../src/attach/index.ts";
import { type PaneSourceProvider, type PaneSourceTarget } from "../src/attach/pane-sources.ts";
import { composeSidecar } from "../src/compose.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import {
  ALLOWED_ORIGIN,
  closeWebSocket,
  openWebSocket,
  withTestDeadline,
} from "./helpers.mts";

const SMOKE_GEOMETRY = { width: 80, height: 24 } as const;
const SMOKE_SCREEN_BYTES = 24;
const SMOKE_RING_BYTES = 64;

/** Scripts the connector's adapter so the smoke can drive each frame case deliberately. */
class ScriptedFrameSource implements PaneFrameSource {
  private readonly listeners = new Set<PaneFrameListener>();
  private screenText = "";
  private observationEpoch = 0;
  private sequence = 0;
  private geometry = SMOKE_GEOMETRY;
  private oversizedSnapshotBytes: number | undefined;

  public subscribe(listener: PaneFrameListener): () => void {
    this.listeners.add(listener);
    let unsubscribed = false;
    return () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      this.listeners.delete(listener);
    };
  }

  public readSnapshot(geometry?: Readonly<{ width: number; height: number }>): Promise<PaneFrame> {
    this.observationEpoch += 1;
    this.geometry = geometry ?? this.geometry;
    const oversizedSnapshotBytes = this.oversizedSnapshotBytes;
    this.oversizedSnapshotBytes = undefined;
    return Promise.resolve({
      observationEpoch: this.observationEpoch,
      sequence: this.sequence,
      full: true,
      geometry: { ...this.geometry },
      bytes: new TextEncoder().encode(
        oversizedSnapshotBytes === undefined
          ? this.screenText
          : "x".repeat(oversizedSnapshotBytes),
      ),
    });
  }

  public oversizeNextSnapshot(byteLength: number): void {
    this.oversizedSnapshotBytes = byteLength;
  }

  public emitDiff(text: string): void {
    this.screenText = (this.screenText + text).slice(-SMOKE_SCREEN_BYTES);
    this.sequence += 1;
    this.dispatch({
      observationEpoch: Math.max(1, this.observationEpoch),
      sequence: this.sequence,
      full: false,
      geometry: { ...this.geometry },
      bytes: new TextEncoder().encode(text),
    });
  }

  /** A diff from an observation that never sent a full frame: the client must never render it. */
  public emitHeadlessDiff(text: string): void {
    this.dispatch({
      observationEpoch: this.observationEpoch + 1,
      sequence: 0,
      full: false,
      geometry: { ...this.geometry },
      bytes: new TextEncoder().encode(text),
    });
  }

  private dispatch(frame: PaneFrame): void {
    for (const listener of [...this.listeners]) {
      listener(frame);
    }
  }
}

function webSocketDataText(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return data.toString("utf8");
}

class StablePaneSourceProvider implements PaneSourceProvider {
  private readonly source: ScriptedFrameSource;
  private readonly ring: PaneFrameRing;
  private readonly target: PaneSourceTarget;

  public constructor(
    target: PaneSourceTarget,
    source: ScriptedFrameSource,
    ring: PaneFrameRing,
  ) {
    this.target = target;
    this.source = source;
    this.ring = ring;
  }

  public open(target: PaneSourceTarget, maxFrameRingBytes: number): {
    kind: "opened";
    source: ScriptedFrameSource;
    ring: PaneFrameRing;
  } | {
    kind: "unavailable";
    reason: string;
  } {
    void maxFrameRingBytes;
    if (JSON.stringify(target) !== JSON.stringify(this.target)) {
      return {
        kind: "unavailable",
        reason: `no pane byte source is configured for machine ${target.nodeId}; the PTY seam is pending`,
      };
    }
    return { kind: "opened", source: this.source, ring: this.ring };
  }
}

class FeedServer {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();

  public constructor(socketPath: string) {
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      socket.setEncoding("utf8");
      let requestBuffer = "";
      socket.on("data", (chunk: string) => {
        requestBuffer += chunk;
        let newlineIndex = requestBuffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = requestBuffer.slice(0, newlineIndex).trim();
          requestBuffer = requestBuffer.slice(newlineIndex + 1);
          if (line.length > 0) {
            const request = JSON.parse(line) as { id: string; method: string };
            const result = request.method === "agent.list"
              ? { type: "agent_list", agents: [] }
              : request.method === "pane.list"
                ? { type: "pane_list", panes: [] }
                : { type: "subscription_started" };
            socket.write(`${JSON.stringify({ id: request.id, result })}\n`);
          }
          newlineIndex = requestBuffer.indexOf("\n");
        }
      });
      socket.on("error", () => undefined);
      socket.once("close", () => this.sockets.delete(socket));
    });
    this.server.listen(socketPath);
  }

  public async ready(): Promise<void> {
    if (this.server.listening) {
      return;
    }
    await withTestDeadline(
      new Promise<void>((resolve, reject) => {
        this.server.once("listening", resolve);
        this.server.once("error", reject);
      }),
      "attach router smoke feed listen",
    );
  }

  public async close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => error === undefined ? resolve() : reject(error));
    });
  }
}

function createConfig(socketPath: string) {
  return configSchema.parse({
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 500,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: null,
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: `unix://${socketPath}`,
      nodeId: "node-attach-smoke",
    },
    lease: { ttlMilliseconds: 10_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 2_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 2_000,
      maxReplyFrameBytes: 1_048_576,
      deliveryTimeoutMilliseconds: 30_000,
      pollIntervalMilliseconds: 250,
      observationLines: 40,
    },
    spawn: {
      startTimeoutMilliseconds: 60_000,
      readinessTimeoutMilliseconds: 30_000,
      daemonCallTimeoutMilliseconds: 10_000,
    },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: {
      heartbeatSilenceMilliseconds: 2_000,
      heartbeatIntervalMilliseconds: 1_000,
    },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  });
}

function stamp(raw: string): void {
  process.stdout.write(`${new Date().toISOString()} ${raw}\n`);
}

async function main(): Promise<void> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-attach-router-smoke-"));
  const feedSocketPath = join(temporaryDirectory, ["herdr", "sock"].join("."));
  const feedServer = new FeedServer(feedSocketPath);
  await feedServer.ready();
  const target: PaneSourceTarget = {
    nodeId: "node-attach-smoke",
    sessionId: "smoke-session",
    paneId: "smoke-pane",
  };
  const source = new ScriptedFrameSource();
  const provider = new StablePaneSourceProvider(
    target,
    source,
    new PaneFrameRing(SMOKE_RING_BYTES),
  );
  const sidecar = await composeSidecar(createConfig(feedSocketPath), {
    paneSources: provider,
  });
  const socket = await openWebSocket(sidecar, [SIDECAR_AUTH_SUBPROTOCOL]);
  const receivedFrames: Array<{ raw: string; message: ServerMessage }> = [];
  const frameWaiters: Array<{
    predicate: (message: ServerMessage) => boolean;
    resolve: (frame: { raw: string; message: ServerMessage }) => void;
  }> = [];
  socket.on("message", (data) => {
    const raw = webSocketDataText(data);
    const frame = { raw, message: JSON.parse(raw) as ServerMessage };
    const waiterIndex = frameWaiters.findIndex((waiter) => waiter.predicate(frame.message));
    if (waiterIndex >= 0) {
      const [waiter] = frameWaiters.splice(waiterIndex, 1);
      waiter?.resolve(frame);
      return;
    }
    receivedFrames.push(frame);
  });
  const waitForFrame = async (
    predicate: (message: ServerMessage) => boolean,
  ): Promise<{ raw: string; message: ServerMessage }> => {
    const existingIndex = receivedFrames.findIndex((frame) => predicate(frame.message));
    if (existingIndex >= 0) {
      return receivedFrames.splice(existingIndex, 1)[0]!;
    }
    return await withTestDeadline(
      new Promise((resolve) => {
        frameWaiters.push({ predicate, resolve });
      }),
      "attach router smoke frame",
      2_000,
    );
  };

  try {
    await runClientHello(socket, {
      requestId: "smoke-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      timeoutMilliseconds: 500,
    });
    socket.send(JSON.stringify({
      type: "pane.attach",
      requestId: "smoke-attach",
      ...target,
      geometry: SMOKE_GEOMETRY,
    }));
    const attachedFrame = await waitForFrame((message) => message.type === "pane.attached");
    const snapshotFrame = await waitForFrame((message) => message.type === "pane.snapshot");
    stamp(attachedFrame.raw);
    stamp(snapshotFrame.raw);
    assert.equal(attachedFrame.message.type, "pane.attached");
    assert.equal(snapshotFrame.message.type, "pane.snapshot");

    socket.send(JSON.stringify({
      type: "pane.attach",
      requestId: "smoke-resize-attach",
      ...target,
      geometry: { width: 132, height: 50 },
    }));
    const resizedAttachedFrame = await waitForFrame((message) => message.type === "pane.attached");
    const resizedSnapshotFrame = await waitForFrame((message) => message.type === "pane.snapshot");
    stamp(resizedAttachedFrame.raw);
    stamp(resizedSnapshotFrame.raw);
    assert.equal(resizedSnapshotFrame.message.type, "pane.snapshot");
    if (
      snapshotFrame.message.type === "pane.snapshot"
      && resizedSnapshotFrame.message.type === "pane.snapshot"
    ) {
      assert.equal(resizedSnapshotFrame.message.full, true);
      assert.equal(resizedSnapshotFrame.message.epochReason, "resize");
      assert.ok(resizedSnapshotFrame.message.epoch > snapshotFrame.message.epoch);
      assert.deepEqual(resizedSnapshotFrame.message.geometry, { width: 132, height: 50 });
    }

    source.emitDiff("smoke-output");
    const outputFrame = await waitForFrame((message) => message.type === "pane.output");
    stamp(outputFrame.raw);
    assert.equal(outputFrame.message.type, "pane.output");
    if (outputFrame.message.type === "pane.output") {
      assert.equal(outputFrame.message.full, false);
      assert.equal(outputFrame.message.epochReason, "resize");
      assert.deepEqual(outputFrame.message.geometry, { width: 132, height: 50 });
    }

    source.emitHeadlessDiff("never-rendered");
    const headlessRecovery = await waitForFrame(
      (message) => message.type === "pane.output" && message.full,
    );
    stamp(headlessRecovery.raw);
    if (headlessRecovery.message.type === "pane.output") {
      assert.equal(headlessRecovery.message.epochReason, "overflow");
      assert.equal(
        Buffer.from(headlessRecovery.message.data, "base64").toString("utf8")
          .includes("never-rendered"),
        false,
      );
    }

    for (let diffIndex = 0; diffIndex < 8; diffIndex += 1) {
      source.emitDiff("0123456789ab");
    }
    const overflowRecovery = await waitForFrame(
      (message) => message.type === "pane.output"
        && message.full
        && message.epochReason === "overflow",
    );
    stamp(overflowRecovery.raw);
    assert.equal(overflowRecovery.message.type, "pane.output");

    source.oversizeNextSnapshot(SMOKE_RING_BYTES * 4);
    for (let diffIndex = 0; diffIndex < 8; diffIndex += 1) {
      source.emitDiff("0123456789ab");
    }
    const frameTooLarge = await waitForFrame(
      (message) => message.type === "pane.resync-required",
    );
    stamp(frameTooLarge.raw);
    if (frameTooLarge.message.type === "pane.resync-required") {
      assert.equal(frameTooLarge.message.reason, "frame-too-large");
    }
    assert.equal(
      receivedFrames.some(
        (frame) => frame.message.type === "pane.output"
          && Buffer.from(frame.message.data, "base64").toString("utf8").includes("x".repeat(32)),
      ),
      false,
    );

    socket.send(JSON.stringify({
      type: "pane.detach",
      requestId: "smoke-detach",
      ...target,
    }));
    const detachedFrame = await waitForFrame((message) => message.type === "pane.detached");
    stamp(detachedFrame.raw);
    assert.equal(detachedFrame.message.type, "pane.detached");
  } finally {
    await closeWebSocket(socket);
    await sidecar.close();
    await feedServer.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
}

await main();
