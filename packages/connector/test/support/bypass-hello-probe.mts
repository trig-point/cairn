#!/usr/bin/env node
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadConfig } from "@cairn/contract/config";
import { parseConnectorFrame } from "@cairn/contract/fleet";
import { FleetConnector } from "../../src/index.ts";
import { fakeObservations } from "./fake-observation.mts";
import { fakeSocket } from "./fake-socket.mts";

const NODE_ID = "connector-node";

export function helloBypass(allowBypass: boolean | undefined): unknown {
  const socket = fakeSocket();
  const connector = new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: { nodeId: NODE_ID, secret: "bypass-secret-value-here" },
    daemon: {
      clientSocketPath: "/unused",
      protocolVersion: 20,
      forkCommit: "8504e5cf",
      helloTimeoutMs: 1_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource: { nodeId: NODE_ID, subscribe: () => () => undefined },
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => socket,
    observationFactory: fakeObservations().factory,
    daemonClient: { request: async () => await Promise.reject(new Error("no daemon in this test")) },
    ...(allowBypass === undefined ? {} : { allowBypass }),
  });
  try {
    connector.start();
    socket.open();
    const hello = parseConnectorFrame(socket.sent[0] ?? "");
    assert.ok(hello.type === "connector.hello");
    return hello.bypass;
  } finally {
    void connector.stop();
  }
}


if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const configPath = process.argv[2];
  if (configPath === undefined) throw new Error("config path required");
  const config = await loadConfig({ configPath });
  if (config.connector === undefined) throw new Error("connector config required");
  process.stdout.write(`${String(helloBypass(config.connector.allowBypass))}\n`);
}
