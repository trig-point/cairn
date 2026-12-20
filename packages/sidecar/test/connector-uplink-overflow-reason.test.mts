import assert from "node:assert/strict";
import test from "node:test";
import { FleetConnector } from "@cairn/connector";
import type { MachineCredential } from "@cairn/contract/fleet";
import { attachPane, type PaneStreamMessage } from "../src/attach/index.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import {
  fakeObservations,
  riggedResources,
  startUplink,
  scriptedFeedSource,
  uplinkUrlFor,
} from "./connector-uplink-harness.mts";
import {
  awaitUplinkOperation,
  waitForUplinkCondition,
} from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };
const SESSION_BYTE_CEILING = 400;

/**
 * The sidecar ring stays far below its own limit, so any epoch bump the attachment sees was minted
 * by the connector's queue and nothing else can be mistaken for the cause.
 */
async function congestedSession() {
  const rigged = await awaitUplinkOperation(
    riggedResources(async (register) => {
    const world = fakeObservations();
    const feed = scriptedFeedSource(CREDENTIAL.nodeId);
    const server = await startUplink(register, {
      bindHost: "127.0.0.1",
      port: 0,
      verifier: new StaticMachineRegistry([CREDENTIAL]),
      helloTimeoutMs: 2_000,
    });
    const connector = new FleetConnector({
      uplinkUrl: uplinkUrlFor(server.address().port),
      credential: CREDENTIAL,
      daemon: {
        clientSocketPath: "/unused",
        protocolVersion: 20,
        forkCommit: "8504e5cf",
        helloTimeoutMs: 1_000,
        maxFrameBytes: 4_194_304,
      },
      session: {
        defaultGeometry: { width: 120, height: 40 },
        maxPendingFrames: 256,
        maxPendingBytes: SESSION_BYTE_CEILING,
        reobserveBudget: 8,
        reobserveWindowMs: 60_000,
        baselineTimeoutMs: 2_000,
      },
      feedSource: feed.source,
      reconnectInitialDelayMs: 50,
      reconnectMaxDelayMs: 500,
      observationFactory: world.factory,
    });
    register(() => {
      void connector.stop();
    });
    connector.start();
    await waitForUplinkCondition(
      () =>
        server.open({ nodeId: "node-a", sessionId: "probe", paneId: "probe" }, 1_024).kind ===
        "opened",
      "the control connection",
    );
    const opened = server.open({ nodeId: "node-a", sessionId: "session-a", paneId: "pane-a" }, 524_288);
    if (opened.kind !== "opened") {
      throw new Error("the pane source refused to open");
    }
    const received: PaneStreamMessage[] = [];
    const attachment = attachPane(
      opened.source,
      opened.ring,
      {
        send: (message) => {
          received.push(message);
        },
        close: () => undefined,
      },
      {
        paneId: "pane-a",
        requestId: "attach-a",
        maxQueueBytes: 262_144,
        stalledSendTimeoutMs: 5_000,
        rebaselineTimeoutMs: 5_000,
      },
    );
    await waitForUplinkCondition(() => world.observations.length > 0, "the daemon observation");
    world.latest().emit({ sequence: 1, full: true, bytes: Buffer.from("BASELINE") });
    const handle = await awaitUplinkOperation(attachment, "overflow pane attachment");
    register(() => {
      handle.close();
    });
    await waitForUplinkCondition(
      () => received.some((message) => message.type === "pane.snapshot"),
      "the baseline to reach the attachment",
    );
    return { world, server, connector, received, handle };
    }),
    "overflow fixture setup",
  );
  return { ...rigged.value, close: rigged.release };
}

void test("a connector queue overflow reaches the browser as overflow, never as a resize", async () => {
  const rig = await congestedSession();
  try {
    const observationsBefore = rig.world.observations.length;
    rig.world.latest().emit({ sequence: 2, full: false, bytes: Buffer.alloc(1_000, 7) });
    await waitForUplinkCondition(
      () => rig.world.observations.length > observationsBefore,
      "the overflow to re-observe in a greater epoch",
    );
    rig.world.latest().emit({ sequence: 1, full: true, bytes: Buffer.from("AFTER-OVERFLOW") });
    await waitForUplinkCondition(
      () =>
        rig.received.some(
          (message) =>
            (message.type === "pane.output" || message.type === "pane.snapshot") &&
            message.full &&
            message.epochReason !== "resubscribe",
        ),
      "the fresh baseline to reach the attachment",
    );
    const bump = rig.received.findLast(
      (message) =>
        (message.type === "pane.output" || message.type === "pane.snapshot") &&
        message.full &&
        message.epochReason !== "resubscribe",
    );
    assert.ok(bump !== undefined && "epochReason" in bump);
    assert.equal(bump.epochReason, "overflow", "the connector's own reason survives the uplink");
  } finally {
    await awaitUplinkOperation(rig.close(), "overflow fixture cleanup");
  }
});
