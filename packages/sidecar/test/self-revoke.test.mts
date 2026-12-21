import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { ConfigPublicationError, nodeConfigWriteOperations, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import {
  CONNECTOR_PROTOCOL_VERSION,
  FLEET_REFUSAL_HEADER,
  SELF_REVOKE_DEADLINE_MS,
  SELF_REVOKE_RECEIPT_HEADER,
  SELF_REVOKE_REQUEST_HEADER,
  machineSubprotocols,
  parseMachineCredential,
  parseSelfRevokeReceipt,
  serializeFrame,
} from "@cairn/contract/fleet";
import { WebSocket } from "ws";
import { createWindowsConfigWriteOperations, tryTakeRunLock } from "@cairn/host-service";
import { fleetRegistryRows } from "../src/compose.ts";
import { createSelfRevokeHandler } from "../src/connector-uplink/self-revoke.ts";
import { machineSecretHash, MemoryRevocationStore, RevocableMachineRegistry } from "../src/connector-uplink/registry.ts";
import { MachineRegistryReloader, type FleetReloadEffects, type MachineRegistryRow } from "../src/connector-uplink/registry-reload.ts";
import { readExactReloadConfig } from "../src/connector-uplink/registry-reload-report.ts";
import { INDETERMINATE_COMMIT_MARKER } from "../src/connector-uplink/revocation-store.ts";
import { privateTempDirectory } from "./private-file-fixtures.mts";
import { openUplinkSocket, startUplink, type ResourceRegistrar } from "./connector-uplink-harness.mts";
import { awaitUplinkOperation, waitForUplinkCondition } from "./connector-uplink-test-deadline.mts";

const SECRET = randomBytes(24).toString("base64url");
const OTHER_SECRET = randomBytes(24).toString("base64url");
type ConfigFixture = { sidecar: { fleet: { machines: MachineRegistryRow[] } } };

async function readConfig(path: string): Promise<ConfigFixture> { return JSON.parse(await readFile(path, "utf8")) as ConfigFixture; }

async function world(options: { nodeId?: string; gateway?: boolean; effects?: FleetReloadEffects; onPublished?: () => Promise<void>; failCommit?: boolean } = {}) {
  const root = await privateTempDirectory(join(await realpath(tmpdir()), "cairn-self-revoke-"));
  const nodeId = options.nodeId ?? "member-a";
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const paths = resolveHostInstallPaths(environment, nodeId);
  const config = buildInstallConfig({ role: "host", nodeId: "host", browserOrigin: "http://localhost", tunnelName: "cairn", environment });
  const row = { nodeId, credentialPath: paths.credentialPath };
  config.sidecar.fleet!.machines = [row];
  if (options.gateway) config.modelRelay = { bindHost: "127.0.0.1", port: 8080, gatewayNodeId: nodeId, balancers: ["claude"] };
  await mkdir(join(root, "state", "cairn", "credentials"), { recursive: true, mode: 0o700 });
  await mkdir(join(root, "config", "cairn"), { recursive: true, mode: 0o700 });
  await chmod(join(root, "state", "cairn"), 0o700);
  await chmod(join(root, "config", "cairn"), 0o700);
  await writeFile(paths.configPath, JSON.stringify(config), { mode: 0o600 });
  await writeFile(row.credentialPath, JSON.stringify({ nodeId, secret: SECRET }), { mode: 0o600 });
  await writeFile(join(root, "state", "cairn", "credentials", "member-b.json"), JSON.stringify({ nodeId: "member-b", secret: OTHER_SECRET }), { mode: 0o600 });
  await writeFile(paths.recordPath, JSON.stringify({ version: 1, admissions: [{ nodeId, secretHash: machineSecretHash(SECRET), phase: "applied", blocking: false }] }), { mode: 0o600 });
  await readExactReloadConfig(environment);
  const registry = new RevocableMachineRegistry();
  const memory = new MemoryRevocationStore();
  const store = { read: () => memory.read(), commit: async (snapshot: Parameters<typeof memory.commit>[0]) => {
    if (snapshot.generation > 1 && options.failCommit) throw new Error(INDETERMINATE_COMMIT_MARKER);
    await memory.commit(snapshot);
  } };
  const effects: FleetReloadEffects = options.effects ?? { removeMachine() {}, closeRevokedLegs() {}, addMachine() {} };
  const diagnostics: unknown[] = [];
  const writeFailures: string[] = [];
  const reloader = new MachineRegistryReloader({ registry, store, effects, readCredential: async (path) => parseMachineCredential(JSON.parse(await readFile(path, "utf8")) as unknown), onDiagnostic: (message, error) => diagnostics.push([message, error]), ...(options.onPublished === undefined ? {} : { onPublished: options.onPublished }) });
  const rows = (value: Parameters<typeof fleetRegistryRows>[0]) => fleetRegistryRows(value, () => {});
  await reloader.reload([row]);
  const run = (changes: Partial<Parameters<typeof createSelfRevokeHandler>[0]> = {}) => createSelfRevokeHandler({
    environment, registry, reloader, rows, seal() {}, diagnostic: (error) => diagnostics.push(error), ...recordingWindowsWrites(writeFailures), ...changes,
  });
  const request = (changes: { generation?: number; reply?: (result: unknown) => void } = {}) => ({
    nodeId, credentialGeneration: changes.generation ?? registry.snapshot.admitted[0]!.credentialGeneration,
    recordCommit() {}, reply: changes.reply ?? (() => {}),
  });
  return { root, nodeId, paths, row, environment, registry, reloader, run, request, diagnostics, writeFailures };
}

/** On Windows, the writer the handler would make, keeping each failure's text so an assertion can say why a write refused. */
function recordingWindowsWrites(failures: string[]): { writeOperations?: ConfigWriteOperations } {
  if (process.platform !== "win32") return {};
  const operations = createWindowsConfigWriteOperations();
  const describe = (error: unknown): string => error instanceof Error ? `${error.message}${error.cause === undefined ? "" : ` (${describe(error.cause)})`}` : String(error);
  return { writeOperations: Object.fromEntries(Object.entries(operations).map(([name, value]) => [name, typeof value !== "function" ? value
    : async (...parameters: unknown[]) => {
      try { return await (value as (...values: unknown[]) => Promise<unknown>).apply(operations, parameters); }
      catch (error) { failures.push(`${name}: ${describe(error)}`); throw error; }
    }])) as ConfigWriteOperations };
}

function whyRefused(root: { diagnostics: unknown[]; writeFailures: string[] }): string {
  return JSON.stringify({ writeFailures: root.writeFailures, diagnostics: root.diagnostics.map(String) });
}

void test("self-revoke removes only the requester and replies after commit, unlock, then effects", async () => {
  const order: string[] = [];
  const root = await world({ effects: { removeMachine: () => { order.push("remove"); }, closeRevokedLegs: () => { order.push("close"); }, addMachine() {} } });
  try {
    order.length = 0;
    const config = await readConfig(root.paths.configPath);
    config.sidecar.fleet.machines.push({ nodeId: "member-b", credentialPath: join(root.root, "state", "cairn", "credentials", "member-b.json") });
    await writeFile(root.paths.configPath, JSON.stringify(config), { mode: 0o600 });
    const handler = root.run();
    let unlockProbe: ReturnType<typeof tryTakeRunLock> | undefined;
    await handler(root.request({ reply: () => {
      assert.equal(root.registry.resolve(SECRET).kind, "revoked");
      order.push("reply");
      unlockProbe = tryTakeRunLock(root.paths.lockPath);
      throw new Error("reply send failed");
    } }));
    assert.equal(root.diagnostics.some((entry) => String(entry).includes("reply send failed")), true, whyRefused(root));
    assert.ok(unlockProbe);
    const unlocked = await unlockProbe;
    assert.equal(unlocked.kind, "held");
    if (unlocked.kind === "held") unlocked.lock.release();
    assert.deepEqual((await readConfig(root.paths.configPath)).sidecar.fleet.machines.map((item) => item.nodeId), ["member-b"]);
    assert.deepEqual(order, ["reply", "remove", "close"]);
  } finally { await rm(root.root, { recursive: true, force: true }); }
});

void test("role checks precede lock busy, and busy leaves config unchanged", async () => {
  const root = await world();
  try {
    const before = await readFile(root.paths.configPath, "utf8");
    const held = await tryTakeRunLock(root.paths.lockPath, "cairn admit");
    assert.equal(held.kind, "held");
    try {
      let result: unknown;
      await root.run()(root.request({ reply: (value) => { result = value; } }));
      assert.partialDeepStrictEqual(result, {
        kind: "refused", reason: "lock-busy", holder: { pid: process.pid, command: "cairn admit" },
      });
      const { holder } = result as { holder: { acquiredAt: string } };
      assert.equal(new Date(holder.acquiredAt).toISOString(), holder.acquiredAt);
      assert.ok(root.diagnostics.includes(`Member revoke lock-busy: PID ${process.pid}, cairn admit, since ${holder.acquiredAt}`));
    } finally { held.lock.release(); }
    for (const [options, reason] of [[{ nodeId: "host" }, "self"], [{ gateway: true }, "gateway-role"]] as const) {
      const restricted = await world(options);
      try {
        const held = await tryTakeRunLock(restricted.paths.lockPath);
        assert.equal(held.kind, "held");
        try {
          let refusal: unknown;
          await restricted.run()(restricted.request({ reply: (value) => { refusal = value; } }));
          assert.deepEqual(refusal, { kind: "refused", reason });
        } finally { held.lock.release(); }
      } finally { await rm(restricted.root, { recursive: true, force: true }); }
    }
    assert.equal(await readFile(root.paths.configPath, "utf8"), before);
  } finally { await rm(root.root, { recursive: true, force: true }); }
});

void test("stale and pending requests do not write; indeterminate commit seals and is unconfirmed", async () => {
  const root = await world();
  try {
    const before = await readFile(root.paths.configPath, "utf8");
    let stale: unknown;
    await root.run()(root.request({ generation: 99, reply: (value) => { stale = value; } }));
    assert.deepEqual(stale, { kind: "refused", reason: "validation" });
    assert.equal(await readFile(root.paths.configPath, "utf8"), before);
    await writeFile(root.paths.recordPath, JSON.stringify({ version: 1, admissions: [{ blocking: true, phase: "intent" }] }), { mode: 0o600 });
    let pending: unknown;
    await root.run()(root.request({ reply: (value) => { pending = value; } }));
    assert.deepEqual(pending, { kind: "refused", reason: "validation" });
    await writeFile(root.paths.recordPath, JSON.stringify({ version: 1, admissions: [] }), { mode: 0o600 });
    const failing = await world({ failCommit: true });
    try {
      let sealed = false;
      let unconfirmed: unknown;
      await failing.run({ seal: () => { sealed = true; } })(failing.request({ reply: (value) => { unconfirmed = value; } }));
      assert.equal(sealed, true, whyRefused(failing));
      assert.deepEqual(unconfirmed, { kind: "unconfirmed" });
      assert.equal((await readConfig(failing.paths.configPath)).sidecar.fleet.machines.length, 0);
    } finally { await rm(failing.root, { recursive: true, force: true }); }
  } finally { await rm(root.root, { recursive: true, force: true }); }
});

void test("a refused config write refuses before reload and an unconfirmed one seals and is unconfirmed", async () => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const root = await world();
    try {
      const before = await readFile(root.paths.configPath, "utf8");
      const writeOperations = { ...nodeConfigWriteOperations, async commitReplacing(source: string, target: string) {
        if (outcome === "unconfirmed") await nodeConfigWriteOperations.commitReplacing(source, target);
        throw new ConfigPublicationError(outcome, `${outcome}: move at ${target}`);
      } };
      let sealed = false;
      let reply: unknown;
      await root.run({ writeOperations, seal: () => { sealed = true; } })(root.request({ reply: (value) => { reply = value; } }));
      assert.deepEqual([reply, sealed], outcome === "confirmed-refused" ? [{ kind: "refused", reason: "commit" }, false] : [{ kind: "unconfirmed" }, true]);
      if (outcome === "confirmed-refused") assert.equal(await readFile(root.paths.configPath, "utf8"), before);
      assert.equal(root.registry.snapshot.revokedHashes.length, 0);
    } finally { await rm(root.root, { recursive: true, force: true }); }
  }
});

