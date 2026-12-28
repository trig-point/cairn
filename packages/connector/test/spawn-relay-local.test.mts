import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, connect, type Socket } from "node:net";
import { once } from "node:events";
import { createHmac, randomUUID } from "node:crypto";
import { HerdrDaemonClientError } from "@cairn/herdr-client";
import { withSharedPowerShell } from "@cairn/host-service";
import { resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import { startAttemptsPath, StartAttempts } from "../src/actions/start-attempts.ts";
import { authenticateLocalClient, deriveLaneStartKey, readLocalLine } from "../src/local-socket.ts";
import { startSpawnRelayListener, requestSpawnRelay } from "../src/spawn-relay.ts";
import { askAgentRestarts, requestSpawnReadiness } from "../src/spawn-relay-client.ts";
import { FleetConnector } from "../src/connector.ts";
import { createAgentIdentities } from "../src/agent-identity-runtime.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { makePrivateFixtureDirectory, privateFixtureTest, setFixturePrivacy } from "./support/native-private-fixture.mts";
const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
const secret = "test-machine-secret";
const request = { relay: 1 as const, nodeId: "other", name: "lane", kind: "claude" as const, workingDirectory: "/work", oneShot: false, firstPrompt: "CANARY-PRIVATE-PROMPT" };

void test("an older local connector receives only the readiness probe", options, async () => {
  for (const destroy of [false, true]) await expectOldConnectorRefusal(destroy);
});

async function expectOldConnectorRefusal(destroy: boolean) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c6280-"));
  const path = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, root).socketPath;
  const key = deriveLaneStartKey(secret);
  const heard = Promise.withResolvers<unknown>();
  const server = createServer(socket => {
    void authenticateLocalClient(socket, key).then(() => readLocalLine(socket, 1024)).then(line => {
      heard.resolve(JSON.parse(line));
      if (destroy) socket.destroy();
      else socket.end();
    }, error => { heard.reject(error); socket.destroy(); });
  });
  server.listen(path);
  await once(server, "listening");
  try {
    const { firstPrompt, ...target } = request;
    void firstPrompt;
    const receipt = await requestSpawnRelay(path, key, { ...target, startOnly: true, requestId: "caller", oneShot: false });
    assert.deepEqual(await heard.promise, { type: "lane.canary.ready" });
    assert.partialDeepStrictEqual(receipt, { outcome: "start-only", code: "start-only-unsupported", dispatch: "not dispatched" });
  } finally { server.close(); await once(server, "close"); await rm(root, { recursive: true }); }
}

type StartupFixture = {
  namedPipe?: boolean;
  corruptIdentities?: boolean;
  socketIdentity?: string | null;
  daemonFailure?: Error;
  store?: "held" | "unreadable";
  stopDuringIdentityRead?: boolean;
};

async function readStartupCheck(signal: AbortSignal, fixture: StartupFixture = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c6268-"));
  const socketPath = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, root).socketPath;
  const key = deriveLaneStartKey(secret);
  const path = join(root, "agent-identities.json");
  if (fixture.corruptIdentities) await writeFile(path, "invalid json");
  if (fixture.store === "unreadable") await mkdir(startAttemptsPath(root, "test"));
  if (fixture.store === "held") {
    const attempts = new StartAttempts(root, "test");
    try { assert.equal(attempts.holdSource("test-move"), true); }
    finally { attempts.close(); }
  }
  const unexpected = (): never => { throw new Error("The startup check opened an agent session"); };
  const identities = createAgentIdentities({ path, herdrSession: "test", startCodexThreadServer: unexpected, startMuseSessionServer: unexpected,
    onDiagnostic: () => undefined, timer: { setTimeout: unexpected, clearTimeout: unexpected } });
  const calls: unknown[][] = [];
  const connector: FleetConnector = new FleetConnector({
    credential: { nodeId: "test", secret }, uplinkUrl: "memory://sidecar",
    daemon: { clientSocketPath: fixture.namedPipe ? "//./pipe/herdr-test" : join(root, "herdr.sock"), protocolVersion: 22,
      forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 65_536 },
    session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 65_536,
      reobserveBudget: 4, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
    feedSource: { nodeId: "test", subscribe: unexpected },
    reconnectInitialDelayMs: 1_000, reconnectMaxDelayMs: 1_000,
    agentIdentities: { ...identities, port: { ...identities.port, read: async () => {
      const result = await identities.port.read();
      if (fixture.stopDuringIdentityRead) await connector.stop();
      return result;
    } } },
    startAttemptStateRoot: root, daemonClient: {
      readSocketIdentity: () => fixture.socketIdentity === null ? undefined : fixture.socketIdentity ?? "filesystem-socket",
      request: (nodeId, method, _params, expected) => {
        calls.push([nodeId, method, expected]);
        return fixture.daemonFailure === undefined ? Promise.resolve({ agents: [] }) : Promise.reject(fixture.daemonFailure);
      },
    },
  });
  const listener = await startSpawnRelayListener({ socketPath, key, relay: unexpected, checkSpawnReadiness: () => connector.checkSpawnReadiness() });
  try {
    const reply = await requestSpawnReadiness(socketPath, key, signal);
    return { reply, calls };
  } finally {
    await listener.close();
    await connector.stop();
    await rm(root, { recursive: true });
  }
}

