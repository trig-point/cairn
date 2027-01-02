import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { writeSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SEEN_ABSENCE_MS } from "../src/seen-agents.ts";
import { MemoryRevocationStore } from "../src/connector-uplink/registry.ts";
import nodeTest, { beforeEach, type TestContext } from "node:test";
import {
  readLaneAttempts,
  AgentProcessReader,
  createAgentIdentities,
  recordAgentIdentity,
  resolveAgentIdentitiesPath,
  DispatchRosterReader,
  FleetConnector,
  realActionTimer,
  clearDispatchRosterParent,
  laneEvidenceBody,
  laneEvidenceDigest,
  requestLaneAttemptPage,
  setDispatchRosterParent,
  startSpawnRelayListener,
  type FleetConnectorOptions,
  webSocketUplink,
  type UplinkSocketFactory,
  createCodexLbAccounts,
} from "@cairn/connector";
import {
  Deadline,
  DirectoryListing,
  HerdrDaemonClient,
  HerdrSocketFeedSource,
} from "@cairn/herdr-client";
import {
  CHECK_AGENT_MODELS,
  LEASE_RENEW_CAPABILITY,
  LOCAL_SIGN_IN_HEADER,
  LINEAR_TEAM_KEYS_PATH,
  LINEAR_WEB_ORIGIN,
  linearTeamKeysResponseSchema,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_WEBSOCKET_PATH,
  type ServerMessage,
} from "@cairn/contract";
import {
  CONNECTOR_CLOSE_REVOKED_CODE,
  CONNECTOR_CLOSE_REVOKED_REASON,
  CONNECTOR_PROTOCOL_VERSION,
  FLEET_REFUSAL_HEADER,
  FLEET_REFUSAL_REVOKED,
  RELEASE_BUILD_NOT_REPORTED,
  decodeSocketText,
  machineSubprotocols,
  parseConnectorFrame,
  parseSidecarFrame,
  serializeFrame,
  serializeHeartbeat,
  type ConnectorActionRequestFrame,
  type MachineOs,
  type SidecarToConnectorFrame,
  type SpawnRelayRequest,
  type UplinkActionName,
} from "@cairn/contract/fleet";
import { configSchema, DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS, READINESS_SAMPLE_INTERVAL_MS, resolveArchitectureStorePath, resolveMachineReportsPath, SecretValue, type CairnConfig } from "@cairn/contract/config";
import { decodeTrackedWorkSummary } from "@cairn/contract/tracked-work-page";
import { AgentProfileStore } from "@cairn/corpus-core/agent-profile";
import { BUILD_UPLOADER, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";
import { buildFileNames } from "@cairn/contract/proven-build";
import { AGENT_PROFILE_DIRECTORY } from "@cairn/corpus-core/aidb-root";
import { shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import { createProfileStoragePrivacy } from "@cairn/host-service";
import WebSocket, { type RawData } from "ws";
import { composeSidecar as startSidecar, type ComposedSidecar } from "../src/compose.ts";
import { MachineReports } from "../src/machine-reports.ts";
import { SessionTicketStore } from "../src/session-ticket-store.ts";
import { Launches } from "../src/spawn/launches.ts";
import { LaunchRecordStore } from "../src/feed/launch-records.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import { CompositionFeedServer } from "./composition-daemon-server.mts";
import { ManualSourceTimer } from "./support/manual-source-timer.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import {
  dialOutcome,
  fakeObservations,
  openUplinkSocket,
  scriptedFeedSource,
  uplinkUrlFor,
  upgradeRefusal,
  withUplinkFixture,
  type FakeObservation,
  type ResourceRegistrar,
} from "./connector-uplink-harness.mts";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, closeWebSocket, localPageCredentials, openLocalPage, TEST_HANG_CEILING_MILLISECONDS, VALID_TOKEN, waitForTestCondition, withTestDeadline } from "./helpers.mts";
import { credentialSubprotocol } from "../src/auth.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { TrackedWorkStore, trackedWorkStorePath } from "../src/tracked-work-store.ts";
import { pinDirectory } from "./pinned-workspace.mts";
import { calibrationFixture, calibrationHarness } from "./support/lane-calibration.mts";
import { CODEX_EMPTY_PROMPT_SCREEN } from "./feed-question-harness.mts";
import { SteppedClock } from "./spawn-stages-harness.mts";
import { useTemporaryStateHome } from "./private-file-fixtures.mts";

beforeEach(context => {
  writeSync(2, `Test started: ${context.name}\n`);
  return useTemporaryStateHome(context);
});

let pendingPhase = "world setup";
function inPhase<TValue>(name: string, operation: () => Promise<TValue>): Promise<TValue> {
  pendingPhase = name;
  return operation();
}
// A rejected deadline alone leaves live sockets holding the test worker open.
function test(name: string, body: (context: TestContext) => Promise<void>): Promise<void> {
  return nodeTest(name, async context => {
    pendingPhase = "world setup";
    const watchdog = setTimeout(() => {
      writeSync(2, `Test timed out: ${name}; pending phase: ${pendingPhase}\n`);
      process.exit(1);
    }, TEST_HANG_CEILING_MILLISECONDS);
    try {
      await body(context);
    } finally {
      clearTimeout(watchdog);
    }
  });
}

const ALLOWED_ORIGIN = "https://127.0.0.1";
/** The identity tested here: the sidecar's own daemon, also reached over a connector. */
const LOCAL_NODE_ID = "node-compose";
const LOCAL_SECRET = "local-machine-secret-value";
const LOCAL_SECOND_SECRET = "local-machine-second-secret";
const REMOTE_NODE_ID = "machine-a";
const REMOTE_SECRET = "machine-a-secret-value-here";
const LOCAL_SESSION_ID = "local-session";
const LOCAL_PANE_ID = "local-pane";
const OLD_FEED_RECONNECT_BUDGET = 5;
const FEED_RECONNECT_INITIAL_DELAY_MS = 10;
type MachineRow = Readonly<{ nodeId: string; credentialPath: string }>;
type ObservedClose = Readonly<{ code: number; reason: string }>;
type RawControlLeg = Readonly<{ socket: WebSocket; closes: ObservedClose[] }>;

function localFleetConfig(
  options: Readonly<{
    uplinkPort: number;
    statePath: string;
    machines: readonly MachineRow[];
    daemonSocketUrl: string;
  }>,
): CairnConfig {
  return configSchema.parse({
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 5_000,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: VALID_TOKEN,
      uplink: {
        initialTransitAllowanceMs: 0,
        maximumTransitAllowanceMs: 1,
        minimumActionBudgetMs: 1,
        lateReplyGraceMs: 1,
        maxPendingActions: 16,
      },
      fleet: {
        machines: [...options.machines],
        statePath: options.statePath,
        uplink: { bindHost: "127.0.0.1", port: options.uplinkPort },
      },
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: options.daemonSocketUrl,
      nodeId: LOCAL_NODE_ID,
    },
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
    feed: {
      heartbeatSilenceMilliseconds: 30_000,
      heartbeatIntervalMilliseconds: 10_000,
    },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  });
}

type LocalWorld = { lastUplinkPort: number } & Readonly<{
  root: string;
  statePath: string;
  daemonSocketPath: string;
  daemonSocketUrl: string;
  /** The row for the sidecar's own daemon identity. */
  localRow: MachineRow;
  /** The same identity under a second secret, for rotation and for the duplicate refusal. */
  localRotatedRow: MachineRow;
  remoteRow: MachineRow;
  diagnostics: unknown[];
  configWith: (machines: readonly MachineRow[]) => CairnConfig;
}>;

async function composeSidecar(
  world: LocalWorld,
  config: Parameters<typeof startSidecar>[0],
  options?: Parameters<typeof startSidecar>[1],
): Promise<ComposedSidecar> {
  const composed = await startSidecar(config, options);
  if (composed.connectorUplink !== undefined) world.lastUplinkPort = composed.connectorUplink.address().port;
  return composed;
}

async function withLocalWorld(body: (world: LocalWorld) => Promise<void>): Promise<void> {
  const root = await inPhase("world setup: mkdtemp", async () => (mkdtemp(join(tmpdir(), "cairn-local-connector-"))));
  let unpin: (() => Promise<void>) | undefined;
  try {
    unpin = await inPhase("world setup: pinDirectory", async () => (pinDirectory(root)));
    const daemonSocketAddress = socketFixtureAddress(process.platform);
    const credentials = join(root, "credentials");
    await inPhase("world setup: mkdir", async () => (mkdir(credentials, { recursive: true })));
    const writeCredential = async (
      fileName: string,
      nodeId: string,
      secret: string,
    ): Promise<MachineRow> => {
      const credentialPath = join(credentials, fileName);
      await inPhase("world setup: writeFile", async () => (writeFile(credentialPath, JSON.stringify({ nodeId, secret }), "utf8")));
      return { nodeId, credentialPath };
    };
    const world: LocalWorld = {
      root,
      lastUplinkPort: 0,
      statePath: join(root, "state", "fleet-revocation.json"),
      daemonSocketPath: daemonSocketAddress.socketPath,
      daemonSocketUrl: daemonSocketAddress.socketUrl,
      localRow: await inPhase("world setup: writeCredential", async () => (writeCredential("local.json", LOCAL_NODE_ID, LOCAL_SECRET))),
      localRotatedRow: await inPhase("world setup: writeCredential", async () => (writeCredential("local-second.json", LOCAL_NODE_ID, LOCAL_SECOND_SECRET))),
      remoteRow: await inPhase("world setup: writeCredential", async () => (writeCredential("remote.json", REMOTE_NODE_ID, REMOTE_SECRET))),
      diagnostics: [],
      configWith: (machines) =>
        localFleetConfig({
          uplinkPort: 0,
          statePath: world.statePath,
          machines,
          daemonSocketUrl: world.daemonSocketUrl,
        }),
    };
    await inPhase("body", async () => (body(world)));
  } finally {
    try {
      await inPhase("world teardown: unpin", async () => (unpin?.()));
    } finally {
      await inPhase("world teardown: rm", async () => (rm(root, { recursive: true, force: true })));
    }
  }
}

async function composeWith(
  world: LocalWorld,
  machines: readonly MachineRow[],
): Promise<ComposedSidecar> {
  return await inPhase("composeSidecar", async () => (composeSidecar(world, world.configWith(machines), {
    onDiagnostic: (message) => world.diagnostics.push(message),
  })));
}

async function waitForCondition(condition: () => boolean, description: string): Promise<void> {
  await inPhase(description, async () => waitForTestCondition(condition, description));
}

async function waitForLocalActionCapability(
  composed: ComposedSidecar,
  action: UplinkActionName,
): Promise<void> {
  await waitForCondition(
    () => {
      const capabilities = composed.connectorUplink?.actionCapabilitiesFor(LOCAL_NODE_ID) ?? [];
      return capabilities.includes(action) && capabilities.includes("workspace.create");
    },
    `the local connector to admit ${action}`,
  );
}

/** Every diagnostic the composer emitted that names a feed the local identity must never have. */
function duplicateFeedDiagnostics(world: LocalWorld): string[] {
  return world.diagnostics
    .map((entry) => String(entry))
    .filter(
      (entry) =>
        entry.includes("Duplicate daemon feed source")
        || entry.includes("Unknown daemon feed machine")
        || entry.includes("failed effect(s)")
        || entry.includes("could not be registered after the startup reconciliation"),
    );
}

type BrowserSocket = Readonly<{
  socket: WebSocket;
  messages: ServerMessage[];
  close: () => Promise<void>;
}>;

async function openBrowser(port: number, helloRequestId: string, token = new SecretValue(VALID_TOKEN), register?: ResourceRegistrar): Promise<BrowserSocket> {
  return finishBrowserHello(await openLocalPage(port, token.reveal()), helloRequestId, register);
}

async function openProgram(port: number, helloRequestId: string, protocols: string[], register: ResourceRegistrar): Promise<BrowserSocket> {
  const url = new URL(SIDECAR_WEBSOCKET_PATH, `ws://127.0.0.1:${port}`);
  const socket = new WebSocket(url.toString(), protocols, {
    origin: ALLOWED_ORIGIN,
  });
  register(() => socket.terminate());
  await withTestDeadline(
    new Promise<void>((resolveOpen, reject) => {
      socket.once("open", () => resolveOpen());
      socket.once("error", reject);
    }),
    "browser socket open",
  );
  return finishBrowserHello(socket, helloRequestId);
}

async function finishBrowserHello(socket: WebSocket, helloRequestId: string, register?: ResourceRegistrar): Promise<BrowserSocket> {
  register?.(() => socket.terminate());
  const messages: ServerMessage[] = [];
  socket.on("message", (data: RawData) => {
    messages.push(JSON.parse(decodeSocketText(data)) as ServerMessage);
  });
  await inPhase("runClientHello", async () => (runClientHello(socket, {
    requestId: helloRequestId,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [LEASE_RENEW_CAPABILITY],
    timeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS,
  })));
  return {
    socket,
    messages,
    close: () => closeWebSocket(socket),
  };
}

/** Which node ids the roster names; a machine with no feed source is omitted. */
async function feedNodeIds(port: number, requestId: string): Promise<ReadonlySet<string>> {
  const browser = await inPhase("openBrowser", async () => (openBrowser(port, `${requestId}-hello`)));
  try {
    browser.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId }));
    await waitForCondition(
      () => browser.messages.some((message) => {
        const identified = message as ServerMessage & Readonly<{ nodeId?: string }>;
        return identified.type === "agent.feed.status" && identified.nodeId !== undefined;
      }),
      `the agent.feed.status event for ${requestId}`,
    );
    const nodeIds = new Set<string>();
    for (const message of browser.messages) {
      const identified = message as ServerMessage & Readonly<{ nodeId?: string }>;
      if (identified.type === "agent.feed.status" && identified.nodeId !== undefined) {
        nodeIds.add(identified.nodeId);
      }
    }
    return nodeIds;
  } finally {
    await inPhase("browser.close", async () => (browser.close()));
  }
}

type HoldStart = (deliver: () => void, send: (text: string) => void) => void;

function tracedSocketFactory(
  closeEvents: ObservedClose[],
  receivedFrames?: string[],
  fenceDelivery?: { held: boolean; release?: () => void },
  holdStart?: HoldStart,
  holdGrant?: (deliver: () => void) => void,
  sendFrame?: (text: string, send: (replacement?: string) => void) => void,
): UplinkSocketFactory {
  return (url, subprotocols) => {
    const socket = webSocketUplink(new WebSocket(url, [...subprotocols]));
    return {
      ...socket,
      send: text => sendFrame === undefined ? socket.send(text) : sendFrame(text, (replacement = text) => socket.send(replacement)),
      onMessage: (listener) => {
        socket.onMessage((text) => {
          receivedFrames?.push(text);
          if (
            fenceDelivery?.held === true
            && parseSidecarFrame(text).type === "connector.fence"
          ) {
            fenceDelivery.release = () => listener(text);
            return;
          }
          const frame = holdStart === undefined && holdGrant === undefined ? undefined : parseSidecarFrame(text);
          if (holdGrant !== undefined && frame?.type === "connector.agent-profile.reply"
            && frame.result.outcome === "authorize-workspace") {
            holdGrant(() => listener(text));
            return;
          }
          if (holdStart !== undefined && frame?.type === "connector.action.request" && frame.action === "agent.start") {
            holdStart(() => listener(text), (heartbeat) => socket.send(heartbeat));
            return;
          }
          listener(text);
        });
      },
      onClose: (listener) => {
        socket.onClose((close) => {
          closeEvents.push(close);
          listener(close);
        });
      },
    };
  };
}

async function openRawControlLeg(
  composed: ComposedSidecar,
  port: number,
  nodeId: string,
  secret: string,
  legName: string,
  options: Readonly<{
    capabilities?: readonly UplinkActionName[];
    protocolVersion?: number;
    managedPlacement?: true;
    terminals?: true;
    os?: MachineOs;
    onFrame?: (frame: SidecarToConnectorFrame, socket: WebSocket) => void;
  }> = {},
): Promise<RawControlLeg> {
  const socket = await inPhase("openUplinkSocket", async () => (openUplinkSocket(() => undefined, port, machineSubprotocols(secret))));
  socket.on("error", () => undefined);
  if (options.onFrame !== undefined) {
    socket.on("message", (data: RawData) => {
      options.onFrame?.(parseSidecarFrame(decodeSocketText(data)), socket);
    });
  }
  const closes: ObservedClose[] = [];
  socket.on("close", (code, reason) => {
    closes.push({ code, reason: reason.toString() });
  });
  try {
    socket.send(serializeFrame({
      type: "connector.hello",
      protocolVersion: options.protocolVersion ?? CONNECTOR_PROTOCOL_VERSION,
      forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
      daemonProtocolVersion: 20,
      ...(options.managedPlacement === true ? { managedPlacement: 1 as const } : {}),
      ...(options.terminals === true ? { terminals: true as const } : {}),
      ...(options.os === undefined ? {} : { os: options.os }),
      ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
    }));
    socket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
    await waitForCondition(
      () => composed.connectorUplink?.open(
        { nodeId, sessionId: `${legName}-session`, paneId: `${legName}-pane` },
        1_024,
      ).kind === "opened",
      `the ${legName} control leg to register at the uplink`,
    );
  } catch (error: unknown) {
    socket.close();
    throw error;
  }
  return { socket, closes };
}

async function openLiveLocalObservation(
  composed: ComposedSidecar,
  browser: BrowserSocket,
  observations: ReturnType<typeof fakeObservations>,
  requestId: string,
): Promise<FakeObservation> {
  await waitForCondition(
    () => composed.connectorUplink?.open(
      { nodeId: LOCAL_NODE_ID, sessionId: `${requestId}-probe`, paneId: `${requestId}-probe` },
      1_024,
    ).kind === "opened",
    `the ${requestId} local connector control leg to register at the uplink`,
  );
  browser.socket.send(
    JSON.stringify({ type: "agent.feed.subscribe", requestId: `${requestId}-feed` }),
  );
  await waitForCondition(
    () => browser.messages.some(
      (message) => message.type === "agent.state"
        && (message as ServerMessage & Readonly<{ nodeId?: string }>).nodeId === LOCAL_NODE_ID,
    ),
    `the local agent.state event for ${requestId}`,
  );
  browser.socket.send(
    JSON.stringify({
      type: "pane.attach",
      requestId: `${requestId}-attach`,
      nodeId: LOCAL_NODE_ID,
      sessionId: LOCAL_SESSION_ID,
      paneId: LOCAL_PANE_ID,
    }),
  );
  await waitForCondition(
    () => observations.observations.length > 0,
    `the ${requestId} local daemon observation to open`,
  );
  const observation = observations.latest();
  observation.emit({
    sequence: 1,
    full: true,
    bytes: Buffer.from(`${requestId}-baseline`),
  });
  await waitForCondition(
    () => browser.messages.some((message) => message.type === "pane.snapshot"),
    `the ${requestId} local pane snapshot to arrive`,
  );
  return observation;
}

async function assertLocalFeedDeliversAfterReload(
  daemon: CompositionFeedServer,
  browser: BrowserSocket,
  reloadName: string,
): Promise<void> {
  const messageCountBeforeEvent = browser.messages.length;
  daemon.emitEvent({
    event: "pane.agent_status_changed",
    data: {
      pane_id: LOCAL_PANE_ID,
      workspace_id: "local-workspace",
      agent_status: "idle",
    },
  });
  await waitForCondition(
    () => browser.messages.slice(messageCountBeforeEvent).some(
      (message) => message.type === "agent.state"
        && (message as ServerMessage & Readonly<{ nodeId?: string }>).nodeId === LOCAL_NODE_ID
        // Test contract corrected because: an idle status now publishes unknown until a read proves
        // an empty prompt (CAI-2040); any idle reading proves the feed delivered the event.
        && message.state === "unknown",
    ),
    `the local daemon feed to deliver the post-${reloadName} agent.state event`,
  );
}

