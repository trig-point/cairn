import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import { resolveAgentIdentitiesPath } from "@cairn/connector";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_WEBSOCKET_PATH,
  type AgentStateMessage,
  type ServerMessage,
} from "@cairn/contract";
import { configSchema, type CairnConfig } from "@cairn/contract/config";
import { decodeSocketText, type DaemonFeedSource, type RawAgentSnapshot } from "@cairn/contract/fleet";
import WebSocket, { type RawData } from "ws";
import { composeSidecar } from "../src/compose.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import { CompositionFeedServer } from "./composition-daemon-server.mts";
import { ManualSourceTimer } from "./support/manual-source-timer.mts";
import { TEST_HANG_CEILING_MILLISECONDS, withTestDeadline } from "./helpers.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import { useTemporaryStateHome } from "./private-file-fixtures.mts";

beforeEach(context => useTemporaryStateHome(context));

const ALLOWED_ORIGIN = "https://127.0.0.1";
const HOST_NODE_ID = "node-host";
const HOST_SECRET = "host-machine-secret-value";
const BOUND_ID = "0b8c0eff-e5eb-469c-b79e-c548e775ac3f";
const COLLIDING_ID = "1c9d1f00-f6fc-4a7d-8c8f-d659f886bd40";

type AttributedState = AgentStateMessage & Readonly<{ nodeId: string }>;

type HostWorld = Readonly<{
  root: string;
  rosterPath: string;
  storePath: string;
  daemonSocketPath: string;
  config: CairnConfig;
}>;

