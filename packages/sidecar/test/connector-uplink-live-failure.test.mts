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
/**
 * The hosted runner measures about 18 times slower than a developer machine, so these two
 * budgets are sized for it: a deadline that only holds locally reports the runner, not the code.
 */
const REBASELINE_TIMEOUT_MS = 3_000;
const CONNECTOR_BASELINE_TIMEOUT_MS = 2_000;

async function riggedAttachment() {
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
        maxPendingBytes: 1_048_576,
        reobserveBudget: 8,
        reobserveWindowMs: 60_000,
        baselineTimeoutMs: CONNECTOR_BASELINE_TIMEOUT_MS,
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
      () => server.open({ nodeId: "node-a", sessionId: "probe", paneId: "probe" }, 1_024).kind === "opened",
      "the control connection",
    );
    const opened = server.open({ nodeId: "node-a", sessionId: "session-a", paneId: "pane-a" }, 524_288);
    assert.equal(opened.kind, "opened");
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
        rebaselineTimeoutMs: REBASELINE_TIMEOUT_MS,
      },
    );
    await waitForUplinkCondition(() => world.observations.length > 0, "the daemon observation");
    world.latest().emit({ sequence: 1, full: true, bytes: Buffer.from("BASELINE") });
    const handle = await awaitUplinkOperation(attachment, "live failure pane attachment");
    register(() => {
      handle.close();
    });
    await waitForUplinkCondition(
      () => received.some((message) => message.type === "pane.snapshot"),
      "the baseline to reach the attachment",
    );
    return { world, server, connector, received, handle };
    }),
    "live failure fixture setup",
  );
  return { ...rigged.value, close: rigged.release };
}

/**
 * A streaming attachment must hear about a terminal failure. Waiting for the agent to disappear is
 * not recovery, because a session failure need not drop the control feed.
 */
void test("a live observation failure reaches a streaming attachment as resync-required", async () => {
  const rig = await riggedAttachment();
  try {
    // Drop the daemon observation under a streaming attachment: no readSnapshot is pending.
    rig.world.latest().drop("daemon observation socket closed");
    await waitForUplinkCondition(
      () => rig.received.some((message) => message.type === "pane.resync-required"),
      "the failure to reach the attachment before twice the recovery timeout",
    );
    const resync = rig.received.find((message) => message.type === "pane.resync-required");
    assert.ok(resync !== undefined && resync.type === "pane.resync-required");
    assert.equal(resync.paneId, "pane-a");
  } finally {
    await awaitUplinkOperation(rig.close(), "live failure fixture cleanup");
  }
});