function localConnector(
  uplinkPort: number,
  secret: string,
  daemonSocketPath: string,
  daemonSocketUrl: string,
  observations: ReturnType<typeof fakeObservations>,
  closeEvents?: ObservedClose[],
  receivedFrames?: string[],
  nodeId = LOCAL_NODE_ID,
  providerAccounts?: ReturnType<typeof createCodexLbAccounts>,
): FleetConnector {
  return new FleetConnector({
    ...(providerAccounts === undefined ? {} : { providerAccounts: { codex: providerAccounts } }),
    uplinkUrl: uplinkUrlFor(uplinkPort),
    credential: { nodeId, secret },
    daemon: {
      clientSocketPath: "/unused-by-the-injected-observations",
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
    // The sidecar uses its own daemon feed when the connector identifies as the local node.
    feedSource: scriptedFeedSource(nodeId).source,
    reconnectInitialDelayMs: 50,
    reconnectMaxDelayMs: 500,
    observationFactory: observations.factory,
    daemonClient: new HerdrDaemonClient({
      nodeId,
      stateFeedUrl: daemonSocketUrl,
      callDeadlineMs: 5_000,
      maxReplyFrameBytes: 65_536,
    }),
    ...(closeEvents === undefined && receivedFrames === undefined
      ? {}
      : { socketFactory: tracedSocketFactory(closeEvents ?? [], receivedFrames) }),
  });
}

void test("the member socket reads bounded saved attempt pages from the composed sidecar", async () => {
  await withLocalWorld(async world => {
    await mkdir(dirname(world.statePath), { recursive: true });
    const store = new DatabaseSync(`${world.statePath}.lane-attempts.sqlite`);
    const sessionId = "50000000-0000-4000-8000-000000000001";
    try {
      store.exec("CREATE TABLE lane_attempts (request_id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
      // One commit for every row: outside a transaction each insert waits for the disk.
      store.exec("BEGIN");
      const insert = store.prepare("INSERT INTO lane_attempts VALUES (?, ?)");
      const row = (requestId: string, name: string) => ({
        id: requestId, digest: "digest", principal: "principal",
        request: { requestId, nodeId: LOCAL_NODE_ID, name, kind: "claude", firstPrompt: "private brief" },
      });
      for (let index = 0; index < 256; index += 1) {
        const requestId = `old-${index}`;
        insert.run(requestId, JSON.stringify({ ...row(requestId, "no-session"), phase: "done" }));
      }
      insert.run("ended", JSON.stringify({ ...row("ended", "saved-lane"), phase: "done", workingDirectory: "/work",
        live: { sessionId, confirmed: true }, replyFields: { model: "opus", effort: "high",
          parentRef: { kind: "name", value: "crew-orch", node: "parent-machine" } } }));
      insert.run("open", JSON.stringify({ ...row("open", "resuming-lane"), phase: "start", start: { resumeSessionId: sessionId } }));
      store.exec("COMMIT");
    } finally { store.close(); }

    const sidecar = await composeWith(world, [world.remoteRow]);
    const connector = localConnector(world.lastUplinkPort, REMOTE_SECRET, world.daemonSocketPath, world.daemonSocketUrl,
      fakeObservations(), undefined, undefined, REMOTE_NODE_ID);
    try {
      connector.start();
      await waitForCondition(() => sidecar.connectorUplink?.hasControlLeg(REMOTE_NODE_ID) === true, "member control leg");
      const socketName = process.platform === "win32" ? undefined : "relay.sock";
      const { socketPath } = socketFixtureAddress(process.platform, socketName, await realpath(world.root));
      const key = Buffer.alloc(32, 1);
      const listener = await startSpawnRelayListener({ socketPath, key, privateWindowsPipe: {},
        relay: request => connector.relaySpawn(request), readLaneAttempts: (after, signal) => connector.readLaneAttempts(after, signal) });
      try {
        const signal = AbortSignal.timeout(TEST_HANG_CEILING_MILLISECONDS);
        assert.deepEqual(await requestLaneAttemptPage(socketPath, key, 0, signal), { kind: "rows", rows: [], next: 256 });
        assert.deepEqual(await requestLaneAttemptPage(socketPath, key, 256, signal), { kind: "rows", rows: [
          { rowid: 257, phase: "done", machine: LOCAL_NODE_ID, name: "saved-lane", kind: "claude",
            sessionId, workingDirectory: "/work", model: "opus", effort: "high",
            parentName: "crew-orch", parentNode: "parent-machine", managed: false },
          { rowid: 258, phase: "start", machine: LOCAL_NODE_ID, name: "resuming-lane", sessionId, state: "starting" },
        ] });
        assert.deepEqual(await requestLaneAttemptPage(socketPath, key, 258, signal), { kind: "rows", rows: [] });
        await sidecar.close();
        assert.deepEqual(await requestLaneAttemptPage(socketPath, key, 0, signal), { kind: "sidecar-unreachable" });
      } finally { await listener.close(); }
    } finally {
      await connector.stop();
      await sidecar.close();
    }
  });
});

// The fake daemon answers every readiness read with the same idle shell, so a sample wait can move
// this clock on by its delay and fire next turn: the stable window still sees 1 s pass (CAI-6397).
function steppedReadinessTime(): Required<Pick<FleetConnectorOptions, "actionClock" | "actionTimer">> {
  let skippedMs = 0;
  return {
    actionClock: () => performance.now() + skippedMs,
    actionTimer: (callback, delayMs) => {
      if (delayMs !== READINESS_SAMPLE_INTERVAL_MS) return realActionTimer(callback, delayMs);
      const immediate = setImmediate(() => { skippedMs += delayMs; callback(); });
      return () => clearImmediate(immediate);
    },
  };
}

// The resume case closes its sidecar with a start held on purpose; it checks the restart, not the drain length.
const drainOnNextTurn = (callback: () => void): () => void => {
  const immediate = setImmediate(callback);
  return () => clearImmediate(immediate);
};

function localActionConnector(
  world: LocalWorld,
  rosterPath: string,
  rosterMutation?: FleetConnectorOptions["rosterMutation"],
  receivedFrames?: string[],
  fenceDelivery?: { held: boolean; release?: () => void },
  sessionLister?: FleetConnectorOptions["sessionLister"],
  holdStart?: HoldStart,
  profile?: { verify: NonNullable<FleetConnectorOptions["verifySpawnProfile"]>; holdGrant: (deliver: () => void) => void },
  routing: Pick<FleetConnectorOptions, "managedRoutes" | "launchRoute" | "workspaceEnvironment" | "agentIdentities" | "startAttemptStateRoot"
    | "harness" | "agentCliPresence" | "launchRoutes" | "keepaliveIntervalMs" | "keepaliveTimeoutMs" | "keepaliveTimer"> = {},
  sendFrame?: (text: string, send: (replacement?: string) => void) => void,
  target = { nodeId: LOCAL_NODE_ID, secret: LOCAL_SECRET },
): FleetConnector {
  const daemonClient = new HerdrDaemonClient({
    nodeId: target.nodeId,
    stateFeedUrl: world.daemonSocketUrl,
    callDeadlineMs: 5_000,
    maxReplyFrameBytes: 65_536,
  });
  const connectorHolder: { connector?: FleetConnector } = {};
  const localDirectoryListing = new DirectoryListing(target.nodeId, world.root);
  const directoryListing = {
    list: (message: Parameters<DirectoryListing["list"]>[0]) => localDirectoryListing.list(message),
    resolve: (message: Parameters<DirectoryListing["resolve"]>[0]) => localDirectoryListing.resolve(message),
    hasConfiguredRoot: (): boolean => true,
  };
  const feedSource = new HerdrSocketFeedSource({
    nodeId: target.nodeId,
    stateFeedUrl: world.daemonSocketUrl,
    heartbeatIntervalMs: 10_000,
    agentListTimeoutMs: 5_000,
    maxReconnectAttempts: 3,
    onConnectionGenerationChange: (generation) => {
      daemonClient.setFeedGeneration(generation);
      connectorHolder.connector?.daemonGenerationChanged(generation);
    },
  });
  const connector = new FleetConnector({
    ...steppedReadinessTime(),
    harness: { current: () => ({ ...calibrationHarness, codex: { status: "read", value: { version: "3.0.0" } } }), refresh() {}, stop() {} },
    ...(holdStart === undefined && profile === undefined ? {} : { startAttemptStateRoot: world.root }),
    agentCliPresence: () => ({ claude: "present", codex: "present" }),
    ...routing,
    uplinkUrl: uplinkUrlFor(world.lastUplinkPort),
    credential: target,
    daemon: {
      clientSocketPath: world.daemonSocketPath,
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
    reconnectInitialDelayMs: 50,
    reconnectMaxDelayMs: 500,
    daemonClient,
    directoryListing,
    ...(sessionLister === undefined ? {} : { sessionLister }),
    ...(profile === undefined ? {} : { verifySpawnProfile: profile.verify }),
    dispatchRoster: new DispatchRosterReader({ path: rosterPath, nodeId: target.nodeId }),
    rosterMutation: rosterMutation ?? {
      setParent: async (entry) => setDispatchRosterParent({ rosterPath }, entry),
      clearParent: async (entry) => clearDispatchRosterParent({ rosterPath }, entry),
      forgetAgent: () => Promise.resolve(false),
    },
    ...(receivedFrames === undefined && holdStart === undefined
      ? {}
      : { socketFactory: tracedSocketFactory([], receivedFrames, fenceDelivery, holdStart, profile?.holdGrant, sendFrame) }),
  });
  connectorHolder.connector = connector;
  return connector;
}

function launchAtDispatch(world: LocalWorld, nodeId = LOCAL_NODE_ID): unknown {
  const reader = new DatabaseSync(`${world.statePath}.lane-attempts.sqlite`, { readOnly: true });
  try {
    return reader.prepare("SELECT node_id, pane_id, phase FROM launches WHERE node_id = ? ORDER BY rowid DESC LIMIT 1").get(nodeId);
  } catch (error) { return String(error); }
  finally { reader.close(); }
}

void test("composed local feed recovers after the old reconnect budget is exceeded", async () => {
  await withLocalWorld(async (world) => {
    const timer = new ManualSourceTimer();
    const baseConfig = world.configWith([world.localRow]);
    const config: CairnConfig = {
      ...baseConfig,
      feed: {
        ...baseConfig.feed,
        heartbeatSilenceMilliseconds: 30_000,
        heartbeatIntervalMilliseconds: FEED_RECONNECT_INITIAL_DELAY_MS,
      },
    };
    const failedCycles = (): number => world.diagnostics.filter((entry) =>
      String(entry).startsWith("herdr feed cycle "),
    ).length;
    let composed: ComposedSidecar | undefined;
    let browser: BrowserSocket | undefined;
    let daemon: CompositionFeedServer | undefined;
    let elapsedWithoutDaemonMilliseconds = 0;

    const localFeedStatuses = (): Array<"feed-available" | "feed-unavailable"> => {
      const statuses: Array<"feed-available" | "feed-unavailable"> = [];
      for (const message of browser?.messages ?? []) {
        if (message.type === "agent.feed.status" && message.nodeId === LOCAL_NODE_ID) {
          statuses.push(message.status);
        }
      }
      return statuses;
    };

    try {
      composed = await inPhase("composeSidecar", async () => (composeSidecar(world, config, {
        feedTimer: timer,
        onDiagnostic: (message) => world.diagnostics.push(message),
      })));
      browser = await inPhase("openBrowser", async () => (openBrowser(composed.address.port, "local-feed-recovery-hello")));
      browser.socket.send(JSON.stringify({
        type: "agent.feed.subscribe",
        requestId: "local-feed-recovery-subscribe",
      }));
      await waitForCondition(() => failedCycles() >= 1, "the initial absent local daemon cycle");
      await waitForCondition(
        () => localFeedStatuses().includes("feed-unavailable"),
        "the composed feed to report unavailable",
      );

      for (
        let retryNumber = 1;
        retryNumber <= OLD_FEED_RECONNECT_BUDGET + 1;
        retryNumber += 1
      ) {
        const delays = timer.timeoutDelays();
        assert.equal(
          delays.length,
          1,
          `the absent daemon still has a scheduled retry ${String(retryNumber)} beyond the old budget`,
        );
        const delayMilliseconds = delays[0];
        assert.ok(delayMilliseconds !== undefined);
        elapsedWithoutDaemonMilliseconds += delayMilliseconds;
        timer.advance(delayMilliseconds);
        await waitForCondition(
          () => failedCycles() >= retryNumber + 1,
          `absent local daemon retry ${String(retryNumber)}`,
        );
        assert.equal(localFeedStatuses().at(-1), "feed-unavailable");
      }

      assert.ok(
        elapsedWithoutDaemonMilliseconds > OLD_FEED_RECONNECT_BUDGET * FEED_RECONNECT_INITIAL_DELAY_MS,
        "the daemon stayed absent longer than the old retry window",
      );
      daemon = new CompositionFeedServer(world.daemonSocketPath);
      await inPhase("daemon.ready", async () => (daemon.ready()));
      const recoveryDelays = timer.timeoutDelays();
      assert.equal(recoveryDelays.length, 1, "a retry remains scheduled after the old budget");
      const recoveryDelayMilliseconds = recoveryDelays[0];
      assert.ok(recoveryDelayMilliseconds !== undefined);
      timer.advance(recoveryDelayMilliseconds);
      await waitForCondition(
        () => localFeedStatuses().includes("feed-available"),
        "the composed local feed to become available after socket recovery",
      );
      await inPhase("daemon.waitForRequest", async () => (daemon.waitForRequest("events.subscribe")));
      assert.equal(localFeedStatuses()[0], "feed-unavailable");
      assert.equal(localFeedStatuses().at(-1), "feed-available");
    } finally {
      if (browser !== undefined) {
        await inPhase("browser.close", async () => (browser.close()));
      }
      if (composed !== undefined) {
        await inPhase("composed.close", async () => (composed.close()));
      }
      if (daemon !== undefined) {
        await inPhase("daemon.close", async () => (daemon.close()));
      }
    }
  });
});

for (const reconnectConnector of [true]) {
  void test(`fleet composition groups a local-node spawn through its connector${reconnectConnector ? " after reconnect" : ""}`, async () => {
    await assertLocalSpawn(reconnectConnector);
  });
}

void test("a designated Director can parent a lane after a pane restart", async () => {
  await assertLocalSpawn(false, { parentName: "cairn-director-gem", roleSeed: "designated" });
});

void test("a Director in agent_roles can parent a lane after a pane restart", async () => {
  await assertLocalSpawn(false, { parentName: "cairn-director-gem", roleSeed: "recorded" });
});

void test("a plain lane with no role record is refused as a parent", async () => {
  await assertLocalSpawn(false, { parentName: "plain-lane", refusal: "Parent agent plain-lane is not an orchestrator and sits under none, so nothing can group beneath it" });
});

void test("a shared-session lane stays in its parent chain", async () => {
  await assertLocalSpawn(false, { parentName: "plain-lane", underLeader: true, sharedSession: true });
});

void test("the composed host stores the selected role once per fresh start", async () => {
  await assertLocalSpawn(false, { startRole: "lane" });
  await assertLocalSpawn(false, { startRole: "orchestrator" });
});

void test("an unreadable sender identity store still allows grouping under the wire orchestrator", async () => {
  await assertLocalSpawn(false, { roleSeed: "unreadable" });
});

void test("the browser confirms a managed start under the selected lane's leader", async () => {
  await assertLocalSpawn(false, { parentName: "plain-lane", managed: "explicit", underLeader: true });
});

void test("automatic placement groups under a leader on a third machine", async () => {
  await assertLocalSpawn(false, { parentName: "plain-lane", managed: "automatic", underLeader: true, remoteLeader: true });
});

void test("automatic managed placement reports a standalone lane parent refusal", async () => {
  await assertLocalSpawn(false, { parentName: "plain-lane", managed: "automatic",
    refusal: "Parent agent plain-lane is not an orchestrator and sits under none, so nothing can group beneath it" });
});

void test("automatic managed placement reports a cycle in the selected lane's parents", async () => {
  await assertLocalSpawn(false, { parentName: "plain-lane", managed: "automatic", underLeader: true, cycle: true,
    refusal: "Parent chain for plain-lane contains a cycle" });
});

void test("designation read failure preserves the saved role and reports renewed failure", async () => {
  await assertLocalSpawn(false, { parentName: "cairn-director-gem", managed: "explicit", failingStore: "designation" });
});

void test("designation resolves the role without reading a corrupt explicit row", async () => {
  await assertLocalSpawn(false, { parentName: "cairn-director-gem", managed: "explicit", failingStore: "roles" });
});

type LocalSpawnOptions = {
  parentName?: string;
  roleSeed?: "designated" | "recorded" | "unreadable";
  startRole?: "lane" | "orchestrator";
  managed?: "explicit" | "automatic";
  underLeader?: true;
  sharedSession?: true;
  refusal?: string;
  failingStore?: "designation" | "roles";
  remoteLeader?: true;
  cycle?: true;
  /** The connector's start reply names this repository, over a store file holding `storeText`. */
  repository?: { storeText?: string };
};

async function seedParentRoles(statePath: string, options: LocalSpawnOptions, ref: { kind: "session"; node: string; value: string },
  designation: string): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  if (options.roleSeed === "designated" || options.failingStore !== undefined) {
    const database = new DatabaseSync(`${statePath}.operator-asks`);
    try {
      database.exec("CREATE TABLE director_designation (id INTEGER PRIMARY KEY CHECK (id = 1), record TEXT NOT NULL)");
      database.prepare("INSERT INTO director_designation VALUES (1, ?)").run(designation);
    } finally { database.close(); }
  }
  if (options.roleSeed === "recorded" || options.failingStore !== undefined) {
    const store = new SenderIdentityStore({ path: `${statePath}.sender-identity.sqlite` });
    try { store.setRole(ref, "director"); } finally { store.close(); }
  } else if (options.roleSeed === "unreadable") {
    await mkdir(`${statePath}.sender-identity.sqlite`);
  }
}

async function assertLocalSpawn(reconnectConnector: boolean, options: LocalSpawnOptions = {}): Promise<void> {
  const leaderName = options.cycle ? "cycle-lane" : "spawn-routing-local-orch";
  const leaderNode = options.remoteLeader ? REMOTE_NODE_ID : LOCAL_NODE_ID;
  const parentNode = options.remoteLeader ? "parent-machine" : LOCAL_NODE_ID;
  await withLocalWorld(async (world) => {
    const parentAgentId = "local-parent-terminal";
    const leaderId = options.underLeader ? "leader-terminal" : parentAgentId;
    const parentName = options.parentName ?? leaderName;
    const childName = options.startRole === "lane" ? "child-orch-picker" : "spawn-routing-local-child";
    const parentSession = "local-parent-session";
    const ref = { kind: "session", node: LOCAL_NODE_ID, value: JSON.stringify(["codex", parentSession]) } as const;
    const designation = JSON.stringify({ ref, label: parentName, updatedAt: "2026-12-12T00:00:00.000Z" });
    await seedParentRoles(world.statePath, options, ref, designation);
    const leader = { terminal_id: leaderId, agent_status: "working", agent: "codex", name: leaderName,
      pane_id: "leader-pane", workspace_id: "leader-workspace", role: options.cycle ? "lane" : "orchestrator" } as const;
    const rosterAgents = [{
      terminal_id: parentAgentId,
      agent_status: "working",
      agent: "codex",
      name: parentName,
      pane_id: "local-parent-pane",
      workspace_id: "local-parent-workspace",
      agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: parentSession },
    }, ...(options.underLeader && !options.remoteLeader ? [leader] : []), ...(options.sharedSession ? [{
      terminal_id: "peer", agent_status: "working", agent: "codex", name: "peer", pane_id: "peer-pane",
      workspace_id: "peer-workspace", agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: parentSession },
    }] : [])];
    const daemon = new CompositionFeedServer(world.daemonSocketPath, { agents: options.remoteLeader ? [] : rosterAgents });
    await inPhase("daemon.ready", async () => (daemon.ready()));
    const rosterPath = join(world.root, "dispatch-roster.json");
    const agents = {
      ...(options.underLeader ? { [parentName]: { parentName: leaderName, parentNode: leaderNode, pane: "local-parent-pane" } } : {}),
      ...(options.cycle ? { [leaderName]: { parentName, parentNode: LOCAL_NODE_ID, pane: "leader-pane" } } : {}),
    };
    await inPhase("world setup: writeFile", async () => (writeFile(rosterPath, `${JSON.stringify({ version: 2, agents })}\n`, "utf8")));
    const parentCredential = join(world.root, "parent-machine.json");
    const parentSecret = "parent-machine-test-secret";
    if (options.remoteLeader) await writeFile(parentCredential, JSON.stringify({ nodeId: parentNode, secret: parentSecret }), { mode: 0o600 });
    const baseConfig = world.configWith(options.remoteLeader
      ? [world.localRow, world.remoteRow, { nodeId: parentNode, credentialPath: parentCredential }] : [world.localRow]);
    // Written before the sidecar starts, which is when the record is first read.
    const reported = await reportedRepository(world, options.repository);
    const token = new SecretValue(LOCAL_SECRET);
    const composed = await inPhase("composeSidecar", async () => (composeSidecar(world, {
      ...baseConfig,
      ...(options.managed === undefined ? {} : {
        sidecar: { ...baseConfig.sidecar, authToken: token,
          fleet: { ...baseConfig.sidecar.fleet!, laneCapacityMode: "configured", laneCeilings: { [LOCAL_NODE_ID]: 4 } } },
      }),
      fleet: { ...baseConfig.fleet, dispatchRosterPath: rosterPath },
      paths: {
        ...baseConfig.paths,
        spawnRoot: world.root,
      },
    }, {
      ...(options.managed === undefined ? {} : { laneLoadAllowsStart: () => true }),
      onDiagnostic: (message) => world.diagnostics.push(message),
    })));
    const receivedFrames: string[] = [];
    const route = { label: "Own login", revision: "a".repeat(64) };
    let savedLaunch: unknown;
    const recordDispatch: HoldStart = deliver => { savedLaunch = launchAtDispatch(world); deliver(); };
    const connect = () => options.managed === undefined
      ? localActionConnector(world, rosterPath, undefined, receivedFrames, undefined, undefined, recordDispatch, undefined, {}, reported.sendFrame)
      : localActionConnector(world, rosterPath, undefined, receivedFrames, undefined, undefined, recordDispatch, undefined, {
        managedRoutes: () => ({ codex: route }),
        launchRoute: () => ({ accepted: true, flags: [], managedRoute: route }),
      });
    let connector = connect();
    const browser = await inPhase("openBrowser", async () => (openBrowser(composed.address.port, "local-grouping-hello", options.managed === undefined ? undefined : token)));
    let remote: RawControlLeg | undefined;
    let remoteParent: RawControlLeg | undefined;
    try {
      connector.start();
      await waitForLocalActionCapability(composed, "workspace.create");
      if (options.remoteLeader) await announceRemoteLeader();
      browser.socket.send(JSON.stringify({
        type: "agent.feed.subscribe",
        requestId: "local-grouping-feed",
      }));
      await waitForCondition(
        () => [parentAgentId, leaderId].every(agentId => browser.messages.some(message =>
          message.type === "agent.state" && message.agentId === agentId)),
        "the local parent feed row",
      );

      async function reconnect() {
        const previousGeneration = composed.connectorUplink?.feedGenerationFor(LOCAL_NODE_ID);
        assert.equal(previousGeneration, 1);
        await inPhase("connector.stop", async () => (connector.stop()));
        await waitForCondition(
          () => composed.connectorUplink?.feedGenerationFor(LOCAL_NODE_ID) === undefined,
          "the connector feed to close",
        );
        connector = connect();
        connector.start();
        await waitForLocalActionCapability(composed, "workspace.create");
        await waitForCondition(
          () => composed.connectorUplink?.feedGenerationFor(LOCAL_NODE_ID) === 2,
          "the reconnected connector feed generation",
        );
      }
      if (reconnectConnector) await reconnect();

      async function announceRemoteLeader() {
        remote = await openRawControlLeg(composed, world.lastUplinkPort, REMOTE_NODE_ID, REMOTE_SECRET, "remote-leader");
        remote.socket.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list", agents: [leader] } }));
        remoteParent = await openRawControlLeg(composed, world.lastUplinkPort, parentNode, parentSecret, "remote-parent");
        remoteParent.socket.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list",
          agents: rosterAgents.map(agent => ({ ...agent, role: "lane", parent_name: leaderName, parent_node: leaderNode })) } }));
      }

      const request = { requestId: "local-grouping-spawn", name: childName, kind: "codex", workingDirectory: ".", parentAgentId };
      const send = async (requestId: string, confirmation?: object, name = childName, startId = "0d64dda8-17ab-4b62-85d7-726fb7ad7261") => {
        browser.socket.send(JSON.stringify(options.managed === undefined
          ? { ...request, requestId, name, type: "agent.spawn", nodeId: LOCAL_NODE_ID,
            ...(options.startRole === "orchestrator" ? { orchestrator: true } : {}) }
          : { ...request, requestId, name, type: "agent.spawn.managed", parentNodeId: parentNode, placement: {
            mode: options.managed, version: "1", startId,
            ...(options.managed === "explicit" ? { nodeId: LOCAL_NODE_ID } : {}),
            ...(confirmation === undefined ? {} : { confirmation }),
          } }));
        await waitForCondition(() => browser.messages.some(message => settlesSpawn(message, requestId)), requestId);
        return browser.messages.find(message => settlesSpawn(message, requestId));
      };

      async function checkFailedStore(store: "designation" | "roles") {
        const failsDesignation = store === "designation";
        const path = failsDesignation ? `${world.statePath}.operator-asks` : `${world.statePath}.sender-identity.sqlite`;
        const update = failsDesignation ? "UPDATE director_designation SET record = ?" : "UPDATE agent_roles SET ref_json = ?";
        const diagnostic = failsDesignation ? "Director designation failed to load for parents" : "Sender identity store failed to read parent roles";
        const validRecord = failsDesignation ? designation : JSON.stringify(ref);
        const diagnosticCounts = failsDesignation ? [1, 1, 1, 2] : [0, 0, 0, 0];
        const database = new DatabaseSync(path);
        try {
          for (const [index, fail] of [true, true, false, true].entries()) {
            database.prepare(update).run(fail ? "{" : validRecord);
            const name = `${childName}-${index}`;
            const startId = `0d64dda8-17ab-4b62-85d7-726fb7ad727${index}`;
            const offer = await send(`store-offer-${index}`, undefined, name, startId);
            assert.ok(offer?.type === "agent.spawn.placement" && offer.offer, JSON.stringify(offer));
            if (index === 0 || index === 3) {
              const spawned = await send(`store-start-${index}`, offer.offer, name, startId);
              assert.partialDeepStrictEqual(spawned, { type: "agent.spawned", parentAgentId },
                JSON.stringify({ diagnostics: world.diagnostics, creates: daemon.requestsFor("workspace.create") }));
              assert.equal(daemon.requestsFor("workspace.create").length, index === 0 ? 1 : 2);
              if (index === 0) {
                daemon.setAgents(rosterAgents);
                daemon.emitEvent({ event: "pane.closed", data: { pane_id: "spawned-local-pane", workspace_id: "spawned-local-workspace" } });
                await reconnect();
              }
            }
            assert.equal(world.diagnostics.filter(message => String(message).includes(diagnostic)).length, diagnosticCounts[index]);
          }
        } finally { database.close(); }
      }
      if (options.failingStore !== undefined) {
        await checkFailedStore(options.failingStore);
        return;
      }
      async function checkRefusal(refusal: string) {
        assert.partialDeepStrictEqual(await send(request.requestId), options.managed === undefined
          ? { type: "error", code: "validation-failed", fieldPath: "parentAgentId", dispatch: "not dispatched", message: refusal }
          : { type: "agent.spawn.placement", status: "reusable", message: refusal });
        assert.equal(daemon.requestsFor("workspace.create").length, 0);
        assert.deepEqual(JSON.parse(await readFile(rosterPath, "utf8")), { version: 2, agents });
      }
      async function checkStart() {
        let spawnMessage = await send(request.requestId);
        if (options.managed !== undefined) {
          assert.ok(spawnMessage?.type === "agent.spawn.placement" && spawnMessage.offer, JSON.stringify(spawnMessage));
          spawnMessage = await send("confirmed-spawn", spawnMessage.offer);
        }
        assert.equal(spawnMessage?.type, "agent.spawned", JSON.stringify(spawnMessage));
        assert.ok(spawnMessage?.type === "agent.spawned");
        assert.partialDeepStrictEqual(savedLaunch, { node_id: LOCAL_NODE_ID, pane_id: spawnMessage.paneId, phase: "pending" });
        assert.notEqual(spawnMessage.cairnAgentId, undefined);
        if (options.startRole !== undefined) {
          const database = new DatabaseSync(`${world.statePath}.sender-identity.sqlite`, { readOnly: true });
          try {
            const rows = database.prepare("SELECT node_id, cairn_agent_id, role FROM start_roles").all().map(row => ({ ...row }));
            assert.deepEqual(rows, [{ node_id: LOCAL_NODE_ID, cairn_agent_id: spawnMessage.cairnAgentId, role: options.startRole }]);
            assert.equal(spawnMessage.orchestratorRole, undefined);
            console.log(`fresh_start_role=${rows[0]?.role} rows=${rows.length}`);
          } finally { database.close(); }
        }
        assert.equal(spawnMessage.cairnAgentIdStatus, "unrecorded");
        if (options.managed === undefined) assert.deepEqual(browser.messages
          .filter(message => message.requestId === request.requestId).map(message => message.type), ["agent.spawn.delivered", "agent.spawned"]);
        assert.equal(spawnMessage.nodeId, LOCAL_NODE_ID);
        assert.equal(spawnMessage.parentAgentId, leaderId);
        // The node is recorded on every grouped spawn, same machine included, so a roster entry
        // never has to be read as "wherever this file happens to live".
        assert.deepEqual(JSON.parse(await inPhase("readFile", async () => (readFile(rosterPath, "utf8")))), {
          version: 2,
          agents: {
            ...agents,
            [childName]: {
              parentName: options.underLeader ? leaderName : parentName,
              parentNode: leaderNode,
              pane: "spawned-local-pane",
              parentLabel: options.underLeader ? leaderName : parentName,
            },
          },
        });
        assert.equal(
          browser.messages.find(
            (message) => message.type === "agent.state" && message.agentId === parentAgentId,
          )?.role,
          options.sharedSession ? undefined : options.roleSeed === "designated" || options.roleSeed === "recorded"
            ? "director"
            : parentName === leaderName ? "orchestrator" : "lane",
        );
        assert.equal(world.diagnostics.filter(message => String(message).includes("Sender identity store failed to read parent roles")).length,
          options.roleSeed === "unreadable" ? 1 : 0);
        const create = receivedFrames.map(frameText => JSON.parse(frameText) as ConnectorActionRequestFrame)
          .find(frame => frame.type === "connector.action.request" && frame.action === "workspace.create");
        assert.ok(create, JSON.stringify(receivedFrames));
        assert.equal(daemon.requestsFor("workspace.create").length, 1);
        assert.equal(create.payload.profile, null);
      }
      if (options.refusal === undefined) await checkStart();
      else await checkRefusal(options.refusal);
    } finally {
      remoteParent?.socket.terminate();
      remote?.socket.terminate();
      await inPhase("connector.stop", async () => (connector.stop()));
      await inPhase("browser.close", async () => (browser.close()));
      await inPhase("composed.close", async () => (composed.close()));
      await inPhase("daemon.close", async () => (daemon.close()));
    }
    // Closing the sidecar waits for queued sightings.
    await reported.check();
  });
}