async function withHostWorld(body: (world: HostWorld) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cairn-host-identity-"));
  const daemonSocket = socketFixtureAddress(process.platform);
  const credentialPath = join(root, "credentials", "host.json");
  await mkdir(join(root, "credentials"), { recursive: true });
  await writeFile(credentialPath, JSON.stringify({ nodeId: HOST_NODE_ID, secret: HOST_SECRET }), "utf8");
  const rosterPath = join(root, "roster", "dispatch-roster.json");
  const config = configSchema.parse({
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 5_000,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: null,
      uplink: {
        initialTransitAllowanceMs: 0,
        maximumTransitAllowanceMs: 1,
        minimumActionBudgetMs: 1,
        lateReplyGraceMs: 1,
        maxPendingActions: 16,
      },
      fleet: {
        machines: [{ nodeId: HOST_NODE_ID, credentialPath }],
        statePath: join(root, "state", "fleet-revocation.json"),
        uplink: { bindHost: "127.0.0.1", port: 0 },
      },
    },
    daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: daemonSocket.socketUrl, nodeId: HOST_NODE_ID },
    fleet: { dispatchRosterPath: rosterPath },
    lease: { ttlMilliseconds: 10_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 2_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 1_000,
      maxReplyFrameBytes: 65_536,
      deliveryTimeoutMilliseconds: 2_000,
      pollIntervalMilliseconds: 10,
      observationLines: 40,
    },
    spawn: {
      startTimeoutMilliseconds: 60_000,
      readinessTimeoutMilliseconds: 30_000,
      daemonCallTimeoutMilliseconds: 10_000,
    },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 30_000, heartbeatIntervalMilliseconds: 10_000 },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  });
  try {
    await body({
      root,
      rosterPath,
      storePath: resolveAgentIdentitiesPath(rosterPath),
      daemonSocketPath: daemonSocket.socketPath,
      config,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeStore(storePath: string, records: Readonly<Record<string, unknown>>): Promise<void> {
  await mkdir(join(storePath, ".."), { recursive: true });
  await writeFile(storePath, JSON.stringify({ version: 1, records }), "utf8");
}

function claudeRecord(value: string): Readonly<Record<string, unknown>> {
  return {
    herdrSession: "default",
    agentKind: "claude",
    tuple: { agent: "claude", source: "herdr:claude", kind: "id", value },
  };
}

function claudeAgent(index: number, value: string | undefined): RawAgentSnapshot {
  return {
    terminal_id: `host-term-${String(index)}`,
    pane_id: `w1:p${String(index)}`,
    workspace_id: "w1",
    agent_status: "working",
    agent: "claude",
    name: `host-agent-${String(index)}`,
    ...(value === undefined ? {} : { agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value } }),
  };
}

async function waitForCondition(condition: () => boolean, description: string): Promise<void> {
  let polling = true;
  const poll = (async () => {
    while (polling) {
      if (condition()) {
        return;
      }
      await new Promise((resolveTick) => setTimeout(resolveTick, 10));
    }
  })();
  try {
    await withTestDeadline(poll, description, TEST_HANG_CEILING_MILLISECONDS);
  } finally {
    polling = false;
  }
}

/** Composes the sidecar, subscribes one browser, and returns each agent's latest served row. */
async function servedRows(
  world: HostWorld,
  hostAgents: readonly RawAgentSnapshot[],
  options: Readonly<{ remote?: Readonly<{ source: DaemonFeedSource; publish: () => void }>; expectRows: number }>,
): Promise<ReadonlyMap<string, AttributedState>> {
  const daemon = new CompositionFeedServer(world.daemonSocketPath, { agents: hostAgents });
  await daemon.ready();
  const composed = await composeSidecar(world.config, {
    // A missing roster is reported on every start; these tests do not read it.
    onDiagnostic: () => undefined,
    ...(options.remote === undefined ? {} : { feedSources: [options.remote.source] }),
  });
  const socket = new WebSocket(
    new URL(SIDECAR_WEBSOCKET_PATH, `ws://127.0.0.1:${String(composed.address.port)}`).toString(),
    [SIDECAR_AUTH_SUBPROTOCOL],
    { origin: ALLOWED_ORIGIN },
  );
  try {
    await withTestDeadline(new Promise<void>((resolveOpen, reject) => {
      socket.once("open", () => resolveOpen());
      socket.once("error", reject);
    }), "browser socket open", TEST_HANG_CEILING_MILLISECONDS);
    const messages: ServerMessage[] = [];
    socket.on("message", (data: RawData) => {
      messages.push(JSON.parse(decodeSocketText(data)) as ServerMessage);
    });
    await runClientHello(socket, {
      requestId: "host-identity-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      timeoutMilliseconds: 5_000,
    });
    options.remote?.publish();
    socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "host-identity-feed" }));
    const latest = (): Map<string, AttributedState> => {
      const rows = new Map<string, AttributedState>();
      for (const message of messages) {
        if (message.type === "agent.state") {
          rows.set(`${message.nodeId}/${message.agentId}`, message as AttributedState);
        }
      }
      return rows;
    };
    await waitForCondition(() => latest().size >= options.expectRows, "every expected agent row");
    return latest();
  } finally {
    socket.close();
    await composed.close();
    await daemon.close();
  }
}

function identityOf(row: AttributedState | undefined): Readonly<{ cairnAgentId: unknown; status: unknown }> {
  assert.ok(row !== undefined, "the agent row was served");
  return { cairnAgentId: row.cairnAgentId, status: row.cairnAgentIdStatus };
}

void test("an agent on the sidecar's own machine with a bound record carries its Cairn agent ID and status bound", async () => {
  await withHostWorld(async (world) => {
    await writeStore(world.storePath, { [BOUND_ID]: claudeRecord("host-conversation") });
    const rows = await servedRows(world, [claudeAgent(0, "host-conversation")], { expectRows: 1 });
    assert.deepEqual(identityOf(rows.get(`${HOST_NODE_ID}/host-term-0`)), { cairnAgentId: BOUND_ID, status: "bound" });
  });
});

