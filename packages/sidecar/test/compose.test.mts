import type { HostUpdateHold } from "@cairn/contract/host-state-list";
import { openAskOutputs, readOutput, saveOutput } from "../src/ask-output.ts";
import { DatabaseSync } from "node:sqlite";
import { openAsks } from "../src/operator-asks.ts";
import { insertUpdate, UPDATE_RUNS_SCHEMA } from "../src/machine-update-store.ts";
import type { FleetOccupancyReport } from "../src/feed/lane-counts.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { useTemporaryStateHome } from "./private-file-fixtures.mts";
import {
  LOCAL_SIGN_IN_HEADER,
  NO_CORPUS_CONFIGURED_MESSAGE,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_TOKEN_SUBPROTOCOL_PREFIX,
  type ServerMessage,
} from "@cairn/contract";
import { WORKFLOW_CHANGE_HAND_BACK_API_PATH, WORKFLOW_CHANGE_PRESS_API_PATH } from "@cairn/contract/workflow-change-view";
import { CONNECTOR_PROTOCOL_VERSION, FLEET_REFUSAL_HEADER, FLEET_REFUSAL_UNAVAILABLE, machineSubprotocols, parseSidecarFrame, serializeFrame } from "@cairn/contract/fleet";
import { tryTakeRunLock, withSharedPowerShell } from "@cairn/host-service";
import { openAppSurfaceStore } from "../src/app-surface/store.ts";
import { TrackedWorkStore, trackedWorkHoldPath, trackedWorkStorePath } from "../src/tracked-work-store.ts";
import { openUplinkSocket, upgradeRefusal } from "./connector-uplink-harness.mts";
import { configSchema, SecretValue, type CairnConfig } from "@cairn/contract/config";
import {
  PaneFrameRing,
  type PaneFrame,
  type PaneFrameListener,
  type PaneFrameSource,
} from "../src/attach/index.ts";
import type {
  PaneSourceOpenResult,
  PaneSourceProvider,
  PaneSourceTarget,
} from "../src/attach/pane-sources.ts";
import WebSocket, { type RawData } from "ws";
import { machineSecretHash, MemoryRevocationStore } from "../src/connector-uplink/registry.ts";
import { GitHubActionsActivity } from "../src/github-actions.ts";
import { composeSidecar, startPaneStatus } from "../src/compose.ts";
import { DurableRevocationStore, RevocationStateIndeterminateError } from "../src/connector-uplink/revocation-store.ts";
import { CompositionFeedServer } from "./composition-daemon-server.mts";
import { runClientHello } from "../src/handshake/hello.ts";
import {
  ALLOWED_ORIGIN,
  COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
  closeWebSocket,
  localPageCredentials,
  openLocalPage,
  openWebSocket, rawUpgrade,
  VALID_TOKEN,
  withTestDeadline,
} from "./helpers.mts";
import { socketFixtureAddress, type SocketFixtureAddress } from "../../../test-support/socket-address.mts";

void test("only an occupied pane blocks web release", () => {
  assert.deepEqual((["occupied", "empty", "unknown"] as const).map(startPaneStatus), ["live", "missing", "unknown"]);
});

class CompositionPaneSource implements PaneFrameSource {
  private readonly listeners = new Set<PaneFrameListener>();
  private readonly bytes: Uint8Array;
  private observationEpoch = 0;

  public constructor(initialText: string) {
    this.bytes = new TextEncoder().encode(initialText);
  }

  public get listenerCount(): number {
    return this.listeners.size;
  }

  public subscribe(listener: PaneFrameListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public readSnapshot(): Promise<PaneFrame> {
    this.observationEpoch += 1;
    return Promise.resolve({
      observationEpoch: this.observationEpoch,
      sequence: 0,
      full: true,
      geometry: { width: 80, height: 24 },
      bytes: this.bytes.slice(),
    });
  }
}

class CompositionPaneSourceProvider implements PaneSourceProvider {
  public readonly source = new CompositionPaneSource("composition-history");
  public readonly ring = new PaneFrameRing(1_024);
  private readonly target: PaneSourceTarget = {
    nodeId: "node-compose",
    sessionId: "compose-session",
    paneId: "compose-pane",
  };

