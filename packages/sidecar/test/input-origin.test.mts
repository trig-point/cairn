import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import {
  JOIN_REQUESTS_CAPABILITY,
  LEASE_RENEW_CAPABILITY,
  LOCAL_SIGN_IN_CAPABILITY,
  PROMPT_ATTACHMENTS_CAPABILITY,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  TRACKED_WORK_SLICES_CAPABILITY,
  type AgentStateMessage,
} from "@cairn/contract";
import { SecretValue } from "@cairn/contract/config";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import type { JWTVerifyGetKey, KeyObject } from "jose";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import { credentialSubprotocol } from "../src/auth.ts";
import { PendingJoinStore } from "../src/connector-uplink/pending-joins.ts";
import { StaticMachineRegistry, RevocableMachineRegistry, machineSecretHash } from "../src/connector-uplink/registry.ts";
import { createJoinAdmitter } from "../src/connector-uplink/join-admission.ts";
import { JOIN_PROGRESS_SUBPROTOCOL, MEMBER_QUALIFICATION_PATH, decodeSocketText, machineSubprotocols, parseMemberQualification } from "@cairn/contract/fleet";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { JoinTestClock, joinExchange } from "./connector-uplink-harness.mts";
import {
  SessionInputHandler,
  type DaemonInputPort,
  type InputAdmissionValidator,
} from "../src/input/index.ts";
import { RemoteInputPort } from "../src/input/remote-port.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { FeedLeaseRouterController } from "../src/router/feed-lease.ts";
import { MessageRouter } from "../src/router/router.ts";
import { serveBrowserSocket, type SidecarHandle } from "../src/sidecar.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { agentList, createQuestionHarness, rawAgent } from "./feed-question-harness.mts";
import { TEST_OPERATOR_ACCESS,
  ACCESS_AUDIENCE_TAG,
  ACCESS_TEAM_DOMAIN,
  ALLOWED_ORIGIN,
  closeTestSidecar,
  closeWebSocket,
  openLocalPage,
  sidecarConfig,
  startHandshakeTestSidecar,
  TEST_HANG_CEILING_MILLISECONDS,
  VALID_TOKEN,
  withTestDeadline,
} from "./helpers.mts";

const OPERATOR_EMAIL = "operator@cairn.invalid";
const NODE_ID = "machine-a";
const SESSION_ID = "session-a";
const OCCURRENCE_ID = "occurrence-a";
const AGENT_ID = "terminal-a";
const PANE_ID = "pane-a";

type InputState = AgentStateMessage["state"] | undefined;

/** Like the uplink port, it asks the admission fence before every dispatch and throws its refusal. */
class FencedPort implements DaemonInputPort {
  public readonly writes: string[] = [];
  public afterWrite: (() => void) | undefined;

  public async sendText(_nodeId: string, _paneId: string, text: string, admission: InputAdmissionValidator): Promise<void> {
    this.dispatch(admission, `text:${text}`);
    await Promise.resolve();
  }

  public async sendKeys(_nodeId: string, _paneId: string, keys: readonly string[], admission: InputAdmissionValidator): Promise<void> {
    this.dispatch(admission, `keys:${keys.join(",")}`);
    await Promise.resolve();
  }

  public async submitPrompt(_nodeId: string, _paneId: string, prompt: string, admission: InputAdmissionValidator): Promise<void> {
    this.dispatch(admission, `prompt:${prompt}`);
    await Promise.resolve();
  }

  private dispatch(admission: InputAdmissionValidator, write: string): void {
    const verdict = admission.admit();
    if (verdict.kind !== "ok") {
      throw Object.assign(new Error(`admission refused: ${verdict.kind}`), { admissionVerdict: verdict });
    }
    this.writes.push(write);
    this.afterWrite?.();
  }
}

function createInputHandler(
  leases: LeaseRegistry,
  port: FencedPort,
  states: Readonly<{ session: () => InputState; agent: () => InputState }>,
  occurrenceSessionId: string | null = null,
): SessionInputHandler {
  return new SessionInputHandler({
    leases,
    locator: { locate: () => ({ paneId: PANE_ID }) },
    occurrenceLocator: {
      locateOccurrence: () => ({ paneId: PANE_ID, agentId: AGENT_ID, sessionId: occurrenceSessionId, agentStatus: "idle" }),
    },
    port,
    observer: { readRecent: async () => await Promise.resolve("") },
    deliveryTimeoutMs: 20,
    pollIntervalMs: 1,
    observationLines: 40,
    inputStateFor: () => states.session(),
    inputStateForAgent: () => states.agent(),
  });
}

type AssertionKeys = Readonly<{ privateKey: KeyObject | CryptoKey; keySet: JWTVerifyGetKey }>;

async function buildAssertionKeys(): Promise<AssertionKeys> {
  const pair = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = await exportJWK(pair.publicKey);
  return {
    privateKey: pair.privateKey,
    keySet: createLocalJWKSet({ keys: [{ ...publicJwk, kid: "cai-2040-origin", alg: "RS256", use: "sig" }] }),
  };
}

async function signOperatorAssertion(keys: AssertionKeys, email = OPERATOR_EMAIL, lifetimeSeconds = 3_600): Promise<string> {
  const nowSeconds = Math.floor(Date.now() / 1_000);
  return await new SignJWT({ type: "app", email })
    .setProtectedHeader({ alg: "RS256", kid: "cai-2040-origin", typ: "JWT" })
    .setIssuer(`https://${ACCESS_TEAM_DOMAIN}`)
    .setAudience(ACCESS_AUDIENCE_TAG)
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + lifetimeSeconds)
    .sign(keys.privateKey);
}

