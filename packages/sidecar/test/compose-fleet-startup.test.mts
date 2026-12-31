import assert from "node:assert/strict";
import { LOCAL_SIGN_IN_HEADER } from "@cairn/contract";
import { mkdir,readFile,rm,writeFile } from "node:fs/promises";
import { connect as connectTcp,createServer as createTcpServer,type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import {join } from "node:path";
import test,{ type TestContext } from "node:test";
import {
PROTOCOL_VERSION_MAX,
PROTOCOL_VERSION_MIN,
SIDECAR_AUTH_SUBPROTOCOL,
SIDECAR_WEBSOCKET_PATH,
type ServerMessage,
} from "@cairn/contract";
import {
FLEET_REFUSAL_HEADER,
FLEET_REFUSAL_REVOKED,
FLEET_REFUSAL_UNAVAILABLE,
decodeSocketText,
machineSubprotocols
} from "@cairn/contract/fleet";
import WebSocket,{ type RawData } from "ws";
import { decodeBoardListTolerant } from "@cairn/contract/tracked-work-page";
import { REPOSITORY_LIST_PATH, repositoryListResponseSchema } from "@cairn/contract";
import { SecretValue } from "@cairn/contract/config";
import { GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";
import { TrackedWorkStore, trackedWorkStorePath } from "../src/tracked-work-store.ts";
import { ACCESS_AUDIENCE_TAG, ACCESS_TEAM_DOMAIN, openLocalPage, VALID_TOKEN, localPageCredentials } from "./helpers.mts";
import { DIRECTOR_INBOX_SUFFIX } from "@cairn/contract/host-state-list";
import { HOST_MOVE_FILE_NAME } from "@cairn/contract/host-move";
import { MOVE_VIEW_API_PATH } from "@cairn/contract/host-move-view";
import { roleFaultSender } from "@cairn/connector";
import { operatorAskDisposition } from "../src/operator-asks.ts";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { runClientHello } from "../src/handshake/hello.ts";
import { ConfigResolutionError,configSchema,type CairnConfig } from "@cairn/contract/config";
import { composeSidecar as startSidecar,type ComposedSidecar } from "../src/compose.ts";
import { machineSecretHash } from "@cairn/contract/fleet-revocation";
import { INDETERMINATE_COMMIT_MARKER } from "../src/connector-uplink/revocation-store.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import {
type RegistrySnapshot,
type RevocationStore
} from "../src/connector-uplink/registry.ts";
import { TurnCheckpointStore } from "../src/feed/turn-checkpoint.ts";
import { dialOutcome,upgradeRefusal } from "./connector-uplink-harness.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import { TEST_HANG_CEILING_MILLISECONDS,waitForTestCondition } from "./helpers.mts";
import { assertHostStateListed, privateTempDirectory } from "./private-file-fixtures.mts";

const ALLOWED_ORIGIN = "https://127.0.0.1";
const A_SECRET = "machine-a-secret-value-here";
const B_SECRET = "machine-b-secret-value-here";
const B_SECOND_SECRET = "machine-b-second-secret-here";

type MachineRow = Readonly<{ nodeId: string; credentialPath: string }>;

/** Answers every upgrade the way the relay refuses an unknown secret, with or without the v2 header. */
async function refusingRelay(context: TestContext, readsRegistryV2: boolean): Promise<number> {
  const capability = readsRegistryV2 ? "x-cairn-relay-reads-registry-v2: 1\r\n" : "";
  const server = createTcpServer((socket) => socket.once("data", () => {
    socket.end(`HTTP/1.1 403 Forbidden\r\nx-cairn-relay-refusal: denied\r\n${capability}Content-Length: 0\r\nConnection: close\r\n\r\n`);
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => { server.close(); });
  return (server.address() as AddressInfo).port;
}

void test("startup writes the fleet store at v1 even when the configured relay reports reading v2", async (context) => {
  await withFleetWorld(async (world) => {
    // The gateway paths resolve the default state folder; keep them in this world's scratch folder.
    context.mock.property(process, "env", { ...process.env, XDG_STATE_HOME: join(world.statePath, "..", "..", "state-home") });
    const port = await refusingRelay(context, true);
    const config = { ...world.configWith([world.rowA]), modelRelay: { bindHost: "127.0.0.1", port, gatewayNodeId: "machine-gateway",
      balancers: ["claude" as const], poolTarget: 4, maxPoolSockets: 16, maxStreamsPerMachine: 32, maxStreams: 128 } };
    const composed = await composeSidecar(world, config, { onDiagnostic: (message) => world.diagnostics.push(message) });
    try {
      assert.equal((JSON.parse(await readFile(world.statePath, "utf8")) as { version: number }).version, 1);
    } finally {
      await composed.close();
    }
  });
});

void test("startup refuses a director row while management roles are off and admits it when they are on", async () => {
  await withFleetWorld(async (world) => {
    const input = world.configWith([]);
    const director = { ...world.rowB, role: "director" as const, crew: "ops" };
    const config = { ...input, sidecar: { ...input.sidecar,
      fleet: { ...input.sidecar.fleet!, machines: [world.rowA, director], crews: [{ id: "ops", repositories: ["example/repo"] }] } } };
    const onDiagnostic = (message: unknown): void => { world.diagnostics.push(message); };
    await assert.rejects(composeSidecar(world, config, { onDiagnostic }), /fleet row machine-b has role director, which is turned off/u);
    assert.deepEqual(world.diagnostics.filter((message) => String(message).startsWith("could not close the fleet state")), []);
    const composed = await composeSidecar(world, config, { onDiagnostic, allowManagementRoles: true });
    try {
      assert.notEqual(composed.connectorUplink, undefined);
    } finally {
      await composed.close();
    }
  });
});

async function holdPort(register: (release: () => Promise<void>) => void): Promise<number> {
  const server = createTcpServer();
  return await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("the reserved port had no numeric address"));
        return;
      }
      const { port } = address;
      register(() => new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => error === undefined ? resolveClose() : rejectClose(error));
      }));
      resolve(port);
    });
  });
}