async function reportedRepository(world: LocalWorld, options: LocalSpawnOptions["repository"]) {
  if (options === undefined) return { sendFrame: undefined, check: async () => {} };
  const storePath = resolveArchitectureStorePath(world.statePath);
  const { storeText } = options;
  if (storeText !== undefined) {
    await mkdir(dirname(storePath), { recursive: true });
    await writeFile(storePath, storeText);
  }
  return {
    sendFrame: (text: string, send: (replacement?: string) => void) => {
      const frame = JSON.parse(text) as { type: string; action?: string; outcome?: string; result?: object };
      send(frame.type === "connector.action.reply" && frame.action === "agent.start" && frame.outcome === "ok"
        ? JSON.stringify({ ...frame, result: { ...frame.result, repository: "trig-point/cairn" } }) : text);
    },
    check: async () => {
      const stored = await readFile(storePath, "utf8");
      if (storeText !== undefined) assert.equal(stored, storeText);
      else assert.deepEqual(Object.keys((JSON.parse(stored) as { repositories: object }).repositories), ["trig-point/cairn"]);
    },
  };
}

void test("the composed sidecar records the repository a spawn reports", async () => {
  await assertLocalSpawn(false, { repository: {} });
});

void test("a corrupt architecture store is left untouched and the sidecar starts lanes", async () => {
  await assertLocalSpawn(false, { repository: { storeText: "{" } });
});

void test("a composed sidecar admits one overlapping start for the last slot", async () => {
  await withLocalWorld(async (world) => {
    const daemon = new CompositionFeedServer(world.daemonSocketPath);
    await daemon.ready();
    const rosterPath = join(world.root, "dispatch-roster.json");
    await writeFile(rosterPath, JSON.stringify({ version: 2, agents: {} }));
    const base = world.configWith([world.localRow]);
    const token = new SecretValue(LOCAL_SECRET);
    const configured: CairnConfig = {
      ...base,
      sidecar: { ...base.sidecar, authToken: token,
        fleet: { ...base.sidecar.fleet!, laneCapacityMode: "configured", laneCeilings: { [LOCAL_NODE_ID]: 1 } } },
      paths: { ...base.paths, spawnRoot: world.root },
    };
    let loadAllowsStart: boolean | undefined = true;
    const sidecar = await composeSidecar(world, configured, { laneLoadAllowsStart: () => loadAllowsStart });
    const start = Promise.withResolvers<{ deliver: () => void; heartbeat: (text: string) => void }>();
    const frames: string[] = [];
    const connector = localActionConnector(world, rosterPath, undefined, frames, undefined, undefined,
      (deliver, heartbeat) => start.resolve({ deliver, heartbeat }));
    const first = await openBrowser(sidecar.address.port, "first-lane", token);
    const second = await openBrowser(sidecar.address.port, "second-lane", token);
    const send = (browser: BrowserSocket, requestId: string) => browser.socket.send(JSON.stringify({
      type: "agent.spawn", requestId, nodeId: LOCAL_NODE_ID, name: requestId, kind: "codex",
      workingDirectory: ".", parentAgentId: null,
    }));
    const reply = async (browser: BrowserSocket, requestId: string) => {
      await waitForCondition(() => browser.messages.some((message) => settlesSpawn(message, requestId)), requestId);
      return browser.messages.find((message) => settlesSpawn(message, requestId));
    };
    const refuse = async (requestId: string, message: string) => {
      send(second, requestId);
      await waitForCondition(() => second.messages.some((frame) => settlesSpawn(frame, requestId))
        || daemon.requestsFor("workspace.create").length > 1, requestId);
      assert.equal(daemon.requestsFor("workspace.create").length, 1);
      assert.partialDeepStrictEqual(second.messages.find((frame) => settlesSpawn(frame, requestId)), { type: "error", message });
    };
    try {
      connector.start();
      await waitForLocalActionCapability(sidecar, "agent.start.attempt");
      await waitForCondition(() => sidecar.readFleetOccupancy().nodes[LOCAL_NODE_ID]?.slotOccupancy === 0, "known empty inventory");
      send(first, "lane-first");
      const { deliver, heartbeat } = await withTestDeadline(start.promise, "first start in flight");
      const launchReader = new DatabaseSync(`${world.statePath}.lane-attempts.sqlite`, { readOnly: true });
      try {
        assert.partialDeepStrictEqual(launchReader.prepare("SELECT * FROM launches WHERE node_id = ?").get(LOCAL_NODE_ID),
          { node_id: LOCAL_NODE_ID, pane_id: "spawned-local-pane", phase: "pending" });
      } finally { launchReader.close(); }
      await refuse("lane-first", "Start already pending");
      const { evidence, observation } = calibrationFixture(LOCAL_NODE_ID, Date.now());
      const body = laneEvidenceBody(evidence);
      const digest = laneEvidenceDigest(body);
      const calibration = () => sidecar.connectorUplink?.laneCalibrationFor(LOCAL_NODE_ID).kind;
      const heartbeatFields = { sentAtMilliseconds: 0, agentCliPresence: { claude: "present", codex: "present" } } as const;
      heartbeat(serializeHeartbeat({ ...heartbeatFields, nonce: "1", reviewCapacityProbe: true }));
      await waitForCondition(() => frames.map(parseSidecarFrame).some(frame => frame.type === "connector.heartbeat.ack"
        && frame.nonce === "1" && frame.laneCalibrationSupported === true && frame.reviewCapacitySupported === true), "heartbeat capabilities acknowledged");
      heartbeat(serializeHeartbeat({ ...heartbeatFields, nonce: "2", machineLoad: { sequence: 1, cpuBusy: null, cpuCount: null, loadAverage: null, loadAverageUnsupported: false,
        memory: null, disks: { state: { freeBytes: 12e9, totalBytes: 1000e9 } } }, laneCalibration: { kind: "evidence", digest, body, observation },
        reviewCapacity: { activity: { revision: 0, observation: { activePanelCount: 2, observedAt: Date.now() } } } }));
      await waitForCondition(() => calibration() === "current", "verified calibration");
      await waitForCondition(() => sidecar.connectorUplink?.reviewCapacityFor(LOCAL_NODE_ID).activity.kind === "current", "review activity accepted");
      const occupancyResponse = await fetch(`http://127.0.0.1:${sidecar.address.port}/fleet-occupancy`);
      assert.partialDeepStrictEqual(await occupancyResponse.json(), { nodes: { [LOCAL_NODE_ID]: { reviewCapacity: { activePanelCount: { kind: "current", value: 2 } } } },
        disks: [{ nodeId: LOCAL_NODE_ID, use: "state", space: { freeBytes: 12e9, totalBytes: 1000e9, limitBytes: 50e9, low: true, recovered: false } }] });
      const measured: CairnConfig = { ...configured, sidecar: { ...configured.sidecar,
        fleet: { ...configured.sidecar.fleet!, laneCapacityMode: "measured", laneCeilings: { [LOCAL_NODE_ID]: 2 } } } };
      assert.equal((await sidecar.reloadFleet(measured)).kind, "applied");
      await refuse("lane-overlap", "Machine at lane capacity");
      loadAllowsStart = undefined;
      await refuse("missing-load", "Lane capacity unavailable");
      loadAllowsStart = true;
      heartbeat(serializeHeartbeat({ ...heartbeatFields, nonce: "3", laneCalibration: { kind: "evidence", digest,
        observation: { ...observation, fingerprint: "f".repeat(64) } } }));
      await waitForCondition(() => calibration() === "unavailable", "invalid calibration");
      await refuse("invalid-calibration", "Lane capacity unavailable");
      assert.equal((await sidecar.reloadFleet(configured)).kind, "applied");
      await refuse("after-rollback", "Machine at lane capacity");
      const invalidPath = { ...configured, sidecar: { ...configured.sidecar,
        fleet: { ...configured.sidecar.fleet!, statePath: "relative-state" } } };
      assert.equal((await sidecar.reloadFleet(invalidPath)).kind, "refused");
      await refuse("invalid-state-path", "Lane capacity unavailable");
      const queued = await Promise.all([sidecar.reloadFleet(invalidPath), sidecar.reloadFleet(configured)]);
      assert.deepEqual(queued.map(({ kind }) => kind), ["refused", "applied"]);
      await refuse("queued-recovery", "Machine at lane capacity");
      assert.equal((await sidecar.reloadFleet({ ...configured, sidecar: { ...configured.sidecar,
        fleet: { ...base.sidecar.fleet!, laneCeilings: { [LOCAL_NODE_ID]: 2 } } } })).kind, "applied");
      await refuse("missing-mode", "Lane capacity unavailable");
      assert.equal((await sidecar.reloadFleet(configured)).kind, "applied");
      sidecar.invalidateLaneAdmissionConfig();
      await refuse("invalid-config", "Lane capacity unavailable");
      assert.equal((await sidecar.reloadFleet(configured)).kind, "applied");
      deliver();
      const started = await reply(first, "lane-first");
      assert.equal(started?.type, "agent.spawned", JSON.stringify(started));
      await refuse("lane-after-handoff", "Machine at lane capacity");
      assert.equal(daemon.requestsFor("workspace.create").length, 1);
      assert.equal(daemon.requestsFor("agent.start").length, 1);
      assert.equal(sidecar.readFleetOccupancy().nodes[LOCAL_NODE_ID]?.slotOccupancy, 1);
      daemon.setAgents([]);
      daemon.emitEvent({ event: "pane.closed", data: { pane_id: "spawned-local-pane", workspace_id: "spawned-local-workspace" } });
      await waitForCondition(() => sidecar.readFleetOccupancy().nodes[LOCAL_NODE_ID]?.slotOccupancy === 0, "reconciled departure");
      send(second, "lane-after-departure");
      await waitForCondition(() => daemon.requestsFor("workspace.create").length === 2
        || second.messages.some((frame) => settlesSpawn(frame, "lane-after-departure")), "admission after departure");
      assert.equal(daemon.requestsFor("workspace.create").length, 2);
      console.log("cutover=capacity invalid=unavailable rollback=capacity creates-before-departure=1 after-departure=create");
    } finally {
      await Promise.all([first.close(), second.close(), connector.stop()]);
      await sidecar.close();
      await daemon.close();
    }
  });
});

void test("a failed launch reconciliation still removes a revoked connector", async () => {
  await withLocalWorld(async world => {
    const sidecar = await composeWith(world, [world.remoteRow]);
    try {
      await openRawControlLeg(sidecar, world.lastUplinkPort, REMOTE_NODE_ID, REMOTE_SECRET, "revoked");
      const database = new DatabaseSync(`${world.statePath}.lane-attempts.sqlite`);
      try {
        const launches = new Launches(database);
        const launch = launches.transaction(() => launches.insert("revoked-start",
          { nodeId: REMOTE_NODE_ID, generation: 1, management: false }, { agentName: "revoked-start", harness: "codex" }));
        database.exec(`CREATE TRIGGER reject_launch_end BEFORE UPDATE ON launches WHEN NEW.phase = 'ended'
          BEGIN SELECT RAISE(ABORT, 'could not end launch'); END`);
        const withoutRemote = world.configWith([]);
        const failed = await sidecar.reloadFleet(withoutRemote);
        assert.equal(sidecar.connectorUplink?.hasControlLeg(REMOTE_NODE_ID), false);
        assert.equal((await feedNodeIds(sidecar.address.port, "after-revoke")).has(REMOTE_NODE_ID), false);
        assert.partialDeepStrictEqual(failed, { kind: "applied-with-failed-effects",
          removed: [REMOTE_NODE_ID], failures: ["launch reconciliation: could not end launch"] });
        assert.equal(launches.read(launch.id)?.phase, "pending");
        database.exec("DROP TRIGGER reject_launch_end");
        assert.equal((await sidecar.reloadFleet(withoutRemote)).kind, "applied");
        assert.equal(launches.read(launch.id)?.phase, "ended");
      } finally { database.close(); }
    } finally { await sidecar.close(); }
  });
});

void test("management starts reserve one slot and keep it after an uncertain delivery", async () => {
  for (const scenario of ["director", "orchestrator", "unavailable", "management-store-failed", "member-no-store", "member-store-failed", "readiness-refused"] as const) await withLocalWorld(async (world) => {
    const role = scenario.startsWith("member") ? "member" : scenario === "orchestrator" ? "orchestrator" : "director";
    const daemon = new CompositionFeedServer(world.daemonSocketPath);
    await daemon.ready();
    const roster = join(world.root, "dispatch-roster.json");
    await writeFile(roster, JSON.stringify({ version: 2, agents: {} }));
    await mkdir(dirname(world.statePath), { recursive: true });
    await writeFile(world.statePath, JSON.stringify({ version: 2, generation: 0, admitted: [], revokedHashes: [] }));
    const base = world.configWith([]);
    const token = new SecretValue(LOCAL_SECRET);
    const config = { ...base, paths: { ...base.paths, spawnRoot: world.root }, sidecar: { ...base.sidecar, authToken: token,
      fleet: { ...base.sidecar.fleet!, crews: [{ id: "ops", repositories: ["example/repo"] }],
        machines: [{ ...world.remoteRow, role, ...(role === "member" ? {} : { crew: "ops" }) }] } } };
    let sidecar: ComposedSidecar | undefined;
    let connector: FleetConnector | undefined;
    let browser: BrowserSocket | undefined;
    let competingBrowser: BrowserSocket | undefined;
    let memberStartSettled = false;
    const pending = Promise.withResolvers<void>();
    const boot = async () => {
      sidecar = await composeSidecar(world, config, { allowManagementRoles: true,
        ...(["unavailable", "member-no-store"].includes(scenario) ? { revocationStore: new MemoryRevocationStore() } : {}) });
      connector = localActionConnector(world, roster, undefined, undefined, undefined, undefined, deliver => {
        if (role === "member") deliver(); else pending.resolve();
      },
      undefined, {}, (text, send) => {
        const frame = parseConnectorFrame(text);
        if (role === "member" && frame.type === "connector.action.reply" && frame.action === "agent.start") memberStartSettled = true;
        if (scenario === "readiness-refused" && frame.type === "connector.action.reply" && frame.action === "pane.readiness")
          send(serializeFrame({ ...frame, outcome: "refused", reason: { code: "not-found" } }));
        else if (scenario === "readiness-refused" && frame.type === "connector.action.reply" && frame.action === "pane.occupancy")
          send(serializeFrame({ ...frame, outcome: "ok", result: { status: "occupied" } }));
        else send();
      }, { nodeId: REMOTE_NODE_ID, secret: REMOTE_SECRET });
      connector.start();
      browser = await openBrowser(sidecar.address.port, "management", token);
      competingBrowser = await openBrowser(sidecar.address.port, "competing-management", token);
      await waitForCondition(() => sidecar?.connectorUplink?.actionCapabilitiesFor(REMOTE_NODE_ID).includes("agent.start") === true,
        "management connector is ready");
    };
    const stop = async () => {
      try {
        try {
          if (competingBrowser?.socket.readyState === WebSocket.OPEN) await competingBrowser.close();
        } finally {
          if (browser?.socket.readyState === WebSocket.OPEN) await browser.close();
        }
      } finally {
        try { await connector?.stop(); } finally { await sidecar?.close(); }
      }
    };
    const send = (client: BrowserSocket, name: string) => client.socket.send(JSON.stringify({ type: "agent.spawn", requestId: name,
      nodeId: REMOTE_NODE_ID, name, kind: "codex", workingDirectory: ".", parentAgentId: null }));
    const checkRefused = async (name: string) => {
      send(competingBrowser!, name);
      await waitForCondition(() => competingBrowser?.messages.some(frame => settlesSpawn(frame, name)) === true
        || daemon.requestsFor("workspace.create").length > 1, name);
      assert.equal(daemon.requestsFor("workspace.create").length, 1, `${role} admitted a second launch`);
      assert.partialDeepStrictEqual(competingBrowser?.messages.find(frame => settlesSpawn(frame, name)),
        { type: "error", message: "Machine already has a launch (not dispatched)" });
    };
    try {
      await boot();
      if (scenario.endsWith("store-failed")) {
        const database = new DatabaseSync(`${world.statePath}.lane-attempts.sqlite`);
        try { database.exec("DROP TABLE launches"); } finally { database.close(); }
      }
      send(browser!, "management-first");
      if (scenario === "readiness-refused") {
        await waitForCondition(() => browser?.messages.some(frame => settlesSpawn(frame, "management-first")) === true, "readiness refusal");
        assert.equal(daemon.requestsFor("agent.start").length + daemon.requestsFor("pane.close").length, 0);
        const reader = new DatabaseSync(`${world.statePath}.lane-attempts.sqlite`, { readOnly: true });
        try { assert.partialDeepStrictEqual(reader.prepare("SELECT phase, held FROM launches").get(), { phase: "ended", held: 0 }); }
        finally { reader.close(); }
        return;
      }
      if (role === "member") {
        // The daemon can see the request while the connector still owns its start journal.
        await waitForCondition(() => memberStartSettled
          || browser?.messages.some(frame => settlesSpawn(frame, "management-first")) === true, "member start settlement");
        assert.equal(daemon.requestsFor("agent.start").length, 1, scenario);
        assert.equal(memberStartSettled, true, scenario);
        return;
      }
      if (scenario === "unavailable" || scenario === "management-store-failed") {
        await waitForCondition(() => browser?.messages.some(frame => settlesSpawn(frame, "management-first")) === true
          || daemon.requestsFor("workspace.create").length > 0, "storage refusal");
        assert.equal(daemon.requestsFor("workspace.create").length, 0);
        assert.partialDeepStrictEqual(browser?.messages.find(frame => settlesSpawn(frame, "management-first")),
          { type: "error", message: "Launch storage unavailable (not dispatched)" });
        return;
      }
      await withTestDeadline(pending.promise, "first management launch dispatched");
      await checkRefused("management-overlap");
      await stop();
      await boot();
      await checkRefused("management-after-restart");
      if (role === "director") assert.equal((await sidecar!.reloadFleet(base)).kind, "applied");
      else {
        await stop();
        await writeFile(world.remoteRow.credentialPath, JSON.stringify({ nodeId: REMOTE_NODE_ID, secret: LOCAL_SECOND_SECRET }));
        sidecar = await composeSidecar(world, config, { allowManagementRoles: true });
      }
      const reader = new DatabaseSync(`${world.statePath}.lane-attempts.sqlite`, { readOnly: true });
      try {
        const read = () => reader.prepare("SELECT id, phase, held FROM launches WHERE node_id = ?").get(REMOTE_NODE_ID);
        const old = read();
        assert.partialDeepStrictEqual(old,
          { phase: "ended", held: 1 });
        if (role === "orchestrator") {
          browser = await openBrowser(sidecar!.address.port, "after-rotation", token);
          const release = async (confirmed: boolean, confirmationToken?: string) => {
            browser!.socket.send(JSON.stringify({ type: "agent.spawn.release", requestId: String(confirmed),
              nodeId: REMOTE_NODE_ID, startAttemptId: old?.id, confirmed, confirmationToken }));
            await waitForCondition(() => browser!.messages.some(frame => frame.requestId === String(confirmed)), "old launch release");
            return browser!.messages.find(frame => frame.requestId === String(confirmed));
          };
          const preview = await release(false);
          assert.ok(preview?.type === "agent.spawn.release.result" && preview.confirmationToken);
          assert.equal(read()?.held, 1);
          assert.partialDeepStrictEqual(await release(true, preview.confirmationToken), { outcome: "operator-release" });
          assert.equal(read()?.held, 0);
        }
      } finally { reader.close(); }
    } finally {
      try { await stop(); } finally { await daemon.close(); }
    }
  });
});

