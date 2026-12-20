import assert from "node:assert/strict";
import test from "node:test";
import {
  FleetConnector,
  keepaliveSocketFactory,
  type UplinkSocket,
} from "@cairn/connector";
import type { MachineCredential } from "@cairn/contract/fleet";
import {
  DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS,
  DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS,
} from "@cairn/contract/config";
import { attachPane, type PaneStreamMessage } from "../src/attach/index.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import {
  fakeObservations,
  scriptedFeedSource,
  startUplink,
  uplinkUrlFor,
} from "./connector-uplink-harness.mts";
import {
  awaitUplinkOperation,
  waitForUplinkCondition,
  withBoundedUplinkFixture,
} from "./connector-uplink-test-deadline.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "a-machine-secret-value" };
const PANE_ID = "w0P:p1";
const MAX_FRAME_RING_BYTES = 524_288;
const RECONNECT_DELAY_MS = 250;
const REBASELINE_TIMEOUT_MS = 5_000;

/**
 * The connector's live sockets, so a test can abort the control one the way a lost network does.
 * A close() would be a handshake, unlike a 1006.
 */
type ConnectorSockets = Readonly<{ opened: UplinkSocket[] }>;

function connectorFor(
  port: number,
  world: ReturnType<typeof fakeObservations>,
  feedSource: ReturnType<typeof scriptedFeedSource>["source"],
  sockets: ConnectorSockets,
): FleetConnector {
  return new FleetConnector({
    uplinkUrl: uplinkUrlFor(port),
    credential: CREDENTIAL,
    daemon: {
      clientSocketPath: "/unused",
      protocolVersion: 20,
      forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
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
    feedSource,
    reconnectInitialDelayMs: RECONNECT_DELAY_MS,
    reconnectMaxDelayMs: RECONNECT_DELAY_MS,
    observationFactory: world.factory,
    socketFactory: (url: string, subprotocols: readonly string[]): UplinkSocket => {
      const socket = keepaliveSocketFactory({
        keepaliveIntervalMilliseconds: DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS,
        keepaliveTimeoutMilliseconds: DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS,
        onDiagnostic: () => undefined,
      })(url, subprotocols);
      sockets.opened.push(socket);
      return socket;
    },
  });
}

function browserClient(received: PaneStreamMessage[]) {
  return {
    send: (message: PaneStreamMessage): void => {
      received.push(message);
    },
    close: (): void => undefined,
  };
}

function attachOptions(requestId: string) {
  return {
    paneId: PANE_ID,
    requestId,
    geometry: { width: 120, height: 40 },
    maxQueueBytes: 262_144,
    stalledSendTimeoutMs: 15_000,
    rebaselineTimeoutMs: REBASELINE_TIMEOUT_MS,
  };
}

/**
 * The sequence the live Mac connector logged on 2026-09-19: an abrupt uplink close, a reconnect a
 * quarter of a second later, and a browser that reattaches in between. The reattach carries the
 * whole agent screen, so refusing it outright leaves every pane on that machine blank.
 */
void test("a pane attach made while the machine is between dials is answered once it is readmitted", async () => {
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
      const sockets: ConnectorSockets = { opened: [] };
      const connector = connectorFor(server.address().port, world, feed.source, sockets);
      register(() => {
        void connector.stop();
      });
      return { world, server, connector, sockets };
    },
    async ({ world, server, connector, sockets }) => {
      connector.start();
      await waitForUplinkCondition(
        () => server.hasControlLeg(CREDENTIAL.nodeId),
        "the machine's control leg",
      );

      const opened = server.open(
        { nodeId: CREDENTIAL.nodeId, sessionId: "session-1", paneId: PANE_ID },
        MAX_FRAME_RING_BYTES,
      );
      assert.equal(opened.kind, "opened");
      if (opened.kind !== "opened") {
        return;
      }
      const firstScreen: PaneStreamMessage[] = [];
      const firstAttach = attachPane(
        opened.source,
        opened.ring,
        browserClient(firstScreen),
        attachOptions("request-1"),
      );
      await waitForUplinkCondition(
        () => world.observations.length > 0,
        "the daemon observation behind the first attach",
      );
      world.latest().emit({ sequence: 1, full: true, bytes: Buffer.from("FIRST-SCREEN") });
      const firstHandle = await awaitUplinkOperation(firstAttach, "the first baseline");

      const controlSocket = sockets.opened[0];
      assert.notEqual(controlSocket, undefined, "the connector dialled a control socket");
      controlSocket?.terminate();
      await waitForUplinkCondition(
        () => firstScreen.some((message) => message.type === "pane.resync-required"),
        "the reset the open browser screen is told about",
      );
      assert.equal(
        server.hasControlLeg(CREDENTIAL.nodeId),
        false,
        "the machine is between dials when the browser reattaches",
      );
      firstHandle.detach();

      // The reattach the web sends the instant it is told the stream reset.
      const secondScreen: PaneStreamMessage[] = [];
      const secondAttach = attachPane(
        opened.source,
        opened.ring,
        browserClient(secondScreen),
        attachOptions("request-2"),
      );
      await waitForUplinkCondition(
        () => world.observations.length > 1,
        "the daemon observation the readmitted machine opens",
      );
      world.observations.at(-1)?.emit({
        sequence: 1,
        full: true,
        bytes: Buffer.from("SCREEN-AFTER-THE-RECONNECT"),
      });
      await awaitUplinkOperation(secondAttach, "the baseline after the readmit");

      const snapshot = secondScreen.find((message) => message.type === "pane.snapshot");
      assert.notEqual(snapshot, undefined, "the reattached browser is sent a snapshot");
      assert.equal(
        Buffer.from(snapshot?.type === "pane.snapshot" ? snapshot.data : "", "base64").toString(),
        "SCREEN-AFTER-THE-RECONNECT",
        "the snapshot carries the pane's current screen",
      );
    },
    "readmit attach",
  );
});