  public open(target: PaneSourceTarget, maxFrameRingBytes: number): PaneSourceOpenResult {
    void maxFrameRingBytes;
    if (
      target.nodeId !== this.target.nodeId
      || target.sessionId !== this.target.sessionId
      || target.paneId !== this.target.paneId
    ) {
      return { kind: "unavailable", reason: "composition pane target not found" };
    }
    return { kind: "opened", source: this.source, ring: this.ring };
  }
}

function compositionConfig(
  socketAddress: SocketFixtureAddress,
  options: Readonly<{
    port?: number;
    heartbeatSilenceMilliseconds?: number;
    heartbeatIntervalMilliseconds?: number;
  }> = {},
): CairnConfig {
  return configSchema.parse({
    sidecar: {
      bindHost: "127.0.0.1",
      port: options.port ?? 0,
      helloTimeoutMilliseconds: COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: null,
    },
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: socketAddress.socketUrl,
      nodeId: "node-compose",
    },
    lease: { ttlMilliseconds: 10_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: options.heartbeatSilenceMilliseconds ?? 2_000,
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
      heartbeatSilenceMilliseconds: options.heartbeatSilenceMilliseconds ?? 2_000,
      heartbeatIntervalMilliseconds: options.heartbeatIntervalMilliseconds ?? 1_000,
    },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  });
}

function webSocketDataText(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return data.toString("utf8");
}

async function localhostWorkflowRequests(context: TestContext) {
  const socketAddress = socketFixtureAddress(process.platform);
  const daemon = new CompositionFeedServer(socketAddress.socketPath);
  context.after(() => daemon.close());
  let composed: Awaited<ReturnType<typeof composeSidecar>> | undefined;
  context.after(() => composed?.close());
  await useTemporaryStateHome(context);
  await daemon.ready();
  const base = compositionConfig(socketAddress);
  const sidecar = composed = await composeSidecar({
    ...base, sidecar: { ...base.sidecar, authToken: new SecretValue(VALID_TOKEN) },
    tunnel: { ...base.tunnel, browserHostname: new URL(ALLOWED_ORIGIN).hostname },
  });
  const { origin, signIn } = await localPageCredentials(sidecar.address.port, VALID_TOKEN);
  for (const [path, error] of [
    [WORKFLOW_CHANGE_PRESS_API_PATH, "Send the change's ID, version and digest"],
    [WORKFLOW_CHANGE_HAND_BACK_API_PATH, "Send the press's ID"],
  ]) {
    const response = await fetch(origin + path, {
      method: "POST", headers: { origin, [LOCAL_SIGN_IN_HEADER]: signIn, "content-type": "application/json" }, body: "{}",
    });
    assert.deepEqual([response.status, await response.json()], [400, { error }], path);
  }
}

void test("the composed lane count serves unknown to direct loopback GETs only", async (context) => {
  const socketAddress = socketFixtureAddress(process.platform);
  const daemon = new CompositionFeedServer(socketAddress.socketPath, { respondToAgentList: false });
  context.after(() => daemon.close());
  let composed: Awaited<ReturnType<typeof composeSidecar>> | undefined;
  context.after(() => composed?.close());
  await useTemporaryStateHome(context);
  await daemon.ready();
  const sidecar = composed = await composeSidecar(compositionConfig(socketAddress));
  await daemon.waitForRequest("agent.list");
  const url = `http://127.0.0.1:${sidecar.address.port}/lane-counts?live`;
  const local = await fetch(url);
  assert.equal(local.status, 200);
  assert.equal(local.headers.get("cache-control"), "no-store");
  const occupancyUrl = new URL("/fleet-occupancy", url);
  const occupancy = await fetch(occupancyUrl);
  assert.equal(occupancy.status, 200);
  const report = await occupancy.json() as FleetOccupancyReport;
  const reading = report.nodes["node-compose"];
  assert.equal(reading?.githubActions.jobs.reason, "not-configured");
  assert.equal(report.githubActions.jobs.reason, "not-configured");
  assert.ok(reading?.load?.memory);
  assert.equal(reading.slotOccupancy, null);
  assert.deepEqual(report.disks, [{ nodeId: "node-compose", name: "node-compose", use: "state", ageMs: 0, expiresInMs: 0 }], "a host without a connector reads no disk");
  assert.deepEqual(reading.reviewCapacity.activePanelCount, { kind: "unknown", reason: "disconnected" });
  assert.ok(reading.load.memory.totalBytes >= reading.load.memory.freeBytes);
  assert.equal((await fetch(occupancyUrl, { headers: { "x-forwarded-for": "127.0.0.1" } })).status, 403);
  assert.deepEqual(await local.json(), { machines: [{ machine: "node-compose", liveLanes: null }], total: null });
  for (const headers of [{ "cf-connecting-ip": "127.0.0.1" }, { "x-forwarded-for": "" },
    { origin: "null" }, { origin: "http://127.0.0.1:1" }, { "sec-fetch-site": "same-site" }]) {
    const refused = await fetch(url, { headers });
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: "Loopback only" });
  }
  const nonLocalHost = await new Promise<number | undefined>((resolve, reject) => {
    const foreignHost = `foreign-host:${sidecar.address.port}`;
    request(url, { headers: { host: foreignHost } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject).end();
  });
  assert.equal(nonLocalHost, 403);
  for (const method of ["POST", "HEAD", "OPTIONS"]) {
    const refused = await fetch(url, { method });
    assert.equal(refused.status, 405);
    assert.equal(refused.headers.get("allow"), "GET");
    assert.equal(refused.headers.get("access-control-allow-origin"), null);
    await refused.text();
  }
});