void test("a credential generation change after validation stops config publication", async (context) => {
  const root = await world();
  try {
    const before = await readFile(root.paths.configPath, "utf8");
    let result: unknown;
    const request = root.request({ reply: (outcome) => { result = outcome; } });
    const snapshot = root.registry.snapshot;
    const advanced = { ...snapshot, generation: snapshot.generation + 1,
      admitted: snapshot.admitted.map((entry) => ({ ...entry, credentialGeneration: entry.credentialGeneration + 1 })) };
    const firstRead = context.mock.getter(root.registry, "snapshot", () => {
      firstRead.mock.restore();
      root.registry.applySnapshot(advanced);
      return snapshot;
    });
    await root.run()(request);
    assert.deepEqual(result, { kind: "refused", reason: "validation" });
    assert.equal(await readFile(root.paths.configPath, "utf8"), before);
  } finally { await rm(root.root, { recursive: true, force: true }); }
});

void test("simultaneous self revokes serialize without restoring either removed member", async () => {
  const root = await world();
  try {
    const config = await readConfig(root.paths.configPath);
    const otherRow = { nodeId: "member-b", credentialPath: join(root.root, "state", "cairn", "credentials", "member-b.json") };
    config.sidecar.fleet.machines.push(otherRow);
    await writeFile(root.paths.configPath, JSON.stringify(config));
    await root.reloader.reload([root.row, otherRow]);
    const replies: unknown[] = [];
    const first = root.request({ reply: (result) => replies.push(result) });
    const second = { ...first, nodeId: otherRow.nodeId, credentialGeneration: root.registry.snapshot.admitted.find((entry) => entry.nodeId === otherRow.nodeId)!.credentialGeneration };
    await Promise.all([root.run()(first), root.run()(second)]);
    assert.deepEqual(replies, [{ kind: "committed", generation: 3 }, { kind: "committed", generation: 4 }], whyRefused(root));
    assert.equal(root.registry.snapshot.admitted.length, 0);
    assert.deepEqual((await readConfig(root.paths.configPath)).sidecar.fleet.machines, []);
  } finally { await rm(root.root, { recursive: true, force: true }); }
});