function fleetConfig(
  options: Readonly<{
    uplinkPort: number;
    statePath: string;
    machines: readonly MachineRow[];
    daemonSocketUrl: string;
    withConnector?: boolean;
    withFleetUplink?: boolean;
    fleetUplinkPort?: number;
    directorCopyCrews?: readonly string[] | undefined;
  }>,
): CairnConfig {
  const configInput = {
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 500,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: null,
      ...(options.directorCopyCrews === undefined ? {} : { directorCopyCrews: options.directorCopyCrews }),
      fleet: {
        machines: [...options.machines],
        statePath: options.statePath,
        ...(options.withFleetUplink === true
          ? {
              uplink: {
                bindHost: "127.0.0.1",
                port: options.fleetUplinkPort ?? options.uplinkPort,
              },
            }
          : {}),
      },
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: options.daemonSocketUrl,
      nodeId: "node-compose",
    },
    ...(options.withConnector === false ? {} : { connector: {
      paths: { stateRoot: "/unused-by-the-sidecar" },
      uplink: {
        url: `ws://127.0.0.1:${options.uplinkPort}/connector`,
        bindHost: "127.0.0.1",
        port: options.uplinkPort,
        credentialPath: "/unused-by-the-sidecar",
        helloTimeoutMilliseconds: 5_000,
        keepaliveIntervalMilliseconds: 25_000,
        keepaliveTimeoutMilliseconds: 10_000,
        reconnectInitialDelayMilliseconds: 250,
        reconnectMaxDelayMilliseconds: 1_000,
      },
      daemon: {
        clientSocketUrl: options.daemonSocketUrl,
        protocolVersion: 20,
        forkCommit: "0000000",
        helloTimeoutMilliseconds: 5_000,
        maxFrameBytes: 4_194_304,
      },
      session: {
        defaultGeometryWidth: 120,
        defaultGeometryHeight: 40,
        maxPendingFrames: 256,
        maxPendingBytes: 1_048_576,
        reobserveBudget: 8,
        reobserveWindowMilliseconds: 60_000,
        baselineTimeoutMilliseconds: 10_000,
      },
    } }),
    lease: { ttlMilliseconds: 10_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 2_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 200,
      maxReplyFrameBytes: 65_536,
      deliveryTimeoutMilliseconds: 500,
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
      heartbeatSilenceMilliseconds: 2_000,
      heartbeatIntervalMilliseconds: 1_000,
    },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  };
  return configSchema.parse(configInput);
}

type FleetWorld = { lastUplinkPort: number } & Readonly<{
  statePath: string;
  daemonSocketUrl: string;
  rowA: MachineRow;
  rowB: MachineRow;
  /** Machine B re-admitted under a new secret, so the second half of a restart test has a row to drop. */
  rowBSecond: MachineRow;
  diagnostics: unknown[];
  configWith: (machines: readonly MachineRow[]) => CairnConfig;
  configWithoutConnector: () => CairnConfig;
}>;

async function composeSidecar(
  world: FleetWorld,
  config: Parameters<typeof startSidecar>[0],
  options?: Parameters<typeof startSidecar>[1],
): Promise<ComposedSidecar> {
  // The gateway folders resolve the default state home; keep them in this world's scratch folder.
  const composed = await startSidecar(config, { stateEnvironment: { XDG_STATE_HOME: join(world.statePath, "..", "..", "state-home") }, ...options });
  if (composed.connectorUplink !== undefined) world.lastUplinkPort = composed.connectorUplink.address().port;
  return composed;
}