async function readUntilWebSocketMessage(
  socket: WebSocket,
  operationName: string,
  predicate: (message: ServerMessage) => boolean,
  timeoutMilliseconds = COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
): Promise<ServerMessage> {
  const queuedMessages: ServerMessage[] = [];
  let pendingMessageResolver: ((message: ServerMessage) => void) | undefined;
  const messageListener = (data: RawData): void => {
    const message = JSON.parse(webSocketDataText(data)) as ServerMessage;
    const resolver = pendingMessageResolver;
    if (resolver === undefined) {
      queuedMessages.push(message);
      return;
    }
    pendingMessageResolver = undefined;
    resolver(message);
  };
  socket.on("message", messageListener);
  try {
    return await withTestDeadline(
      (async (): Promise<ServerMessage> => {
        while (true) {
          const message = queuedMessages.shift() ?? await new Promise<ServerMessage>((resolve) => {
            pendingMessageResolver = resolve;
          });
          if (predicate(message)) {
            return message;
          }
        }
      })(),
      operationName,
      timeoutMilliseconds,
    );
  } finally {
    socket.off("message", messageListener);
    pendingMessageResolver = undefined;
    queuedMessages.length = 0;
  }
}

void test("composeSidecar wires an injected pane source and releases it on connection close", async (context) => {
  await useTemporaryStateHome(context);
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-compose-injected-pane-test-"));
  const socketAddress = socketFixtureAddress(process.platform);
  const socketPath = socketAddress.socketPath;
  // A connection that is not the operator attaches by session only where the roster lists it.
  const feedServer = new CompositionFeedServer(socketPath, { agents: [{
    terminal_id: "compose-terminal", agent_status: "idle", agent: "claude", name: "compose", pane_id: "compose-pane",
    workspace_id: "compose-workspace", agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "compose-session" },
  }] });
  const provider = new CompositionPaneSourceProvider();
  await feedServer.ready();
  let sidecar: Awaited<ReturnType<typeof composeSidecar>> | undefined;
  let socket: WebSocket | undefined;
  const queuedMessages: ServerMessage[] = [];
  const messageWaiters: Array<(message: ServerMessage) => void> = [];
  const readMessage = async (): Promise<ServerMessage> => {
    if (socket === undefined) {
      throw new Error("composition test socket was not opened");
    }
    const queuedMessage = queuedMessages.shift();
    if (queuedMessage !== undefined) {
      return queuedMessage;
    }
    return await withTestDeadline(
      new Promise<ServerMessage>((resolve) => {
        messageWaiters.push(resolve);
      }),
      "composition pane frame",
    );
  };
  try {
    sidecar = await composeSidecar(compositionConfig(socketAddress), { paneSources: provider });
    await feedServer.waitForConnection();
    socket = await openWebSocket(sidecar, [SIDECAR_AUTH_SUBPROTOCOL]);
    await runClientHello(socket, {
      requestId: "compose-injected-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      timeoutMilliseconds: COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
    });
    socket.on("message", (data) => {
      const parsedMessage = JSON.parse(webSocketDataText(data)) as ServerMessage;
      const messageWaiter = messageWaiters.shift();
      if (messageWaiter === undefined) {
        queuedMessages.push(parsedMessage);
        return;
      }
      messageWaiter(parsedMessage);
    });
    socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "compose-injected-feed" }));
    for (let listed = false; !listed;) {
      const message = await readMessage();
      listed = message.type === "agent.state" && message.sessionId === "compose-session";
    }
    socket.send(JSON.stringify({
      type: "pane.attach",
      requestId: "compose-injected-attach",
      nodeId: "node-compose",
      sessionId: "compose-session",
      paneId: "compose-pane",
    }));
    let attached = await readMessage();
    while (!attached.type.startsWith("pane.") && attached.type !== "error") attached = await readMessage();
    const snapshot = await readMessage();
    assert.equal(attached.type, "pane.attached");
    assert.equal(snapshot.type, "pane.snapshot");
    if (snapshot.type === "pane.snapshot") {
      assert.equal(Buffer.from(snapshot.data, "base64").toString("utf8"), "composition-history");
    }
    assert.equal(provider.source.listenerCount, 1);

    await closeWebSocket(socket);
    let pollCancelled = false;
    let scheduledPoll: ReturnType<typeof setImmediate> | undefined;
    try {
      await withTestDeadline(
        new Promise<void>((resolve) => {
          const poll = (): void => {
            if (pollCancelled) {
              return;
            }
            if (provider.source.listenerCount === 0) {
              resolve();
              return;
            }
            scheduledPoll = setImmediate(poll);
          };
          poll();
        }),
        "composition pane listener cleanup",
      );
    } finally {
      pollCancelled = true;
      if (scheduledPoll !== undefined) {
        clearImmediate(scheduledPoll);
      }
    }
  } finally {
    if (socket !== undefined) {
      await closeWebSocket(socket);
    }
    await sidecar?.close();
    await feedServer.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});