/** A client on a real upgrade: frames are read in order, one reply per request id. */
class Client {
  private readonly frames: Record<string, unknown>[] = [];
  private readonly waiters: Array<() => void> = [];
  public readonly socket: WebSocket;
  public joinFrames(): Record<string, unknown>[] { return this.frames.filter((frame) => frame.type === "fleet.join.requests"); }
  public helloCapabilities(): unknown { return this.frames.find((frame) => frame.type === "hello.ack")?.capabilities; }
  public framesOfType(...types: string[]): Record<string, unknown>[] {
    return this.frames.filter((frame) => typeof frame.type === "string" && types.includes(frame.type));
  }

  public constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on("message", (data: Buffer) => {
      this.frames.push(JSON.parse(data.toString("utf8")) as Record<string, unknown>);
      for (const wake of this.waiters.splice(0)) {
        wake();
      }
    });
  }

  public async request(frame: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.socket.send(JSON.stringify(frame));
    return this.replyTo(frame.requestId);
  }

  public async replyTo(requestId: unknown, type?: string): Promise<Record<string, unknown>> {
    return await withTestDeadline((async () => {
      for (;;) {
        const reply = this.frames.find((candidate) => candidate.requestId === requestId && (type === undefined || candidate.type === type));
        if (reply !== undefined) {
          return reply;
        }
        await new Promise<void>((resolve) => this.waiters.push(resolve));
      }
    })(), type ?? `reply to ${String(requestId)}`);
  }
}

async function connect(handle: SidecarHandle, credential: Readonly<{ token?: string; assertion?: string; signIn?: boolean }>, version = PROTOCOL_VERSION_MAX, capabilities: string[] = []): Promise<Client> {
  const socketUrl = new URL("/ws", "ws://127.0.0.1");
  socketUrl.hostname = handle.address.host;
  socketUrl.port = String(handle.address.port);
  const protocols = [SIDECAR_AUTH_SUBPROTOCOL];
  if (credential.token !== undefined) {
    protocols.push(credentialSubprotocol(new SecretValue(credential.token)));
  }
  const headers: Record<string, string> = credential.assertion === undefined
    ? {}
    : { "Cf-Access-Jwt-Assertion": credential.assertion };
  const socket = credential.signIn === true ? await openLocalPage(handle.address.port, VALID_TOKEN) : new WebSocket(socketUrl, protocols, { origin: ALLOWED_ORIGIN, headers });
  if (credential.signIn !== true) {
    await withTestDeadline(new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    }), "upgrade");
  }
  const client = new Client(socket);
  const acknowledgement = await client.request({
    type: "hello",
    requestId: "hello",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: version },
    capabilities,
  });
  assert.equal(acknowledgement.type, "hello.ack");
  return client;
}