async function openControlLeg(register: ResourceRegistrar, port: number) {
  const socket = await awaitUplinkOperation(openUplinkSocket(register, port, machineSubprotocols(SECRET)), "revoke control leg opens");
  socket.send(JSON.stringify({
    type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
    forkCommit: "8504e5cf", daemonProtocolVersion: 20,
  }));
  socket.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
  return socket;
}

for (const close of ["replacement", "peer"] as const) void test(`self-revoke retains a late receipt after the requesting leg closes by ${close}`, async (context) => {
  let now = 1_000;
  context.mock.method(performance, "now", () => now);
  const root = await world();
  const resources: (() => void | Promise<void>)[] = [];
  const register = (release: () => void | Promise<void>) => { resources.unshift(release); };
  const diagnostics: string[] = [];
  try {
    const server = await startUplink(register, {
      bindHost: "127.0.0.1", port: 0, verifier: root.registry, helloTimeoutMs: 2_000,
      onDiagnostic: (message) => diagnostics.push(message),
    });
    const firstLeg = await openControlLeg(register, server.address().port);
    const finished = Promise.withResolvers<void>();
    const legClosed = Promise.withResolvers<void>();
    const accepted = Promise.withResolvers<void>();
    server.useSelfRevokeHandler(async (request) => {
      accepted.resolve();
      await legClosed.promise;
      now += 3;
      await root.run({ rows: (config) => { now += SELF_REVOKE_DEADLINE_MS; return fleetRegistryRows(config, () => {}); } })(request);
      finished.resolve();
    });
    firstLeg.send(serializeFrame({ type: "connector.revoke.self", requestId: "dropped-leg", budgetMs: SELF_REVOKE_DEADLINE_MS }));
    await awaitUplinkOperation(accepted.promise, "revoke accepted on the first leg");
    if (close === "replacement") await openControlLeg(register, server.address().port);
    else firstLeg.close(1000);
    await waitForUplinkCondition(() => firstLeg.readyState === WebSocket.CLOSED, "the requesting leg has closed");
    legClosed.resolve();
    await awaitUplinkOperation(finished.promise, "the host finishes processing the revoke");
    assert.equal(root.registry.resolve(SECRET).kind, "revoked", `${whyRefused(root)} ${diagnostics.join(" | ")}`);
    const response = await rejectedDial(server.address().port, SECRET, "dropped-leg");
    assert.equal(response.statusCode, 403);
    assert.deepEqual(parseSelfRevokeReceipt(response.receipt)?.result, { kind: "committed", generation: 2 });
    now += SELF_REVOKE_DEADLINE_MS;
    assert.equal((await rejectedDial(server.address().port, SECRET, "dropped-leg")).receipt, undefined);
    assert.deepEqual((await readConfig(root.paths.configPath)).sidecar.fleet.machines, []);
    const outcome = diagnostics.find((message) => message.startsWith('{"action":"self-revoke"'));
    assert.ok(outcome !== undefined);
    const { legId, currentLegId } = JSON.parse(outcome) as { legId: unknown; currentLegId: unknown };
    assert.ok(typeof legId === "string");
    if (close === "replacement") assert.ok(typeof currentLegId === "string");
    assert.notEqual(legId, currentLegId);
    assert.partialDeepStrictEqual(JSON.parse(outcome), { sent: false, elapsedMs: 30_003, budgetMs: SELF_REVOKE_DEADLINE_MS,
      queuedMs: 3, commitElapsedMs: 30_003, receiptStored: true, outcome: "committed", generation: 2 });
    assert.deepEqual((JSON.parse(outcome) as { stepsMs?: unknown }).stepsMs, {
      initialConfigRead: 0, ...(process.platform === "win32" ? { secureLockDirectory: 0 } : {}),
      takeLock: 0, protectLock: 0, lockedConfigRead: 0, admissionsRead: 0, credentialRead: 0,
      preWriteConfigRead: 0, configWrite: 0, publishedConfigRead: 0, resolveRows: SELF_REVOKE_DEADLINE_MS,
      registryRead: 0, registryValidate: 0, registryCommit: 0,
    });
    assert.ok(diagnostics.some((message) => message.includes("connector.revoke.self.reply because it is not open")));
  } finally {
    for (const release of resources) await release();
    await rm(root.root, { recursive: true, force: true });
  }
});