void test("load-timer recovery clears the slot after an operator releases a launch with an unknown pane", async context => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  await withLocalWorld(async world => {
    const daemon = new CompositionFeedServer(world.daemonSocketPath);
    let sidecar: ComposedSidecar | undefined;
    let connector: FleetConnector | undefined;
    let browser: BrowserSocket | undefined;
    let database: DatabaseSync | undefined;
    let paneMissing = false;
    try {
      await daemon.ready();
      const roster = join(world.root, "dispatch-roster.json");
      await writeFile(roster, JSON.stringify({ version: 2, agents: {} }));
      await mkdir(dirname(world.statePath), { recursive: true });
      await writeFile(world.statePath, JSON.stringify({ version: 2, generation: 0, admitted: [], revokedHashes: [] }));
      const base = world.configWith([]);
      const token = new SecretValue(LOCAL_SECRET);
      const config = { ...base, sidecar: { ...base.sidecar, authToken: token,
        fleet: { ...base.sidecar.fleet!, crews: [{ id: "ops", repositories: ["example/repo"] }],
          machines: [{ ...world.remoteRow, role: "director" as const, crew: "ops" }] } } };
      const composed = await composeSidecar(world, config, { allowManagementRoles: true,
        onDiagnostic: (message) => world.diagnostics.push(message) });
      sidecar = composed;
      connector = localActionConnector(world, roster, undefined, [], undefined, undefined, undefined, undefined, {}, (text, send) => {
        const frame = parseConnectorFrame(text);
        if (frame.type === "connector.action.reply" && frame.action === "pane.occupancy" && !paneMissing) {
          send(serializeFrame({ ...frame, outcome: "ok", result: { status: "unknown", detail: "Pane state unavailable" } }));
        } else send();
      }, { nodeId: REMOTE_NODE_ID, secret: REMOTE_SECRET });
      connector.start();
      await waitForCondition(() => composed.readFleetOccupancy().nodes[REMOTE_NODE_ID]?.slotOccupancy === 0, "known empty inventory");
      const operator = await openBrowser(composed.address.port, "operator-release",
        token);
      browser = operator;
      database = new DatabaseSync(`${world.statePath}.lane-attempts.sqlite`);
      const launches = new Launches(database);
      const launch = launches.transaction(() => launches.insert(crypto.randomUUID(),
        { nodeId: REMOTE_NODE_ID, generation: 1, management: true }, { agentName: "uncertain-start", harness: "codex" }));
      assert.equal(launches.bind(launch, "spawned-local-pane", "spawned-local-terminal"), true);
      assert.equal(launches.arm(launch, "spawned-local-pane"), true);
      launches.finish(launch);
      const release = async (requestId: string, confirmationToken?: string) => {
        operator.socket.send(JSON.stringify({ type: "agent.spawn.release", requestId, nodeId: REMOTE_NODE_ID,
          startAttemptId: launch.id, confirmed: confirmationToken !== undefined, confirmationToken }));
        const reply = () => operator.messages.find(frame => frame.requestId === requestId);
        await waitForCondition(() => reply() !== undefined, requestId);
        return reply();
      };
      const preview = await release("preview-unknown-pane");
      assert.ok(preview?.type === "agent.spawn.release.result" && preview.confirmationToken, JSON.stringify(preview));
      assert.equal(preview.message, "Could not verify the pane");
      assert.partialDeepStrictEqual(await release("confirm-unknown-pane", preview.confirmationToken),
        { outcome: "operator-release", message: "Launch slot is still held" });
      assert.partialDeepStrictEqual(launches.read(launch.id), { phase: "ended", held: 1 });
      paneMissing = true;
      context.mock.timers.tick(DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS);
      await waitForCondition(() => launches.read(launch.id)?.held === 0, "load-timer recovery to clear the held slot");
      assert.partialDeepStrictEqual(launches.read(launch.id), { phase: "ended", held: 0 });
      assert.match(world.diagnostics.map(String).join("\n"), /fence raised to \d+ on unresolved-limit sub-reason=launch-recovery/u);
    } finally {
      database?.close();
      try { await browser?.close(); } finally {
        try { await connector?.stop(); } finally {
          try { await sidecar?.close(); } finally { await daemon.close(); }
        }
      }
    }
  });
});

void test("launch recovery retains or releases waiting terminals after moves and credential changes", async context => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  for (const status of ["occupied", "unknown", "empty", "reidentified", "replaced", "replaced-empty", "replaced-live", "pending-line", "gone", "pending-gone", "retired-gone", "released-gone", "becomes-replaced"] as const) {
  await withLocalWorld(async world => {
    const composed = await composeWith(world, [world.remoteRow]);
    const database = new DatabaseSync(`${world.statePath}.lane-attempts.sqlite`);
    const launches = new Launches(database);
    const source = { nodeId: REMOTE_NODE_ID, paneId: "source-pane", terminalId: "source-terminal",
      cairnAgentId: crypto.randomUUID(), occurrenceId: "source-occurrence" };
    const launch = launches.transaction(() => launches.insert(crypto.randomUUID(),
      { nodeId: REMOTE_NODE_ID, generation: 1, management: true }, { agentName: "replacement", harness: "codex",
        waitingStart: { source, workingDirectory: world.root, permissionMode: "default", repository: "example/repo" } }, source));
    launches.bind(launch, "old-pane", "new-terminal");
    const replacementId = crypto.randomUUID();
    launches.arm(launch, "old-pane", replacementId);
    launches.finish(launch);
    if (status !== "pending-line" && status !== "pending-gone" && status !== "becomes-replaced") launches.live(launch, "old-pane", "new-terminal", replacementId);
    if (status === "released-gone") launches.end(launch, "old-pane", false);
    let activeSecret = REMOTE_SECRET;
    let activeGeneration = 1;
    if (status === "retired-gone") {
      activeSecret = "rotated-machine-secret-value";
      const credentialPath = join(world.root, "rotated-machine.json");
      await writeFile(credentialPath, JSON.stringify({ nodeId: REMOTE_NODE_ID, secret: activeSecret }));
      assert.equal((await composed.reloadFleet(world.configWith([{ ...world.remoteRow, credentialPath }]))).kind, "applied");
      const state = JSON.parse(await readFile(world.statePath, "utf8")) as { admitted: { nodeId: string; credentialGeneration: number }[] };
      activeGeneration = state.admitted.find(row => row.nodeId === REMOTE_NODE_ID)?.credentialGeneration ?? assert.fail("Missing current generation");
      assert.notEqual(activeGeneration, launch.generation);
    }
    if (status === "reidentified" || status === "retired-gone") {
      const otherSource = { ...source, cairnAgentId: crypto.randomUUID() };
      const other = launches.transaction(() => launches.insert(crypto.randomUUID(), { nodeId: REMOTE_NODE_ID, generation: activeGeneration, management: false },
        { agentName: "other", harness: "codex", waitingStart: { source: otherSource, workingDirectory: world.root, permissionMode: "default", repository: "example/repo" } }, otherSource));
      launches.bind(other, "other-pane", "other-terminal");
      launches.arm(other, "other-pane", crypto.randomUUID());
      launches.finish(other);
    }
    const reads: SidecarToConnectorFrame[] = [];
    let releaseRequested = false;
    let releaseReads = 0;
    const terminalReading = () => {
      if (["gone", "pending-gone", "retired-gone", "released-gone"].includes(status)) return { paneId: "old-pane", state: "gone" as const };
      if (status === "becomes-replaced") return { paneId: "old-pane", state: releaseRequested && ++releaseReads > 1 ? "replaced" as const : "live" as const };
      if (status === "pending-line") return { paneId: "old-pane", state: "live" as const };
      if (status.startsWith("replaced")) return { paneId: "old-pane", state: "replaced" as const };
      return { paneId: "old-pane", state: "gone" as const, movedTo: { paneId: "moved-pane", workspaceId: "workspace" } };
    };
    const occupancy = (): "occupied" | "empty" | "unknown" => status === "reidentified" || status === "replaced" || status === "occupied"
      ? "occupied" : status === "unknown" ? "unknown" : "empty";
    let remote: RawControlLeg | undefined;
    try {
      remote = await openRawControlLeg(composed, world.lastUplinkPort, REMOTE_NODE_ID, activeSecret, "moved-terminal", {
        capabilities: ["pane.occupancy"], terminals: true,
        onFrame(frame, socket) {
          if (frame.type === "connector.fence") {
            socket.send(serializeFrame({ type: "connector.fence.ack", fence: frame.fence, legId: "moved-terminal", daemonGeneration: 1 }));
          }
          if (frame.type !== "connector.action.request") return;
          if (frame.action === "terminal.list" || frame.action === "pane.occupancy") reads.push(frame);
          if (frame.action === "terminal.list") socket.send(serializeFrame({ type: "connector.action.reply", requestId: frame.requestId,
            action: frame.action, outcome: "ok", result: { terminals: [], panes: [terminalReading()] } }));
          if (frame.action === "pane.occupancy") socket.send(serializeFrame({ type: "connector.action.reply", requestId: frame.requestId,
            action: frame.action, outcome: "ok", result: { status: occupancy() } }));
        },
      });
      const agents = status === "reidentified" ? [{ terminal_id: "changed-terminal", pane_id: "moved-pane", workspace_id: "workspace",
        agent: "codex", name: "replacement", agent_status: "working", cairn_agent_id: replacementId, cairn_agent_id_status: "bound",
        agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: "session" } }] : [];
      remote.socket.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list", fresh: true, agents } }));
      await waitForCondition(() => composed.readFleetOccupancy().nodes[REMOTE_NODE_ID]?.slotOccupancy === agents.length, "known inventory");
      const waitForRead = (count: number) => waitForCondition(() => {
        context.mock.timers.tick(DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS);
        return reads.length >= count;
      }, `recovery read ${count} of the replacement`);
      await waitForRead(1);
      if (status === "pending-line") {
        const terminalFences = () => reads.flatMap(read => read.type === "connector.action.request" && read.action === "terminal.list" ? [read.fence] : []);
        await waitForCondition(() => {
          context.mock.timers.tick(DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS);
          return terminalFences().length >= 3;
        }, "repeated waiting launch sweeps");
        assert.equal(new Set(terminalFences()).size, 1, "sweeps must not raise the fence");
        assert.equal(reads.some(read => read.type === "connector.action.request" && read.action === "pane.occupancy"), false);
        assert.equal(launches.read(launch.id)?.held, 1);
      }
      if (status === "pending-line" || status === "becomes-replaced") {
        const browser = await openBrowser(composed.address.port, "waiting-release");
        try {
          releaseRequested = true;
          browser.socket.send(JSON.stringify({ type: "agent.spawn.release", requestId: "release-preview", nodeId: REMOTE_NODE_ID,
            startAttemptId: launch.id, confirmed: false }));
          await waitForCondition(() => browser.messages.some(message => message.requestId === "release-preview"), "waiting release preview");
          const preview = browser.messages.find(message => message.requestId === "release-preview");
          assert.partialDeepStrictEqual(preview, { type: "agent.spawn.release.result", outcome: "confirm",
            message: status === "pending-line" ? "Could not verify the pane" : "Release this start?" });
          assert.equal(reads.some(read => read.type === "connector.action.request" && read.action === "pane.occupancy"), true);
          if (status === "becomes-replaced") {
            assert.ok(preview?.type === "agent.spawn.release.result" && preview.confirmationToken);
            browser.socket.send(JSON.stringify({ type: "agent.spawn.release", requestId: "release-confirm", nodeId: REMOTE_NODE_ID,
              startAttemptId: launch.id, confirmed: true, confirmationToken: preview.confirmationToken }));
            await waitForCondition(() => browser.messages.some(message => message.requestId === "release-confirm"), "waiting release confirmation");
          }
          assert.equal(launches.read(launch.id)?.held, status === "pending-line" ? 1 : 0);
        } finally { await browser.close(); }
        return;
      }
      if (status === "reidentified") {
        assert.partialDeepStrictEqual(reads[0], { action: "terminal.list", payload: { panes: [{ paneId: "other-pane" }] } });
        assert.equal(launches.read(launch.id)?.held, 1);
        return;
      }
      if (status === "retired-gone") await waitForCondition(() => {
        context.mock.timers.tick(DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS);
        return reads.some(read => read.type === "connector.action.request" && read.action === "terminal.list" && read.payload.panes[0]?.paneId === "other-pane");
      }, "retired recovery passed the next launch");
      assert.partialDeepStrictEqual(reads[0], { action: "terminal.list", payload: { panes: [{ paneId: "old-pane", terminalId: "new-terminal" }] } });
      const gone = status === "gone" || status === "pending-gone" || status === "retired-gone" || status === "released-gone"
        || status.startsWith("replaced") || status === "becomes-replaced";
      await waitForCondition(() => {
        context.mock.timers.tick(DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS);
        return launches.read(launch.id)?.held === 0 || (!gone && reads.length >= 4);
      }, "recovery result");
      if (!gone) assert.equal(reads.some(read => read.type === "connector.action.request" && read.action === "pane.occupancy"), false);
      assert.equal(launches.read(launch.id)?.held, gone ? 0 : 1, status);
    } finally {
      remote?.socket.terminate();
      database.close();
      await composed.close();
    }
  });
  }
});

void test("a replaced connection does not end a running agent, and a confirmed end survives host restart", async () => {
  await withLocalWorld(async world => {
    let now = Date.now();
    const compose = () => composeSidecar(world, world.configWith([world.remoteRow]), { seenAgentsClock: () => now });
    let composed = await compose();
    let remote: RawControlLeg | undefined;
    const ended = () => readLaneAttempts(`${world.statePath}.lane-attempts.sqlite`).ended.map(row => [row.name, row.machine, row.sessionId, row.endedAtMs]);
    const sessionId = "50000000-0000-4000-8000-000000000002";
    const builder = { terminal_id: "lane-terminal", agent_status: "working", agent: "claude", name: "builder", pane_id: "lane-pane",
      workspace_id: "lane-workspace", agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: sessionId } };
    const other = { ...builder, terminal_id: "other-terminal", name: "other", pane_id: "other-pane",
      agent_session: { ...builder.agent_session, value: "50000000-0000-4000-8000-000000000003" } };
    const list = (agents: unknown[]) => remote!.socket.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list", fresh: true, agents } } as never));
    const waitForSlots = (count: number) => waitForCondition(() => composed.readFleetOccupancy().nodes[REMOTE_NODE_ID]?.slotOccupancy === count, `roster with ${count} slots`);
    try {
      remote = await openRawControlLeg(composed, world.lastUplinkPort, REMOTE_NODE_ID, REMOTE_SECRET, "seen-agents");
      list([builder]);
      await waitForSlots(1);
      const predecessor = remote;
      remote = await openRawControlLeg(composed, world.lastUplinkPort, REMOTE_NODE_ID, REMOTE_SECRET, "seen-agents-replacement");
      await waitForCondition(() => predecessor.closes.length > 0, "the old connection to be replaced");
      list([]);
      await waitForSlots(0);
      assert.deepEqual(ended(), []);
      now += SEEN_ABSENCE_MS;
      list([other]);
      await waitForSlots(1);
      assert.deepEqual(ended(), []);
      list([builder, other]);
      await waitForSlots(2);
      const firstAbsent = now;
      list([other]);
      await waitForSlots(1);
      assert.deepEqual(ended(), []);
      now += SEEN_ABSENCE_MS;
      list([other]);
      await waitForCondition(() => ended().length === 1, "the agent's end");
      remote.socket.terminate();
      await composed.close();
      composed = await compose();
      assert.deepEqual(ended(), [["builder", REMOTE_NODE_ID, sessionId, firstAbsent]]);
    } finally {
      remote?.socket.terminate();
      await composed.close();
    }
  });
});

void test("the load timer stores which session a listed lane works in and on which ticket", async context => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  await withLocalWorld(async world => {
    const composed = await composeWith(world, [world.remoteRow]);
    const reader = new SessionTicketStore({ path: `${world.statePath}.session-tickets.sqlite` });
    let remote: RawControlLeg | undefined;
    try {
      remote = await openRawControlLeg(composed, world.lastUplinkPort, REMOTE_NODE_ID, REMOTE_SECRET, "session-tickets");
      remote.socket.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list", agents: [{
        terminal_id: "lane-terminal", agent_status: "working", agent: "claude", name: "builder", pane_id: "lane-pane", workspace_id: "lane-workspace",
        agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "lane-session" }, lane_ticket: "CAI-1" }] } }));
      await waitForCondition(() => composed.readFleetOccupancy().nodes[REMOTE_NODE_ID]?.slotOccupancy != null, "the machine's agent list");
      context.mock.timers.tick(DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS);
      assert.partialDeepStrictEqual(reader.forTickets(["CAI-1"]), { kind: "read", rows: [
        { nodeId: REMOTE_NODE_ID, agentKind: "claude", sessionId: "lane-session", name: "builder" }] });
    } finally {
      reader.close();
      remote?.socket.terminate();
      await composed.close();
    }
  });
});

void test("a member's hello reaches the host's status, and the same report again sends nothing", async () => {
  await withLocalWorld(async world => {
    const commit = "d".repeat(40), extension = [".tar", "gz"].join(".");
    const text = JSON.stringify({ schemaVersion: 1, commit, commitCount: 101, archiveSha256: "a".repeat(64), bootstrapSha256: "b".repeat(64),
      runs: { ci: { id: 1, attempt: 1 }, install: { id: 2, attempt: 1 }, startAndUpdate: { id: 3, attempt: 1 } }, provenAt: "2026-12-27T00:00:00.000Z",
      needs: { node: "22.23.4", herdr: "0.9.5", connectorProtocolMin: CONNECTOR_PROTOCOL_VERSION + 1, reviewHistorySchema: 1 } });
    const file = (name: string, digest: string) => ({ id: 1, name, digest: `sha256:${digest}`, state: "uploaded", created_at: "2026-12-27T00:00:00Z", uploader: { login: BUILD_UPLOADER } });
    const assets = [...buildFileNames(commit).map(name => file(name, (name.includes("bootstrap") ? "b" : "a").repeat(64))),
      file(`cairn-${commit}.proof.json`, createHash("sha256").update(text).digest("hex"))];
    const composed = await composeSidecar(world, world.configWith([world.remoteRow]), {
      onDiagnostic: (message) => world.diagnostics.push(message), releaseBuild: "c".repeat(40), commitCount: 100,
      bootstrapUrl: `${GITHUB_WEB_ORIGIN}/owner/repo/releases/download/builds/cairn-bootstrap-${"c".repeat(40)}${extension}`,
      buildsRequest: async url => Promise.resolve(new Response(url.endsWith("/builds") ? JSON.stringify({ assets }) : text)),
    });
    let browser: BrowserSocket | undefined;
    try {
      browser = await openBrowser(composed.address.port, "host-update");
      browser.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "host-update" }));
      const updates = () => browser!.messages.flatMap(message => {
        if (message.type !== "agent.feed.status" || message.nodeId !== LOCAL_NODE_ID) return [];
        const { hostUpdate: update } = message;
        return update === undefined ? [] : [update];
      });
      // A refused version is what dials again and again.
      const dial = async (protocolVersion: number): Promise<void> => {
        const socket = await openUplinkSocket(() => undefined, world.lastUplinkPort, machineSubprotocols(REMOTE_SECRET));
        const closed = once(socket, "close");
        socket.send(serializeFrame({ type: "connector.hello", protocolVersion, forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8", daemonProtocolVersion: 20 }));
        await closed;
      };
      const firstNames = () => updates().filter(update => update.updateFirst !== undefined).length;
      await dial(1);
      await waitForCondition(() => firstNames() === 1, "the member to be named in the host's status");
      assert.deepEqual(updates().at(-1), { build: commit, updateFirst: [REMOTE_NODE_ID] });
      await dial(1);
      await dial(2);
      await waitForCondition(() => firstNames() >= 2, "the changed report");
      assert.equal(firstNames(), 2);
    } finally {
      await browser?.close();
      await composed.close();
    }
  });
});

void test("a machine's system outlives a host restart and goes with the machine's removal", async () => {
  await withLocalWorld(async world => {
    const firstGeneration = 1;
    const saved = () => new MachineReports({ path: resolveMachineReportsPath(world.statePath), admittedGeneration: () => firstGeneration, onDiagnostic: assert.fail })
      .read(REMOTE_NODE_ID);
    const first = await composeWith(world, [world.remoteRow]);
    let remote: RawControlLeg | undefined;
    try {
      remote = await openRawControlLeg(first, world.lastUplinkPort, REMOTE_NODE_ID, REMOTE_SECRET, "system", { os: "win32" });
    } finally {
      remote?.socket.terminate();
      await first.close();
    }
    const report = { os: "win32", build: RELEASE_BUILD_NOT_REPORTED, connectorProtocol: CONNECTOR_PROTOCOL_VERSION };
    assert.deepEqual(saved(), report);
    const second = await composeWith(world, [world.remoteRow]);
    await second.close();
    assert.deepEqual(saved(), report);
    const removed = await composeWith(world, []);
    await removed.close();
    assert.equal(saved(), undefined);
  });
});

void test("CAI-7075: a start removes the update of a machine that left while the host was stopped, unless the fleet state is unreadable", async () => {
  await withLocalWorld(async world => {
    const restart = async (machines: readonly MachineRow[]) => { await (await composeWith(world, machines)).close(); };
    const tables = [["update_runs", `${world.statePath}.operator-asks`], ["update_outputs", `${world.statePath}.operator-ask-output`]] as const;
    const using = <Result,>(path: string, use: (db: DatabaseSync) => Result): Result => {
      const db = new DatabaseSync(path);
      try { return use(db); } finally { db.close(); }
    };
    const rows = () => tables.map(([table, path]) => using(path, db => db.prepare(`SELECT node_id FROM ${table}`).all().length));
    await restart([world.remoteRow]);
    const run = { runId: "run", terminalId: "terminal", nodeId: REMOTE_NODE_ID, state: "exited", exitCode: 1, close: "done", wantedBuild: "new" };
    using(tables[0][1], db => db.prepare("INSERT INTO update_runs (node_id, run_id, terminal_id, record) VALUES (?, ?, ?, ?)")
      .run(REMOTE_NODE_ID, run.runId, run.terminalId, JSON.stringify(run)));
    using(tables[1][1], db => db.prepare("INSERT INTO update_outputs VALUES (?, ?, ?)").run(REMOTE_NODE_ID, run.runId, "output"));
    await restart([world.remoteRow]);
    assert.deepEqual(rows(), [1, 1], "an admitted machine keeps them");
    const fleetState = await readFile(world.statePath);
    await writeFile(world.statePath, "not a fleet state");
    await restart([]);
    assert.deepEqual(rows(), [1, 1], "nobody knows who is admitted");
    await writeFile(world.statePath, fleetState);
    await restart([]);
    assert.deepEqual(rows(), [0, 0]);
  });
});