void test("pending joins reach only authenticated browser recipients after hello and on set changes", async (context) => {
  const keys = await buildAssertionKeys();
  const assertion = await signOperatorAssertion(keys);
  const other = await signOperatorAssertion(keys, "viewer@cairn.invalid");
  const stateDirectory = await mkdtemp(join(tmpdir(), "cairn-join-sign-in-"));
  context.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const access = { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG, operatorEmail: OPERATOR_EMAIL };
  const harness = createQuestionHarness();
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const controller = new FeedLeaseRouterController(harness.consumer, leases, () => undefined);
  const handles: SidecarHandle[] = [];
  const clients: Client[] = [];
  const routers: MessageRouter[] = [];
  const submission = { type: "connector.join", protocolVersion: 29, nodeId: "new-node", machineName: "New Machine", os: "darwin" } as const;
  try {
    for (const [name, config, credential] of [
      ["Access browser", { ...sidecarConfig({ access: true }), access }, { assertion }],
      ["local signed-in browser", sidecarConfig({ authToken: VALID_TOKEN }), { signIn: true }],
    ] as const) {
      const store = new PendingJoinStore(new StaticMachineRegistry([]));
      await store.submit("a".repeat(64), submission);
      const router = new MessageRouter({ dispositions: controller.createDispositionTable(), nodeIdDefault: NODE_ID, pendingJoins: store,
        onConnectionOpen: (context) => controller.openConnection(context), onConnectionClose: (context) => controller.closeConnection(context) });
      routers.push(router);
      const handle = await startHandshakeTestSidecar(config, { accessKeySet: keys.keySet,
        localSignIns: { path: join(stateDirectory, "sign-ins.json") }, onConnection: (connection) => router.onConnection(connection) });
      handles.push(handle);
      const client = await connect(handle, credential, PROTOCOL_VERSION_MIN, [JOIN_REQUESTS_CAPABILITY]);
      clients.push(client);
      assert.deepEqual(client.helloCapabilities(), [PROMPT_ATTACHMENTS_CAPABILITY, TRACKED_WORK_SLICES_CAPABILITY,
        ...(name === "local signed-in browser" ? [LOCAL_SIGN_IN_CAPABILITY] : []), JOIN_REQUESTS_CAPABILITY], name);
      await client.request({ type: "hello", requestId: "barrier-initial", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MIN }, capabilities: [] });
      assert.equal(client.joinFrames().length, 1, name);
      assert.deepEqual((client.joinFrames()[0]?.requests as Array<Record<string, unknown>>).map(({ machineName, os, comparisonValue }) => ({ machineName, os, comparisonValue })), [{ machineName: "New Machine", os: "darwin", comparisonValue: "aaaa-aaaa-aaaa-aaaa" }]);
      await store.submit("b".repeat(64), submission);
      await store.seal();
      await client.request({ type: "hello", requestId: "barrier-clear", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MIN }, capabilities: [] });
      assert.equal(client.joinFrames().length, 3, name);
      assert.deepEqual(client.joinFrames().at(-1), { type: "fleet.join.requests", requests: [] });
      if (name === "Access browser") {
        const viewer = await connect(handle, { assertion: other }, PROTOCOL_VERSION_MIN, [JOIN_REQUESTS_CAPABILITY]);
        clients.push(viewer);
        assert.deepEqual(viewer.helloCapabilities(), [PROMPT_ATTACHMENTS_CAPABILITY, TRACKED_WORK_SLICES_CAPABILITY]);
        context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 3_601_000 });
        await store.seal();
        await client.request({ type: "hello", requestId: "barrier-expired", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MIN }, capabilities: [] });
        assert.equal(client.joinFrames().length, 3, "an expired socket receives no further join notices");
        context.mock.timers.reset();
      }
    }
    for (const [name, version, capabilities, socketOptions] of [
      ["Access browser without join capability", PROTOCOL_VERSION_MIN, [], { operatorAccess: { email: OPERATOR_EMAIL, assertion, expiresAt: Date.now() + 60_000 } }],
      ["lane", PROTOCOL_VERSION_MIN, [JOIN_REQUESTS_CAPABILITY], { operatorAccess: TEST_OPERATOR_ACCESS, laneNodeId: "member" }],
      ["daemon feed", PROTOCOL_VERSION_MIN, [JOIN_REQUESTS_CAPABILITY], { inputOrigin: "automation" }],
      ["MCP publication", PROTOCOL_VERSION_MIN, [], { inputOrigin: "automation" }],
      ["unauthenticated socket", PROTOCOL_VERSION_MIN, [JOIN_REQUESTS_CAPABILITY], {}],
      ["tokenless browser", PROTOCOL_VERSION_MIN, [JOIN_REQUESTS_CAPABILITY], {}],
      ["Access token automation", PROTOCOL_VERSION_MIN, [JOIN_REQUESTS_CAPABILITY], { inputOrigin: "automation", operatorAccess: TEST_OPERATOR_ACCESS }],
    ] as const) {
      const store = new PendingJoinStore(new StaticMachineRegistry([]));
      await store.submit("a".repeat(64), submission);
      const router = new MessageRouter({ dispositions: controller.createDispositionTable(), nodeIdDefault: NODE_ID, pendingJoins: store,
        onConnectionOpen: (context) => controller.openConnection(context), onConnectionClose: (context) => controller.closeConnection(context) });
      routers.push(router);
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      server.on("connection", (socket) => serveBrowserSocket(socket, { helloTimeoutMilliseconds: TEST_HANG_CEILING_MILLISECONDS, nodeId: NODE_ID, inputOrigin: "operator",
        ...socketOptions, onConnection: (connection) => router.onConnection(connection) }));
      await once(server, "listening");
      const address = server.address() as AddressInfo;
      const handle: SidecarHandle = { address: { host: address.address, port: address.port }, close: async () => { await promisify(server.close.bind(server))(); } };
      handles.push(handle);
      const client = await connect(handle, {}, version, [...capabilities, "fleet.join.answer"]);
      clients.push(client);
      assert.equal((await client.request({ type: "fleet.join.answer", requestId: "answer-refused", joinRequestId: store.snapshot().requests[0]!.requestId, decision: "deny" })).type, "error", name);
      assert.equal(store.snapshot().requests.length, 1, name);
      assert.deepEqual(client.helloCapabilities(), [PROMPT_ATTACHMENTS_CAPABILITY, TRACKED_WORK_SLICES_CAPABILITY], name);
      await client.request({ type: "hello", requestId: "barrier-initial", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MIN }, capabilities: [] });
      assert.deepEqual(client.joinFrames(), [], name);
      await store.submit("b".repeat(64), submission);
      await store.seal();
      await client.request({ type: "hello", requestId: "barrier-clear", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MIN }, capabilities: [] });
      assert.deepEqual(client.joinFrames(), [], name);
    }
  } finally {
    await Promise.all(clients.map((client) => closeWebSocket(client.socket)));
    await Promise.all(handles.map((handle) => closeTestSidecar(handle)));
    for (const router of routers) router.close();
    controller.close(); harness.close();
  }
});