void test("a failed spawn self-check blocks ready and names the agent identities check", options, async ({ signal }) => {
  const { reply } = await readStartupCheck(signal, { corruptIdentities: true });
  assert.deepEqual(reply, { ready: false, reason: "Agent identities unavailable" });
});

void test("a passing spawn self-check reports ready", options, async ({ signal }) => {
  const { reply } = await readStartupCheck(signal);
  assert.deepEqual(reply, { ready: true });
});

void test("connector shutdown during the identity read refuses spawn readiness", options, async ({ signal }) => {
  const { reply } = await readStartupCheck(signal, { stopDuringIdentityRead: true });
  assert.deepEqual(reply, { ready: false, reason: "Spawn executor unavailable" });
});

void test("a Windows pipe without a socket identity passes when the daemon answers", options, async ({ signal }) => {
  const { reply, calls } = await readStartupCheck(signal, { namedPipe: true, socketIdentity: null });
  assert.deepEqual(reply, { ready: true });
  assert.deepEqual(calls, [["test", "agent.list", "agent_list"]]);
});

const startupRefusal = (fixture: StartupFixture, reason: string) => async ({ signal }: TestContext) => {
  const { reply } = await readStartupCheck(signal, fixture);
  assert.deepEqual(reply, { ready: false, reason });
};

void test("a non-pipe Herdr socket without an identity refuses spawn readiness", options,
  startupRefusal({ socketIdentity: null }, "Herdr socket identity unavailable"));
void test("a Herdr named pipe with an expired agent list request refuses spawn readiness", options,
  startupRefusal({ namedPipe: true, socketIdentity: null, daemonFailure: new HerdrDaemonClientError("deadline-exceeded", "agent.list deadline exceeded") },
    "Herdr daemon check failed"));
void test("a start hold refuses spawn readiness", options,
  startupRefusal({ store: "held" }, "Starts are held"));
void test("an unopenable start-attempt store refuses spawn readiness", options,
  startupRefusal({ store: "unreadable" }, "Start attempts unavailable"));

void test("the client deadline reports uncertainty after sending once", options, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c2833-"));
  const path = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, root).socketPath;
  const controller = new AbortController();
  let observed!: () => void;
  const received = new Promise<void>(resolveReceived => { observed = resolveReceived; });
  let calls = 0;
  let deadlineMilliseconds: number | undefined;
  const listener = await startSpawnRelayListener({ socketPath: path, key: deriveLaneStartKey(secret), relay: () => { calls++; observed(); return new Promise(() => undefined); } });
  try {
    const reply = requestSpawnRelay(path, deriveLaneStartKey(secret), request, milliseconds => { deadlineMilliseconds = milliseconds; return controller.signal; });
    await received;
    assert.equal(deadlineMilliseconds, 180_000);
    controller.abort();
    assert.deepEqual(await reply, { relay: 1, outcome: "delivery-unconfirmed" });
    assert.equal(calls, 1);
  } finally { await listener.close(); await rm(root, { recursive: true }); }
});