void test("bulk move holds both launch boundaries across replay and restart", async () => {
  await withLocalWorld(async (world) => {
    const startReply = Promise.withResolvers<() => void>();
    const daemon = new CompositionFeedServer(world.daemonSocketPath, { replyToStart: startReply.resolve });
    await daemon.ready();
    const rosterPath = join(world.root, "dispatch-roster.json");
    await writeFile(rosterPath, JSON.stringify({ version: 2, agents: {} }));
    const base = world.configWith([world.localRow]);
    const token = new SecretValue(LOCAL_SECRET);
    const config = { ...base, paths: { ...base.paths, spawnRoot: world.root }, sidecar: { ...base.sidecar, authToken: token } };
    const request = { principal: "operator", requestId: "move-source", sourceNodeId: LOCAL_NODE_ID, destinations: [], assignments: {} };
    let sidecar = await composeSidecar(world, config);
    const received: string[] = [];
    const connect = () => {
      const connector = localActionConnector(world, rosterPath, undefined, received, undefined, undefined, undefined, undefined,
        { startAttemptStateRoot: world.root });
      connector.start();
      return connector;
    };
    assert.equal(sidecar.bulkMoves!.holdForPlacement(LOCAL_NODE_ID), "unknown");
    assert.deepEqual(await sidecar.bulkMoves!.begin(request), { kind: "source-unavailable" });
    const old = await openRawControlLeg(sidecar, world.lastUplinkPort, LOCAL_NODE_ID, LOCAL_SECRET, "old-source", {
      protocolVersion: CONNECTOR_PROTOCOL_VERSION - 1, capabilities: ["workspace.create"],
    });
    assert.equal(sidecar.bulkMoves!.holdForPlacement(LOCAL_NODE_ID), "unknown");
    assert.deepEqual(await sidecar.bulkMoves!.begin(request), { kind: "source-unavailable" });
    assert.equal(sidecar.bulkMoves!.store.active(LOCAL_NODE_ID), undefined);
    old.socket.terminate();
    await waitForCondition(() => sidecar.connectorUplink?.hasControlLeg(LOCAL_NODE_ID) === false, "old control leg detached");
    let connector = connect();
    const browser = await openBrowser(sidecar.address.port, "move-browser", token);
    const later = await openBrowser(sidecar.address.port, "move-later", token);
    const spawn = (client: BrowserSocket, name: string) => client.socket.send(JSON.stringify({
      type: "agent.spawn", requestId: name, nodeId: LOCAL_NODE_ID, name, kind: "codex",
      workingDirectory: ".", parentAgentId: null,
    }));
    let releaseStart: (() => void) | undefined;
    try {
      await waitForLocalActionCapability(sidecar, "bulk-move.hold");
      const moves = sidecar.bulkMoves!;
      assert.equal(moves.holdForPlacement(LOCAL_NODE_ID), "clear");
      spawn(browser, "earlier-start");
      releaseStart = await withTestDeadline(startReply.promise, "earlier daemon write");
      await assert.rejects(moves.begin(request).then(() => { throw new Error("Lost response"); }), /Lost response/u);
      const operationId = moves.store.active(LOCAL_NODE_ID);
      assert.ok(operationId);
      assert.deepEqual(await moves.begin(request), { kind: "accepted", operationId, sourceNodeId: LOCAL_NODE_ID });
      assert.equal(moves.store.evidence(operationId).length, 1);
      assert.deepEqual(await moves.begin({ ...request, requestId: "competing" }), { kind: "source-busy", operationId, sourceNodeId: LOCAL_NODE_ID });
      assert.deepEqual(await moves.checkInventory(operationId), { kind: "unknown", reason: "start-in-flight" });
      spawn(later, "held-start");
      await waitForCondition(() => later.messages.some((message) => settlesSpawn(message, "held-start")), "sidecar hold");
      assert.match(JSON.stringify(later.messages.find((message) => settlesSpawn(message, "held-start"))), /source-held/u);
      assert.equal(received.map(parseSidecarFrame).filter((frame) =>
        frame.type === "connector.action.request" && frame.action === "workspace.create").length, 1);
      const hold = received.map(parseSidecarFrame).find((frame) => frame.type === "connector.action.request" && frame.action === "bulk-move.hold");
      assert.ok(hold?.type === "connector.action.request");
      const refusal = await sidecar.connectorUplink!.actionDispatcher.dispatch(LOCAL_NODE_ID, "workspace.create",
        { workingDirectory: world.root, label: "held-direct", profile: null }, {
          fence: hold.fence, daemonGeneration: hold.daemonGeneration, mutation: true,
          deadline: Deadline.after(config.spawn.daemonCallTimeoutMilliseconds, () => performance.now()),
        });
      assert.partialDeepStrictEqual(refusal, { outcome: "refused", reason: { code: "source-held" } });
      assert.equal(daemon.requestsFor("workspace.create").length, 1);
      daemon.setAgents([]);
      releaseStart();
      releaseStart = undefined;
      await waitForCondition(() => browser.messages.some((message) => message.type === "agent.spawn.delivered"
        && message.requestId === "earlier-start"), "earlier start acknowledgement");
      assert.deepEqual(await moves.checkInventory(operationId), { kind: "unknown", reason: "start-unconfirmed" });
      moves.store.recordAttempt(operationId, "lane", "attempt", "target");
      moves.store.recordReceipt(operationId, { participant: LOCAL_NODE_ID, laneId: "lane", attemptId: "attempt", action: "stage", receiptId: "receipt", evidenceDigest: "digest" });
      const evidence = moves.store.evidence(operationId);
      await connector.stop();
      browser.socket.terminate();
      later.socket.terminate();
      await sidecar.close();
      sidecar = await composeSidecar(world, config);
      connector = connect();
      await waitForLocalActionCapability(sidecar, "bulk-move.hold");
      assert.equal(sidecar.connectorUplink!.sourceHoldFor(LOCAL_NODE_ID), operationId);
      assert.equal(sidecar.bulkMoves!.holdForPlacement(LOCAL_NODE_ID), "held");
      assert.deepEqual(sidecar.bulkMoves!.store.evidence(operationId), evidence);
      assert.deepEqual(await sidecar.bulkMoves!.checkInventory(operationId), { kind: "unknown", reason: "coverage-unproven" });
      assert.equal(daemon.requestsFor("agent.start").length, 1);
    } finally {
      releaseStart?.();
      await connector.stop();
      browser.socket.terminate();
      later.socket.terminate();
      await sidecar.close();
      await daemon.close();
    }
  });
});

void test("a managed Gemini or Muse start qualifies a machine by its gateway and its program", async context => {
  await withLocalWorld(async world => {
    const daemon = new CompositionFeedServer(world.daemonSocketPath);
    await daemon.ready();
    const rosterPath = join(world.root, "dispatch-roster.json");
    await writeFile(rosterPath, JSON.stringify({ version: 2, agents: {} }));
    const base = world.configWith([world.localRow]);
    const token = new SecretValue(LOCAL_SECRET);
    const sidecar = await composeSidecar(world, { ...base, paths: { ...base.paths, spawnRoot: world.root },
      sidecar: { ...base.sidecar, authToken: token, fleet: { ...base.sidecar.fleet!, laneCeilings: { [LOCAL_NODE_ID]: 2 } } },
    }, { laneLoadAllowsStart: () => true, onDiagnostic: message => world.diagnostics.push(message) });
    const browser = await openBrowser(sidecar.address.port, "gateway-kinds", token);
    await mkdir(join(world.root, "workspace"));
    const revision = "a".repeat(64);
    const version = { status: "read" as const, value: { version: "3.0.0" } };
    const rows = [
      { kind: "gemini", label: "Gemini gateway", present: "present" },
      { kind: "muse", label: "Muse gateway", present: "present" },
      { kind: "gemini", label: "Gemini gateway", present: "present", missingFrom: "service", message: "Antigravity CLI (agy) is not installed on this machine" },
      { kind: "gemini", label: "Gemini gateway", present: "present", missingFrom: "pane" },
      { kind: "gemini", label: "Own login", present: "present", message: "This machine offers no Gemini gateway now" },
      { kind: "muse", present: "present", message: "This machine offers no Muse gateway now" },
      { kind: "muse", label: "Muse gateway", present: "missing", message: "Muse is not installed on this machine" },
      { kind: "gemini", label: "Gemini gateway", present: "missing", message: "Antigravity CLI (agy) is not installed on this machine" },
      // The missing program is read, not the route that is also unusable.
      { kind: "gemini", present: "missing", unusable: true, message: "Antigravity CLI (agy) is not installed on this machine" },
    ] as const;
    try {
      for (const [index, row] of rows.entries()) {
        const route = "label" in row ? { label: row.label, revision, ...(row.label === "Own login" ? { native: "gemini" as const } : {}) } : undefined;
        const heartbeats = new ManualSourceTimer();
        const heartbeatIntervalMs = 20;
        const connector = localActionConnector(world, rosterPath, undefined, undefined, undefined, undefined, undefined, undefined, {
          managedRoutes: () => (route === undefined ? {} : { [row.kind]: route }),
          launchRoute: () => ({ accepted: true, flags: [] }),
          // Gemini and Muse routes travel on a heartbeat, once the host has said that it takes them.
          startAttemptStateRoot: world.root,
          keepaliveIntervalMs: heartbeatIntervalMs, keepaliveTimeoutMs: 10, keepaliveTimer: heartbeats,
          agentCliPresence: () => ({ [row.kind]: row.present }),
          ...("unusable" in row ? { launchRoutes: () => ({ [row.kind]: { route: "unusable" as const, reason: "route-missing" as const } }) } : {}),
          harness: { current: () => ({ ...calibrationHarness, agy: "missingFrom" in row
            ? { status: "unknown" as const, reason: "not-installed" as const, source: row.missingFrom,
              ...(row.missingFrom === "pane" ? { alternates: [{ path: "/service/bin/agy", origin: "service" as const, version }] } : {}) }
            : version,
            muse: row.present === "missing" ? { status: "unknown" as const, reason: "not-installed" as const } : version }), refresh() {}, stop() {} },
        });
        connector.start();
        try {
          await waitForCondition(() => {
            const nextTimeoutMs = Math.min(...heartbeats.timeoutDelays());
            if (nextTimeoutMs === heartbeatIntervalMs) heartbeats.advance(heartbeatIntervalMs);
            return sidecar.connectorUplink?.harnessFor(LOCAL_NODE_ID)?.freshness === "current"
              && sidecar.connectorUplink.actionCapabilitiesFor(LOCAL_NODE_ID).includes("bulk-move.hold")
              && sidecar.connectorUplink.managedRoutesFor(LOCAL_NODE_ID)?.[row.kind]?.label === route?.label;
          }, `row ${index} report`);
          await context.test(`${row.kind}: ${"message" in row ? row.message : "offered its gateway"}${"missingFrom" in row ? ` (missing from ${row.missingFrom})` : ""}`, async () => {
            const requestId = `gateway-kind-${index}`;
            browser.socket.send(JSON.stringify({ type: "agent.spawn.managed", requestId, name: "lane-placed", kind: row.kind,
              workingDirectory: "./workspace", parentAgentId: null,
              placement: { mode: "explicit", version: "1", nodeId: LOCAL_NODE_ID, startId: `0d64dda8-17ab-4b62-85d7-726fb7ad72${70 + index}` } }));
            await waitForCondition(() => browser.messages.some(message => settlesSpawn(message, requestId)), requestId);
            assert.partialDeepStrictEqual(browser.messages.find(message => settlesSpawn(message, requestId)), "message" in row
              ? { status: "reusable", message: row.message } : { status: "confirm", offer: { kind: row.kind, route } });
          });
        } finally {
          await connector.stop();
          await waitForCondition(() => sidecar.connectorUplink?.hasControlLeg(LOCAL_NODE_ID) === false, "connector detached");
        }
      }
    } finally {
      browser.socket.terminate();
      await sidecar.close();
      await daemon.close();
    }
  });
});

void test("managed placement through the composed sidecar", async context => {
  await withLocalWorld(async world => {
    const daemon = new CompositionFeedServer(world.daemonSocketPath, { agentStartBusyCount: 1 });
    await daemon.ready();
    const rosterPath = join(world.root, "dispatch-roster.json");
    await writeFile(rosterPath, JSON.stringify({ version: 2, agents: {} }));
    const base = world.configWith([world.localRow]);
    const token = new SecretValue(LOCAL_SECRET);
    let loadAllowsStart = true;
    const sidecar = await composeSidecar(world, { ...base, paths: { ...base.paths, spawnRoot: world.root },
      sidecar: { ...base.sidecar, authToken: token, fleet: { ...base.sidecar.fleet!, laneCeilings: { [LOCAL_NODE_ID]: 2 } } },
    }, { laneLoadAllowsStart: () => loadAllowsStart, onDiagnostic: message => world.diagnostics.push(message) });
    const browser = await openBrowser(sidecar.address.port, "placement", token);
    const actions: string[] = [];
    const immediate = (deliver: () => void) => deliver();
    const route = { label: "Own login", revision: "a".repeat(64) };
    const older = localActionConnector(world, rosterPath, undefined, actions, undefined, undefined, immediate, undefined, {
      managedRoutes: () => ({ codex: route }),
    });
    let refuseCreate = true;
    let activeRoute = route;
    let nextDirectory: PromiseWithResolvers<() => void> | undefined;
    let directoryReplies = 0;
    const routing = { managedRoutes: () => ({ codex: route }),
      launchRoute: () => ({ accepted: true as const, flags: [], managedRoute: activeRoute }) };
    const unreadable = localActionConnector(world, rosterPath, undefined, actions, undefined, undefined, immediate, undefined, routing,
      (text, send) => {
        const frame = parseConnectorFrame(text);
        if (frame.type === "connector.hello") delete (frame as { bulkMoveHold?: unknown }).bulkMoveHold;
        send(serializeFrame(frame));
      });
    const capable = localActionConnector(world, rosterPath, undefined, actions, undefined, undefined, immediate, undefined, {
      ...routing,
      workspaceEnvironment: () => Promise.resolve(refuseCreate ? { kind: "refused" } : { kind: "ready" }),
    }, (text, deliver) => {
      const frame = parseConnectorFrame(text);
      if (nextDirectory !== undefined && frame.type === "connector.action.reply" && frame.action === "directory.resolve"
        && ++directoryReplies === 2) nextDirectory.resolve(deliver);
      else deliver();
    });
    const automatic = { mode: "automatic", version: "1", startId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261" } as const;
    await mkdir(join(world.root, "workspace"));
    const send = async (requestId: string, placement: object, name = "lane-placed", client = browser) => {
      client.socket.send(JSON.stringify({ type: "agent.spawn.managed", requestId,
        name, kind: "codex", workingDirectory: "./workspace/.", parentAgentId: null, placement }));
      await waitForCondition(() => client.messages.some(message => settlesSpawn(message, requestId)), requestId);
      return client.messages.find(message => settlesSpawn(message, requestId));
    };
    const mutations = () => actions.map(text => parseSidecarFrame(text)).filter(frame => frame.type === "connector.action.request"
      && (frame.action === "workspace.create" || frame.action === "agent.start"));
    try {
      older.start();
      await waitForLocalActionCapability(sidecar, "agent.start.attempt");
      const explicit = { ...automatic, mode: "explicit", nodeId: LOCAL_NODE_ID };
      await context.test("an attempt-capable old connector receives no managed mutation", async () => {
        const old = await send("old", explicit);
        assert.ok(old?.type === "agent.spawn.placement" && old.status === "reusable", JSON.stringify(old));
        assert.equal(old.message, "Connector route confirmation unavailable");
        assert.equal(mutations().length, 0);
      });
      await older.stop();
      await waitForCondition(() => sidecar.connectorUplink?.hasControlLeg(LOCAL_NODE_ID) === false, "old connector detached");
      await context.test("an unreadable source hold rules out a connector with spare slots", async () => {
        unreadable.start();
        try {
          await waitForCondition(() => sidecar.connectorUplink?.managedRoutesFor(LOCAL_NODE_ID)?.codex?.revision === route.revision
            && sidecar.readFleetOccupancy().nodes[LOCAL_NODE_ID]?.slotOccupancy === 0
            && sidecar.connectorUplink.actionCapabilitiesFor(LOCAL_NODE_ID).includes("workspace.create"), "unreadable hold with spare slots");
          assert.partialDeepStrictEqual(await send("unknown-hold", explicit), { status: "reusable", message: "Source admission unavailable" });
          assert.equal(mutations().length, 0);
        } finally { await unreadable.stop(); }
      });
      await waitForCondition(() => sidecar.connectorUplink?.hasControlLeg(LOCAL_NODE_ID) === false, "unreadable connector detached");
      capable.start();
      await waitForCondition(() => sidecar.connectorUplink?.managedRoutesFor(LOCAL_NODE_ID)?.codex?.revision === route.revision
        && sidecar.readFleetOccupancy().nodes[LOCAL_NODE_ID]?.slotOccupancy === 0, "managed connector and empty inventory");
      await waitForLocalActionCapability(sidecar, "bulk-move.hold");
      const offer = { nodeId: LOCAL_NODE_ID, startId: automatic.startId, kind: "codex", route };
      await context.test("a busy explicit machine returns the load reason without creating a lane", async () => {
        loadAllowsStart = false;
        try {
          assert.deepEqual(await send("busy-explicit", { ...explicit, confirmation: offer }), {
            type: "agent.spawn.placement", requestId: "busy-explicit", status: "reusable", message: "Machine load too high",
          });
          assert.partialDeepStrictEqual(await send("busy-automatic", automatic), {
            status: "reusable", message: `Lane capacity unavailable. ${LOCAL_NODE_ID}: Machine load too high`,
          });
          assert.equal(mutations().length, 0);
        } finally {
          loadAllowsStart = true;
        }
      });
      await context.test("explicit placement uses only its named machine", async () => {
        assert.partialDeepStrictEqual(await send("named", explicit), { type: "agent.spawn.placement", status: "confirm", offer });
        assert.partialDeepStrictEqual(await send("missing", { ...explicit, nodeId: "missing-node" }),
          { type: "agent.spawn.placement", status: "reusable" });
        assert.partialDeepStrictEqual(await send("web-spawn-1", automatic, "Invalid name"), { status: "reusable", message: "Agent name is invalid." });
        assert.match(world.diagnostics.map(String).join("\n"), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z web spawn outcome .*"requestId":"web-spawn-1".*"outcome":"validation-failed"/mu);
      });
      await context.test("a changed route revision requires confirmation", async () => {
        assert.partialDeepStrictEqual(await send("changed", { ...automatic, confirmation: { ...offer, route: { ...route, revision: "b".repeat(64) } } }), { type: "agent.spawn.placement", status: "confirm", offer });
        assert.equal(mutations().length, 0);
      });
      const start = { ...automatic, confirmation: offer };
      await context.test("a bound create refusal releases the slot and consumes the start ID", async () => {
        const consumed = await send("refused-create", start);
        assert.partialDeepStrictEqual(consumed, { type: "error", code: "spawn-failed" });
        const replay = await send("retry-refused-create", start);
        assert.deepEqual(replay, { ...consumed, requestId: "retry-refused-create" });
        assert.equal(mutations().length, 1);
        assert.equal(daemon.requestsFor("workspace.create").length, 0);
      });
      refuseCreate = false;
      await context.test("the destination refuses live route drift under the original label", async () => {
        activeRoute = { ...route, revision: "c".repeat(64) };
        const startId = "af205d8a-0160-4022-ad29-25c1dda38475";
        const drifted = await send("destination-drift", { ...start, startId, confirmation: { ...offer, startId } });
        assert.partialDeepStrictEqual(drifted, { type: "error", code: "spawn-failed" });
        assert.deepEqual(await send("retry-destination-drift", { ...start, startId, confirmation: { ...offer, startId } }),
          { ...drifted, requestId: "retry-destination-drift" });
        assert.equal(daemon.requestsFor("agent.start").length, 0);
        assert.equal(daemon.requestsFor("pane.close").length, 1);
      });
      activeRoute = route;
      const startId = "19574df5-2ff3-4c01-8475-6b66ecd881e4";
      const fresh = { ...start, startId, confirmation: { ...offer, startId } };
      await context.test("the sidecar confirms one automatic launch after herdr refuses busy", async () => {
        const started = await send("confirmed", fresh);
        assert.ok(started?.type === "agent.spawned" && started.nodeId === LOCAL_NODE_ID, JSON.stringify(started));
        assert.equal(mutations().length, 5);
        assert.equal(daemon.requestsFor("agent.start").length, 2);
        assert.equal(daemon.requestsFor("workspace.create").at(-1)?.params?.cwd, join(await realpath(world.root), "workspace"));
      });
      await context.test("a source hold arriving during a directory probe excludes both placement modes", async () => {
        const heldOffer = { ...offer, startId: "75dd7620-7135-4e56-925b-070757ba43bb" };
        nextDirectory = Promise.withResolvers();
        const confirming = { ...automatic, startId: heldOffer.startId, confirmation: heldOffer };
        const starting = send("web-spawn-5", confirming);
        const deliver = await withTestDeadline(nextDirectory.promise, "managed directory probe");
        const duplicate = await openBrowser(sidecar.address.port, "duplicate-before-reserve", token);
        try {
          assert.partialDeepStrictEqual(await send("web-spawn-5", confirming, "lane-placed", duplicate), { status: "consumed" });
        } finally { await duplicate.close(); }
        assert.partialDeepStrictEqual(await sidecar.bulkMoves!.begin({ principal: "operator", requestId: "hold-placement",
          sourceNodeId: LOCAL_NODE_ID, destinations: [], assignments: {} }), { kind: "accepted" });
        nextDirectory = undefined;
        deliver();
        assert.partialDeepStrictEqual(await starting, { status: "reusable", nodeId: LOCAL_NODE_ID, message: "Source held for move (not dispatched)" });
        const ids = world.diagnostics.map(String).filter(line => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z web spawn .*"requestId":"web-spawn-5"/u.test(line))
          .map(line => /"connectionId":"([^"]+)"/u.exec(line)?.[1]);
        assert.ok(ids[0] && ids[1] && ids[0] !== ids[1], "expected distinct connection IDs");
        assert.deepEqual(ids, [ids[0], ids[1], ids[1], ids[0]]);
        assert.equal(mutations().length, 5);
        const next = { ...automatic, startId: "4f95bb07-9663-4d8c-aa5a-37d095531a99" };
        assert.partialDeepStrictEqual(await send("held-automatic", next), { status: "reusable", message: `No eligible machine. ${LOCAL_NODE_ID}: Source held for move` });
        assert.partialDeepStrictEqual(await send("held-explicit", { ...explicit, startId: next.startId }), { status: "reusable", message: "Source held for move" });
        assert.partialDeepStrictEqual(await capable.relaySpawn({ relay: 1, name: "held-relay", kind: "codex", workingDirectory: ".", oneShot: false, firstPrompt: "Check placement", placement: next }),
          // Test contract corrected because: CAI-7316 reads each machine's own reason when no machine can take a start.
          { outcome: "placement", status: "reusable", message: `No eligible machine. ${LOCAL_NODE_ID}: Source held for move` });
      });
      await context.test("a retry under a fresh correlation sends no new mutation", async () => {
        assert.partialDeepStrictEqual(await send("retry", { ...automatic, startId: fresh.startId }),
          { type: "agent.spawn.placement", requestId: "retry", status: "replay", nodeId: LOCAL_NODE_ID,
            result: { agentId: "spawned-local-terminal", sessionId: "spawned-local-session" } });
        assert.equal(mutations().length, 5);
        assert.equal(daemon.requestsFor("agent.start").length, 2);
      });
    } finally {
      await Promise.all([browser.close(), capable.stop(), older.stop(), unreadable.stop()]);
      await sidecar.close();
      await daemon.close();
    }
  });
});