for (const stage of ["reload effects failed", "completion record failed", "final proof failed", "full success", "assignment conflict", "a protected file changes after admission"] as const) void test(`join answers gate CLI stdin and report the result when ${stage}`, async (context) => {
  const keys = await buildAssertionKeys();
  let launches = 0;
  const secret = "pending member private input";
  const registry = new RevocableMachineRegistry();
  const clock = new JoinTestClock();
  const diagnostics: string[] = [];
  let stdin: { role?: string; crew?: string } | undefined;
  const proof = Promise.withResolvers<void>();
  const phase = stage === "reload effects failed" ? "reloading" : "proving";
  const store = new PendingJoinStore(registry, clock.clock, (line) => diagnostics.push(line), createJoinAdmitter("research", async (command) => {
    launches += 1;
    assert.equal(JSON.stringify([command.args, command.environment]).includes(secret), false, "argv and environment contain no machine secret");
    assert.equal((JSON.parse(command.input) as { secret: string }).secret === secret, true, "stdin carries the matching credential");
    stdin = JSON.parse(command.input) as typeof stdin;
    assert.deepEqual(command.args.slice(1), ["admit", "--stdin"]);
    command.onPhase?.(phase);
    await proof.promise;
    registry.applySnapshot({ generation: 1, admitted: [{ nodeId: "new-node", secretHash: machineSecretHash(secret), credentialGeneration: 1,
      ...(stage === "assignment conflict" ? { role: "director" as const, crew: "ops" } : {}) }], revokedHashes: [] });
    await store.reconcile();
    if (stage === "final proof failed") await clock.advance(61_000);
    if (stage === "full success") return { exitCode: 0, stdout: '{"status":"admitted"}' };
    const refusal = stage === "assignment conflict" ? "Member credential conflict"
      : stage === "a protected file changes after admission" ? "Protected file changed" : undefined;
    return { exitCode: 1, stdout: JSON.stringify({ status: "failed", completionRecorded: stage === "final proof failed" || undefined, refusal }) };
  }));
  const incarnation = "12345678-1234-4234-8234-123456789abc";
  const uplink = await ConnectorUplinkServer.start({ bindHost: "127.0.0.1", port: 0, verifier: registry, pendingJoins: store,
    localNodeId: NODE_ID, incarnation, helloTimeoutMs: TEST_HANG_CEILING_MILLISECONDS });
  const harness = createQuestionHarness();
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const controller = new FeedLeaseRouterController(harness.consumer, leases, () => undefined);
  const router = new MessageRouter({ dispositions: controller.createDispositionTable(), nodeIdDefault: NODE_ID, pendingJoins: store });
  const handle = await startHandshakeTestSidecar({
    ...sidecarConfig(), access: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG, operatorEmail: OPERATOR_EMAIL },
  }, { accessKeySet: keys.keySet, onConnection: (connection) => router.onConnection(connection) });
  const clients: Client[] = [];
  try {
    await joinExchange(uplink.address().port, secret);
    const joinRequestId = store.snapshot().requests[0]!.requestId;
    const assertion = await signOperatorAssertion(keys);
    for (const capabilities of [[JOIN_REQUESTS_CAPABILITY]] as const) {
      const client = await connect(handle, { assertion }, PROTOCOL_VERSION_MIN, [...capabilities]);
      clients.push(client);
      assert.equal((await client.request({ type: "fleet.join.answer", requestId: "refused", joinRequestId, decision: "approve" })).type, "error");
      assert.equal(store.snapshot().requests.length, 1);
    }
    await clock.advance(590_000);
    const operator = await connect(handle, { assertion }, PROTOCOL_VERSION_MIN, [JOIN_REQUESTS_CAPABILITY, "fleet.join.answer"]);
    clients.push(operator);
    let approver = operator;
    if (stage === "full success") {
      const answer = { type: "fleet.join.answer", joinRequestId, decision: "approve" };
      const legacyReply = await operator.request({ ...answer, requestId: "legacy-with-role", role: "member" });
      assert.equal(legacyReply.message, "Join roles are unavailable");
      assert.equal(store.snapshot().requests.length, 1);
      approver = await connect(handle, { assertion }, PROTOCOL_VERSION_MIN, [JOIN_REQUESTS_CAPABILITY, "fleet.join.answer", "fleet.join.answer.role"]);
      clients.push(approver);
      const capabilities = approver.helloCapabilities();
      assert.ok(Array.isArray(capabilities) && capabilities.includes("fleet.join.answer.role"));
      for (const [assignment, reason] of [
        [{ role: "director", crew: "ops" }, "Only members can join"],
        [{ role: "orchestrator", crew: "ops" }, "Only members can join"],
        [{ role: "host" }, "Invalid join answer"],
        [{ crew: "ops" }, "Members cannot have a crew"],
      ] as const) {
        const result = await approver.request({ ...answer, ...assignment, requestId: `refuse-${JSON.stringify(assignment)}` });
        assert.equal(result.reason ?? result.message, reason);
        assert.equal(store.snapshot().requests.length, 1);
        assert.equal(launches, 0);
      }
    }
    const unsubscribe = store.subscribe(({ requests }) => {
      if (requests.length === 0) context.mock.timers.enable({ apis: ["Date"], now: Date.now() + 3_601_000 });
    });
    assert.equal((await approver.request({ type: "fleet.join.answer", requestId: "approved", joinRequestId, decision: "approve",
      ...(stage === "full success" ? { role: "member" } : {}) })).status, "approved");
    unsubscribe();
    context.mock.timers.reset();
    await joinExchange(uplink.address().port, secret);
    await clock.advance(10_001);
    const waiting = await joinExchange(uplink.address().port, secret);
    assert.equal(waiting.code, 1000);
    assert.equal((waiting.messages[0] as { requestId: string }).requestId, joinRequestId);
    assert.deepEqual(Object.keys(waiting.messages[0] as object).sort(), ["comparisonValue", "requestId", "type"]);
    await clock.advance(2_001);
    const progress = await joinExchange(uplink.address().port, secret, undefined, [JOIN_PROGRESS_SUBPROTOCOL]);
    assert.equal((progress.messages[0] as { phase: string }).phase, phase);
    assert.equal(approver.framesOfType("fleet.join.result").filter((frame) => frame.status === "approved").length, 1);
    proof.resolve();
    const result = stage === "assignment conflict" ? { status: "failed", reason: "Admission failed", refusal: "Member credential conflict" }
      : stage === "final proof failed" || stage === "full success" ? { status: "admitted" }
        : { status: "incomplete", reason: "Host setup unconfirmed" };
    assert.deepEqual(await approver.replyTo(undefined, "fleet.join.result"), { type: "fleet.join.result", joinRequestId, ...result });
    assert.equal(diagnostics.at(-1), `${new Date(clock.clock.now()).toISOString()} join ${result.status} requestId=${joinRequestId}`);
    assert.deepEqual([stdin?.role, stdin?.crew], ["member", undefined]);
    assert.equal((await joinExchange(uplink.address().port, secret)).reason, "already-admitted");
    assert.equal(launches, 1);
    if (stage === "full success") {
      const socket = new WebSocket(`ws://127.0.0.1:${uplink.address().port}${MEMBER_QUALIFICATION_PATH}`, machineSubprotocols(secret));
      try {
        const [reply] = await withTestDeadline(once(socket, "message") as Promise<[RawData]>, "member qualification reply");
        const qualification = parseMemberQualification(decodeSocketText(reply));
        assert.equal(qualification.nodeId, "new-node");
        assert.equal(qualification.hostNodeId, NODE_ID);
        assert.equal(qualification.incarnation, incarnation);
        assert.equal(qualification.controlLegId, null);
      } finally { await closeWebSocket(socket); }
    }
  } finally {
    proof.resolve();
    await Promise.all(clients.map((client) => closeWebSocket(client.socket)));
    await closeTestSidecar(handle); await uplink.close(); router.close(); controller.close(); harness.close();
  }
});