void test("an expired reply deadline closes the peer without reporting a reply", options, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c2833-"));
  const path = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, root).socketPath;
  const deadlines: number[] = [];
  const listener = await startSpawnRelayListener({ socketPath: path, key: deriveLaneStartKey(secret),
    relay: () => Promise.resolve({ relay: 1, outcome: "refused", code: "not-used" }),
    deadlineSignal(milliseconds) {
      deadlines.push(milliseconds);
      const controller = new AbortController();
      if (milliseconds === 5_000) controller.abort();
      return controller.signal;
    },
  });
  try {
    assert.deepEqual(await requestSpawnRelay(path, deriveLaneStartKey(secret), request), { relay: 1, outcome: "delivery-unconfirmed" });
    assert.deepEqual(deadlines, [10_000, 5_000]);
  } finally { await listener.close(); await rm(root, { recursive: true }); }
});
void test("mutual authentication carries one real socket request and refuses a wrong key without relaying", options, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c2833-"));
  const path = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, root).socketPath;
  const seen: unknown[] = [];
  const listener = await startSpawnRelayListener({ socketPath: path, key: deriveLaneStartKey(secret), relay: value => { seen.push(value); return Promise.resolve({ relay: 1, outcome: "refused", code: "unknown-machine" }); } });
  try {
    assert.deepEqual(await requestSpawnRelay(path, deriveLaneStartKey(secret), request), { relay: 1, outcome: "refused", code: "unknown-machine" });
    assert.deepEqual(await requestSpawnRelay(path, deriveLaneStartKey(secret), { ...request, profile: {} }),
      { relay: 1, outcome: "refused", code: "profile-missing" });
    assert.deepEqual(await requestSpawnRelay(path, deriveLaneStartKey(secret), { ...request, profile: { identity: "malformed" as const } }),
      { relay: 1, outcome: "refused", code: "profile-malformed" });
    await assert.rejects(requestSpawnRelay(path, deriveLaneStartKey("wrong"), request), /local-auth-server-proof/);
    assert.deepEqual(seen, [request]);
  } finally { await listener.close(); await rm(root, { recursive: true }); }
});
void test("a squatter receives no request bytes and cannot fabricate success", options, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c2833-"));
  const path = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, root).socketPath;
  let received = "";
  const server = createServer(socket => socket.on("data", data => { received += data.toString(); socket.end('ready\n'); }));
  server.listen(path); await once(server, "listening");
  try { await assert.rejects(requestSpawnRelay(path, deriveLaneStartKey(secret), request), /local-auth/); assert.equal(received.includes(request.firstPrompt), false); }
  finally { server.close(); await once(server, "close"); await rm(root, { recursive: true }); }
});
void test("the local relay sends a director replay in the original CLI role format", options, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c2833-"));
  const path = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, root).socketPath;
  const key = deriveLaneStartKey(secret);
  const replay = { relay: 1, outcome: "placement", status: "replay", result: {
    nodeId: "other", agentId: "agent", name: "agent", occurrenceId: "launch", paneId: "pane", sessionId: "session",
    role: "director", parentAgentId: "parent", parentRef: { kind: "name", node: "other", value: "parent" },
  } } as const;
  const listener = await startSpawnRelayListener({ socketPath: path, key, relay: () => Promise.resolve(replay) });
  try {
    const reply = await requestSpawnRelay(path, key, { ...request, nodeId: undefined, placement: {
      mode: "explicit", nodeId: request.nodeId, version: "1", startId: "22222222-2222-4222-8222-222222222222",
    } } as const);
    assert.equal(reply.outcome, "placement");
    assert.equal(reply.status, "replay");
    assert.deepEqual([reply.result?.role, reply.result?.parentAgentId, reply.result?.parentRef], ["orchestrator", null, undefined]);
    assert.equal(reply.result?.agentId, replay.result.agentId);
  } finally { await listener.close(); await rm(root, { recursive: true }); }
});
void test("fresh nonces reject reflected and replayed client proofs", options, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c2833-"));
  const path = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, root).socketPath;
  const key = deriveLaneStartKey(secret);
  const results: Promise<void>[] = [];
  const server = createServer(socket => { socket.on("error", () => undefined); results.push(authenticateLocalClient(socket, key).finally(() => socket.destroy())); });
  server.listen(path); await once(server, "listening");
  async function challenge(): Promise<{ socket: Socket; fields: string[] }> {
    const socket = connect(path); socket.on("error", () => undefined); await once(socket, "connect");
    socket.write(`cairn-lane-start-v1 client ${"ab".repeat(32)}\n`);
    return { socket, fields: (await readLocalLine(socket, 1024)).split(" ") };
  }
  try {
    const first = await challenge();
    const proof = createHmac("sha256", key).update(`cairn-lane-start-v1\nclient\n${"ab".repeat(32)}\n${first.fields[2]}`).digest("hex");
    first.socket.write(`client-proof ${first.fields[3]}\n`);
    assert.ok(results[0]);
    await assert.rejects(results[0], /local-auth-client-proof/);
    const second = await challenge();
    assert.notEqual(first.fields[2], second.fields[2]);
    second.socket.write(`client-proof ${proof}\n`);
    assert.ok(results[1]);
    await assert.rejects(results[1], /local-auth-client-proof/);
  } finally { server.close(); await once(server, "close"); await rm(root, { recursive: true }); }
});
void privateFixtureTest("unsafe credential and state paths are refused before the relay key is used", options, async () => {
  const { loadSpawnRelayKey } = await import("../src/spawn-relay.ts");
  const { writeFile } = await import("node:fs/promises");
  const root = await makePrivateFixtureDirectory("c2833-");
  const path = join(root, "credential.json");
  try {
    await writeFile(path, JSON.stringify({ nodeId: "machine", secret }), { mode: 0o644 });
    await setFixturePrivacy(path, "file", false);
    await assert.rejects(loadSpawnRelayKey(path, root), /spawn-relay-private-path-required/);
    await setFixturePrivacy(path, "file", true);
    await setFixturePrivacy(root, "directory", false);
    await assert.rejects(loadSpawnRelayKey(path, root), /spawn-relay-private-path-required/);
  } finally { await rm(root, { recursive: true }); }
});
void privateFixtureTest("key loading refuses a redirected ancestor while accepting a private credential", options, async () => {
  const { loadSpawnRelayKey } = await import("../src/spawn-relay.ts");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const root = await makePrivateFixtureDirectory("c2833-");
  try {
    await mkdir(join(root, "private"), { mode: 0o700 });
    await setFixturePrivacy(join(root, "private"), "directory", true);
    await writeFile(join(root, "private", "key.json"), JSON.stringify({ nodeId: "machine", secret }), { mode: 0o600 });
    await setFixturePrivacy(join(root, "private", "key.json"), "file", true);
    assert.deepEqual(await loadSpawnRelayKey(join(root, "private", "key.json"), join(root, "private")), deriveLaneStartKey(secret));
    await linkDirectory(root, join(root, "alias"));
    await assert.rejects(loadSpawnRelayKey(join(root, "alias", "private", "key.json"), join(root, "alias", "private")), /spawn-relay-private-path-required/);
    await writeFile(join(root, "private", "key.json"), "PRIVATE-CANARY-invalid-json");
    await assert.rejects(loadSpawnRelayKey(join(root, "private", "key.json"), join(root, "private")), /spawn-relay-credential-invalid/);
    // What a program outside the connector is told about a gateways move, with the same private key.
    const { askGatewaysMoving, hostSaysGatewaysMove } = await import("../src/gateway-move.ts");
    const stateRoot = join(root, "private");
    await writeFile(join(stateRoot, "key.json"), JSON.stringify({ nodeId: "machine", secret }));
    const connector = { uplink: { credentialPath: join(stateRoot, "key.json") }, paths: { stateRoot } } as unknown as Parameters<typeof askGatewaysMoving>[0];
    const failures: unknown[] = [];
    const ask = (signal?: AbortSignal) => askGatewaysMoving(connector, signal, (error) => failures.push(error));
    assert.equal(await ask(), "no answer", "no connector running");
    assert.equal(await hostSaysGatewaysMove(connector), false, "no connector running");
    // Without a listener the key isn't even looked for, as that starts PowerShell on Windows.
    await askGatewaysMoving({ ...connector, uplink: { ...connector.uplink, credentialPath: join(stateRoot, "missing.json") } }, undefined, (error) => failures.push(error));
    assert.partialDeepStrictEqual(failures.at(-1), { syscall: "connect" });
    let moving = true, hostSays = true;
    const listener = await startSpawnRelayListener({ socketPath: resolveSpawnRelaySocketPath(stateRoot), key: deriveLaneStartKey(secret),
      relay: () => Promise.reject(new Error("unused")), gatewaysMoving: () => moving, hostSaysMoving: () => hostSays });
    try {
      assert.deepEqual([await ask(), await hostSaysGatewaysMove(connector)], ["moving", true]);
      // On Windows the key is read in the session that a command has open anyway.
      let starts = 0;
      assert.equal(await withSharedPowerShell(() => hostSaysGatewaysMove(connector), { report: (report) => { starts = report.starts; } }), true);
      assert.equal(starts, process.platform === "win32" ? 1 : 0);
      hostSays = false;
      assert.deepEqual([await ask(), await hostSaysGatewaysMove(connector)], ["moving", false], "the host is away");
      moving = false;
      assert.equal(await ask(), "not moving");
      const reason = new Error("over");
      assert.equal(await ask(AbortSignal.abort(reason)), "no answer");
      assert.equal(failures.at(-1), reason, "the limit ends the whole question");
    } finally { await listener.close(); }
  } finally { await rm(root, { recursive: true }); }
});
void test("a lost reply after a request reports uncertainty without resending", options, async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c2833-"));
  const path = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, root).socketPath;
  let calls = 0;
  const listener = await startSpawnRelayListener({ socketPath: path, key: deriveLaneStartKey(secret), relay: () => { calls++; return Promise.reject(new Error("reply-lost")); } });
  try {
    assert.deepEqual(await requestSpawnRelay(path, deriveLaneStartKey(secret), request), { relay: 1, outcome: "delivery-unconfirmed" });
    assert.equal(calls, 1);
  } finally { await listener.close(); await rm(root, { recursive: true }); }
});