void test("a managed relay reread returns the recorded parent after a started reply", async () => {
  await assertRelayedParent("direct");
});

void test("the managed relay confirms a lane parent under a leader on a third machine", async () => {
  await assertRelayedParent("remote");
});

void test("the managed relay accepts a nested Director whose name lacks an orch segment", async () => {
  await assertRelayedParent("director");
});

void test("an unmanaged relay start under a lane groups under its leader", async () => {
  await assertRelayedParent("unmanaged");
});

void test("the composed sidecar stores the effort a resume took from its saved record", async () => {
  await assertRelayedParent("direct", "low");
});

void test("the ask for a relayed start stopped at folder trust says its brief was not delivered", async () => {
  await assertRelayedParent("untrusted");
});

/** Asks the sidecar until its team list is complete. A list that holds teams can still be loading: the credential store answers on its own. */
async function linearTeamsComplete(port: number): Promise<string[]> {
  const { origin, signIn } = await localPageCredentials(port, LOCAL_SECRET);
  for (;;) {
    const list = linearTeamKeysResponseSchema.parse(await (await fetch(origin + LINEAR_TEAM_KEYS_PATH,
      { headers: { [LOCAL_SIGN_IN_HEADER]: signIn } })).json());
    if (list.incomplete === null) return list.teams.map(({ key }) => key);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Linear's answers to team reads. After `hold`, a read waits for `answer`, and `asked` resolves when one arrives. */
function heldTeamReads() {
  const asked = Promise.withResolvers<void>(), answered = Promise.withResolvers<void>();
  let held = false;
  return {
    asked: asked.promise,
    hold: () => { held = true; },
    answer: () => { answered.resolve(); },
    arrived: async () => {
      if (!held) return;
      asked.resolve();
      await answered.promise;
    },
  };
}

void test("the composed summary uses the board reader for a selected project", async context => {
  const original = globalThis.fetch;
  context.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, init) => {
    const address = new URL(url instanceof Request ? url.url : url);
    if (address.hostname === "127.0.0.1" || address.hostname === "localhost") return original(url, init);
    const teams = { data: { organization: { urlKey: "work" }, teams: { nodes: [{ key: "TEST" }], pageInfo: { hasNextPage: false, endCursor: null } } } };
    return new Response(JSON.stringify(typeof init?.body === "string" && init.body.includes("query WorkspaceTeams") ? teams : { data: null, errors: [{ message: "not served here" }] }),
      { headers: { "content-type": "application/json" } });
  };
  await withLocalWorld(async world => {
    await withUplinkFixture(async register => {
      const daemon = new CompositionFeedServer(world.daemonSocketPath);
      register(() => daemon.close());
      await daemon.ready();
      const rosterPath = join(world.root, "dispatch-roster.json");
      await writeFile(rosterPath, JSON.stringify({ version: 2, agents: {} }));
      const tokenPath = join(world.root, "linear.key");
      await writeFile(tokenPath, "lin_api_fixture", { mode: 0o600 });
      const base = world.configWith([world.localRow]);
      const token = new SecretValue(LOCAL_SECRET);
      const linear = { connections: { work: { tokenPath, workspace: "work", reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900 } } };
      const connectorSection = configSchema.parse({ ...base, sidecar: { ...base.sidecar, authToken: null }, connector: {
        paths: { stateRoot: world.root },
        uplink: { url: "ws://127.0.0.1:1/connector", bindHost: "127.0.0.1", port: 1, credentialPath: world.localRow.credentialPath,
          helloTimeoutMilliseconds: 5_000, keepaliveIntervalMilliseconds: 25_000, keepaliveTimeoutMilliseconds: 10_000,
          reconnectInitialDelayMilliseconds: 250, reconnectMaxDelayMilliseconds: 1_000 },
        daemon: { clientSocketUrl: world.daemonSocketUrl, protocolVersion: 20, forkCommit: "0000000", helloTimeoutMilliseconds: 5_000, maxFrameBytes: 4_194_304 },
        session: { defaultGeometryWidth: 120, defaultGeometryHeight: 40, maxPendingFrames: 256, maxPendingBytes: 1_048_576,
          reobserveBudget: 8, reobserveWindowMilliseconds: 60_000, baselineTimeoutMilliseconds: 10_000 },
        transcript: { claudeHome: join(world.root, "claude-home") },
      } }).connector;
      const sidecar = await composeSidecar(world, { ...base, connector: connectorSection, fleet: { ...base.fleet, dispatchRosterPath: rosterPath },
        sidecar: { ...base.sidecar, linear, authToken: token } });
      register(() => sidecar.close());
      const connector = localActionConnector(world, rosterPath);
      register(() => connector.stop());
      connector.start();
      await waitForLocalActionCapability(sidecar, "workspace.create");
      assert.deepEqual(await withTestDeadline(linearTeamsComplete(sidecar.address.port), "the team list"), ["TEST"]);
      const opened = TrackedWorkStore.open(trackedWorkStorePath(world.statePath));
      if (opened.kind !== "opened") return assert.fail(opened.kind);
      const store = opened.store;
      try {
        const projectRef = { connectionId: "work", externalId: "project" };
        const registered = store.register({ projectRef, words: "Project", tier: "now", doneCheck: { kind: "merged-prs" } });
        if (registered.kind !== "registered") return assert.fail(registered.kind);
        const now = new Date().toISOString();
        const project = store.beginRefresh(projectRef, { role: "project" }, now);
        if (project.kind !== "begun") return assert.fail(project.kind);
        assert.equal(store.commitRefresh(project.ticket, { outcome: "read", readAt: now, sourceChangedAt: null,
          snapshot: { name: "Project", url: `${LINEAR_WEB_ORIGIN}/work/project/project`, keelSource: null } }).kind, "accepted");
        const members = store.beginRefresh(projectRef, { role: "membership" }, now);
        if (members.kind !== "begun") return assert.fail(members.kind);
        assert.equal(store.commitRefresh(members.ticket, { outcome: "read", readAt: now, sourceChangedAt: null, snapshot: { members: [] } }).kind, "accepted");
        const browser = await openBrowser(sidecar.address.port, "summary-hello", token, register);
        browser.socket.send(JSON.stringify({ type: "tracked-work.summary.get", requestId: "summary", version: "1",
          request: JSON.stringify({ directors: { scope: "all" }, project: registered.itemId }) }));
        await waitForCondition(() => browser.messages.some(message => "requestId" in message && message.requestId === "summary"), "the project summary");
        const reply = browser.messages.find(message => "requestId" in message && message.requestId === "summary");
        if (reply?.type !== "tracked-work.summary.snapshot") return assert.fail(JSON.stringify(reply));
        const summary = decodeTrackedWorkSummary(reply.summary);
        if (!summary.ok) return assert.fail(summary.detail);
        if (summary.value.selection.kind !== "project") return assert.fail(summary.value.selection.kind);
        assert.deepEqual(summary.value.selection.detail.stalled, []);
      } finally { store.close(); }
    }, async () => {});
  });
});

void test("the composed sidecar refuses a managed start for a team its Linear workspace lacks", async context => {
  const original = globalThis.fetch;
  context.after(() => { globalThis.fetch = original; });
  const teams = { data: { organization: { urlKey: "work" }, teams: { nodes: [{ key: "OLD" }], pageInfo: { hasNextPage: false, endCursor: null } } } };
  const teamReads = heldTeamReads();
  globalThis.fetch = async (url, init) => {
    const address = new URL(url instanceof Request ? url.url : url);
    if (address.hostname === "127.0.0.1" || address.hostname === "localhost") return original(url, init);
    const asksTeams = typeof init?.body === "string" && init.body.includes("query WorkspaceTeams");
    if (asksTeams) await teamReads.arrived();
    return new Response(JSON.stringify(asksTeams ? teams : { data: null, errors: [{ message: "not served here" }] }),
      { headers: { "content-type": "application/json" } });
  };
  await assertRelayedParent("no-team", undefined, teamReads);
});

async function assertRelayedParent(mode: "direct" | "remote" | "director" | "unmanaged" | "untrusted" | "no-team", savedEffort?: "low",
  teamReads = heldTeamReads()): Promise<void> {
  await withLocalWorld(async world => {
    const sessionId = "09f906d2-be78-4689-949a-7f737e528dc2";
    const keptId = "f73956b8-0748-46e7-b55e-f34d8a0531fd";
    const parentName = mode === "director" ? "cairn-director-gem" : "proof-orch";
    const parentAgentId = "proof-parent";
    const sourceNode = "relay-source";
    const sourceSecret = "relay-source-test-secret";
    const leaderNode = mode === "remote" ? REMOTE_NODE_ID : LOCAL_NODE_ID;
    let savedLaunch: unknown;
    const selectedName = mode === "remote" || mode === "unmanaged" || mode === "untrusted" ? "parent-lane" : parentName;
    const clock = mode === "untrusted" ? new SteppedClock() : undefined;
    const tuple = { source: "herdr:codex", agent: "codex", kind: "id", value: sessionId } as const;
    const rosterPath = join(world.root, "dispatch-roster.json");
    const identityPath = resolveAgentIdentitiesPath(rosterPath);
    const checkResumeRole = mode === "direct" && savedEffort === undefined;
    const entries = selectedName !== parentName ? { [selectedName]: { parentName, parentNode: leaderNode } }
      : mode === "director" ? { [parentName]: { parentName: "above-orch", parentNode: LOCAL_NODE_ID } } : {};
    await writeFile(rosterPath, JSON.stringify({ version: 2, agents: entries }));
    if (checkResumeRole) {
      const roles = new SenderIdentityStore({ path: `${world.statePath}.sender-identity.sqlite` });
      try { roles.recordStartRole(LOCAL_NODE_ID, keptId, "lane"); } finally { roles.close(); }
    }
    assert.equal((await recordAgentIdentity(identityPath, { cairnAgentId: keptId, herdrSession: "compose", agentKind: "codex", tuple,
      ...(savedEffort === undefined ? {} : { launchSettings: { effort: savedEffort, permissionMode: "default" as const } }) }, [])).kind, "recorded");
    const leader = { terminal_id: parentAgentId, name: parentName, agent: "codex", agent_status: "working",
      pane_id: "parent-pane", workspace_id: "parent-workspace", role: mode === "director" ? "lane" as const : "orchestrator" as const,
      agent_session: { ...tuple, value: "leader-session" } };
    const sourceCredential = join(world.root, "relay-source.json");
    await writeFile(sourceCredential, JSON.stringify({ nodeId: sourceNode, secret: sourceSecret }), { mode: 0o600 });
    if (mode === "director") {
      const roles = new SenderIdentityStore({ path: `${world.statePath}.sender-identity.sqlite` });
      try { roles.setRole({ kind: "session", node: LOCAL_NODE_ID, value: JSON.stringify(["codex", "leader-session"]) }, "director"); }
      finally { roles.close(); }
    }
    await withUplinkFixture(async register => {
      const daemon = new CompositionFeedServer(world.daemonSocketPath, {
        agents: [
          ...(mode === "remote" ? [] : [leader]),
          ...(mode === "director" ? [{ ...leader, terminal_id: "above-terminal", name: "above-orch", pane_id: "above-pane", role: "orchestrator",
            agent_session: { ...tuple, value: "above-session" } }] : []),
          ...(selectedName === parentName ? [] : [{ ...leader, terminal_id: "selected-terminal", name: selectedName,
            pane_id: "selected-pane", role: "lane", agent_session: { ...tuple, value: "named-lane-session" } }]),
        ],
        paneText: mode === "untrusted" ? "Do you trust this folder?" : CODEX_EMPTY_PROMPT_SCREEN,
        startWorkingOnPrompt: true,
        startAgent: agent => ({ ...agent, agent_session: tuple, agent_status: "idle", interactive_ready: true,
          ...(mode === "untrusted" ? { agent: "claude", agent_session: null, agent_status: "blocked", interactive_ready: false } : {}) }),
      });
      register(() => daemon.close());
      await daemon.ready();
      const awayCredential = join(world.root, "relay-away.json");
      await writeFile(awayCredential, JSON.stringify({ nodeId: "relay-away", secret: "relay-away-test-secret" }), { mode: 0o600 });
      const rows = mode === "remote" ? [world.localRow, world.remoteRow, { nodeId: sourceNode, credentialPath: sourceCredential },
        { nodeId: "relay-away", credentialPath: awayCredential }] : [world.localRow];
      const base = world.configWith(rows);
      const tokenPath = join(world.root, "linear.key");
      await writeFile(tokenPath, "lin_api_fixture", { mode: 0o600 });
      const linear = { connections: { work: { tokenPath, workspace: "work", reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900 } } };
      const token = new SecretValue(LOCAL_SECRET);
      const sidecar = await composeSidecar(world, { ...base, fleet: { ...base.fleet, dispatchRosterPath: rosterPath },
        daemon: { ...base.daemon, session: "compose" }, paths: { ...base.paths, spawnRoot: world.root },
        sidecar: { ...base.sidecar, ...(mode === "no-team" ? { linear, authToken: token } : {}), fleet: { ...base.sidecar.fleet!, laneCeilings: { [LOCAL_NODE_ID]: 4 } } },
      }, { laneLoadAllowsStart: () => true, onDiagnostic: message => world.diagnostics.push(message),
        ...(clock === undefined ? {} : { fenceReadinessTimer: clock.timer }) });
      register(() => sidecar.close());
      const agentIdentities = createAgentIdentities({ path: identityPath, herdrSession: "compose",
        startCodexThreadServer: () => assert.fail("Resume uses the existing thread"),
        startMuseSessionServer: () => assert.fail("Resume is Codex"),
        timer: new ManualSourceTimer(), onDiagnostic: () => undefined });
      const route = { label: "Own login", revision: "a".repeat(64) };
      const connector = localActionConnector(world, rosterPath, undefined, [], undefined, {
        find: () => Promise.resolve(true),
        list: () => Promise.resolve({ entries: [], olderCount: 0, complete: true, unreadable: 0 }),
      }, deliver => { savedLaunch = launchAtDispatch(world); deliver(); }, undefined, { agentIdentities, managedRoutes: () => ({ codex: route }),
        launchRoute: () => ({ accepted: true, flags: [], managedRoute: route }) });
      register(async () => { await connector.stop(); await agentIdentities.hintWriter.idle(); });
      const browser = await openBrowser(sidecar.address.port, "relay-proof",
        mode === "no-team" ? token : undefined, register);
      return { connector, sidecar, browser, daemon };
    }, async ({ connector, sidecar, browser, daemon }) => {
      connector.start();
      await waitForLocalActionCapability(sidecar, "agent.start.attempt");
      if (mode === "remote") {
        const remote = await openRawControlLeg(sidecar, world.lastUplinkPort, REMOTE_NODE_ID, REMOTE_SECRET, "relay-leader");
        try {
          remote.socket.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list", agents: [leader] } }));
          await assertRelayWithRemoteSource(sidecar, world.lastUplinkPort, sourceNode, sourceSecret, run);
        } finally { remote.socket.terminate(); }
        return;
      }
      await run(request => connector.relaySpawn(request));

      async function run(send: (request: SpawnRelayRequest) => ReturnType<FleetConnector["relaySpawn"]>) {
        browser.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "relay-proof-feed" }));
        await waitForCondition(() => [parentName, selectedName].every(name => browser.messages.some(message =>
          message.type === "agent.state" && (message.agentName ?? message.name) === name)), "relay parent and leader");
        const launch = { relay: 1, name: "relay-proof-lane", kind: "codex", workingDirectory: ".", oneShot: false, parentName: selectedName,
          firstPrompt: "Relay proof brief", resumeSessionId: sessionId, model: "gpt-resumed" } as const;
        if (clock !== undefined) {
          const { resumeSessionId, model, ...fresh } = launch;
          void resumeSessionId; void model;
          assert.partialDeepStrictEqual(await send({ ...fresh, kind: "claude", nodeId: LOCAL_NODE_ID }), { outcome: "started-not-delivered" });
          const asks = new DatabaseSync(`${world.statePath}.operator-asks`, { readOnly: true });
          try {
            const bodies = () => asks.prepare("SELECT json_extract(record, '$.body') AS body FROM asks WHERE position < 0").all().map(row => row.body);
            clock.advance(90_000);
            clock.advance(30_000);
            await waitForCondition(() => bodies().length > 0, "the start-up ask");
            assert.deepEqual(bodies(), ["Asking to trust its folder. Brief not delivered"]);
          } finally { asks.close(); }
          return;
        }
        if (mode === "no-team") {
          const { resumeSessionId, model, ...fresh } = launch;
          void resumeSessionId; void model;
          // An incomplete list rules nothing out, so it has to be complete before the one start.
          assert.deepEqual(await withTestDeadline(linearTeamsComplete(sidecar.address.port), "the complete team list"), ["OLD"]);
          teamReads.hold();
          const start = send({ ...fresh, ticket: "ABC-1",
            placement: { mode: "explicit", version: "1", startId: "4d64dda8-17ab-4b62-85d7-726fb7ad7261", nodeId: LOCAL_NODE_ID } });
          try {
            const first = await withTestDeadline(Promise.race([teamReads.asked.then(() => "second team read"), start]), "the second team read");
            assert.equal(first, "second team read", `The start was answered without a second team read: ${JSON.stringify(first)}`);
          } finally { teamReads.answer(); }
          const answer = await start;
          assert.ok(answer.outcome === "refused", JSON.stringify({ answer, diagnostics: world.diagnostics }));
          assert.partialDeepStrictEqual(answer, { code: "lane-team-not-connected", message: "No connected Linear workspace has the team ABC (not dispatched)" });
          assert.equal(daemon.requestsFor("workspace.create").length, 0);
          return;
        }
        if (mode === "unmanaged") {
          assert.partialDeepStrictEqual(await send({ ...launch, nodeId: LOCAL_NODE_ID }), { outcome: "started" });
        } else {
          const request = { ...launch, placement: { mode: "explicit", version: "1",
            startId: "62382499-d84a-4d1a-b3bd-9d9aba96b612", nodeId: LOCAL_NODE_ID } } as const;
          const offered = await send(request);
          assert.ok(offered.outcome === "placement" && offered.status === "confirm" && offered.offer && offered.resumeOfferProof, JSON.stringify(offered));
          const started = await withTestDeadline(send({ ...request,
            placement: { ...request.placement, confirmation: offered.offer }, resumeOfferProof: offered.resumeOfferProof }), "relay start");
          const replay = await send(request);
          assert.partialDeepStrictEqual(started, { outcome: "started", paneId: "spawned-local-pane" });
          assert.partialDeepStrictEqual(replay, { outcome: "placement", status: "replay", result: {
            parentAgentId, parentRef: { kind: "name", node: leaderNode, value: parentName }, groupingStatus: "grouped",
          } });
          assert.ok("agentId" in started);
          assert.partialDeepStrictEqual(replay, { result: { cairnAgentId: started.agentId, occurrenceId: started.occurrenceId } });
        }
        assert.equal(daemon.requestsFor("workspace.create").length, 1);
        if (checkResumeRole) {
          const database = new DatabaseSync(`${world.statePath}.sender-identity.sqlite`, { readOnly: true });
          try {
            const roles = database.prepare("SELECT cairn_agent_id, role FROM start_roles").all().map(row => ({ ...row }));
            assert.deepEqual(roles, [{ cairn_agent_id: keptId, role: "lane" }]);
            console.log(`resumed_role=${roles[0]?.role} new_rows=${roles.length - 1}`);
          } finally { database.close(); }
        }
        assert.partialDeepStrictEqual(savedLaunch, { node_id: LOCAL_NODE_ID, pane_id: "spawned-local-pane", phase: "pending" });
        const reader = new DatabaseSync(`${world.statePath}.lane-attempts.sqlite`);
        try {
          const launches = new Launches(reader);
          const generation = Number(reader.prepare("SELECT generation FROM launches WHERE name = ?").get(launch.name)?.generation);
          const rebuilt = new LaunchRecordStore((nodeId, ...agent) => launches.lookup(nodeId, generation, ...agent));
          assert.partialDeepStrictEqual(rebuilt.lookup(LOCAL_NODE_ID, "spawned-local-pane", launch.name, "spawned-local-terminal", keptId),
            { agentName: launch.name, harness: launch.kind,
              ...(savedEffort === undefined ? {} : { model: launch.model, effort: savedEffort }) });
        } finally { reader.close(); }
        assert.partialDeepStrictEqual(JSON.parse(await readFile(rosterPath, "utf8")), {
          agents: { [launch.name]: { parentName, parentNode: leaderNode } },
        });
        const fleetLines = mode !== "remote" ? "" : `\nMachines: this agent runs on ${LOCAL_NODE_ID}. The others: ${REMOTE_NODE_ID}, ${sourceNode}, relay-away (offline). What you find here is true for ${LOCAL_NODE_ID} only.`
          + "\nA count, audit, search or change about agents, settings, skills, rules, memories, hooks, logs or installed programs covers every machine, or your report's first lines name the machines left out. Work ordered for one named machine stays there.";
        assert.equal(daemon.requestsFor("agent.prompt").at(-1)?.params?.text,
          `${launch.firstPrompt}${fleetLines}\nDONE report parent ${JSON.stringify({ name: parentName, machine: leaderNode })}`);
      }
    });
  });
}

async function assertRelayWithRemoteSource(sidecar: ComposedSidecar, port: number, node: string, secret: string,
  run: (send: (request: SpawnRelayRequest) => ReturnType<FleetConnector["relaySpawn"]>) => Promise<void>,
): Promise<void> {
  const replies = new Map<string, Awaited<ReturnType<FleetConnector["relaySpawn"]>>>();
  const source = await openRawControlLeg(sidecar, port, node, secret, "relay-source", {
    managedPlacement: true, onFrame: frame => {
      if (frame.type === "connector.agent.spawn.reply") replies.set(frame.requestId, frame.result);
    },
  });
  let sequence = 0;
  try {
    source.socket.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list", agents: [] } }));
    await run(async ({ relay, ...request }) => {
      void relay;
      const requestId = `relay-source-${++sequence}`;
      source.socket.send(serializeFrame({ ...request, type: "connector.agent.spawn", requestId }));
      await waitForCondition(() => replies.has(requestId), requestId);
      return replies.get(requestId)!;
    });
  } finally { source.socket.terminate(); }
}

