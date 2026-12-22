/** A real FleetConnector on the installed Cairn config's Herdr sockets, with the sidecar replaced by in-process sockets. */
import { randomUUID } from "node:crypto";
import { loadConfig } from "@cairn/contract/config";
import { CONNECTOR_PROTOCOL_VERSION, serializeFrame, type SidecarToConnectorFrame } from "@cairn/contract/fleet";
import { decodeUnixSocketPath, HerdrDaemonClient, HerdrSocketFeedSource } from "@cairn/herdr-client";
import { FleetConnector } from "../src/connector.ts";
import { identityPlatformFor } from "../src/process-capture.ts";
import { processTablePlatformFor } from "../src/process-table.ts";
import { fakeSocket, type FakeSocket } from "../test/support/fake-socket.mts";

const NODE_ID = "terminal-smoke";
const POLL_MILLISECONDS = 250;
const WAIT_MILLISECONDS = 20_000;

export type Frame = Record<string, unknown>;
export type Reply = Readonly<{ outcome: string; result?: Frame; reason?: Frame }>;

export async function waitFor<Value>(read: () => Value | undefined | Promise<Value | undefined>): Promise<Value | undefined> {
  const end = Date.now() + WAIT_MILLISECONDS;
  for (;;) {
    const value = await read();
    if (value !== undefined || Date.now() >= end) return value;
    await new Promise((resolve) => setTimeout(resolve, POLL_MILLISECONDS));
  }
}

export async function startHarness() {
  const config = await loadConfig();
  const connector = config.connector;
  if (connector === undefined) throw new Error("This machine's Cairn config has no connector section");
  const daemonClient = new HerdrDaemonClient({ nodeId: NODE_ID, stateFeedUrl: config.daemon.stateFeedUrl,
    callDeadlineMs: connector.uplink.maxBudgetMilliseconds, maxReplyFrameBytes: connector.daemon.maxFrameBytes });
  const sockets: FakeSocket[] = [];
  let generation: number | undefined;
  const holder: { connector?: FleetConnector } = {};
  const feedSource = new HerdrSocketFeedSource({ nodeId: NODE_ID, stateFeedUrl: config.daemon.stateFeedUrl,
    heartbeatIntervalMs: config.feed.heartbeatIntervalMilliseconds,
    agentListTimeoutMs: config.feed.heartbeatSilenceMilliseconds - config.feed.heartbeatIntervalMilliseconds,
    retryForProcessLifetime: true,
    onConnectionGenerationChange: (next) => {
      generation = next;
      daemonClient.setFeedGeneration(next);
      holder.connector?.daemonGenerationChanged(next);
    } });
  const tablePlatform = processTablePlatformFor(process.platform);
  const fleet = new FleetConnector({
    // As the installed connector does, so a Windows close ends the same processes.
    ...(tablePlatform === undefined ? {} : { processTable: { platform: tablePlatform,
      identityPlatform: identityPlatformFor(process.platform), maxBufferBytes: connector.uplink.processTableMaxBufferBytes } }),
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: { nodeId: NODE_ID, secret: randomUUID() },
    daemon: { clientSocketPath: decodeUnixSocketPath(connector.daemon.clientSocketUrl), protocolVersion: connector.daemon.protocolVersion,
      forkCommit: connector.daemon.forkCommit, helloTimeoutMs: connector.daemon.helloTimeoutMilliseconds, maxFrameBytes: connector.daemon.maxFrameBytes },
    session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 512, maxPendingBytes: 8_388_608,
      reobserveBudget: 8, reobserveWindowMs: 60_000, baselineTimeoutMs: 10_000 },
    daemonClient,
    feedSource,
    // The relay is reported down for the whole run, so every open below is an open with the relay down.
    githubLaneReady: () => false,
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => {
      const socket = fakeSocket();
      sockets.push(socket);
      return socket;
    },
  });
  holder.connector = fleet;
  fleet.start();
  const control = sockets[0]!;
  control.open();
  control.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: NODE_ID, fence: 0 }));
  control.receive(serializeFrame({ type: "connector.fence", nodeId: NODE_ID, fence: 0 }));
  const frames = (socket: FakeSocket): Frame[] => socket.sent.map((text) => JSON.parse(text) as Frame);
  if (await waitFor(() => generation) === undefined) {
    await fleet.stop();
    throw new Error("Herdr's event feed did not open");
  }

  async function action(name: string, payload: Frame): Promise<Reply> {
    const requestId = randomUUID();
    control.receive(serializeFrame({ type: "connector.action.request", requestId, nodeId: NODE_ID, budgetMs: 10_000,
      fence: 0, daemonGeneration: generation!, action: name, payload } as unknown as SidecarToConnectorFrame));
    const reply = await waitFor(() => frames(control).find((frame) => frame.type === "connector.action.reply" && frame.requestId === requestId));
    return (reply ?? { outcome: "no-reply" }) as unknown as Reply;
  }

  async function observe(paneId: string, expectedTerminalId: string) {
    const observationId = randomUUID();
    const before = sockets.length;
    control.receive(serializeFrame({ type: "connector.observe.open", observationId, sessionId: "terminal", paneId, expectedTerminalId }));
    const socket = sockets[before];
    socket?.open();
    const failed = () => frames(control).find((frame) => frame.type === "connector.observation.failed" && frame.observationId === observationId);
    const output = () => frames(socket!).filter((frame) => frame.type === "connector.frame");
    await waitFor(() => failed() ?? (output().length > 0 ? true : undefined));
    return {
      failed,
      text: () => output().map((frame) => Buffer.from(frame.data as string, "base64").toString("utf8")).join(""),
      frames: output,
      resize: (width: number, height: number) => control.receive(serializeFrame({ type: "connector.observe.resize", observationId, geometry: { width, height } })),
      close: () => control.receive(serializeFrame({ type: "connector.observe.close", observationId })),
    };
  }

  return { action, observe, daemonClient, nodeId: NODE_ID, processTableMaxBufferBytes: connector.uplink.processTableMaxBufferBytes, feed: () => frames(control).filter((frame) => frame.type === "connector.feed"),
    stop: async () => { await fleet.stop(); } };
}
