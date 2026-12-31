import assert from "node:assert/strict";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION,
  decodeSocketText,
  machineSubprotocols,
  parseSidecarFrame,
  serializeFrame,
  type MachineCredential,
  type SidecarToConnectorFrame,
} from "@cairn/contract/fleet";
import { WebSocket } from "ws";

import type { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { riggedResources, startUplink, uplinkUrlFor } from "./connector-uplink-harness.mts";
import { awaitUplinkOperation, waitForUplinkCondition } from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-r", secret: "node-r-secret-value-here" };

type Leg = Readonly<{
  server: ConnectorUplinkServer;
  send: (frame: Record<string, unknown>) => void;
  /** Waits for the echo of this nonce, which the sidecar sends only after taking the heartbeat in. */
  heartbeat: (nonce: string, fields: Record<string, unknown>) => Promise<void>;
}>;

async function admittedLeg(hello: Record<string, unknown>) {
  return await awaitUplinkOperation(
    riggedResources(async (register): Promise<Leg> => {
      const server = await startUplink(register, {
        bindHost: "127.0.0.1",
        port: 0,
        verifier: new StaticMachineRegistry([CREDENTIAL]),
        helloTimeoutMs: 2_000,
        keepaliveIntervalMs: 60_000,
        keepaliveTimeoutMs: 60_000,
      });
      const socket = new WebSocket(uplinkUrlFor(server.address().port), [...machineSubprotocols(CREDENTIAL.secret)]);
      register(() => {
        socket.terminate();
      });
      const received: SidecarToConnectorFrame[] = [];
      socket.on("message", (data) => received.push(parseSidecarFrame(decodeSocketText(data))));
      socket.on("error", () => undefined);
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const send = (frame: Record<string, unknown>): void => {
        socket.send(serializeFrame(frame as never));
      };
      send({
        type: "connector.hello",
        protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        forkCommit: "8504e5cf",
        daemonProtocolVersion: 20,
        ...hello,
      });
      await waitForUplinkCondition(
        () => received.some((frame) => frame.type === "connector.hello.ack"),
        "the hello acknowledgement",
      );
      // The first feed frame makes this leg the machine's control leg.
      send({ type: "connector.feed.status", status: "feed-available" });
      await waitForUplinkCondition(() => server.hasControlLeg(CREDENTIAL.nodeId), "the control leg");
      return {
        server,
        send,
        heartbeat: async (nonce, fields) => {
          send({ type: "connector.heartbeat", nonce, sentAtMilliseconds: 1, ...fields });
          await waitForUplinkCondition(
            () => received.some((frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === nonce),
            `the echo of heartbeat ${nonce}`,
          );
        },
      };
    }),
    "the uplink leg",
  );
}

const CONFIGURED = { claude: { route: "configured", label: "MITM" }, codex: { route: "none" } } as const;

void test("a route that turns unusable reaches launchRoutesFor on the next heartbeat, with no reconnect", async () => {
  const rigged = await admittedLeg({
    launchRoutes: CONFIGURED,
    launchEnvironment: { anthropicApiKey: { status: "could-not-check", reason: "probe-pending" } },
  });
  try {
    const leg = rigged.value;
    assert.deepEqual(leg.server.launchRoutesFor(CREDENTIAL.nodeId), CONFIGURED);
    await leg.heartbeat("1", {
      launchRoutes: { claude: { route: "unusable", reason: "route-target-missing" }, codex: { route: "none" } },
      launchEnvironment: { anthropicApiKey: { status: "present" }, observedAgeMilliseconds: 12 },
    });
    assert.deepEqual(leg.server.launchRoutesFor(CREDENTIAL.nodeId), {
      claude: { route: "unusable", reason: "route-target-missing" },
      codex: { route: "none" },
    });
    assert.deepEqual(leg.server.launchEnvironmentFor(CREDENTIAL.nodeId), {
      anthropicApiKey: { status: "present" },
      observedAgeMilliseconds: 12,
    });
  } finally {
    await rigged.release();
  }
});

void test("idle composer capability comes from the active connector hello", async () => {
  for (const offered of [false, true]) {
    const rigged = await admittedLeg({ capabilities: ["agent.prompt"], ...(offered ? { requireIdleComposer: true } : {}) });
    try {
      assert.equal(rigged.value.server.requireIdleComposerFor(CREDENTIAL.nodeId), offered);
    } finally {
      await rigged.release();
    }
  }
});