// On Windows this request needs the PowerShell-backed private pipe, which would add a start to this file.
void test("the local not-back request answers with the list and its reasons", { ...options, skip: process.platform === "win32" }, async ({ signal }) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c6878-"));
  const path = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, root).socketPath;
  const key = deriveLaneStartKey(secret);
  const listed = { state: "listed" as const, since: "2026-12-24T12:00:00.000Z", entries: [{
    cairnAgentId: "7b0e3c1a-4d5f-4a6b-8c7d-000000000001", name: "lane-1", kind: "claude" as const, paneId: "w1:p1", reason: "start refused", working: false,
  }] };
  const listener = await startSpawnRelayListener({ socketPath: path, key,
    relay: () => Promise.reject(new Error("no relay")), agentRestarts: () => Promise.resolve(listed) });
  try { assert.deepEqual(await askAgentRestarts(path, key, signal), { state: "answered", result: listed }); }
  finally { await listener.close(); await rm(root, { recursive: true, force: true }); }
});

void test("an installer can tell an answer, still waiting and no answer apart", { ...options, skip: process.platform === "win32" }, async ({ signal }) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c6961-"));
  const path = socketFixtureAddress(process.platform, `${randomUUID().slice(0, 8)}.sock`, root).socketPath;
  const key = deriveLaneStartKey(secret);
  const off = { state: "off" as const };
  try {
    for (const [agentRestarts, expected] of [
      [() => Promise.resolve(off), { state: "answered", result: off }],
      [() => Promise.resolve({ state: "waiting" as const }), { state: "waiting" }],
      [undefined, { state: "no-answer" }],
      [() => Promise.reject(new Error("store unread")), { state: "no-answer" }],
    ] as const) {
      const listener = await startSpawnRelayListener({ socketPath: path, key, relay: () => Promise.reject(new Error("no relay")),
        ...(agentRestarts === undefined ? {} : { agentRestarts }) });
      try {
        const answer = await askAgentRestarts(path, key, signal);
        assert.deepEqual(answer.state === "no-answer" ? { state: answer.state } : answer, expected);
      } finally { await listener.close(); }
    }
    assert.equal((await askAgentRestarts(path, key, signal)).state, "no-answer");
    const unread = await startSpawnRelayListener({ socketPath: path, key, relay: () => Promise.reject(new Error("no relay")),
      agentRestarts: () => Promise.reject(new Error("store unread")) });
    try { assert.match(JSON.stringify(await askAgentRestarts(path, key, signal)), /not-back list unread.*store unread/u); }
    finally { await unread.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