void test("composeSidecar with no corpus configured serves the fleet and answers every corpus request no-corpus", async (context) => {
  await useTemporaryStateHome(context);
  const socketAddress = socketFixtureAddress(process.platform);
  const feedHarness = new CompositionFeedServer(socketAddress.socketPath);
  await feedHarness.ready();
  let sidecar: Awaited<ReturnType<typeof composeSidecar>> | undefined;
  let socket: WebSocket | undefined;
  try {
    const config = compositionConfig(socketAddress);
    assert.equal(config.corpus.canonicalNodeId, undefined);
    sidecar = await composeSidecar(config);
    await feedHarness.waitForRequest("agent.list");
    socket = await openWebSocket(sidecar, [SIDECAR_AUTH_SUBPROTOCOL]);
    await runClientHello(socket, {
      requestId: "compose-no-corpus-hello",
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      timeoutMilliseconds: COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
    });
    socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "compose-no-corpus-feed" }));
    const feedStatus = await readUntilWebSocketMessage(
      socket,
      "compose no-corpus feed status",
      (message) => message.type === "agent.feed.status",
      COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
    );
    assert.equal(feedStatus.type === "agent.feed.status" ? feedStatus.status : undefined, "feed-available");

    socket.send(JSON.stringify({
      type: "corpus.write", requestId: "retired-write", operationId: "caller:retired-write", nodeId: "node-compose",
      kind: "write", write: { relativePath: "_global/doc.md", content: "# Example\n" },
      update: null, handoffCreate: null, topicProposal: null,
    }));
    const retiredWrite = await readUntilWebSocketMessage(
      socket, "retired browser corpus write",
      (message) => message.type === "error" && message.requestId === "retired-write",
      COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
    );
    assert.equal(retiredWrite.type === "error" && retiredWrite.code, "unknown-message-type");

    const stagedRelativePath = "_inbox/_global/personal/cairn/2026-09-28-example-notes.md";
    const corpusRequests = [
      { type: "corpus.status", requestId: "no-corpus-status", nodeId: "node-compose" },
      { type: "corpus.list", requestId: "no-corpus-list", nodeId: "node-compose", limit: 50 },
      { type: "corpus.prefixes", requestId: "no-corpus-prefixes", nodeId: "node-compose", limit: 50 },
      { type: "corpus.read", requestId: "no-corpus-read", nodeId: "node-compose", relativePath: "_global/doc.md" },
      { type: "corpus.inbox", requestId: "no-corpus-inbox", nodeId: "node-compose" },
      { type: "corpus.promote", requestId: "no-corpus-promote", nodeId: "node-compose", stagedRelativePath, researchOverride: null },
      { type: "corpus.discard", requestId: "no-corpus-discard", nodeId: "node-compose", stagedRelativePath },
    ];
    for (const request of corpusRequests) {
      socket.send(JSON.stringify(request));
      const response = await readUntilWebSocketMessage(
        socket,
        `compose no-corpus ${request.type}`,
        (message) => message.type === "error" && message.requestId === request.requestId,
        COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
      );
      assert.deepEqual(response, {
        type: "error",
        requestId: request.requestId,
        code: "no-corpus",
        message: NO_CORPUS_CONFIGURED_MESSAGE,
      }, request.type);
    }
  } finally {
    if (socket !== undefined) {
      await closeWebSocket(socket);
    }
    await sidecar?.close();
    await feedHarness.close();
  }
});