void test("only live browser tabs can renew or release the exact held epoch", async (context) => {
  const keys = await buildAssertionKeys();
  const assertion = await signOperatorAssertion(keys);
  const shortAssertion = await signOperatorAssertion(keys, OPERATOR_EMAIL, 60);
  const start = Date.now();
  const harness = createQuestionHarness();
  const leases = new LeaseRegistry({ ttlMs: 120_000, clock: () => Date.now(), schedule: () => () => undefined });
  const port = new FencedPort();
  const inputHandler = createInputHandler(leases, port, { session: () => "waiting", agent: () => "waiting" });
  const controller = new FeedLeaseRouterController(harness.consumer, leases, () => undefined, { inputHandler });
  const router = new MessageRouter({
    dispositions: controller.createDispositionTable(), nodeIdDefault: NODE_ID,
    onConnectionOpen: (connection) => controller.openConnection(connection),
    onConnectionClose: (connection) => controller.closeConnection(connection),
  });
  const handle = await startHandshakeTestSidecar({
    ...sidecarConfig({ authToken: VALID_TOKEN }),
    access: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG, operatorEmail: OPERATOR_EMAIL },
  }, { accessKeySet: keys.keySet, onConnection: (connection) => router.onConnection(connection) });
  const clients: Client[] = [];
  try {
    const capability = LEASE_RENEW_CAPABILITY;
    const holder = await connect(handle, { assertion }, PROTOCOL_VERSION_MAX, [capability]);
    clients.push(holder);
    const expired = await connect(handle, { assertion: shortAssertion }, PROTOCOL_VERSION_MAX, [capability]);
    clients.push(expired);
    const sibling = await connect(handle, { assertion }, PROTOCOL_VERSION_MAX, [capability]);
    clients.push(sibling);
    const legacy = await connect(handle, { assertion });
    clients.push(legacy);
    const target = { nodeId: NODE_ID, sessionId: SESSION_ID };
    const initialGrant = await holder.request({ type: "lease.claim", requestId: "hold", ...target });
    assert.partialDeepStrictEqual(initialGrant, { type: "lease.granted", ownerId: OPERATOR_EMAIL, epoch: 1 });
    context.mock.timers.enable({ apis: ["Date"], now: start + 61_000 });
    for (const type of ["lease.renew", "lease.release"]) {
      assert.partialDeepStrictEqual(await expired.request({ type, requestId: `${type}-expired`, ...target, epoch: 1 }),
        { type: "error", code: "unauthorized" });
    }
    assert.equal(leases.heldLeases()[0]?.wireMessage.expiresAt, initialGrant.expiresAt);
    assert.partialDeepStrictEqual(await legacy.request({ type: "lease.claim", requestId: "legacy-claim", ...target }),
      { type: "lease.rejected", reason: "no-lease" });
    for (const type of ["lease.renew", "lease.release"]) {
      assert.partialDeepStrictEqual(await legacy.request({ type, requestId: `${type}-legacy`, ...target, epoch: 1 }),
        { type: "error", code: "unknown-message-type" });
    }
    assert.ok((holder.helloCapabilities() as string[]).includes(capability));
    assert.ok(!(legacy.helloCapabilities() as string[]).includes(capability));
    const stillHeld = await holder.request({ type: "lease.claim", requestId: "claim-without-epoch", ...target });
    assert.partialDeepStrictEqual(stillHeld, { type: "lease.granted", epoch: 1, expiresAt: initialGrant.expiresAt });
    const renewed = await holder.request({ type: "lease.renew", requestId: "renew", ...target, epoch: 1 });
    assert.partialDeepStrictEqual(renewed, { type: "lease.granted", epoch: 1, ownerId: OPERATOR_EMAIL });
    assert.ok(Date.parse(String(renewed.expiresAt)) > Date.parse(String(initialGrant.expiresAt)));
    const release = await holder.request({ type: "lease.release", requestId: "give-up", ...target, epoch: 1 });
    assert.partialDeepStrictEqual(release, { type: "lease.released", epoch: 1, reason: "released" });
    assert.deepEqual(await expired.replyTo("give-up"), release);
    assert.deepEqual(await sibling.replyTo("give-up"), release);
    assert.partialDeepStrictEqual(await holder.request({ type: "lease.renew", requestId: "after-release", ...target, epoch: 1 }),
      { type: "lease.rejected", reason: "no-lease" });
    const next = await holder.request({ type: "lease.claim", requestId: "hold-again", ...target });
    assert.partialDeepStrictEqual(next, { type: "lease.granted", epoch: 2 });
    for (const type of ["lease.renew", "lease.release"]) {
      assert.partialDeepStrictEqual(await holder.request({ type, requestId: `${type}-stale`, ...target, epoch: 1 }),
        { type: "lease.rejected", reason: "stale-owner", epoch: 2 });
    }
    assert.equal(leases.heldLeases()[0]?.wireMessage.expiresAt, next.expiresAt);
    assert.partialDeepStrictEqual(await holder.request({ type: "session.keys", requestId: "held-input", ...target, epoch: 1, data: "x" }),
      { type: "error", code: "stale-owner" });
    assert.deepEqual(port.writes, []);
    context.mock.timers.setTime(Date.parse(String(next.expiresAt)));
    const lastGrant = await holder.request({ type: "session.keys", requestId: "hold-last", ...target, epoch: 2, takeover: true, data: "x" });
    assert.partialDeepStrictEqual(lastGrant, { type: "lease.granted", ownerId: OPERATOR_EMAIL, epoch: 3 });
    const siblingClaim = await sibling.request({ type: "lease.claim", requestId: "sibling-current", ...target });
    assert.partialDeepStrictEqual(siblingClaim, { type: "lease.granted", ownerId: OPERATOR_EMAIL, epoch: 3 });
    assert.partialDeepStrictEqual(sibling.framesOfType("lease.released", "lease.granted").slice(-3), [
      { type: "lease.released", reason: "expired", epoch: 2 }, lastGrant, siblingClaim,
    ]);
    context.mock.timers.setTime(Date.parse(String(lastGrant.expiresAt)));
    assert.partialDeepStrictEqual(await holder.request({ type: "session.keys", requestId: "input-past-ttl", ...target, epoch: 3, data: "x" }),
      { type: "error", code: "no-lease" });
    assert.deepEqual(leases.heldLeases(), []);
    assert.deepEqual(sibling.framesOfType("lease.granted"), [initialGrant, next, lastGrant, siblingClaim]);
    assert.deepEqual(holder.framesOfType("lease.granted"), [initialGrant, stillHeld, renewed, next, lastGrant]);
    assert.deepEqual(holder.framesOfType("keys.accepted").map((frame) => frame.requestId), ["hold-last"]);
    assert.deepEqual(port.writes, ["keys:x"]);
    const renewalGrant = await holder.request({ type: "lease.claim", requestId: "hold-for-renewal", ...target });
    assert.partialDeepStrictEqual(renewalGrant, { type: "lease.granted", epoch: 4 });
    context.mock.timers.setTime(Date.parse(String(renewalGrant.expiresAt)));
    assert.partialDeepStrictEqual(await holder.request({ type: "lease.renew", requestId: "ttl-elapsed", ...target, epoch: 4 }),
      { type: "lease.rejected", reason: "no-lease" });
  } finally {
    context.mock.timers.reset();
    await Promise.all(clients.map((client) => closeWebSocket(client.socket)));
    await closeTestSidecar(handle);
    router.close();
    controller.close();
    harness.close();
  }
});