async function fleetWorld(
  register: (release: () => Promise<void>) => void,
  withUnrelatedListener: boolean,
): Promise<FleetWorld> {
  const root = await privateTempDirectory(join(tmpdir(), "cairn-compose-fleet-"));
  register(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const credentials = join(root, "credentials");
  await mkdir(credentials, { recursive: true });
  const rowA: MachineRow = { nodeId: "machine-a", credentialPath: join(credentials, "a.json") };
  const rowB: MachineRow = { nodeId: "machine-b", credentialPath: join(credentials, "b.json") };
  await writeFile(rowA.credentialPath, JSON.stringify({ nodeId: rowA.nodeId, secret: A_SECRET }), "utf8");
  await writeFile(rowB.credentialPath, JSON.stringify({ nodeId: rowB.nodeId, secret: B_SECRET }), "utf8");
  const rowBSecond: MachineRow = { nodeId: "machine-b", credentialPath: join(credentials, "b2.json") };
  await writeFile(
    rowBSecond.credentialPath,
    JSON.stringify({ nodeId: rowBSecond.nodeId, secret: B_SECOND_SECRET }),
    "utf8",
  );
  const statePath = join(root, "state", "fleet-revocation.json");
  const uplinkPort = withUnrelatedListener ? await holdPort(register) : 0;
  const daemonSocketAddress = socketFixtureAddress(process.platform);
  const diagnostics: unknown[] = [];
  return {
    statePath,
    lastUplinkPort: uplinkPort,
    daemonSocketUrl: daemonSocketAddress.socketUrl,
    rowA,
    rowB,
    rowBSecond,
    diagnostics,
    configWith: (machines) => fleetConfig({
      uplinkPort,
      statePath,
      machines,
      daemonSocketUrl: daemonSocketAddress.socketUrl,
    }),
    configWithoutConnector: () => fleetConfig({
      uplinkPort,
      statePath,
      machines: [],
      daemonSocketUrl: daemonSocketAddress.socketUrl,
      withConnector: false,
    }),
  };
}

async function withFleetWorld(
  body: (world: FleetWorld) => Promise<void>,
  withUnrelatedListener = false,
): Promise<void> {
  const releases: (() => Promise<void>)[] = [];
  const world = await fleetWorld((release) => releases.push(release), withUnrelatedListener);
  try {
    await body(world);
    assertHostStateListed(world.statePath);
  } finally {
    for (const release of releases.reverse()) {
      await release();
    }
  }
}

for (const [label, crews] of [["absent", undefined], ["empty", []]] as const) {
  void test(`startup logs disabled director copies once for an ${label} crew list`, async () => {
    await withFleetWorld(async (world) => {
      const config = fleetConfig({ uplinkPort: 0, statePath: world.statePath, machines: [],
        daemonSocketUrl: world.daemonSocketUrl, withConnector: false, directorCopyCrews: crews });
      const composed = await composeSidecar(world, config, { onDiagnostic: message => world.diagnostics.push(message) });
      try {
        assert.deepEqual(world.diagnostics.filter(message => String(message).startsWith("Director copies disabled")),
          ["Director copies disabled. No directed crews."]);
      } finally {
        await composed.close();
      }
    });
  });
}

void test("host startup verifies the inbox before any message arrives", async () => {
  await withFleetWorld(async world => {
    const config = fleetConfig({ uplinkPort: 0, statePath: world.statePath, machines: [],
      daemonSocketUrl: world.daemonSocketUrl, withConnector: false, withFleetUplink: true });
    const path = world.statePath + DIRECTOR_INBOX_SUFFIX;
    const composed = await composeSidecar(world, config);
    try { assert.equal((await readFile(path)).subarray(0, 15).toString(), "SQLite format 3"); } finally { await composed.close(); }
    await writeFile(path, "not a database");
    const restarted = await composeSidecar(world, config, { onDiagnostic: error => world.diagnostics.push(error) });
    try {
      assert.ok(world.diagnostics.some(error => /not a database/u.test(String(error))));
      assert.equal(await readFile(path, "utf8"), "not a database");
    } finally { await restarted.close(); }
  });
});

async function settle(milliseconds: number): Promise<void> {
  await new Promise((resolveSettle) => setTimeout(resolveSettle, milliseconds));
}

/** Probed by connecting, never by binding: binding to check races the server that is starting. */
async function portAccepts(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolveReachable) => {
    const socket = connectTcp({ host: "127.0.0.1", port }, () => {
      socket.destroy();
      resolveReachable(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolveReachable(false);
    });
  });
}

async function waitForPort(port: number, description: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await portAccepts(port)) {
      return;
    }
    await settle(25);
  }
  throw new Error(`timed out waiting for ${description}`);
}


type FeedStatusObservation = Readonly<{
  nodeId: string;
  status: string;
  reason?: string;
}>;

type BrowserFeed = Readonly<{
  socket: WebSocket;
  nodeIds: Set<string>;
  statuses: FeedStatusObservation[];
  close: () => void;
}>;

/**
 * A browser subscribed to the feed, which is the only place a machine's feed source becomes
 * observable: a machine admitted at the door but never registered here is simply absent.
 */