/**
 * The operator's sequence on 2026-09-23, across a real connector, a real uplink socket and the real
 * sidecar: the browser is attached and streaming when the session leg carrying its observation goes
 * while the machine stays admitted. That failed the feed and the browser rendered the router's
 * internal error, rather than reattaching on the leg the connector opens next (CAI-1893).
 */
void test("a streaming pane survives its session leg going while the machine stays admitted", async () => {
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
      const sockets: ConnectorSockets = { opened: [] };
      const connector = connectorFor(server.address().port, world, feed.source, sockets);
      register(() => {
        void connector.stop();
      });
      return { world, server, connector, sockets };
    },
    async ({ world, server, sockets, connector }) => {
      connector.start();
      await waitForUplinkCondition(
        () => server.hasControlLeg(CREDENTIAL.nodeId),
        "the machine's control leg",
      );
      const opened = server.open(
        { nodeId: CREDENTIAL.nodeId, sessionId: "session-1", paneId: PANE_ID },
        MAX_FRAME_RING_BYTES,
      );
      assert.equal(opened.kind, "opened");
      if (opened.kind !== "opened") {
        return;
      }
      const screen: PaneStreamMessage[] = [];
      const attaching = attachPane(
        opened.source,
        opened.ring,
        browserClient(screen),
        attachOptions("request-1"),
      );
      await waitForUplinkCondition(
        () => world.observations.length > 0,
        "the daemon observation behind the attach",
      );
      world.latest().emit({ sequence: 1, full: true, bytes: Buffer.from("FIRST-SCREEN") });
      const handle = await awaitUplinkOperation(attaching, "the first baseline");

      // Only the session socket: the control leg stays up, which is what the capture shows.
      const sessionSocket = sockets.opened.at(-1);
      assert.notEqual(sessionSocket, sockets.opened[0], "the connector dialled a session socket");
      sessionSocket?.terminate();

      await waitForUplinkCondition(
        () => world.observations.length > 1,
        "the daemon observation the connector opens for the re-observe",
      );
      world.observations.at(-1)?.emit({
        sequence: 1,
        full: true,
        bytes: Buffer.from("SCREEN-AFTER-THE-LOST-SESSION-LEG"),
      });
      await waitForUplinkCondition(
        () => screen.some(
          (message) => message.type === "pane.output"
            && Buffer.from(message.data, "base64").toString()
              === "SCREEN-AFTER-THE-LOST-SESSION-LEG",
        ),
        "the re-baseline the reattached stream carries",
      );
      assert.equal(
        server.hasControlLeg(CREDENTIAL.nodeId),
        true,
        "the machine was admitted throughout",
      );
      assert.equal(
        screen.filter((message) => message.type === "pane.resync-required").length,
        0,
        "and the browser was never told the stream failed",
      );
      handle.close();
    },
    "streaming pane survives a lost session leg",
  );
});