const BROWSER_LOOKALIKE_FIELDS = {
  origin: "browser",
  human: true,
  accessIdentity: OPERATOR_EMAIL,
  inputOrigin: "operator",
};

type Upgrade = Readonly<{
  name: string;
  access?: "configured" | "missing";
  credential: "token" | "assertion" | "empty";
  agentState: "unknown" | "waiting";
  expected: "refused" | "typed";
}>;

const UPGRADES: readonly Upgrade[] = [
  { name: "a token upgrade on a sidecar with Access configured", access: "configured", credential: "token", agentState: "waiting", expected: "refused" },
  { name: "an Access-verified upgrade without an operator email configured", access: "missing", credential: "assertion", agentState: "waiting", expected: "refused" },
  { name: "an Access-verified upgrade", access: "configured", credential: "assertion", agentState: "unknown", expected: "typed" },
  { name: "an Access-verified upgrade", access: "configured", credential: "assertion", agentState: "waiting", expected: "typed" },
  { name: "a token upgrade on a sidecar with no Access configured", credential: "token", agentState: "unknown", expected: "refused" },
  { name: "an empty upgrade on a sidecar with no password configured", credential: "empty", agentState: "unknown", expected: "refused" },
];

for (const upgrade of UPGRADES) {
void test(`${upgrade.name} ${upgrade.expected === "refused" ? "cannot" : "can"} type into ${upgrade.agentState === "unknown" ? "an unknown" : "a waiting"} agent through session.keys, session.input and occurrence.keys`, async () => {
  const keys = await buildAssertionKeys();
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const port = new FencedPort();
  const harness = createQuestionHarness();
  const inputHandler = createInputHandler(leases, port, { session: () => upgrade.agentState, agent: () => upgrade.agentState });
  const controller = new FeedLeaseRouterController(harness.consumer, leases, () => undefined, { inputHandler });
  const router = new MessageRouter({
    dispositions: controller.createDispositionTable(),
    nodeIdDefault: NODE_ID,
    onConnectionOpen: (context) => controller.openConnection(context),
    onConnectionClose: (context) => controller.closeConnection(context),
  });
  const handle = await startHandshakeTestSidecar(
    { ...sidecarConfig({ ...(upgrade.credential === "empty" ? {} : { authToken: VALID_TOKEN }), access: upgrade.access !== undefined }),
      ...(upgrade.access === "configured" ? { access: { ...sidecarConfig({ access: true }).access!, operatorEmail: OPERATOR_EMAIL } } : {}) },
    { accessKeySet: keys.keySet, onConnection: (connection) => router.onConnection(connection) },
  );
  let client: Client | undefined;
  try {
    client = await connect(handle, upgrade.credential === "token"
      ? { token: VALID_TOKEN }
      : upgrade.credential === "assertion" ? { assertion: await signOperatorAssertion(keys) } : {}, PROTOCOL_VERSION_MAX, [LEASE_RENEW_CAPABILITY]);
    const sessionLease = await client.request({ type: "lease.claim", requestId: "claim-session", nodeId: NODE_ID, sessionId: SESSION_ID });
    const occurrenceLease = await client.request({ type: "lease.claim", requestId: "claim-occurrence", nodeId: NODE_ID, occurrenceId: OCCURRENCE_ID });
    const claimType = upgrade.expected === "typed" ? "lease.granted" : "error";
    assert.equal(sessionLease.type, claimType);
    assert.equal(occurrenceLease.type, claimType);
    const session = { nodeId: NODE_ID, sessionId: SESSION_ID, epoch: sessionLease.epoch ?? 1 };
    const replies = [
      await client.request({ ...BROWSER_LOOKALIKE_FIELDS, type: "session.keys", requestId: "keys", ...session, data: "y" }),
      await client.request({ ...BROWSER_LOOKALIKE_FIELDS, type: "session.input", requestId: "input", ...session, data: "yes" }),
      await client.request({
        ...BROWSER_LOOKALIKE_FIELDS,
        type: "occurrence.keys",
        requestId: "occurrence",
        nodeId: NODE_ID,
        agentId: AGENT_ID,
        occurrenceId: OCCURRENCE_ID,
        epoch: occurrenceLease.epoch ?? 1,
        data: "n",
      }),
    ];

    if (upgrade.expected === "refused") {
      const message = upgrade.access === "missing" ? "Host has no operator email set" : "Operator sign-in required";
      for (const reply of [sessionLease, occurrenceLease, ...replies]) {
        assert.partialDeepStrictEqual(reply, { type: "error", code: "unauthorized", message }, String(reply.requestId));
      }
      assert.deepEqual(port.writes, [], "nothing typed by the automation connection");
    } else {
      assert.equal(replies[0]?.type, "keys.accepted");
      // The stub observer never shows the text, so input settles delivery-unconfirmed after writing.
      assert.notEqual(replies[1]?.code, "operator-session-required", JSON.stringify(replies[1]));
      assert.equal(replies[2]?.type, "keys.accepted");
      assert.deepEqual(port.writes, ["keys:y", "text:yes", "keys:n"]);
    }
  } finally {
    if (client !== undefined) {
      await closeWebSocket(client.socket);
    }
    await closeTestSidecar(handle);
    router.close();
    controller.close();
    harness.close();
  }
});
}