async function openBrowserFeed(port: number): Promise<BrowserFeed> {
  const url = new URL(SIDECAR_WEBSOCKET_PATH, `ws://127.0.0.1:${port}`);
  const socket = new WebSocket(url.toString(), [SIDECAR_AUTH_SUBPROTOCOL], {
    origin: ALLOWED_ORIGIN,
  });
  await new Promise<void>((resolveOpen, reject) => {
    socket.once("open", () => resolveOpen());
    socket.once("error", reject);
  });
  const nodeIds = new Set<string>();
  const statuses: FeedStatusObservation[] = [];
  socket.on("message", (data: RawData) => {
    const message = JSON.parse(decodeSocketText(data)) as ServerMessage &
      Readonly<{ nodeId?: string }>;
    if (message.type === "agent.feed.status" && message.nodeId !== undefined) {
      nodeIds.add(message.nodeId);
      statuses.push({ nodeId: message.nodeId, status: message.status, reason: message.reason });
    }
  });
  await runClientHello(socket, {
    requestId: "cai-1672-hello",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    timeoutMilliseconds: 5_000,
  });
  socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "cai-1672-feed" }));
  return { socket, nodeIds, statuses, close: () => socket.close() };
}

async function waitForFeedNodeIds(port: number, expectedNodeIds: readonly string[]): Promise<ReadonlySet<string>> {
  const feed = await openBrowserFeed(port);
  try {
    await waitForTestCondition(
      () => expectedNodeIds.every((nodeId) => feed.nodeIds.has(nodeId)),
      `feed admission for ${expectedNodeIds.join(", ")}`,
    );
    return new Set(feed.nodeIds);
  } finally {
    feed.close();
  }
}

