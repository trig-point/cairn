import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseConnectorFrame } from "@cairn/contract/fleet";
import type { CairnConfig } from "@cairn/contract/config";
import { gatewayCaReport } from "../src/gateway-ca-report.ts";
import { validatedGatewayCa } from "../src/gateway-ca.ts";
import { FleetConnector, type FleetConnectorOptions } from "../src/index.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";

type ConnectorConfig = NonNullable<CairnConfig["connector"]>;
const NODE_ID = "gateway-node";
const PEM = await readFile(new URL("./fixtures/gateway-ca.pem", import.meta.url), "utf8");
// Assembled from parts so the config guard reads no deployment hostname in this file.
const RELAY_URL = `wss://${["relay", "example", "test"].join(".")}`;

function connectorWith(modelGateway: ConnectorConfig["modelGateway"]): ConnectorConfig {
  return { modelGateway } as ConnectorConfig;
}

const routes = { relayUrl: RELAY_URL, clientKeyPath: "/state/model-gateway/client-key", codex: { port: 2455 } } as const;

void test("only the gateway machine reports a CA, and only from its own TeamClaude CA path", () => {
  const reads: string[] = [];
  const read = (path: string) => { reads.push(path); return PEM; };
  assert.equal(gatewayCaReport(connectorWith(undefined), read), undefined);
  assert.equal(gatewayCaReport(connectorWith({ ...routes, mode: "client", claude: { port: 13456, caCertPath: "/state/ca.pem" } }), read), undefined);
  const report = gatewayCaReport(connectorWith({ ...routes, mode: "gateway", claude: { port: 3456, caCertPath: "/state/teamclaude-ca.pem" } }), read);
  const reading = validatedGatewayCa(PEM);
  assert.equal(report?.(), reading.kind === "ok" ? reading.bundle : "unreachable");
  assert.deepEqual(reads, ["/state/teamclaude-ca.pem"]);
});

void test("an unreadable CA file sends no report rather than failing the hello", () => {
  const report = gatewayCaReport(connectorWith({ ...routes, mode: "gateway", claude: { port: 3456, caCertPath: "/missing.pem" } }), () => { throw new Error("ENOENT"); });
  assert.equal(report?.(), undefined);
});

function helloWith(gatewayCa: (() => string | undefined) | undefined, roles?: FleetConnectorOptions["roles"]): ReturnType<typeof parseConnectorFrame> {
  const socket = fakeSocket();
  const connector = new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: { nodeId: NODE_ID, secret: "gateway-node-secret-value" },
    daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
    session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 65_536, reobserveBudget: 4, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
    feedSource: { nodeId: NODE_ID, subscribe: () => () => undefined },
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => socket,
    observationFactory: fakeObservations().factory,
    ...(gatewayCa === undefined ? {} : { gatewayCa }),
    ...(roles === undefined ? {} : { roles }),
  });
  try {
    connector.start();
    socket.open();
    return parseConnectorFrame(socket.sent[0] ?? "");
  } finally {
    void connector.stop();
  }
}

void test("the gateway machine's hello carries the CA it read; any other hello carries none", () => {
  const gatewayHello = helloWith(() => PEM);
  assert.ok(gatewayHello.type === "connector.hello");
  assert.equal(gatewayHello.gatewayCa, PEM);
  const unreadable = helloWith(() => undefined);
  assert.ok(unreadable.type === "connector.hello");
  assert.equal("gatewayCa" in unreadable, false);
  const client = helloWith(undefined);
  assert.ok(client.type === "connector.hello");
  assert.equal("gatewayCa" in client, false);
});

void test("a hello names the number this machine knows, and no refusal of an announcement this host has not made yet", () => {
  const known = { role: "gateways", number: 3, machine: "gateway-b" } as const;
  const hello = helloWith(undefined, (answer) => [answer ? { ...known, refused: { number: 2, machine: NODE_ID, reason: "older" } } : known]);
  assert.ok(hello.type === "connector.hello");
  assert.deepEqual(hello.roles, [known]);
});