void test("managed resume recovery waits for a matching provider session across restarts", async () => {
  for (const loss of ["daemon-reply", "uplink-reply", "uplink-background", "replacement", "connector-reset", "refusal"] as const) await withLocalWorld(async world => {
    const uplinkLoss = loss === "uplink-reply" || loss === "uplink-background";
    const sessionId = "09f906d2-be78-4689-949a-7f737e528dc2";
    const keptId = "f73956b8-0748-46e7-b55e-f34d8a0531fd";
    const rosterPath = join(world.root, "dispatch-roster.json");
    const identityPath = resolveAgentIdentitiesPath(rosterPath);
    await writeFile(rosterPath, JSON.stringify({ version: 2, agents: {} }));
    const tuple = { source: "herdr:codex", agent: "codex", kind: "id", value: sessionId } as const;
    assert.equal((await recordAgentIdentity(identityPath, { cairnAgentId: keptId, herdrSession: "compose", agentKind: "codex", tuple }, [])).kind, "recorded");
    const sample = Promise.withResolvers<unknown>();
    const sampling = Promise.withResolvers<void>();
    const agentShown = Promise.withResolvers<Record<string, unknown>>();
    const replyHeld = Promise.withResolvers<() => void>();
    let savedLaunch: unknown;
    const daemon = new CompositionFeedServer(world.daemonSocketPath, {
      startAgent: agent => {
        const launched = { ...agent, agent_session: uplinkLoss ? tuple : null, interactive_ready: true };
        agentShown.resolve(launched);
        return launched;
      },
      replyToStart: (send, drop) => { if (loss === "daemon-reply") replyHeld.resolve(drop); else send(); },
    });
    await daemon.ready();
    const token = new SecretValue(LOCAL_SECRET);
    const base = world.configWith([world.localRow]);
    const config = { ...base, fleet: { ...base.fleet, dispatchRosterPath: rosterPath }, daemon: { ...base.daemon, session: "compose" },
      paths: { ...base.paths, spawnRoot: world.root }, sidecar: { ...base.sidecar, authToken: token,
      fleet: { ...base.sidecar.fleet!, laneCeilings: { [LOCAL_NODE_ID]: 1 } } } };
    let sidecar = await composeSidecar(world, config, { laneLoadAllowsStart: () => true, drainTimer: drainOnNextTurn });
    const restartConfig = { ...config, sidecar: { ...config.sidecar, fleet: { ...config.sidecar.fleet,
      uplink: { ...config.sidecar.fleet.uplink!, port: world.lastUplinkPort } } } };
    let browser = await openBrowser(sidecar.address.port, "resume-original", token);
    const route = { label: "Own login", revision: "a".repeat(64) };
    const frames: string[] = [];
    const sourceTimer = new ManualSourceTimer();
    const connect = (reader?: AgentProcessReader) => {
      const agentIdentities = createAgentIdentities({ path: identityPath, herdrSession: "compose",
        startCodexThreadServer: () => assert.fail("Resume uses the existing thread"),
        startMuseSessionServer: () => assert.fail("Resume is Codex"),
        timer: sourceTimer,
        ...(reader === undefined ? {} : { processReader: reader }), onDiagnostic: () => undefined });
      const connector = localActionConnector(world, rosterPath, undefined, frames, undefined, {
        find: () => Promise.resolve(true),
        list: () => Promise.resolve({ entries: [], olderCount: 0, complete: true, unreadable: 0 }),
      }, deliver => { savedLaunch = launchAtDispatch(world); deliver(); }, undefined, { agentIdentities,
        managedRoutes: () => ({ codex: route }), launchRoute: () => ({ accepted: true, flags: [],
          managedRoute: loss === "refusal" ? { ...route, revision: "b".repeat(64) } : route }),
      }, (text, send) => {
        const frame = parseConnectorFrame(text);
        if (frame.type === "connector.action.reply" && frame.action === "agent.start") replyHeld.resolve(send);
        else send();
      });
      return {
        start: () => connector.start(),
        stop: async () => {
          try {
            await connector.stop();
          } finally {
            // Feed writes can still hold the identity store lock after the connector stops.
            await Promise.all([agentIdentities.hintWriter.idle(), agentIdentities.processes?.rotations.idle()]);
          }
        },
      };
    };
    let connector = connect(loss === "replacement" || loss === "connector-reset" ? new AgentProcessReader({
      readProcessInfo: async () => { sampling.resolve(); return await sample.promise; },
      readStartedAtMs: () => Promise.resolve(123),
    }) : undefined);
    const startId = "62382499-d84a-4d1a-b3bd-9d9aba96b612";
    const confirmation = { nodeId: LOCAL_NODE_ID, startId, kind: "codex", route };
    const send = (requestId: string, confirm = false, logicalId = startId) => browser.socket.send(JSON.stringify({ type: "agent.spawn.managed", requestId,
      placement: { version: "1", mode: "explicit", nodeId: LOCAL_NODE_ID, startId: logicalId, ...(confirm ? { confirmation } : {}) },
      name: "orch-resumed-conversation", kind: "codex", model: "gpt-resumed", resumeSessionId: sessionId, workingDirectory: ".", parentAgentId: null }));
    const reply = async (id: string, logicalId?: string) => {
      send(id, false, logicalId);
      await waitForCondition(() => browser.messages.some(frame => settlesSpawn(frame, id)), id);
      return browser.messages.find(frame => settlesSpawn(frame, id));
    };
    const reading = () => sidecar.readFleetOccupancy().nodes[LOCAL_NODE_ID];
    const enroll = async (occupancy?: number) => {
      await waitForLocalActionCapability(sidecar, "agent.start.attempt");
      await waitForCondition(() => occupancy === undefined ? reading()?.slotOccupancy != null
        : reading()?.slotOccupancy === occupancy, "known slot occupancy");
    };
    const publish = (agent: Record<string, unknown>) => {
      daemon.setAgents([agent]);
      daemon.emitEvent({ event: "pane.agent_detected", data: { pane_id: agent.pane_id, workspace_id: agent.workspace_id, agent: "codex" } });
    };
    try {
      connector.start();
      await enroll(0);
      send("original", true);
      const releaseReply = await withTestDeadline(replyHeld.promise, "original reply held");
      assert.partialDeepStrictEqual(savedLaunch, { node_id: LOCAL_NODE_ID, pane_id: "spawned-local-pane", phase: "pending" });
      const agent = loss === "refusal" ? undefined : await withTestDeadline(agentShown.promise, "sessionless resume reached daemon");
      if (loss === "replacement" || loss === "connector-reset") await withTestDeadline(sampling.promise, "foreground read pending");
      if (loss === "replacement" && agent !== undefined) {
        publish({ ...agent, title: "Replacement process" });
        sample.resolve({ shell_pid: 100, foreground_process_group_id: 200, foreground_processes: [{ pid: 200 }] });
      }
      assert.deepEqual(reading()?.launchCredits, []);
      if (uplinkLoss) {
        const original = browser;
        browser = await openBrowser(sidecar.address.port, "duplicate-after-dispatch", token);
        try {
          assert.partialDeepStrictEqual(await reply("active"), { status: "replay" });
          assert.equal(daemon.requestsFor("agent.start").length, 1);
        } finally { await browser.close(); browser = original; }
      }
      await browser.close();
      await sidecar.close();
      if (loss === "connector-reset") {
        await connector.stop();
        sample.resolve(undefined);
        connector = connect();
      }
      sidecar = await composeSidecar(world, restartConfig, { laneLoadAllowsStart: () => true, drainTimer: drainOnNextTurn, onDiagnostic: message => world.diagnostics.push(message) });
      if (loss === "daemon-reply") releaseReply();
      if (loss === "connector-reset") connector.start();
      browser = await openBrowser(sidecar.address.port, "resume-retry", token);
      await enroll();
      if (loss === "uplink-background") {
        assert.ok(agent !== undefined);
        publish(agent);
        const attempts = new DatabaseSync(`${world.statePath}.lane-attempts.sqlite`, { readOnly: true });
        try {
          await waitForCondition(() => attempts.prepare("SELECT json_extract(state, '$.reply.sessionId') AS session FROM lane_attempts").get()?.session === sessionId, "background recovery saved reply");
        } finally { attempts.close(); }
        assert.ok(frames.map(parseSidecarFrame).some(frame => frame.type === "connector.action.request"
          && frame.action === "agent.start.attempt" && frame.payload.revoke));
      }
      const pending = await reply("web-spawn-2");
      if (loss === "refusal") {
        assert.deepEqual(pending, { type: "error", requestId: "web-spawn-2", code: "spawn-failed", message: "Start refused (invalid-payload)", dispatch: "dispatch unconfirmed" });
        assert.deepEqual(await reply("recorded-refusal"), { ...pending, requestId: "recorded-refusal" });
        assert.equal(daemon.requestsFor("agent.start").length, 0);
        assert.equal(daemon.requestsFor("workspace.create").length, 1);
        return;
      }
      if (!uplinkLoss) {
        assert.ok(pending?.type === "agent.spawn.placement");
        const { reason, ...facts } = pending;
        assert.deepEqual(facts, { type: "agent.spawn.placement", requestId: "web-spawn-2", status: "replay", nodeId: LOCAL_NODE_ID });
        assert.match(String(reason), /agent\.start unknown/u);
        assert.match(world.diagnostics.map(String).join("\n"), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z web spawn outcome .*"requestId":"web-spawn-2".*"outcome":"unknown"/mu);
        assert.deepEqual(reading()?.launchCredits, []);
        assert.partialDeepStrictEqual(await reply("capacity", "bc02ac66-b401-4d08-93ad-b9da708b3d54"),
          { status: "reusable", message: "Machine at lane capacity" });
      } else {
        assert.ok(pending?.type === "agent.spawn.placement");
        assert.partialDeepStrictEqual(pending, { type: "agent.spawn.placement", requestId: "web-spawn-2", status: "replay", nodeId: LOCAL_NODE_ID });
        if (pending?.result !== undefined) assert.partialDeepStrictEqual(pending.result, { sessionId, cairnAgentId: keptId });
      }
      if (loss !== "replacement" && agent !== undefined) {
        browser.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "resumed-feed" }));
        publish({ ...agent, agent_session: tuple });
        await waitForCondition(() => browser.messages.some(frame => frame.type === "agent.state" && frame.sessionId === sessionId), "listed resume");
        const recovered = await reply("recovered");
        assert.equal(reading()?.slotOccupancy, 1);
        assert.equal(reading()?.launchCredits.length, 1);
        if (uplinkLoss) {
          assert.partialDeepStrictEqual(recovered, { status: "replay", result: { sessionId, cairnAgentId: keptId } });
          await browser.close();
          await sidecar.close();
          sidecar = await composeSidecar(world, restartConfig, { laneLoadAllowsStart: () => true, drainTimer: drainOnNextTurn });
          browser = await openBrowser(sidecar.address.port, "resume-after-credit-reset", token);
          await enroll(1);
          assert.equal(reading()?.launchCredits.length, 1);
          assert.deepEqual(await reply("recorded"), { ...recovered, requestId: "recorded" });
          browser.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "reopened-launch" }));
          publish({ ...agent, agent_session: tuple, cwd: world.root });
          const resumed = () => browser.messages.find(frame => frame.type === "agent.state"
            && frame.cairnAgentId === keptId && frame.cwd === world.root);
          await waitForCondition(() => resumed() !== undefined, "the kept ID after reopening the plane");
          assert.partialDeepStrictEqual(resumed(), { harness: "codex", launchSource: "requested" });
        } else {
          assert.deepEqual(recovered, { type: "agent.spawn.placement", requestId: "recovered", status: "replay", nodeId: LOCAL_NODE_ID });
        }
      }
      assert.equal(daemon.requestsFor("workspace.create").length, 1);
      assert.equal(daemon.requestsFor("agent.start").length, 1);
      assert.equal(daemon.requestsFor("agent.prompt").length, 0);
      const recoveredAttempt = () => frames.map(parseSidecarFrame).some(frame => frame.type === "connector.action.request"
        && frame.action === "agent.start.attempt" && (frame.payload.revoke === false || uplinkLoss && frame.payload.revoke === true));
      await waitForCondition(recoveredAttempt, "recovery attempt requested");
      assert.ok(recoveredAttempt());
    } finally {
      sample.resolve(undefined);
      try {
        try { await browser.close(); }
        finally { await connector.stop(); }
      } finally {
        try { await sidecar.close(); }
        finally { await daemon.close(); }
      }
    }
  });
});

void nodeTest("direct Codex starts after publication on a non-macOS connector while managed Codex refuses",
  { skip: process.platform === "darwin", timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  await withLocalWorld(async world => {
    const authoringRoot = join(world.root, "profiles");
    const publisher = join(world.root, "publisher.json");
    const profileEnvironment = { ...process.env, AIDB_CORPUS_CONFIG: publisher,
      CAIRN_CORPUS_WRITE_LOCK_DB: join(world.root, "lock", "profile.db") };
    await mkdir(authoringRoot, { mode: 0o700 });
    await writeFile(publisher, JSON.stringify({ corpusHome: world.root, fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
      canonical: { host: shortHostname(), authoringRoot } }));
    const store = new AgentProfileStore({ hostId: LOCAL_NODE_ID, authoringRoot, env: profileEnvironment,
      ...(process.platform === "win32" ? { privacy: createProfileStoragePrivacy() } : {}) });
    const draft = await store.submitProposal((await store.approved()).head, { author: "operator",
      files: [{ kind: "markdown", path: "AGENTS.md", content: "Review the lane.\n" }] });
    const identity = await store.publish(draft.base, draft.digest, () => true);
    const route = { label: "Own login", revision: "a".repeat(64) };
    await withUplinkFixture(async register => {
      const daemon = new CompositionFeedServer(world.daemonSocketPath);
      register(() => daemon.close());
      const base = world.configWith([world.localRow]);
      const authToken = new SecretValue(VALID_TOKEN);
      const composed = await composeSidecar(world, { ...base,
        sidecar: { ...base.sidecar, authToken, fleet: { ...base.sidecar.fleet!, laneCeilings: { [LOCAL_NODE_ID]: 4 } } },
        corpus: { ...base.corpus, authoringRoot, canonicalNodeId: LOCAL_NODE_ID },
      }, { profileEnvironment, laneLoadAllowsStart: () => true });
      register(() => composed.close());
      const frames: string[] = [];
      const connector = localActionConnector(world, join(world.root, "roster.json"), undefined, frames, undefined, undefined,
        deliver => deliver(), undefined, {
          managedRoutes: () => ({ codex: route }),
          launchRoute: () => ({ accepted: true, flags: [], managedRoute: route }),
        });
      register(() => connector.stop());
      const browser = await openBrowser(composed.address.port, "profile-direct-hello",
        authToken, register);
      return { daemon, composed, frames, connector, browser };
    }, async ({ daemon, composed, frames, connector, browser }) => {
      connector.start();
      await waitForLocalActionCapability(composed, "agent.start.attempt");
      await waitForCondition(() => composed.readFleetOccupancy().nodes[LOCAL_NODE_ID]?.slotOccupancy != null, "local occupancy");
      const send = async (requestId: string, request: Record<string, unknown>) => {
        browser.socket.send(JSON.stringify({ requestId, kind: "codex", workingDirectory: ".", parentAgentId: null, ...request }));
        const reply = () => browser.messages.find(message => settlesSpawn(message, requestId));
        await waitForCondition(() => reply() !== undefined, requestId);
        return reply();
      };
      const placement = { version: "1", mode: "explicit", nodeId: LOCAL_NODE_ID, startId: "62382499-d84a-4d1a-b3bd-9d9aba96b612" };
      const managed = { type: "agent.spawn.managed", name: "managed-codex", placement };
      const offer = await send("managed-offer", managed);
      assert.ok(offer?.type === "agent.spawn.placement" && offer.offer !== undefined, JSON.stringify(offer));
      assert.partialDeepStrictEqual(await send("managed-confirm", { ...managed, placement: { ...placement, confirmation: offer.offer } }),
        { type: "error", message: "profile-unsupported" });
      const direct = await send("direct", { type: "agent.spawn", nodeId: LOCAL_NODE_ID, name: "direct-codex" });
      assert.partialDeepStrictEqual(direct, { type: "agent.spawned", nodeId: LOCAL_NODE_ID, name: "direct-codex" });
      const profiles = frames.map(parseSidecarFrame).flatMap(frame =>
        frame.type === "connector.action.request" && frame.action === "workspace.create" ? [frame.payload.profile] : []);
      assert.deepEqual(profiles, [{ harness: "codex", identity }, null]);
      assert.equal(daemon.requestsFor("workspace.create").length, 1);
      assert.equal(daemon.requestsFor("agent.start").length, 1);
    });
  });
});

void nodeTest("published managed web spawn sends the approved identity and preserves browser resume",
  { skip: process.platform === "win32", timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  await withLocalWorld(async (world) => {
    const authoringRoot = join(world.root, "profiles"), publisher = join(world.root, "publisher.json");
    const profileEnvironment = { ...process.env, AIDB_CORPUS_CONFIG: publisher, CAIRN_CORPUS_WRITE_LOCK_DB: join(world.root, "profile.db") };
    await mkdir(authoringRoot, { mode: 0o700 });
    await writeFile(publisher, JSON.stringify({ corpusHome: world.root, fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
      canonical: { host: shortHostname(), authoringRoot } }));
    const store = new AgentProfileStore({ hostId: LOCAL_NODE_ID, authoringRoot, env: profileEnvironment });
    const draft = await store.submitProposal((await store.approved()).head, { author: "operator",
      files: [{ kind: "markdown", path: "AGENTS.md", content: "Review the lane.\n" }] });
    const identity = await store.publish(draft.base, draft.digest, () => true);
    const route = { label: "Own login", revision: "a".repeat(64) };
    let pinEnabled = false;
    let holdVerification: ((proceed: () => void) => void) | undefined;
    let holdGrant: ((deliver: () => void) => void) | undefined;
    const pinHome = (profile: { epoch: string | null; revision: string | null }) =>
      join(world.root, "pinned", String(profile.epoch), String(profile.revision));
    await withUplinkFixture(async register => {
      const base = world.configWith([world.localRow]);
      const daemon = new CompositionFeedServer(world.daemonSocketPath);
      register(() => daemon.close());
      const authToken = new SecretValue(VALID_TOKEN);
      const composed = await composeSidecar(world, { ...base,
        sidecar: { ...base.sidecar, authToken, fleet: { ...base.sidecar.fleet!, laneCeilings: { [LOCAL_NODE_ID]: 50 } } },
        corpus: { ...base.corpus, authoringRoot, canonicalNodeId: LOCAL_NODE_ID },
      }, { profileEnvironment, laneLoadAllowsStart: () => true, onDiagnostic: message => world.diagnostics.push(message) });
      register(() => composed.close());
      const frames: string[] = [];
      const connector = localActionConnector(world, join(world.root, "roster.json"), undefined, frames, undefined, {
        find: () => Promise.resolve(false), list: () => Promise.resolve({ entries: [], olderCount: 0, complete: true, unreadable: 0 }),
      }, undefined, {
        holdGrant: deliver => holdGrant === undefined ? deliver() : holdGrant(deliver),
        verify: async expected => {
          if (!pinEnabled || "sessionId" in expected) return undefined;
          if (holdVerification !== undefined) await new Promise<void>(holdVerification);
          return { identity: expected, environment: { CODEX_HOME: pinHome(expected), CODEX_SQLITE_HOME: world.root },
            configArgs: [], executable: "codex", probeDigest: "a".repeat(64), verify: () => undefined,
            journal: () => assert.fail("the fixture refuses at pane verification") };
        },
      }, {
        managedRoutes: () => ({ codex: route }),
        launchRoute: () => ({ accepted: true, flags: [], managedRoute: route }),
      });
      register(() => connector.stop());
      const passphrase = credentialSubprotocol(authToken);
      const browser = await openBrowser(composed.address.port, "profile-hello", authToken, register);
      const host = await openProgram(composed.address.port, "setup-hello", [...machineSubprotocols(LOCAL_SECRET), passphrase], register);
      const secondHost = await openProgram(composed.address.port, "setup-second", [...machineSubprotocols(LOCAL_SECRET), passphrase], register);
      return { daemon, composed, frames, connector, browser, host, secondHost };
    }, async ({ daemon, composed, frames, connector, browser, host, secondHost }) => {
      connector.start();
      await waitForLocalActionCapability(composed, "workspace.create");
      await waitForCondition(() => composed.readFleetOccupancy().nodes[LOCAL_NODE_ID]?.slotOccupancy != null, "local occupancy");
      const sendSpawn = async (name: string, request: Record<string, unknown>, client = browser, requestId = name) => {
        const previousMessageCount = client.messages.length;
        client.socket.send(JSON.stringify({ requestId, name, kind: "codex", workingDirectory: ".", parentAgentId: null, ...request }));
        const reply = () => client.messages.find((message, index) => index >= previousMessageCount && settlesSpawn(message, requestId));
        await waitForCondition(() => reply() !== undefined, name);
        return reply();
      };
      const spawn = (name: string, extra: Record<string, unknown>, client = browser, requestId = name) =>
        sendSpawn(name, { type: "agent.spawn", nodeId: LOCAL_NODE_ID, ...extra }, client, requestId);
      const managedSpawn = async (name: string) => {
        const placement = { version: "1", mode: "explicit", nodeId: LOCAL_NODE_ID, startId: crypto.randomUUID() };
        const request = { type: "agent.spawn.managed", placement };
        const offer = await sendSpawn(name, request, browser, `${name}-offer`);
        assert.ok(offer?.type === "agent.spawn.placement" && offer.offer !== undefined, JSON.stringify(offer));
        return sendSpawn(name, { ...request, placement: { ...placement, confirmation: offer.offer } });
      };
      assert.equal((await managedSpawn("managed"))?.type, "error");
      for (const [id, extra, code] of [["setup-check-0123456789abcdefabcd", { setupCheck: true, workingDirectory: ".cairn/setup-check" }, "unauthorized"], ["malformed", { attachments: [] }, "validation-failed"]] as const) {
        assert.partialDeepStrictEqual(await spawn(id, { ...extra, kind: "Bearer fake-token-material" }, browser, "web-spawn-" + "1".repeat(33)), { type: "error", code });
        assert.deepEqual(world.diagnostics.map(String).filter(line => /(?:^| )web spawn (?:request|outcome) /u.test(line)).slice(-2)
          .map(line => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z (web spawn .*)$/u.exec(line)?.[1]?.replace(/,"connectionId":"[a-f0-9-]{36}"/u, "")), [
          `web spawn request ${JSON.stringify({ requestId: "unrecognized", nodeId: LOCAL_NODE_ID, kind: null, name: id })}`,
          `web spawn outcome ${JSON.stringify({ requestId: "unrecognized", outcome: code })}`]);
      }
      const missingResume = await spawn("resume", { resumeSessionId: "2186538d-088b-422f-986e-e12c20b01aaf" });
      assert.equal(missingResume?.type, "error");
      assert.match(missingResume.message, /^Conversation not found on node-compose\. \(request=[a-f0-9-]{36}\)$/u);
      await mkdir(join(world.root, ".cairn", "setup-check"), { recursive: true });
      const setupName = "setup-check-abcdef0123456789abcd";
      const setupOptions = { setupCheck: true, workingDirectory: ".cairn/setup-check", ...CHECK_AGENT_MODELS.codex };
      assert.partialDeepStrictEqual(await spawn("setup-check-fedcba9876543210fedc", { ...setupOptions, kind: "claude", ...CHECK_AGENT_MODELS.claude, paidKey: "work" }, host),
        { type: "error", code: "unauthorized" });
      const setup = await spawn(setupName, setupOptions, host);
      assert.equal(setup?.type, "agent.spawned");
      assert.partialDeepStrictEqual(await spawn(setupName, setupOptions, secondHost),
        { type: "error", message: "Start ID already used" });
      const sendSetup = async (request: { type: string; requestId: string } & Record<string, unknown>) => {
        host.socket.send(JSON.stringify({ nodeId: LOCAL_NODE_ID, ...request }));
        const reply = () => host.messages.find(message => "requestId" in message && message.requestId === request.requestId);
        await waitForCondition(() => reply() !== undefined, request.requestId);
        return reply();
      };
      assert.partialDeepStrictEqual(await sendSetup({ type: "lease.claim", requestId: "foreign-setup", sessionId: "other-session" }),
        { type: "error", code: "unauthorized" });
      const key = setup.sessionId === null ? { occurrenceId: setup.occurrenceId } : { sessionId: setup.sessionId };
      const claim = await sendSetup({ type: "lease.claim", requestId: "setup-claim", ...key });
      assert.equal(claim?.type, "lease.granted");
      assert.partialDeepStrictEqual(await sendSetup({ type: "lease.release", requestId: "stale-setup", ...key, epoch: claim.epoch + 1 }),
        { type: "lease.rejected" });
      assert.partialDeepStrictEqual(await sendSetup({ type: "lease.release", requestId: "setup-release", ...key, epoch: claim.epoch }),
        { type: "lease.released", epoch: claim.epoch });
      await Promise.all([host.close(), secondHost.close()]);
      const creates = frames.map(parseSidecarFrame).flatMap(frame =>
        frame.type === "connector.action.request" && frame.action === "workspace.create" ? [frame.payload.profile] : []);
      assert.deepEqual(creates, [{ harness: "codex", identity }, null, null]);
      assert.equal(daemon.requestsFor("workspace.create").length, 2);
      if (process.platform !== "darwin") return context.diagnostic("Managed Codex ordering requires macOS.");
      pinEnabled = true;
      let head = identity;
      const homes = () => daemon.requestsFor("workspace.create").slice(2).map(request =>
        (request.params?.env as Record<string, string> | undefined)?.CODEX_HOME);
      const expectedHomes: string[] = [];
      for (const action of ["publish", "restore"]) {
        const change = async (content: string) => {
          if (action === "publish") {
            const next = await store.submitProposal(head, { author: "operator",
              files: [{ kind: "markdown", path: "AGENTS.md", content }] });
            return store.publish(next.base, next.digest, () => true);
          }
          const bytes = await readFile(join(authoringRoot, AGENT_PROFILE_DIRECTORY, "approved.json"));
          const restored = await store.restore(head, store.verifyBackup(bytes).digest, bytes, () => true);
          assert.equal(restored.revision, head.revision);
          assert.notEqual(restored.epoch, head.epoch);
          return restored;
        };
        const verified = Promise.withResolvers<() => void>();
        holdVerification = verified.resolve;
        const stale = managedSpawn(`${action}-before-grant`);
        const proceed = await Promise.race([withTestDeadline(verified.promise, `${action} before grant`),
          stale.then(result => assert.fail(`Spawn settled before verification: ${JSON.stringify(result)}`))]);
        head = await change("Profile B.\n");
        holdVerification = undefined;
        proceed();
        assert.partialDeepStrictEqual(await stale, { type: "error", message: "profile-unverified" });
        assert.deepEqual(homes(), expectedHomes);
        const grant = Promise.withResolvers<() => void>();
        holdGrant = grant.resolve;
        const authorized = managedSpawn(`${action}-after-grant`);
        const deliver = await Promise.race([withTestDeadline(grant.promise, `${action} after grant`),
          authorized.then(result => assert.fail(`Spawn settled before grant: ${JSON.stringify(result)}`))]);
        expectedHomes.push(pinHome(head));
        head = await change("Profile C.\n");
        holdGrant = undefined;
        deliver();
        await authorized;
        await managedSpawn(`${action}-fresh`);
        expectedHomes.push(pinHome(head));
        assert.deepEqual(homes(), expectedHomes);
      }
    });
  });
});