void test("a pure hub with fleet machines and a sidecar fleet uplink composes", async (context) => {
  const occupiedLegacyPort = await holdPort((release) => context.after(release));
  await withFleetWorld(async (world) => {
    const composed = await composeSidecar(world, fleetConfig({
      uplinkPort: world.lastUplinkPort,
      statePath: world.statePath,
      machines: [world.rowA],
      daemonSocketUrl: world.daemonSocketUrl,
      withConnector: false,
      withFleetUplink: true,
      fleetUplinkPort: 0,
    }), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    try {
      assert.ok(composed.connectorUplink !== undefined);
      assert.notEqual(composed.connectorUplink.address().port, occupiedLegacyPort);
      await waitForPort(world.lastUplinkPort, "the pure hub uplink to listen");
    } finally {
      await composed.close();
    }
  });
});

void test("a dial arriving before the startup reconciliation commits is unavailable", async (context) => {
  const uplinkStart = context.mock.method(ConnectorUplinkServer, "start");
  await withFleetWorld(async (world) => {
    let releaseCommit: (() => void) | undefined;
    const commitHeld = new Promise<void>((resolveHeld) => {
      releaseCommit = resolveHeld;
    });
    let enteredCommit: (() => void) | undefined;
    const committing = new Promise<void>((resolve) => { enteredCommit = resolve; });
    let snapshot: RegistrySnapshot = { generation: 0, admitted: [], revokedHashes: [] };
    const heldStore: RevocationStore = {
      read: () => Promise.resolve(snapshot),
      commit: async (next) => {
        enteredCommit?.();
        await commitHeld;
        snapshot = next;
      },
    };

    const composing = composeSidecar(world, world.configWith([world.rowA]), {
      revocationStore: heldStore,
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    let composed: ComposedSidecar | undefined;
    try {
      await committing;
      const startedUplink = await uplinkStart.mock.calls[0]?.result;
      assert.ok(startedUplink !== undefined);
      world.lastUplinkPort = startedUplink.address().port;
      const refusal = await upgradeRefusal(world.lastUplinkPort, machineSubprotocols(A_SECRET));
      assert.equal(refusal.statusCode, 503);
      assert.equal(refusal.headers[FLEET_REFUSAL_HEADER], FLEET_REFUSAL_UNAVAILABLE);

      releaseCommit?.();
      composed = await composing;
      assert.notEqual(composed.connectorUplink, undefined);
    } finally {
      releaseCommit?.();
      const settled = composed ?? (await composing);
      await settled.close();
    }
  });
});

void test("a corrupt state document starts no uplink, names the recovery step, and keeps serving the browser", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const uplinkStart = context.mock.method(ConnectorUplinkServer, "start");
  await withFleetWorld(async (world) => {
    await mkdir(join(world.statePath, ".."), { recursive: true });
    await writeFile(world.statePath, "{ truncated and not valid", "utf8");

    const composed = await composeSidecar(world, world.configWith([world.rowA]), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    try {
      assert.equal(composed.connectorUplink, undefined);
      assert.equal(uplinkStart.mock.callCount(), 0, "no sidecar uplink was started");

      const reported = world.diagnostics.map((entry) => String(entry)).join("\n");
      assert.ok(reported.includes("could not be read"));
      assert.ok(reported.includes("Recovery:"));

      // The browser half is untouched: the sidecar bound its own port and answers there.
      assert.ok(composed.address.port > 0);
    } finally {
      await composed.close();
    }
  }, true);
});

for (const version of [1, 2]) {
  void test(`startup reconciliation preserves the writer boundary for registry v${version}`, async () => {
    await withFleetWorld(async (world) => {
      const oldHash = machineSecretHash(B_SECRET);
      const admitted = { nodeId: world.rowB.nodeId, secretHash: oldHash, credentialGeneration: 1 };
      const document = JSON.stringify({ version, generation: 1, revokedHashes: [],
        admitted: [version === 1 ? admitted : { ...admitted, role: "director", crew: "ops" }] }, null, 2) + "\n";
      await mkdir(join(world.statePath, ".."), { recursive: true });
      await writeFile(world.statePath, document, { mode: 0o600 });
      const composed = await composeSidecar(world, world.configWith([world.rowA]), {
        onDiagnostic: (message) => world.diagnostics.push(message),
      });
      try {
        const stored = await readFile(world.statePath, "utf8");
        assert.notEqual(composed.connectorUplink, undefined);
        assert.equal(world.diagnostics.some(message => String(message).includes("fleet registry reload applied")), true);
        assert.deepEqual(JSON.parse(stored), { version, generation: 2,
          admitted: [{ nodeId: world.rowA.nodeId, secretHash: machineSecretHash(A_SECRET), credentialGeneration: 2, ...(version === 2 ? { role: "member" } : {}) }],
          revokedHashes: [oldHash] });
      } finally {
        await composed.close();
      }
    });
  });
}

void test("a second sidecar on one state directory refuses to start and names the holder", async () => {
  await withFleetWorld(async (world) => {
    const first = await composeSidecar(world, world.configWith([world.rowA]), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    try {
      await assert.rejects(
        composeSidecar(world, world.configWith([world.rowA]), {
          onDiagnostic: (message) => world.diagnostics.push(message),
        }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.ok(error.message.includes("is held by"));
          assert.ok(error.message.includes(`pid ${process.pid}`));
          return true;
        },
      );
    } finally {
      await first.close();
    }
  });
});

void test("a left-over text lock that names a live foreign process does not stop the start, and the start deletes it", async () => {
  await withFleetWorld(async (world) => {
    const textLockPath = `${world.statePath}.lock`;
    await mkdir(join(world.statePath, ".."), { recursive: true });
    await writeFile(textLockPath, `pid ${process.ppid} boot previous-boot\n`);
    const composed = await composeSidecar(world, world.configWith([world.rowA]), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    try {
      await assert.rejects(readFile(textLockPath, "utf8"), /ENOENT/u);
    } finally {
      await composed.close();
    }
  });
});

void test("an old lock file that cannot be deleted is reported and the start still serves", async () => {
  await withFleetWorld(async (world) => {
    const textLockPath = `${world.statePath}.lock`;
    await mkdir(textLockPath, { recursive: true });
    const composed = await composeSidecar(world, world.configWith([world.rowA]), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    try {
      assert.notEqual(composed.connectorUplink, undefined);
      assert.ok(world.diagnostics.some((message) => String(message).includes(`could not delete the old lock file ${textLockPath}`)));
    } finally {
      await composed.close();
    }
  });
});

void test("a start that fails after the fleet-state lock opens reports its own error and releases the lock", async () => {
  await withFleetWorld(async (world) => {
    // No XDG_STATE_HOME or HOME: the gateway folder cannot resolve, a step after the lock and lane store open.
    let unexpected: ComposedSidecar | undefined;
    try {
      await assert.rejects(startSidecar(world.configWith([world.rowA]), { stateEnvironment: {} })
        .then((composed) => { unexpected = composed; }), ConfigResolutionError);
    } finally { await unexpected?.close(); }
    const next = await composeSidecar(world, world.configWith([world.rowA]), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    await next.close();
    await rm(join(world.statePath, ".."), { recursive: true });
  });
});

void test("a stopped host's report becomes an ask that an unreadable fleet keeps and a removal ends", async () => {
  await withFleetWorld(async (world) => {
    const both = world.configWith([world.rowA, world.rowB]);
    const options = { hostNumber: 4, hostSince: "2026-01-15T18:30:00.000Z", onDiagnostic: (message: unknown) => { world.diagnostics.push(message); } };
    async function askedAfter(use: (sidecar: ComposedSidecar) => Promise<unknown>): Promise<string[]> {
      const composed = await composeSidecar(world, both, options);
      try { await use(composed); } finally { await composed.close(); }
      const asks = operatorAskDisposition(`${world.statePath}.operator-asks`, undefined, true);
      try { return asks.openRoleFaultAsks().map(({ machine }) => machine); } finally { asks.close(); }
    }
    const send = () => roleFaultSender(`ws://127.0.0.1:${String(world.lastUplinkPort)}`, { nodeId: world.rowB.nodeId, secret: B_SECRET })(
      { role: "host", machine: "earlier-host", number: 3, at: "2026-02-01T09:00:00.000Z" }, new AbortController().signal);
    assert.deepEqual(await askedAfter(async () => { assert.deepEqual(await send(), { takenBy: both.daemon.nodeId }); }), [world.rowB.nodeId]);

    const fleet = await readFile(world.statePath);
    await writeFile(world.statePath, "{ truncated");
    assert.deepEqual(await askedAfter(() => Promise.resolve()), [world.rowB.nodeId]);
    await writeFile(world.statePath, fleet);

    assert.deepEqual(await askedAfter(async (sidecar) => {
      assert.equal((await sidecar.reloadFleet(world.configWith([world.rowA]))).kind, "applied");
    }), []);
  });
});

void test("the move route reads the state folder the sidecar was given", async () => {
  await withFleetWorld(async (world) => {
    const pair = await generateKeyPair("RS256", { extractable: true });
    const accessKeySet = createLocalJWKSet({ keys: [{ ...await exportJWK(pair.publicKey), kid: "move-key", alg: "RS256", use: "sig" }] });
    const operatorEmail = `operator@${ACCESS_TEAM_DOMAIN}`;
    const assertion = await new SignJWT({ type: "app", email: operatorEmail }).setProtectedHeader({ alg: "RS256", kid: "move-key" })
      .setIssuer(`https://${ACCESS_TEAM_DOMAIN}`).setAudience(ACCESS_AUDIENCE_TAG).setIssuedAt().setExpirationTime("1h").sign(pair.privateKey);
    const base = world.configWith([world.rowA]);
    const stateHome = join(world.statePath, "..", "..", "move-state");
    await mkdir(join(stateHome, "cairn"), { recursive: true, mode: 0o700 });
    // Damaged on purpose: 503 means that this file was read, "none" that another folder was.
    await writeFile(join(stateHome, "cairn", HOST_MOVE_FILE_NAME), "damaged", { mode: 0o600 });
    const composed = await composeSidecar(world, configSchema.parse({ ...base,
      sidecar: { ...base.sidecar, authToken: null, access: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG, operatorEmail } } }),
    { accessKeySet, stateEnvironment: { XDG_STATE_HOME: stateHome }, onDiagnostic: (message) => world.diagnostics.push(message) });
    try {
      const answer = await fetch(`http://${composed.address.host}:${String(composed.address.port)}${MOVE_VIEW_API_PATH}`, { headers: { "cf-access-jwt-assertion": assertion } });
      assert.deepEqual([answer.status, await answer.json()], [503, { error: "The move plan can't be read" }]);
    } finally { await composed.close(); }
  });
});

void test("a machine revoked before a restart is still revoked after it, and one removed while down is revoked at startup", async () => {
  await withFleetWorld(async (world) => {
    const first = await composeSidecar(world, world.configWith([world.rowA, world.rowB]), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    // Machine B leaves the registry while this sidecar is up, so its secret is revoked now.
    const removal = await first.reloadFleet(world.configWith([world.rowA]));
    assert.equal(removal.kind, "applied");
    await first.close();

    const afterRestart = await composeSidecar(world, world.configWith([world.rowA]), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    try {
      const refusal = await upgradeRefusal(world.lastUplinkPort, machineSubprotocols(B_SECRET));
      assert.equal(refusal.statusCode, 403);
      // The revoked header, not a bare refusal: the document carried the revocation across the restart.
      assert.equal(refusal.headers[FLEET_REFUSAL_HEADER], FLEET_REFUSAL_REVOKED);
    } finally {
      await afterRestart.close();
    }

    // The other half: B is re-admitted under a new secret, then its row is dropped while the
    // sidecar is stopped, so only the startup reconciliation can revoke it.
    const readmitting = await composeSidecar(world, world.configWith([world.rowA, world.rowBSecond]), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    try {
      assert.equal(
        await dialOutcome(world.lastUplinkPort, machineSubprotocols(B_SECOND_SECRET)),
        "opened",
        "machine B must be admitted again under its new secret",
      );
    } finally {
      await readmitting.close();
    }

    const afterRemovalWhileDown = await composeSidecar(world, world.configWith([world.rowA]), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    try {
      const refusal = await upgradeRefusal(world.lastUplinkPort, machineSubprotocols(B_SECOND_SECRET));
      assert.equal(refusal.statusCode, 403);
      assert.equal(refusal.headers[FLEET_REFUSAL_HEADER], FLEET_REFUSAL_REVOKED);
      // Machine A, which never left the registry, is admitted through the same reconciliation.
      assert.equal(
        await dialOutcome(world.lastUplinkPort, machineSubprotocols(A_SECRET)),
        "opened",
        "machine A must keep its admission across the restart",
      );
    } finally {
      await afterRemovalWhileDown.close();
    }
  });
});

void test("the lane turn checkpoint sits beside the fleet state, and a machine removed while the sidecar was down, or never in the fleet, loses its saved turns", async () => {
  await withFleetWorld(async (world) => {
    const first = await composeSidecar(world, world.configWith([world.rowA, world.rowB]), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    await first.close();
    const path = `${world.statePath}.turn-completions.sqlite`;
    const seed = new TurnCheckpointStore({ path, onDiagnostic: (message, error) => world.diagnostics.push(`${message}: ${String(error)}`) });
    const completionIdentity = { generation: 0, sequence: 10 };
    const agent = { key: JSON.stringify(["session", "session-lane"]), completionSeq: 10, stateSeq: 11, sawWorking: true, completionIdentity };
    const machine = { mode: "sequence", highWater: 11, lastSeenMs: Date.now(), generation: completionIdentity.generation } as const;
    try {
      // machine-c was never in the fleet, like a machine whose delete failed before the sidecar restarted.
      for (const nodeId of [world.rowA.nodeId, world.rowB.nodeId, "machine-c"]) {
        assert.equal(seed.write([{ nodeId, machine, upserts: [agent], deletes: [], replace: false }]), "written", world.diagnostics.join("\n"));
      }
    } finally { seed.close(); }

    const afterRemovalWhileDown = await composeSidecar(world, world.configWith([world.rowA]), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    try {
      const reader = new TurnCheckpointStore({ path });
      try {
        assert.deepEqual(reader.load().map(({ nodeId, agents }) => [nodeId, agents.length]), [[world.rowA.nodeId, 1]]);
      } finally { reader.close(); }
    } finally {
      await afterRemovalWhileDown.close();
    }
  });
});

void test("a machine carried across a restart gets a feed source in the new process", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  await withFleetWorld(async (world) => {
    const first = await composeSidecar(world, world.configWith([world.rowA, world.rowB]), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    try {
      const beforeRestart = await waitForFeedNodeIds(first.address.port, [world.rowA.nodeId, world.rowB.nodeId]);
      assert.ok(beforeRestart.has(world.rowA.nodeId), "machine A is on the feed at a cold start");
      assert.ok(beforeRestart.has(world.rowB.nodeId), "machine B is on the feed at a cold start");
    } finally {
      await first.close();
    }

    // Nothing about the registry changed, so both machines are carried rather than added, and a
    // build-up gated on the reload's added set registers neither of them here.
    const afterRestart = await composeSidecar(world, world.configWith([world.rowA, world.rowB]), {
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    try {
      const nodeIds = await waitForFeedNodeIds(afterRestart.address.port, [world.rowA.nodeId, world.rowB.nodeId]);
      assert.ok(nodeIds.has(world.rowA.nodeId), "machine A is on the feed after a restart");
      assert.ok(nodeIds.has(world.rowB.nodeId), "machine B is on the feed after a restart");
    } finally {
      await afterRestart.close();
    }
  });
});

void test("a commit that cannot confirm itself stops admission rather than serving the weaker state", async () => {
  await withFleetWorld(async (world) => {
    let failNextCommit = false;
    let snapshot: RegistrySnapshot = { generation: 0, admitted: [], revokedHashes: [] };
    const unconfirmableStore: RevocationStore = {
      read: () => Promise.resolve(snapshot),
      commit: (next) => {
        if (!failNextCommit) {
          snapshot = next;
          return Promise.resolve();
        }
        // What the store raises when the rename landed and the flush did not: the document on disk
        // may already be the new one, so the caller cannot treat this as an ordinary refusal.
        return Promise.reject(
          new Error(`${INDETERMINATE_COMMIT_MARKER}: the directory could not be flushed`),
        );
      },
    };

    const composed = await composeSidecar(world, world.configWith([world.rowA, world.rowB]), {
      revocationStore: unconfirmableStore,
      onDiagnostic: (message) => world.diagnostics.push(message),
    });
    try {
      assert.equal(
        await dialOutcome(world.lastUplinkPort, machineSubprotocols(A_SECRET)),
        "opened",
        "machine A is admitted before the unconfirmable commit",
      );

      failNextCommit = true;
      const outcome = await composed.reloadFleet(world.configWith([world.rowA]));
      assert.equal(outcome.kind, "refused");

      // Machine A is still admitted in the registry, and disk may already say machine B is revoked.
      // Admitting from the weaker of the two is the outcome the seal exists to prevent.
      const refusal = await upgradeRefusal(world.lastUplinkPort, machineSubprotocols(A_SECRET));
      assert.equal(refusal.statusCode, 503);
      assert.equal(refusal.headers[FLEET_REFUSAL_HEADER], FLEET_REFUSAL_UNAVAILABLE);
      const reported = world.diagnostics.map((entry) => String(entry)).join("\n");
      assert.ok(reported.includes("admits no further connector"));
      assert.ok(reported.includes("Recovery:"));
    } finally {
      await composed.close();
    }
  });
});

void test("a composed host shows the board's recorded steps beside what its own stores say", async (context) => {
  await withFleetWorld(async (world) => {
    context.mock.property(process, "env", { ...process.env, XDG_STATE_HOME: join(world.statePath, "..", "..", "state-home") });
    await mkdir(join(world.statePath, ".."), { recursive: true });
    const opened = TrackedWorkStore.open(trackedWorkStorePath(world.statePath));
    assert.equal(opened.kind, "opened");
    const project = { connectionId: "linear", externalId: "project" };
    assert.equal(opened.store.register({ projectRef: project, words: "board", tier: "now", doneCheck: { kind: "merged-prs" } }).kind, "registered");
    assert.equal(opened.store.changeBoardSetting({ projects: [opened.store.listItems()[0]!.itemId] }, { kind: "host-command" }).kind, "saved");
    const atMs = Date.now() - 60_000;
    assert.equal(opened.store.saveBoardPass({ atMs, rulesVersion: 1, setting: 1, ended: [], cleared: [], recorded: { project, continues: false, order: "not-judged", commits: [] },
      answers: [{ subject: { kind: "ticket", ref: { connectionId: "linear", externalId: "issue" } }, ticketKey: "CAI-1", projects: [project], firstSeenMs: atMs,
        answer: { kind: "step", step: "clean-up", target: { ticket: "CAI-1" }, notJudged: [], oldestReadMs: null } }] }).kind, "saved");
    opened.store.close();
    const base = world.configWith([world.rowA]);
    const config = { ...base, sidecar: { ...base.sidecar, authToken: new SecretValue(VALID_TOKEN), linear: { connections: {
      linear: { tokenPath: join(world.statePath, "..", "linear.key"), reviewStates: {}, pullRequestConnectionId: "github", refreshIntervalSeconds: 900 } } } } };
    const composed = await composeSidecar(world, config, { onDiagnostic: (message) => world.diagnostics.push(message) });
    const socket = await openLocalPage(composed.address.port, VALID_TOKEN);
    try {
      await runClientHello(socket, { requestId: "hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [], timeoutMilliseconds: 5_000 });
      const answered = new Promise<{ slice?: string }>((resolve) => socket.on("message", (data: RawData) => {
        const message = JSON.parse(decodeSocketText(data)) as { requestId?: string; slice?: string };
        if (message.requestId === "board") resolve(message);
      }));
      socket.send(JSON.stringify({ type: "tracked-work.slice.get", requestId: "board", version: "1", request: JSON.stringify({ list: "board" }) }));
      const answer = await answered;
      const list = decodeBoardListTolerant(answer.slice ?? assert.fail(JSON.stringify(answer)));
      const after = list.ok ? list.value.after : assert.fail(list.detail);
      assert.ok(after !== undefined && after !== "not-read", JSON.stringify(after));
      assert.deepEqual(after.steps.map(({ ticket, step }) => [ticket, step]), [["CAI-1", "clean-up"]]);
    } finally {
      socket.terminate();
      await composed.close();
    }
  });
});

void test("a composed host seeds the repository record from tracked work and serves it", async (context) => {
  await withFleetWorld(async (world) => {
    context.mock.property(process, "env", { ...process.env, XDG_STATE_HOME: join(world.statePath, "..", "..", "state-home") });
    await mkdir(join(world.statePath, ".."), { recursive: true });
    const opened = TrackedWorkStore.open(trackedWorkStorePath(world.statePath));
    assert.equal(opened.kind, "opened");
    const begun = opened.store.beginRefresh({ connectionId: "linear", externalId: "project" }, { role: "project" }, "2026-12-01T00:00:00.000Z");
    assert.equal(begun.kind, "begun");
    opened.store.commitRefresh(begun.ticket, { outcome: "read", readAt: "2026-12-01T00:00:00.000Z", sourceChangedAt: null,
      snapshot: { name: "Board", url: `${GITHUB_WEB_ORIGIN}/board`, keelSource: { repository: "octo/keel", changeId: "board" } } });
    opened.store.close();
    const base = world.configWith([world.rowA]);
    const config = { ...base, sidecar: { ...base.sidecar, authToken: new SecretValue(VALID_TOKEN), linear: { connections: {
      linear: { tokenPath: join(world.statePath, "..", "linear.key"), reviewStates: {}, pullRequestConnectionId: "github", refreshIntervalSeconds: 900 } } } } };
    const composed = await composeSidecar(world, config, { onDiagnostic: (message) => world.diagnostics.push(message) });
    try {
      const { origin, signIn } = await localPageCredentials(composed.address.port, VALID_TOKEN);
      const answer = await fetch(origin + REPOSITORY_LIST_PATH, { headers: { [LOCAL_SIGN_IN_HEADER]: signIn } });
      assert.deepEqual(repositoryListResponseSchema.parse(await answer.json()).repositories.map((row) => row.repository), ["octo/keel"]);
    } finally {
      await composed.close();
    }
  });
});