void test("unproven and none reach the sidecar's own machine's rows the same way", async () => {
  await withHostWorld(async (world) => {
    await writeStore(world.storePath, { [COLLIDING_ID]: claudeRecord("listed-twice") });
    const rows = await servedRows(world, [
      claudeAgent(0, "listed-twice"),
      claudeAgent(1, "listed-twice"),
      claudeAgent(2, "no-record"),
      claudeAgent(3, undefined),
    ], { expectRows: 4 });
    assert.deepEqual(identityOf(rows.get(`${HOST_NODE_ID}/host-term-0`)), { cairnAgentId: null, status: "unproven" });
    assert.deepEqual(identityOf(rows.get(`${HOST_NODE_ID}/host-term-1`)), { cairnAgentId: null, status: "unproven" });
    assert.deepEqual(identityOf(rows.get(`${HOST_NODE_ID}/host-term-2`)), { cairnAgentId: null, status: "none" });
    assert.deepEqual(identityOf(rows.get(`${HOST_NODE_ID}/host-term-3`)), { cairnAgentId: null, status: "none" });
  });
});

void test("a lane on the sidecar's own machine resolves its parent by ID and keeps it across a parent rename", async () => {
  await withHostWorld(async (world) => {
    const parentTerminal = "host-term-0";
    await writeStore(world.storePath, { [BOUND_ID]: claudeRecord("orchestrator-conversation") });
    await writeFile(world.rosterPath, JSON.stringify({
      version: 2,
      agents: { "host-lane": { parentName: "host-orch", parentAgentId: BOUND_ID } },
    }), "utf8");
    const parentNamed = (name: string): RawAgentSnapshot => ({ ...claudeAgent(0, "orchestrator-conversation"), name });
    const lane: RawAgentSnapshot = { ...claudeAgent(1, "lane-conversation"), name: "host-lane" };
    const daemon = new CompositionFeedServer(world.daemonSocketPath, { agents: [parentNamed("host-orch"), lane] });
    await daemon.ready();
    const timer = new ManualSourceTimer();
    const composed = await composeSidecar(world.config, { feedTimer: timer, onDiagnostic: () => undefined });
    const socket = new WebSocket(
      new URL(SIDECAR_WEBSOCKET_PATH, `ws://127.0.0.1:${String(composed.address.port)}`).toString(),
      [SIDECAR_AUTH_SUBPROTOCOL],
      { origin: ALLOWED_ORIGIN },
    );
    try {
      await withTestDeadline(new Promise<void>((resolveOpen, reject) => {
        socket.once("open", () => resolveOpen());
        socket.once("error", reject);
      }), "browser socket open", TEST_HANG_CEILING_MILLISECONDS);
      const messages: ServerMessage[] = [];
      socket.on("message", (data: RawData) => {
        messages.push(JSON.parse(decodeSocketText(data)) as ServerMessage);
      });
      await runClientHello(socket, {
        requestId: "host-parent-hello",
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
        capabilities: [],
        timeoutMilliseconds: 5_000,
      });
      socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "host-parent-feed" }));
      const laneRows = (): AttributedState[] => messages.filter((message): message is AttributedState =>
        message.type === "agent.state"
        && message.nodeId === HOST_NODE_ID && message.agentName === "host-lane");
      const parentLink = (row: AttributedState | undefined): unknown => ({
        parentAgentId: row?.parentAgentId,
        parentName: row?.parentRef?.kind === "name" ? row.parentRef.value : undefined,
      });

      await waitForCondition(() => laneRows().length > 0, "the lane's first row");
      assert.deepEqual(parentLink(laneRows().at(-1)), { parentAgentId: parentTerminal, parentName: "host-orch" });

      // The rename changes the lane's row whichever way its parent resolves, so this waits on that.
      const rowsBeforeRename = laneRows().length;
      daemon.setAgents([parentNamed("host-orch-renamed"), lane]);
      timer.advance(world.config.feed.heartbeatIntervalMilliseconds);
      await waitForCondition(() => laneRows().length > rowsBeforeRename, "the lane's row after the parent's rename");
      assert.deepEqual(parentLink(laneRows().at(-1)), { parentAgentId: parentTerminal, parentName: "host-orch-renamed" });
    } finally {
      socket.close();
      await composed.close();
      await daemon.close();
    }
  });
});