void test("only a live operator can send one text command to the listed launch", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-session-command-"));
  const records = new SenderIdentityStore({ path: join(root, "sender.sqlite") });
  const harness = createQuestionHarness();
  harness.source.open(1);
  harness.source.emit(agentList([rawAgent("a", { agent_status: "idle" })]));
  const target = harness.consumer.getRoster().find(({ message }) => message.sessionId === SESSION_ID)?.message;
  assert.ok(target);
  const leases = new LeaseRegistry({ ttlMs: 20_000, schedule: () => () => undefined });
  const writes: string[] = [];
  const commandDispatched = Promise.withResolvers<void>();
  const commandReceipt = Promise.withResolvers<void>();
  const authority = { dispatch: (_nodeId: string, _caller: unknown, _action: string, { text }: { text: string }) => {
    const settle = () => {
      writes.push("prompt:" + text);
      return { settlement: { outcome: "ok", result: { accepted: true, sessionCommand: "delivered" } } };
    };
    if (text !== "/compact") return { kind: "dispatched", settled: Promise.resolve(settle()) };
    commandDispatched.resolve();
    return { kind: "dispatched", settled: commandReceipt.promise.then(settle) };
  } } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
  const port = new RemoteInputPort({ authority, isConnectedFor: () => true, callDeadlineMs: TEST_HANG_CEILING_MILLISECONDS,
    capabilitiesFor: () => ["agent.prompt"], sessionCommandsFor: () => true });
  const inputHandler = new SessionInputHandler({ leases, port, occurrenceLocator: harness.consumer,
    locator: { locate: (nodeId, sessionId) => harness.consumer.locateSession(nodeId, sessionId) },
    observer: { readRecent: () => Promise.resolve("") }, deliveryTimeoutMs: 20, pollIntervalMs: 1, observationLines: 40 });
  const controller = new FeedLeaseRouterController(harness.consumer, leases, () => undefined, { inputHandler, sessionCommandRecords: records });
  const closed = Promise.withResolvers<void>();
  const router = new MessageRouter({ dispositions: controller.createDispositionTable(), nodeIdDefault: NODE_ID,
    onConnectionOpen: (connection) => controller.openConnection(connection), onConnectionClose: (connection) => { controller.closeConnection(connection); closed.resolve(); } });
  const keys = await buildAssertionKeys();
  const handle = await startHandshakeTestSidecar({ ...sidecarConfig({ authToken: VALID_TOKEN }),
    access: { teamDomain: ACCESS_TEAM_DOMAIN, audienceTag: ACCESS_AUDIENCE_TAG, operatorEmail: OPERATOR_EMAIL } },
  { accessKeySet: keys.keySet, onConnection: (connection) => router.onConnection(connection) });
  const clients: Client[] = [];
  try {
    const operator = await connect(handle, { assertion: await signOperatorAssertion(keys) });
    clients.push(operator);
    const service = await connect(handle, { token: VALID_TOKEN });
    clients.push(service);
    const command = { type: "session.prompt", requestId: "command-a", nodeId: NODE_ID, sessionId: SESSION_ID,
      occurrenceId: target.occurrenceId, epoch: 1, prompt: "/model  haiku ", sessionCommand: true, takeover: true };
    assert.partialDeepStrictEqual(await service.request({ ...command, requestId: "service-command" }), { type: "error", code: "unauthorized" });
    for (const [index, invalid] of [ { prompt: " /model" }, { prompt: "/model\n/clear" }, { prompt: "/model\x1b" },
      { attachments: [{ data: "AA==" }] }, { occurrenceId: "old-launch" } ].entries()) {
      assert.equal((await operator.request({ ...command, ...invalid, requestId: `invalid-${String(index)}` })).type, "error");
    }
    assert.deepEqual(writes, []);
    const firstInput = Promise.withResolvers<void>();
    const previous = inputHandler.runInAgentOrder(NODE_ID, undefined, target.occurrenceId, async () => {
      await firstInput.promise;
      writes.push("prior input");
    });
    try {
      operator.socket.send(JSON.stringify(command));
      await operator.request({ type: "hello", requestId: "while-prior-input", capabilities: [],
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX } });
      assert.deepEqual(writes, []);
    } finally { firstInput.resolve(); }
    await previous;
    await operator.replyTo(command.requestId, "prompt.delivered");
    operator.socket.send(JSON.stringify(command));
    operator.socket.send(JSON.stringify({ ...command, requestId: "command-b", prompt: "/clear" }));
    await operator.replyTo("command-b", "prompt.delivered");
    assert.deepEqual(writes, ["prior input", "prompt:/model  haiku ", "prompt:/clear"]);
    assert.equal(operator.framesOfType("prompt.delivered", "prompt.pending", "prompt.accepted").length, 2);
    operator.socket.send(JSON.stringify({ ...command, requestId: "command-disconnect", prompt: "/compact" }));
    await withTestDeadline(commandDispatched.promise, "command dispatched");
    await closeWebSocket(operator.socket);
    await withTestDeadline(closed.promise, "host observed the close");
    const reload = await connect(handle, { assertion: await signOperatorAssertion(keys) });
    clients.push(reload);
    assert.partialDeepStrictEqual(await reload.request(command), { type: "error", code: "delivery-unconfirmed" });
    const later = { ...command, requestId: "later-prompt", prompt: "/cost", sessionCommand: undefined };
    reload.socket.send(JSON.stringify(later));
    await reload.request({ type: "hello", requestId: "while-receipt-pending", capabilities: [],
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX } });
    assert.deepEqual(writes, ["prior input", "prompt:/model  haiku ", "prompt:/clear"]);
    commandReceipt.resolve();
    await reload.replyTo(later.requestId);
    assert.deepEqual(writes.slice(-2), ["prompt:/compact", "prompt:/cost"]);
    // A Gemini agent's model is switched by a restart, so no model command is ever typed to it.
    harness.source.emit(agentList([rawAgent("gemini", { agent_status: "idle", agent: "agy",
      agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: "gemini-session" } })]));
    const gemini = harness.consumer.getRoster().find(({ message }) => message.sessionId === "gemini-session")?.message;
    assert.ok(gemini);
    assert.partialDeepStrictEqual(await reload.request({ ...command, requestId: "gemini-model", sessionId: "gemini-session",
      occurrenceId: gemini.occurrenceId, prompt: "/session-model gemini-4-neon" }),
    { type: "error", code: "validation-failed", message: "Not supported" });
    assert.deepEqual(writes.slice(-2), ["prompt:/compact", "prompt:/cost"]);
  } finally {
    commandReceipt.resolve();
    await Promise.all(clients.map((client) => closeWebSocket(client.socket)));
    await closeTestSidecar(handle);
    router.close(); controller.close(); harness.close(); records.close();
    await rm(root, { recursive: true, force: true });
  }
});

