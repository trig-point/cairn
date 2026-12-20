import assert from "node:assert/strict";
import test from "node:test";
import { type MachineCredential } from "@cairn/contract/fleet";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import {
  startUplink,
} from "./connector-uplink-harness.mts";
import {
  awaitUplinkOperation,
  withBoundedUplinkFixture,
} from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };

void test("a listener collision rejects startup inside its bound", async () => {
  await withBoundedUplinkFixture(
    async (register) => {
      const firstServer = await startUplink(register, {
        bindHost: "127.0.0.1",
        port: 0,
        verifier: new StaticMachineRegistry([CREDENTIAL]),
        helloTimeoutMs: 2_000,
      });
      return { firstServer, register };
    },
    async ({ firstServer, register }) => {
      const uncaughtErrors: Error[] = [];
      const uncaughtHandler = (error: Error): void => {
        uncaughtErrors.push(error);
      };
      process.on("uncaughtException", uncaughtHandler);
      try {
        await awaitUplinkOperation(
          assert.rejects(
            startUplink(register, {
              bindHost: "127.0.0.1",
              port: firstServer.address().port,
              verifier: new StaticMachineRegistry([CREDENTIAL]),
              helloTimeoutMs: 2_000,
            }),
            /EADDRINUSE|address already in use/u,
          ),
          "duplicate uplink listener startup",
        );
      } finally {
        process.off("uncaughtException", uncaughtHandler);
      }
      assert.deepEqual(uncaughtErrors, []);
    },
    "duplicate uplink listener fixture",
  );
});
