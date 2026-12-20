import assert from "node:assert/strict";
import test from "node:test";
import { FleetConnector } from "@cairn/connector";
import type { MachineCredential } from "@cairn/contract/fleet";
import { attachPane, type PaneStreamMessage } from "../src/attach/index.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import {
  fakeObservations,
  scriptedFeedSource,
  startUplink,
  uplinkUrlFor,
  waitFor,
} from "./connector-uplink-harness.mts";
import { withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "a-machine-secret-value" };
const FLOOD_DIFF_COUNT = 39;
const FLOOD_DRAIN_TIMEOUT_MS = 5_000;
const FLOOD_POLL_INTERVAL_MS = 5;

function paneDiffCount(
  receivedByPane: ReadonlyMap<string, readonly PaneStreamMessage[]>,
  paneId: string,
): number {
  return (receivedByPane.get(paneId) ?? []).filter(
    (message) => message.type === "pane.output" && !message.full,
  ).length;
}

async function waitForFloodDiffs(
  receivedByPane: ReadonlyMap<string, readonly PaneStreamMessage[]>,
): Promise<void> {
  const deadline = Date.now() + FLOOD_DRAIN_TIMEOUT_MS;
  while (true) {
    const floodDiffCount = paneDiffCount(receivedByPane, "pane-flood");
    if (floodDiffCount >= FLOOD_DIFF_COUNT) {
      return;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      break;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(FLOOD_POLL_INTERVAL_MS, remainingMs));
    });
  }
  const floodDiffCount = paneDiffCount(receivedByPane, "pane-flood");
  if (floodDiffCount >= FLOOD_DIFF_COUNT) {
    return;
  }
  throw new Error(
    `timed out waiting ${FLOOD_DRAIN_TIMEOUT_MS} ms for the flooding session to deliver `
      + `${FLOOD_DIFF_COUNT} diffs; it delivered ${floodDiffCount}`,
  );
}

void test("two sessions on one machine each deliver their own frames", async () => {
  await withBoundedUplinkFixture(
    async (register) => {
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
      baselineTimeoutMs: 5_000,
    },
    feedSource: feed.source,
    reconnectInitialDelayMs: 50,
    reconnectMaxDelayMs: 500,
    observationFactory: world.factory,
  });

  register(() => {
    void connector.stop();
  });
  return { world, server, connector };
    },
    async ({ world, server, connector }) => {
  const receivedByPane = new Map<string, PaneStreamMessage[]>();
  let floodDiffCountWhenQuietDiffDelivered: number | undefined;
    connector.start();
    await waitFor(
      () =>
        server.open({ nodeId: "node-a", sessionId: "probe", paneId: "probe" }, 1_024).kind ===
        "opened",
      "the control connection",
    );

    const attachTargets = [
      { sessionId: "session-flood", paneId: "pane-flood" },
      { sessionId: "session-quiet", paneId: "pane-quiet" },
    ] as const;
    for (const { sessionId, paneId } of attachTargets) {
      const opened = server.open({ nodeId: "node-a", sessionId, paneId }, 524_288);
      assert.equal(opened.kind, "opened", `${paneId} opened`);
      if (opened.kind !== "opened") {
        return;
      }
      const messages: PaneStreamMessage[] = [];
      receivedByPane.set(paneId, messages);
      const observationCountBefore = world.observations.length;
      const attachment = attachPane(
        opened.source,
        opened.ring,
        {
          send: (message) => {
            messages.push(message);
            if (
              paneId === "pane-quiet" &&
              message.type === "pane.output" &&
              !message.full &&
              floodDiffCountWhenQuietDiffDelivered === undefined
            ) {
              floodDiffCountWhenQuietDiffDelivered = paneDiffCount(receivedByPane, "pane-flood");
            }
          },
          close: () => undefined,
        },
        {
          paneId,
          requestId: `attach-${paneId}`,
          maxQueueBytes: 262_144,
          stalledSendTimeoutMs: 15_000,
          rebaselineTimeoutMs: 5_000,
        },
      );
      await waitFor(
        () => world.observations.length > observationCountBefore,
        `the daemon observation for ${paneId}`,
      );
      world.latest().emit({ sequence: 1, full: true, bytes: Buffer.from(`BASE-${paneId}`) });
      await attachment;
    }

    // The probe target above opens no observation: nothing ever asked it for a baseline.
    assert.equal(world.observations.length, 2, "one observation per attached pane");
    const floodObservation = world.observations[0]!;
    const quietObservation = world.observations[1]!;
    for (let sequence = 2; sequence <= FLOOD_DIFF_COUNT + 1; sequence += 1) {
      floodObservation.emit({ sequence, full: false, bytes: Buffer.from(`FLOOD-${sequence}`) });
    }
    quietObservation.emit({ sequence: 2, full: false, bytes: Buffer.from("QUIET-2") });

    await waitFor(
      () =>
        (receivedByPane.get("pane-quiet") ?? []).some((message) => message.type === "pane.output"),
      "the responsive session's own diff",
    );
    await waitForFloodDiffs(receivedByPane);
    assert.ok(
      floodDiffCountWhenQuietDiffDelivered !== undefined &&
        floodDiffCountWhenQuietDiffDelivered < FLOOD_DIFF_COUNT,
      `the responsive session's diff waited for all ${FLOOD_DIFF_COUNT} flooding diffs`,
    );
    },
    "two-session uplink fixture",
  );
});