/**
 * A replacement connector numbers its observation epochs from one, and a browser that stays
 * attached across the swap already accepted epoch one from the process before it. The re-observe
 * must still reach that browser rather than being skipped as an epoch it has already seen, which
 * would leave the operator on a stale screen with nothing reported (CAI-1893).
 */
void test("a streaming pane accepts the replacement connector's baseline across a process swap", async () => {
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
      const sockets: ConnectorSockets = { opened: [] };
      const first = connectorFor(server.address().port, world, feed.source, sockets);
      register(() => {
        void first.stop();
      });
      const second = connectorFor(server.address().port, world, feed.source, sockets);
      register(() => {
        void second.stop();
      });
      return { world, server, first, second };
    },
    async ({ world, server, first, second }) => {
      first.start();
      await waitForUplinkCondition(
        () => server.hasControlLeg(CREDENTIAL.nodeId),
        "the first connector's control leg",
      );
      const opened = server.open(
        { nodeId: CREDENTIAL.nodeId, sessionId: "session-1", paneId: PANE_ID },
        MAX_FRAME_RING_BYTES,
      );
      assert.equal(opened.kind, "opened");
      if (opened.kind !== "opened") {
        return;
      }
      const screen: PaneStreamMessage[] = [];
      const attaching = attachPane(
        opened.source,
        opened.ring,
        browserClient(screen),
        attachOptions("request-1"),
      );
      await waitForUplinkCondition(
        () => world.observations.length > 0,
        "the daemon observation the first connector opens",
      );
      world.latest().emit({ sequence: 1, full: true, bytes: Buffer.from("FIRST-SCREEN") });
      const handle = await awaitUplinkOperation(attaching, "the first baseline");
      const observationsBeforeTheSwap = world.observations.length;

      // A real daemon answers every observe with a frame, so the fake one does too: the retry
      // budget opens an observation per attempt, and answering only one races it. Each answer
      // carries its own screen, so a skipped baseline is visible rather than covered by a later one.
      const answeredScreens: string[] = [];
      let answered = observationsBeforeTheSwap;
      const answerEveryObservation = setInterval(() => {
        while (answered < world.observations.length) {
          answered += 1;
          const screenText = `SCREEN-FROM-OBSERVATION-${answered}`;
          answeredScreens.push(screenText);
          world.observations[answered - 1]?.emit({
            sequence: 1,
            full: true,
            bytes: Buffer.from(screenText),
          });
        }
      }, 5);

      // The replacement is admitted while the first connector's legs are still up, so the uplink
      // replaces the control connection rather than losing the machine. The first connector then
      // sees its own control close and retires its session leg, which is the leg-lost path.
      second.start();

      const deliveredScreens = (): string[] => screen
        .filter((message) => message.type === "pane.output")
        .map((message) => Buffer.from(message.type === "pane.output" ? message.data : "", "base64")
          .toString());
      try {
        await waitForUplinkCondition(
          () => answeredScreens.length > 0 && deliveredScreens().length >= answeredScreens.length,
          "every screen the daemon answered after the swap reaching the attached browser",
        );
      } finally {
        clearInterval(answerEveryObservation);
      }

      // A replacement process restarts its observation epochs at one and the browser has already
      // accepted epoch one, so every one of these is a frame an epoch comparison drops.
      assert.deepEqual(
        deliveredScreens(),
        answeredScreens,
        "every baseline the replacement delivered reached the browser, in order",
      );
      assert.equal(
        screen.filter((message) => message.type === "pane.resync-required").length,
        0,
        "and the browser was never told to resync",
      );
      handle.close();
    },
    "streaming pane across a connector process swap",
  );
});