void test("a session command reports a launch that changed while waiting", async () => {
  const leases = new LeaseRegistry({ ttlMs: 20_000, schedule: () => () => undefined });
  const port = new FencedPort();
  const input = createInputHandler(leases, port, { session: () => "waiting", agent: () => "waiting" }, SESSION_ID);
  const lease = leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, OPERATOR_EMAIL, "hold");
  assert.equal(lease.type, "lease.granted");
  const prior = Promise.withResolvers<void>();
  const waiting = input.runInAgentOrder(NODE_ID, SESSION_ID, OCCURRENCE_ID, () => prior.promise);
  let launch = "listed";
  const command = input.handleClientMessage({ type: "session.prompt", nodeId: NODE_ID, sessionId: SESSION_ID,
    requestId: "launch-changed", occurrenceId: OCCURRENCE_ID, epoch: lease.epoch, prompt: "/clear", sessionCommand: true }, OPERATOR_EMAIL,
  undefined, undefined, undefined, "operator", undefined, undefined, undefined,
  { receiptOnly: true, idleEmpty: { claudeSessionId: SESSION_ID, sessionCommand: true }, canDispatch: () => launch === "listed" });
  launch = "replacement";
  prior.resolve();
  await waiting;
  assert.partialDeepStrictEqual(await command, { type: "error", code: "not-found", message: "Agent session changed" });
  assert.deepEqual(port.writes, []);
});

void test("a model switch's reasons reach the page in their own words", async () => {
  for (const [sessionCommand, message] of [["default-changed", "Default model changed"], ["default-unchecked", "Default model not checked"],
    ["not-in-menu", "Not in the model menu"]] as const) {
    const leases = new LeaseRegistry({ ttlMs: 20_000, schedule: () => () => undefined });
    const authority = { dispatch: () => ({ kind: "dispatched",
      settled: Promise.resolve({ settlement: { outcome: "ok", result: { accepted: true, sessionCommand } } }) }),
    } as unknown as ConstructorParameters<typeof RemoteInputPort>[0]["authority"];
    const port = new RemoteInputPort({ authority, isConnectedFor: () => true, callDeadlineMs: TEST_HANG_CEILING_MILLISECONDS,
      capabilitiesFor: () => ["agent.prompt", "agent.command.proof"], sessionCommandsFor: () => true });
    const input = createInputHandler(leases, port, { session: () => "waiting", agent: () => "waiting" }, SESSION_ID);
    const lease = leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, OPERATOR_EMAIL, "hold");
    assert.equal(lease.type, "lease.granted");
    const reply = await input.handleClientMessage({ type: "session.prompt", nodeId: NODE_ID, sessionId: SESSION_ID,
      requestId: "switch", occurrenceId: OCCURRENCE_ID, epoch: lease.epoch, prompt: "/session-model opus", sessionCommand: true }, OPERATOR_EMAIL,
    undefined, undefined, undefined, "operator", undefined, undefined, undefined,
    { receiptOnly: true, idleEmpty: { claudeSessionId: SESSION_ID, sessionCommand: true }, canDispatch: () => true });
    assert.partialDeepStrictEqual(reply, { type: "error", code: "validation-failed", message });
  }
});
