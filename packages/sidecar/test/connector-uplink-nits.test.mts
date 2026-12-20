import assert from "node:assert/strict";
import test from "node:test";
import type { WebSocket } from "ws";
import {
  CONNECTOR_PROTOCOL_VERSION,
  machineSubprotocols,
  serializeFrame,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import {
  openUplinkSocket,
  startUplink,
  type ResourceRegistrar,
} from "./connector-uplink-harness.mts";
import {
  awaitUplinkOperation,
  waitForUplinkCondition,
  withBoundedUplinkFixture,
} from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };

async function startedUplink(register: ResourceRegistrar): Promise<ConnectorUplinkServer> {
  return await startUplink(register, {
    bindHost: "127.0.0.1",
    port: 0,
    verifier: new StaticMachineRegistry([CREDENTIAL]),
    helloTimeoutMs: 2_000,
  });
}

void test("a replacement control connection closes the one it replaces", async () => {
  await withBoundedUplinkFixture(
    async (register) => {
      const server = await startedUplink(register);
      const registerControl = async (): Promise<WebSocket> => {
        const socket = await awaitUplinkOperation(
          openUplinkSocket(
            register,
            server.address().port,
            machineSubprotocols(CREDENTIAL.secret),
          ),
          "replacement control socket open",
        );
        socket.send(
          serializeFrame({
            type: "connector.hello",
            protocolVersion: CONNECTOR_PROTOCOL_VERSION,
            forkCommit: "8504e5cf",
            daemonProtocolVersion: 20,
          }),
        );
        socket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
        return socket;
      };
      return { server, registerControl };
    },
    async ({ server, registerControl }) => {
      const first = await awaitUplinkOperation(
        registerControl(),
        "first replacement control socket open",
      );
      let firstClosedWith: string | undefined;
      first.on("close", (_code, reason) => {
        firstClosedWith = reason.toString();
      });
      await waitForUplinkCondition(
        () =>
          server.open({ nodeId: "node-a", sessionId: "s", paneId: "p" }, 1_024).kind === "opened",
        "the first control connection to register",
      );
      await awaitUplinkOperation(registerControl(), "replacement control socket open");
      await waitForUplinkCondition(
        () => firstClosedWith !== undefined,
        "the predecessor control connection to be closed",
      );
      assert.match(firstClosedWith ?? "", /replaced/u, "the close says why");
    },
  );
});