void test("removing the local row revokes its credential without tearing down the sidecar's own feed", async () => {
  await withLocalWorld(async (world) => {
    const daemon = new CompositionFeedServer(world.daemonSocketPath, {
      agents: [
        {
          terminal_id: "local-terminal",
          agent_status: "working",
          agent: "codex",
          name: "local-lane",
          pane_id: LOCAL_PANE_ID,
          workspace_id: "local-workspace",
          agent_session: {
            source: "herdr:claude",
            agent: "claude",
            kind: "id",
            value: LOCAL_SESSION_ID,
          },
        },
      ],
    });
    await inPhase("daemon.ready", async () => (daemon.ready()));
    const observations = fakeObservations();
    const closeEvents: ObservedClose[] = [];
    const composed = await inPhase("composeWith", async () => (composeWith(world, [world.localRow, world.remoteRow])));
    const connector = localConnector(
      world.lastUplinkPort,
      LOCAL_SECRET,
      world.daemonSocketPath,
      world.daemonSocketUrl,
      observations,
      closeEvents,
    );
    const browser = await inPhase("openBrowser", async () => (openBrowser(composed.address.port, "local-removal-hello")));
    let remoteLeg: RawControlLeg | undefined;
    try {
      await inPhase("daemon.waitForRequest", async () => (daemon.waitForRequest("agent.list")));
      await inPhase("daemon.waitForRequest", async () => (daemon.waitForRequest("events.subscribe")));
      connector.start();
      const observation = await inPhase("openLiveLocalObservation", async () => (openLiveLocalObservation(
        composed,
        browser,
        observations,
        "local-removal",
      )));
      remoteLeg = await inPhase("openRawControlLeg", async () => (openRawControlLeg(
        composed,
        world.lastUplinkPort,
        REMOTE_NODE_ID,
        REMOTE_SECRET,
        "remote-survivor",
      )));
      const nextConfig = world.configWith([world.remoteRow]);
      const removal = await composed.reloadFleet({ ...nextConfig, sidecar: { ...nextConfig.sidecar,
        fleet: { ...nextConfig.sidecar.fleet!, laneCapacityMode: "measured" } } });
      assert.equal(removal.kind, "applied");
      await waitForCondition(
        () => closeEvents.some(
          (close) => close.code === CONNECTOR_CLOSE_REVOKED_CODE
            && close.reason === CONNECTOR_CLOSE_REVOKED_REASON,
        ),
        "the existing local connector leg to receive the typed revoked close",
      );
      await waitForCondition(
        () => observation.closed,
        "the existing local daemon observation to stop after removal",
      );
      assert.equal(observation.closed, true);
      assert.equal(
        closeEvents.some(
          (close) => close.code === CONNECTOR_CLOSE_REVOKED_CODE
            && close.reason === CONNECTOR_CLOSE_REVOKED_REASON,
        ),
        true,
      );
      assert.equal(
        composed.connectorUplink?.open(
          {
            nodeId: REMOTE_NODE_ID,
            sessionId: "remote-survivor-session",
            paneId: "remote-survivor-pane",
          },
          1_024,
        ).kind,
        "opened",
        "the unaffected remote leg stays usable",
      );
      assert.deepEqual(remoteLeg.closes, [], "the unaffected remote leg stays open");
      assert.equal(remoteLeg.socket.readyState, WebSocket.OPEN);
      await assertLocalFeedDeliversAfterReload(daemon, browser, "removal");
      const refusal = await inPhase("upgradeRefusal", async () => (upgradeRefusal(world.lastUplinkPort, machineSubprotocols(LOCAL_SECRET))));
      assert.equal(refusal.statusCode, 403);
      assert.equal(refusal.headers[FLEET_REFUSAL_HEADER], FLEET_REFUSAL_REVOKED);
      const nodeIds = await feedNodeIds(composed.address.port, "local-removal");
      assert.equal(nodeIds.has(LOCAL_NODE_ID), true);
      assert.deepEqual(duplicateFeedDiagnostics(world), []);
    } finally {
      await inPhase("connector.stop", async () => (connector.stop()));
      remoteLeg?.socket.close();
      await inPhase("browser.close", async () => (browser.close()));
      await inPhase("composed.close", async () => (composed.close()));
      await inPhase("daemon.close", async () => (daemon.close()));
    }
  });
});

void test("a restart with the local row still present admits it from the store with no second feed", async () => {
  await withLocalWorld(async (world) => {
    const first = await inPhase("composeWith", async () => (composeWith(world, [world.localRow])));
    await inPhase("first.close", async () => (first.close()));
    world.diagnostics.length = 0;
    const afterRestart = await inPhase("composeWith", async () => (composeWith(world, [world.localRow])));
    try {
      assert.deepEqual(duplicateFeedDiagnostics(world), []);
      assert.equal(
        await inPhase("dialOutcome", async () => (dialOutcome(world.lastUplinkPort, machineSubprotocols(LOCAL_SECRET)))),
        "opened",
        "the local machine must stay admitted across a restart",
      );
      assert.deepEqual(
        [...await feedNodeIds(afterRestart.address.port, "local-restart")],
        [LOCAL_NODE_ID],
      );
    } finally {
      await inPhase("afterRestart.close", async () => (afterRestart.close()));
    }
  });
});

// The delivered stage arrives first; only the frame after it settles the spawn (CAI-2037).
function settlesSpawn(message: Readonly<{ type: string; requestId?: string }>, requestId: string): boolean {
  return message.requestId === requestId && message.type !== "agent.spawn.delivered";
}

void test("a switch to bypass for the host's own Claude agent is not refused as unsupported", async () => {
  await withLocalWorld(async (world) => {
    const cleanups: (() => unknown)[] = [];
    const sessionId = "88da7fb0-deae-48f4-b825-84330a299c75";
    const daemon = new CompositionFeedServer(world.daemonSocketPath, {
      harnessArgv: ["claude", "--model", "claude-opus-4-1"],
      agents: [{
        terminal_id: "host-terminal", agent_status: "idle", agent: "claude", name: "host-orch", cwd: world.root,
        pane_id: LOCAL_PANE_ID, workspace_id: "local-workspace",
        agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: sessionId },
      }],
    });
    cleanups.unshift(() => inPhase("daemon.close", async () => (daemon.close())));
    try {
      await inPhase("daemon.ready", async () => (daemon.ready()));
      const base = world.configWith([world.localRow]);
      // The host reads its own agents with its connector section, as a machine set up as a host has one.
      const connectorSection = configSchema.parse({ ...base, sidecar: { ...base.sidecar, authToken: null }, connector: {
        paths: { stateRoot: world.root },
        uplink: {
          url: "ws://127.0.0.1:1/connector", bindHost: "127.0.0.1", port: 1, credentialPath: world.localRow.credentialPath,
          helloTimeoutMilliseconds: 5_000, keepaliveIntervalMilliseconds: 25_000, keepaliveTimeoutMilliseconds: 10_000,
          reconnectInitialDelayMilliseconds: 250, reconnectMaxDelayMilliseconds: 1_000,
        },
        daemon: { clientSocketUrl: world.daemonSocketUrl, protocolVersion: 20, forkCommit: "0000000",
          helloTimeoutMilliseconds: 5_000, maxFrameBytes: 4_194_304 },
        session: { defaultGeometryWidth: 120, defaultGeometryHeight: 40, maxPendingFrames: 256, maxPendingBytes: 1_048_576,
          reobserveBudget: 8, reobserveWindowMilliseconds: 60_000, baselineTimeoutMilliseconds: 10_000 },
        transcript: { claudeHome: join(world.root, "claude-home") },
      } }).connector;
      const composed = await inPhase("composeSidecar", async () => (composeSidecar(world, {
        ...base, connector: connectorSection,
        fleet: { ...base.fleet, dispatchRosterPath: join(world.root, "roster.json") },
      }, { onDiagnostic: (message) => world.diagnostics.push(message) })));
      cleanups.unshift(() => inPhase("composed.close", async () => (composed.close())));
      const connector = localActionConnector(world, join(world.root, "roster.json"), undefined, undefined, undefined,
        () => Promise.resolve([]));
      const browser = await inPhase("openBrowser", async () => (openBrowser(composed.address.port, "host-restart-hello")));
      cleanups.unshift(() => inPhase("browser.close", async () => (browser.close())));
      cleanups.unshift(() => inPhase("connector.stop", async () => (connector.stop())));
      connector.start();
      await waitForLocalActionCapability(composed, "workspace.create");
      browser.socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "host-restart-feed" }));
      const latestRow = () => browser.messages.findLast(message => message.type === "agent.state" && message.nodeId === LOCAL_NODE_ID);
      await waitForCondition(() => {
        daemon.emitEvent({ event: "pane.agent_detected",
          data: { pane_id: LOCAL_PANE_ID, workspace_id: "local-workspace", agent: "claude" } });
        const row = latestRow();
        return row?.type === "agent.state" && row.model === "claude-opus-4-1";
      }, "the host row's launch");
      const row = latestRow();
      assert.ok(row?.type === "agent.state");
      browser.socket.send(JSON.stringify({ type: "lease.claim", requestId: "host-claim", nodeId: LOCAL_NODE_ID, sessionId }));
      await waitForCondition(() => browser.messages.some(message => message.type === "lease.granted"), "the lease");
      const lease = browser.messages.find(message => message.type === "lease.granted");
      assert.ok(lease?.type === "lease.granted");
      browser.socket.send(JSON.stringify({ type: "agent.restart", requestId: "host-restart", nodeId: LOCAL_NODE_ID,
        agentId: row.agentId, occurrenceId: row.occurrenceId, epoch: lease.epoch, permissionMode: "bypass" }));
      const reply = () => browser.messages.find(message => "requestId" in message && message.requestId === "host-restart");
      await waitForCondition(() => reply() !== undefined, "the restart reply");
      // This connector allows no bypass, so the refusal after the launch check is what a read launch reaches.
      assert.equal((reply() as Readonly<{ outcome?: string }>).outcome, "bypass-not-allowed", JSON.stringify(reply()));
    } finally {
      const failed: unknown[] = [];
      for (const close of cleanups) {
        try {
          await close();
        } catch (error) {
          failed.push(error);
        }
      }
      if (failed.length > 0) assert.fail(new AggregateError(failed, "cleanup failed"));
    }
  });
});

void test("an Access operator's list request reaches codex-lb on the gateway machine and returns its accounts", async (context) => {
  const seen: string[] = [];
  const balancer = createHttpServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    if (request.url === "/api/dashboard-auth/session") return void response.end(JSON.stringify({
      authenticated: false, passwordRequired: true, totpRequiredOnLogin: false, guestAccessEnabled: false }));
    if (request.method === "POST") {
      response.writeHead(200, { "set-cookie": ["codex_lb_dashboard_session=sentinel; Path=/"] });
      return void response.end(JSON.stringify({ authenticated: true, role: "operator" }));
    }
    response.end(JSON.stringify({ accounts: [{ accountId: "acct_first", alias: "Work", status: "active" }] }));
  });
  context.after(() => new Promise<void>((resolve) => { balancer.close(() => resolve()); balancer.closeAllConnections(); }));
  balancer.listen(0, "127.0.0.1");
  await once(balancer, "listening");
  const port = (server: { address(): unknown }) => (server.address() as { port: number }).port;
  const spare = createHttpServer();
  spare.listen(0, "127.0.0.1");
  await once(spare, "listening");
  const relayPort = port(spare);
  await new Promise<void>((resolve) => { spare.close(() => resolve()); });

  const pair = await generateKeyPair("RS256", { extractable: true });
  const assertion = await new SignJWT({ type: "app", email: `operator@${ACCESS_TEAM_DOMAIN}` })
    .setProtectedHeader({ alg: "RS256", kid: "accounts-key", typ: "JWT" }).setIssuer(`https://${ACCESS_TEAM_DOMAIN}`).setAudience(ACCESS_AUDIENCE_TAG)
    .setIssuedAt().setExpirationTime("1h").sign(pair.privateKey);
  const accessKeySet = createLocalJWKSet({ keys: [{ ...await exportJWK(pair.publicKey), kid: "accounts-key", alg: "RS256", use: "sig" }] });

  await withLocalWorld(async world => {
    const daemon = new CompositionFeedServer(world.daemonSocketPath);
    await daemon.ready();
    const base = world.configWith([world.remoteRow]);
    const config = configSchema.parse({ ...base,
      sidecar: { ...base.sidecar, authToken: null, access: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG, operatorEmail: `operator@${ACCESS_TEAM_DOMAIN}` } },
      modelRelay: { bindHost: "127.0.0.1", port: relayPort, gatewayNodeId: REMOTE_NODE_ID, balancers: ["codex"] } });
    const sidecar = await composeSidecar(world, config, { accessKeySet, stateEnvironment: { HOME: world.root, XDG_STATE_HOME: join(world.root, "xdg") },
      onDiagnostic: (message) => world.diagnostics.push(message) });
    const connector = localConnector(world.lastUplinkPort, REMOTE_SECRET, world.daemonSocketPath, world.daemonSocketUrl,
      fakeObservations(), undefined, undefined, REMOTE_NODE_ID, createCodexLbAccounts({
        installedPort: port(balancer), usagePort: undefined, adminLoginPath: "admin-login", onDiagnostic: () => undefined,
        readKey: () => Promise.resolve({ kind: "read", key: JSON.stringify({ username: "operator", password: "sentinel-password" }), identity: "first" }) }));
    try {
      connector.start();
      connector.daemonGenerationChanged(1);
      await waitForCondition(() => sidecar.connectorUplink?.actionCapabilitiesFor(REMOTE_NODE_ID).includes("balancer.accounts") === true,
        "the member to advertise the account list");
      const ask = () => new Promise<string>((resolve, reject) => {
        const outgoing = httpRequest({ host: sidecar.address.host, port: sidecar.address.port, path: "/settings/provider-accounts", method: "POST",
          agent: false, headers: { "content-type": "application/json", origin: ALLOWED_ORIGIN, "cf-access-jwt-assertion": assertion } }, (response) => {
          let text = "";
          response.on("data", (chunk: Buffer) => { text += chunk.toString(); });
          response.on("end", () => resolve(`${response.statusCode} ${text}`));
        });
        outgoing.on("error", reject);
        outgoing.end(JSON.stringify({ balancer: "codex", op: "list" }));
      });
      // The member advertises the action before its link is acknowledged, and until then nothing is sent.
      let reply = await ask();
      while (reply.includes('"reason":"unreachable"')) reply = await ask();
      assert.match(reply, /^200 \{"status":"available".*"displayLabel":"Work"/u);
      assert.deepEqual(seen, ["GET /api/dashboard-auth/session", "POST /api/dashboard-auth/password/login", "GET /api/accounts"]);
    } finally {
      await connector.stop();
      await sidecar.close();
      await daemon.close();
    }
  });
});

void test("the host's Muse row binds its connector conversation on macOS and Windows", async (context) => {
  await withLocalWorld(async (world) => {
    const conversation = "01a2b7ab-ba3f-7e12-a717-10302d75fe46";
    const recordId = "0b8c0eff-e5eb-469c-b79e-c548e775ac3f";
    const muse = { terminal_id: "host-muse", agent_status: "idle", agent: "muse", name: "host-muse-lane",
      pane_id: LOCAL_PANE_ID, workspace_id: "local-workspace" } as const;
    const tuple = { agent: "muse", source: "herdr:muse", kind: "id", value: conversation } as const;
    const rosterPath = join(world.root, "roster.json");
    await writeFile(resolveAgentIdentitiesPath(rosterPath), JSON.stringify({ version: 1, records: { [recordId]: {
      herdrSession: "default", agentKind: "muse", tuple, launchPaneId: LOCAL_PANE_ID, launchTerminalId: "host-muse",
    } } }));
    const geminiHome = join(world.root, "gemini");
    const daemon = new CompositionFeedServer(world.daemonSocketPath, { agents: [muse],
      harnessPid: process.pid, harnessArgv: ["agy", "--model", "gemini-new"] });
    await inPhase("daemon.ready", async () => (daemon.ready()));
    const base = world.configWith([world.localRow]);
    const readsMuse = process.platform === "darwin" || process.platform === "win32";
    const connectorSection = configSchema.parse({ ...base, sidecar: { ...base.sidecar, authToken: null }, connector: {
      paths: { stateRoot: world.root },
      uplink: {
        url: "ws://127.0.0.1:1/connector", bindHost: "127.0.0.1", port: 1, credentialPath: world.localRow.credentialPath,
        helloTimeoutMilliseconds: 5_000, keepaliveIntervalMilliseconds: 25_000, keepaliveTimeoutMilliseconds: 10_000,
        reconnectInitialDelayMilliseconds: 250, reconnectMaxDelayMilliseconds: 1_000,
      },
      daemon: { clientSocketUrl: world.daemonSocketUrl, protocolVersion: 20, forkCommit: "0000000",
        helloTimeoutMilliseconds: 5_000, maxFrameBytes: 4_194_304 },
      session: { defaultGeometryWidth: 120, defaultGeometryHeight: 40, maxPendingFrames: 256, maxPendingBytes: 1_048_576,
        reobserveBudget: 8, reobserveWindowMilliseconds: 60_000, baselineTimeoutMilliseconds: 10_000 },
      transcript: { claudeHome: join(world.root, "claude-home"), geminiHome },
    } }).connector;
    const composed = await inPhase("composeSidecar", async () => (composeSidecar(world,
      { ...base, connector: connectorSection, fleet: { ...base.fleet, dispatchRosterPath: rosterPath } },
      { onDiagnostic: (message) => world.diagnostics.push(message) })));
    let leg: RawControlLeg | undefined;
    let browser: BrowserSocket | undefined;
    try {
      browser = await inPhase("openBrowser", async () => (openBrowser(composed.address.port, "host-muse-hello")));
      const { messages, socket } = browser;
      socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "host-muse-feed" }));
      const row = () => messages.findLast((message) => message.type === "agent.state" && message.nodeId === LOCAL_NODE_ID);
      await waitForCondition(() => row() !== undefined, "the host's own Muse row");
      leg = await inPhase("openRawControlLeg", async () => (openRawControlLeg(composed, world.lastUplinkPort, LOCAL_NODE_ID, LOCAL_SECRET, "host-muse")));
      leg.socket.send(serializeFrame({ type: "connector.feed", event: { event: "agent.list", agents: [{ ...muse, agent_session: tuple }] } }));
      await waitForCondition(() => {
        const latest = row();
        return latest?.type === "agent.state" && latest.sessionId === conversation
          && (!readsMuse || latest.cairnAgentId === recordId);
      }, "the connector's conversation on the host's row");
      const served = row();
      assert.equal(served?.type === "agent.state" ? served.cairnAgentId ?? undefined : "no row", readsMuse ? recordId : undefined);
      await context.test("the host shows Gemini changing before the next answer and a model picked in the session afterward", async () => {
        const directory = join(geminiHome, "brain", conversation, ".system_generated", "logs");
        await mkdir(directory, { recursive: true });
        const answer = (model: string, created_at: string) => writeFile(join(directory, "transcript.jsonl"),
          JSON.stringify({ type: "PLANNER_RESPONSE", model, created_at }) + "\n");
        const gemini = { ...muse, agent: "agy", terminal_id: "host-gemini",
          agent_session: { ...tuple, agent: "agy", source: "herdr:agy" } };
        await answer("gemini-old", new Date(0).toISOString());
        daemon.setAgents([gemini]);
        const observation = async (value: string, source: string) => {
          await waitForCondition(() => {
            daemon.emitEvent({ event: "pane.agent_detected",
              data: { pane_id: LOCAL_PANE_ID, workspace_id: gemini.workspace_id, agent: "agy" } });
            const seen = row();
            return seen?.type === "agent.state" && seen.modelObservation?.value === value && seen.modelObservation.source === source;
          }, `host Gemini observation ${value} (${source})`);
        };
        await observation("gemini-old", "unconfirmed");
        await answer("gemini-in-session", new Date().toISOString());
        await observation("gemini-in-session", "live");
      });
    } finally {
      leg?.socket.close();
      await inPhase("browser.close", async () => (browser?.close()));
      await inPhase("composed.close", async () => (composed.close()));
      await inPhase("daemon.close", async () => (daemon.close()));
    }
  });
});