void test("browser machine names persist, fall back on clear and preserve a revocation after the fleet seals", async context => {
  await useTemporaryStateHome(context);
  const directory = await mkdtemp(join(tmpdir(), "cairn-machine-name-"));
  const credentialPath = join(directory, "credential.json"), statePath = join(directory, "fleet.json");
  const store = new DurableRevocationStore({ statePath });
  let sidecar: Awaited<ReturnType<typeof composeSidecar>> | undefined;
  context.after(() => sidecar?.close()); // Releases the operator-asks database before removal.
  context.after(() => store.close().then(() => rm(directory, { recursive: true, force: true })));
  const nodeId = "node-compose-member";
  const secret = "machine-compose-secret-value";
  await writeFile(credentialPath, JSON.stringify({ nodeId, secret }), { mode: 0o600 });
  const base = compositionConfig(socketFixtureAddress(process.platform, undefined, directory));
  const hostCredentialPath = join(directory, "host-credential.json");
  const hostSecret = "host-compose-secret-value";
  await writeFile(hostCredentialPath, JSON.stringify({ nodeId: base.daemon.nodeId, secret: hostSecret }), { mode: 0o600 });
  const config = { ...base, sidecar: { ...base.sidecar, authToken: new SecretValue(VALID_TOKEN),
    fleet: { statePath, machines: [{ nodeId, credentialPath }, { nodeId: base.daemon.nodeId, credentialPath: hostCredentialPath }], uplink: { bindHost: "127.0.0.1", port: 0 } } } };
  const named = (name: string) => (message: ServerMessage) =>
    message.type === "agent.feed.status" && message.nodeId === nodeId && message.machineName === name;
  function publish(socket: WebSocket, name: string, matchStatus = false, target = nodeId) {
    const result = readUntilWebSocketMessage(socket, `set machine name to ${name}`,
      message => ("requestId" in message && message.requestId === "name") || (matchStatus && named(name)(message)));
    socket.send(JSON.stringify({ type: "fleet.machine.name.set", requestId: "name", nodeId: target, name }));
    return result;
  }
  async function subscribe(sidecar: Awaited<ReturnType<typeof composeSidecar>>) {
    const socket = await openLocalPage(sidecar.address.port, VALID_TOKEN);
    await runClientHello(socket, { requestId: "hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [], timeoutMilliseconds: COMPOSE_TEST_HANG_CEILING_MILLISECONDS });
    socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "feed" }));
    return socket;
  }
  await store.open();
  const options: Parameters<typeof composeSidecar>[1] = { revocationStore: {
    read: () => store.read(),
    commit: snapshot => store.commit(snapshot).then(() => {
      if (snapshot.revokedHashes.length > 0 || snapshot.admitted.some(member => member.operatorMachineName === "Unconfirmed Mac")) throw new RevocationStateIndeterminateError("unconfirmed test write");
    }),
  } };
  sidecar = await composeSidecar(config, options);
  assert.equal((await publish(await subscribe(sidecar), "Desk Mac", true)).type, "agent.feed.status");
  const localNodeId = base.daemon.nodeId;
  async function reportName(currentSidecar: Awaited<ReturnType<typeof composeSidecar>>, isDefault: boolean) {
    const control = await openUplinkSocket(cleanup => context.after(cleanup), currentSidecar.connectorUplink!.address().port, machineSubprotocols(secret));
    const hello = once(control, "message");
    control.send(serializeFrame({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8", daemonProtocolVersion: 20, machineName: localNodeId,
      ...(isDefault ? { machineNameIsDefault: true as const } : {}) }));
    assert.equal(parseSidecarFrame(webSocketDataText((await hello)[0] as RawData)).type, "connector.hello.ack");
    assert.equal((await currentSidecar.reloadFleet()).kind, "applied");
  }
  await reportName(sidecar, false);
  await sidecar.close();
  sidecar = await composeSidecar(config, options);
  const restored = await subscribe(sidecar);
  await readUntilWebSocketMessage(restored, "restored name", named("Desk Mac"));
  await context.test(`a saved CLI name survives an upgrade with a hostname collision`, async () => {
    const [fallback, cleared] = await Promise.all([readUntilWebSocketMessage(restored, "label after clear", message =>
      message.type === "agent.feed.status" && message.nodeId === nodeId && message.machineName !== "Desk Mac"), publish(restored, "")]);
    assert.deepEqual([fallback.type === "agent.feed.status" && (fallback.machineName ?? fallback.nodeId), cleared.type], [localNodeId, "fleet.machine.name.saved"]);
  });
  await reportName(sidecar, true);
  const defaultStatus = await readUntilWebSocketMessage(await subscribe(sidecar), "default label", message =>
    message.type === "agent.feed.status" && message.nodeId === nodeId);
  assert.equal(defaultStatus.type === "agent.feed.status" && (defaultStatus.machineName ?? defaultStatus.nodeId), nodeId);
  await context.test(`a node ID fallback avoids a saved Settings label`, async () => {
    assert.equal((await publish(restored, localNodeId, true)).type, "agent.feed.status");
    const localStatus = await readUntilWebSocketMessage(await subscribe(sidecar), "host label", message =>
      message.type === "agent.feed.status" && message.nodeId === localNodeId);
    assert.notEqual(localStatus.type === "agent.feed.status" && (localStatus.machineName ?? localStatus.nodeId), localNodeId);
  });
  const hostSocket = await openWebSocket(sidecar, [
    SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX + Buffer.from(VALID_TOKEN).toString("base64url"),
    machineSubprotocols(hostSecret)[1]!,
  ]);
  context.after(() => closeWebSocket(hostSocket));
  await runClientHello(hostSocket, { requestId: "host-hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [], timeoutMilliseconds: COMPOSE_TEST_HANG_CEILING_MILLISECONDS });
  await context.test("A host rename persists and updates the subscribed feed", async () => {
    const updated = readUntilWebSocketMessage(restored, "host rename", named("Workshop Display"));
    await Promise.all([updated, (async () => {
      const reply = await publish(hostSocket, "Workshop Display");
      assert.deepEqual(reply, { type: "fleet.machine.name.saved", requestId: "name" });
      assert.equal((await store.read()).admitted.find(member => member.nodeId === nodeId)?.operatorMachineName, "Workshop Display");
    })()]);
  });
  await context.test("A host rename refuses an unknown node", async () => {
    const before = await store.read();
    assert.partialDeepStrictEqual(await publish(hostSocket, "Unknown Mac", false, "missing-node"),
      { type: "error", message: "Unknown machine node ID." });
    assert.deepEqual(await store.read(), before);
  });
  await context.test("A host rename refuses an invalid display name", async () => {
    const before = await store.read();
    assert.partialDeepStrictEqual(await publish(hostSocket, "Invalid/Name"), { type: "error", code: "validation-failed" });
    assert.deepEqual(await store.read(), before);
  });
  await context.test("A host rename reports an indeterminate commit after the name is written", async () => {
    const reply = await publish(hostSocket, "Unconfirmed Mac");
    assert.equal((await store.read()).admitted.find(member => member.nodeId === nodeId)?.operatorMachineName, "Unconfirmed Mac");
    assert.partialDeepStrictEqual(reply, { type: "error", code: "delivery-unconfirmed" });
  });
  await assert.rejects(openUplinkSocket(cleanup => context.after(cleanup),
    sidecar.connectorUplink!.address().port, machineSubprotocols(secret)), /Unexpected server response: 503/u);
  await writeFile(credentialPath, JSON.stringify({ nodeId, secret: `${secret}-rotated` }), { mode: 0o600 });
  assert.partialDeepStrictEqual(await sidecar.reloadFleet(), { kind: "refused", cause: "indeterminate" });
  assert.deepEqual([(await publish(restored, "Stale Mac", true)).type, (await store.read()).revokedHashes.length], ["error", 1]);
});

void test("a configured Linear connection opens the tracked-work store on a sidecar with no fleet uplink", async (context) => {
  await useTemporaryStateHome(context);
  const directory = await mkdtemp(join(tmpdir(), "cairn-compose-tracked-work-"));
  const opened: { daemon?: CompositionFeedServer; sidecar?: Awaited<ReturnType<typeof composeSidecar>> } = {};
  // Windows cannot delete the store file while the sidecar holds it open, so close first.
  context.after(async () => {
    await opened.sidecar?.close();
    await opened.daemon?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const socketAddress = socketFixtureAddress(process.platform, undefined, directory);
  const daemon = opened.daemon = new CompositionFeedServer(socketAddress.socketPath);
  await daemon.ready();
  const base = compositionConfig(socketAddress);
  const statePath = join(directory, "fleet.json");
  const linear = { connections: { "linear-work": { tokenPath: join(directory, "linear.key"), reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900 } } };
  const sidecar = opened.sidecar = await composeSidecar({ ...base, sidecar: { ...base.sidecar, fleet: { statePath, machines: [] }, linear } });
  assert.equal(sidecar.connectorUplink, undefined);
  await access(`${statePath}.tracked-work`);
  const hold = trackedWorkHoldPath(trackedWorkStorePath(statePath));
  assert.equal((await tryTakeRunLock(hold)).kind, "busy");
  await sidecar.close();
  opened.sidecar = undefined;
  const released = await tryTakeRunLock(hold);
  assert.equal(released.kind, "held");
  if (released.kind === "held") released.lock.release();
});

async function startupWithoutUplink(context: TestContext) {
  await useTemporaryStateHome(context);
  const directory = await mkdtemp(join(tmpdir(), "cairn-compose-app-state-")), statePath = join(directory, "private", "fleet");
  const socketAddress = socketFixtureAddress(process.platform, undefined, directory);
  const daemon = new CompositionFeedServer(socketAddress.socketPath);
  let sidecar: Awaited<ReturnType<typeof composeSidecar>> | undefined;
  try {
    await daemon.ready();
    const store = await openAppSurfaceStore(statePath);
    try {
      const at = new Date().toISOString(), appId = "app", appUserId = "user", conversationId = "chat", turnId = "turn";
      const app = { appId, definitionVersion: 1, grantVersion: 1, createdAt: at, updatedAt: at };
      assert.ok(store.addDefinition({ ...app, definitionJson: "{}" }));
      assert.ok(store.addConversation({ ...app, appUserId, conversationId, workerNodeId: "worker", sourceHash: null, metadataJson: null }));
      assert.ok(store.updateTurn([appId, appUserId, conversationId], null, turnId, null, at));
    } finally { store.close(); }
    const base = compositionConfig(socketAddress);
    sidecar = await composeSidecar({
      ...base, sidecar: { ...base.sidecar, authToken: new SecretValue(VALID_TOKEN), fleet: { statePath, machines: [] } },
      tunnel: { ...base.tunnel, browserHostname: new URL(ALLOWED_ORIGIN).hostname },
    });
    assert.equal(sidecar.connectorUplink, undefined);
    const { origin, signIn } = await localPageCredentials(sidecar.address.port, VALID_TOKEN);
    const response = await fetch(origin + "/api/settings/app-surface/conversations", { headers: { origin, [LOCAL_SIGN_IN_HEADER]: signIn } });
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { conversations: [{ conversationId: "chat", activeTurnId: "turn" }] });
  } finally {
    await sidecar?.close();
    await daemon.close();
    await rm(directory, { recursive: true, force: true });
  }
}

await withSharedPowerShell(async () => {
  await test("a composed host with an HTTPS browser address and no Access accepts localhost workflow requests", localhostWorkflowRequests);
  await test("startup without an uplink leaves an active app turn alone", startupWithoutUplink);
});

void test("the held sidecar serves only direct update probes until open", { timeout: COMPOSE_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const root = await mkdtemp(join(tmpdir(), "sidecar-update-"));
  await useTemporaryStateHome(context);
  const decisionPath = join(root, "decision.json"), base = compositionConfig(socketFixtureAddress(process.platform, undefined, root));
  const secret = "host-compose-secret-value";
  const revocationStore = new MemoryRevocationStore();
  await revocationStore.commit({ generation: 1, revokedHashes: [], admitted: [
    { nodeId: base.daemon.nodeId, secretHash: machineSecretHash(secret), credentialGeneration: 1 },
    { nodeId: "member", secretHash: machineSecretHash("member-compose-secret-value"), credentialGeneration: 1 },
  ] });
  const statePath = join(root, "fleet");
  const asks = openAsks(`${statePath}.operator-asks`);
  asks.exec(UPDATE_RUNS_SCHEMA);
  insertUpdate(asks, { nodeId: "member", runId: "run", terminalId: "pane", wantedBuild: "b".repeat(40), state: "exited", close: "done" });
  const outputs = openAskOutputs(`${statePath}.operator-ask-output`, asks);
  saveOutput(outputs, "settled", "run", "output");
  saveOutput(outputs, "locked", "run", "output");
  outputs.exec("CREATE TRIGGER block_output BEFORE DELETE ON outputs WHEN old.ask_id = 'locked' BEGIN SELECT RAISE(ABORT, 'output locked'); END");
  asks.close();
  const pinned = new DatabaseSync(`${statePath}.pinned-sizes.sqlite`);
  pinned.exec("CREATE TABLE pinned_sizes (node_id TEXT, cairn_agent_id TEXT, seen_ms INTEGER); INSERT INTO pinned_sizes VALUES ('member', 'agent', 0)");
  const actions = context.mock.method(GitHubActionsActivity.prototype, "refresh", () => Promise.resolve());
  const tracked = TrackedWorkStore.open(trackedWorkStorePath(statePath));
  assert.equal(tracked.kind, "opened");
  if (tracked.kind !== "opened") return;
  tracked.store.register({ projectRef: { connectionId: "linear-work", externalId: "project-1" }, words: "Ship it", tier: "standard", doneCheck: { kind: "merged-prs" } });
  tracked.store.close();
  const updateHold: HostUpdateHold = { kind: "hold" as const, digest: "a".repeat(64), journalPath: join(root, "journal.json"),
    pointerPath: join(root, "pointer.json"), decisionPath, reread: () => Promise.resolve(updateHold) };
  const diagnostics: unknown[] = [];
  const sidecar = await composeSidecar({ ...base, sidecar: { ...base.sidecar,
    fleet: { statePath, machines: [], uplink: { bindHost: "127.0.0.1", port: 0 } },
    linear: { connections: { "linear-work": { tokenPath: join(root, "missing.key"), reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 900 } } },
    githubActions: { repository: "example/project", token: new SecretValue("fixture"), runnerToNode: {} },
  } }, {
    revocationStore, onDiagnostic: error => diagnostics.push(error), releaseBuild: "b".repeat(40), updateHold,
  });
  try {
    const url = `http://127.0.0.1:${sidecar.address.port}`;
    const health = await fetch(`${url}/healthz`);
    assert.equal(health.status, 200);
    assert.partialDeepStrictEqual(await health.json(), { status: "ok", build: "b".repeat(40), ready: true, accessVerification: "local", updateHold: true });
    assert.equal((await fetch(`${url}/healthz`, { headers: { "cf-connecting-ip": "127.0.0.1" } })).status, 503);
    assert.equal((await fetch(url)).status, 503);
    const uplinkPort = sidecar.connectorUplink!.address().port;
    assert.equal((await upgradeRefusal(uplinkPort, machineSubprotocols("member-compose-secret-value"))).headers[FLEET_REFUSAL_HEADER], FLEET_REFUSAL_UNAVAILABLE);
    await openUplinkSocket(cleanup => context.after(cleanup), uplinkPort, machineSubprotocols(secret));
    const rows = openAsks(`${statePath}.operator-asks`);
    try { assert.ok(rows.prepare("SELECT node_id FROM update_runs WHERE node_id = 'member'").get()); }
    finally { rows.close(); }
    assert.ok(readOutput(outputs, "settled"));
    assert.ok(pinned.prepare("SELECT seen_ms FROM pinned_sizes").get());
    const starts = new DatabaseSync(`${statePath}.readiness-starts.sqlite`, { readOnly: true });
    try { assert.equal(starts.prepare("SELECT started_ms FROM host_runs").get(), undefined); } finally { starts.close(); }
    assert.equal(actions.mock.callCount(), 0);
    assert.ok(!diagnostics.some(error => String(error).includes("Tracked work: read linear-work/project-1")));
    assert.match(await rawUpgrade(sidecar), /^HTTP\/1\.1 503/u);
    assert.match(await rawUpgrade({ ...sidecar, address: { host: "127.0.0.1", port: uplinkPort } }, { path: "/connector",
      headers: ["CF-Connecting-IP: 127.0.0.1", `Sec-WebSocket-Protocol: ${machineSubprotocols(secret).join(", ")}`] }), /^HTTP\/1\.1 503/u);
    await writeFile(decisionPath, JSON.stringify({ word: "open" }));
    await sidecar.opened;
    assert.equal(readOutput(outputs, "settled"), undefined);
    assert.ok(diagnostics.some(error => String(error).includes("output locked")));
    assert.equal(actions.mock.callCount(), 1);
    const stopping = new AbortController();
    try { await withTestDeadline((async () => { while (!stopping.signal.aborted && !diagnostics.some(error => String(error).includes("Tracked work: read linear-work/project-1"))) await new Promise<void>(resolve => setImmediate(resolve)); })(), "Waiting for tracked work after open"); }
    finally { stopping.abort(); }
    assert.ok(!("updateHold" in await (await fetch(`${url}/healthz`)).json()));
  } finally {
    await sidecar.close();
    pinned.close(); outputs.close();
    await rm(root, { recursive: true, force: true });
  }
});