async function rejectedDial(port: number, secret: string, requestId: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/connector`, machineSubprotocols(secret), {
    headers: { [SELF_REVOKE_REQUEST_HEADER]: encodeURIComponent(JSON.stringify(requestId)) },
  });
  try {
    return await awaitUplinkOperation(new Promise<{ statusCode: number | undefined; refusal: unknown; receipt: string | string[] | undefined }>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("open", () => reject(new Error("receipt dial opened a leg")));
      socket.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve({ statusCode: response.statusCode, refusal: response.headers[FLEET_REFUSAL_HEADER], receipt: response.headers[SELF_REVOKE_RECEIPT_HEADER] });
      });
    }), "receipt dial is denied");
  } finally { socket.terminate(); }
}

async function withReceiptHost(check: (port: number) => Promise<void>, diagnostics: string[] = [], beforeCommit?: () => void) {
  const published = Promise.withResolvers<void>();
  const releasePublication = Promise.withResolvers<void>();
  let gate = false;
  const root = await world({ onPublished: async () => {
    if (!gate) return;
    published.resolve();
    await releasePublication.promise;
  } });
  const resources: (() => void | Promise<void>)[] = [];
  const register = (release: () => void | Promise<void>) => { resources.unshift(release); };
  const finished = Promise.withResolvers<void>();
  let sent = false;
  try {
    const server = await startUplink(register, {
      bindHost: "127.0.0.1", port: 0, verifier: root.registry, helloTimeoutMs: 2_000,
      onDiagnostic: (message) => diagnostics.push(message),
    });
    const port = server.address().port;
    const firstLeg = await openControlLeg(register, port);
    server.useSelfRevokeHandler(async (request) => {
      const rows = (config: Parameters<typeof fleetRegistryRows>[0]) => { beforeCommit?.(); return fleetRegistryRows(config, () => {}); };
      try { await root.run({ rows })(request); } finally { finished.resolve(); }
    });
    const rotatedRow = { nodeId: "member-b", credentialPath: join(root.root, "state", "cairn", "credentials", "member-b.json") };
    const config = await readConfig(root.paths.configPath);
    config.sidecar.fleet.machines.push(rotatedRow);
    await writeFile(root.paths.configPath, JSON.stringify(config));
    await root.reloader.reload([root.row, rotatedRow]);
    await writeFile(rotatedRow.credentialPath, JSON.stringify({ nodeId: rotatedRow.nodeId, secret: randomBytes(24).toString("base64url") }));
    await root.reloader.reload([root.row, rotatedRow]);
    gate = true;
    firstLeg.send(serializeFrame({ type: "connector.revoke.self", requestId: "receipt", budgetMs: 2 * SELF_REVOKE_DEADLINE_MS }));
    sent = true;
    await awaitUplinkOperation(published.promise, "registry published while reload still waits");
    await check(port);
  } finally {
    releasePublication.resolve();
    if (sent) await awaitUplinkOperation(finished.promise, "revoke finished after publication");
    for (const release of resources) await release();
    await rm(root.root, { recursive: true, force: true });
  }
}

void test("a revoked upgrade returns the committed receipt to the matching credential and request", async (context) => {
  let now = 100;
  const commitDuration = 10_000;
  context.mock.method(performance, "now", () => now);
  const diagnostics: string[] = [];
  await withReceiptHost(async (port) => {
    const response = await rejectedDial(port, SECRET, "receipt");
    assert.equal(response.statusCode, 403);
    assert.equal(response.refusal, "revoked");
    assert.deepEqual(parseSelfRevokeReceipt(response.receipt), {
      type: "connector.revoke.self.reply", requestId: "receipt", result: { kind: "committed", generation: 4 },
    });
    now += SELF_REVOKE_DEADLINE_MS - commitDuration;
    assert.deepEqual(await rejectedDial(port, SECRET, "receipt"), { statusCode: 403, refusal: "revoked", receipt: undefined });
  }, diagnostics, () => { now += commitDuration; });
  const outcome = diagnostics.find((message) => message.startsWith('{"action":"self-revoke"'));
  assert.partialDeepStrictEqual(JSON.parse(outcome ?? "{}"), { sent: true, elapsedMs: SELF_REVOKE_DEADLINE_MS, budgetMs: SELF_REVOKE_DEADLINE_MS,
    queuedMs: 0, commitElapsedMs: commitDuration, receiptStored: true, outcome: "committed", generation: 4 });
});

void test("wrong credentials, wrong request IDs and rotations get a plain 403", async () => {
  await withReceiptHost(async (port) => {
    for (const [secret, requestId, refusal] of [
      [randomBytes(24).toString("base64url"), "receipt", "denied"],
      [SECRET, "other-request", "revoked"],
      [OTHER_SECRET, "receipt", "revoked"],
    ] as const) {
      assert.deepEqual(await rejectedDial(port, secret, requestId), { statusCode: 403, refusal, receipt: undefined });
    }
  });
});
