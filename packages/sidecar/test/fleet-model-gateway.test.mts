import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION,
  decodeSocketText,
  machineSubprotocols,
  memberQualificationUrl,
  parseMemberQualification,
  parseSidecarFrame,
  type GatewayKeyReport,
  type MachineCredential,
  type MemberLaunchExpectation,
  type SidecarToConnectorFrame,
} from "@cairn/contract/fleet";
import { WebSocket, type RawData } from "ws";
import { machineSecretHash, RevocableMachineRegistry } from "../src/connector-uplink/registry.ts";
import { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { CorpusPublicationStore } from "../src/corpus-publication/store.ts";
import { GatewayKeyCoordinator, type GatewayKeyDispatch } from "../src/gateway-keys/coordinator.ts";
import { FleetConnector, gatewayCaFingerprint, gatewayHealthBinding, readGatewayCaFile, validatedGatewayCa } from "@cairn/connector";
import { composeFleetModelGateway, createGatewayRecord, FleetGatewayCa, gatewayRecordMachine, fleetGatewayCaPath, fleetModelGatewayAck, readLocalGatewayCa, secureFleetGatewayCaDirectory } from "../src/fleet-model-gateway.ts";
import { fakeObservations, scriptedFeedSource, startUplink, uplinkUrlFor, type ResourceRegistrar } from "./connector-uplink-harness.mts";
import { composeSidecar } from "../src/compose.ts";
import { operatorAskDisposition } from "../src/operator-asks.ts";
import { createFleetHealthReader } from "../src/fleet-health.ts";
import { confirmConfigFileSurvives } from "@cairn/contract/config-writer";
import { configSchema, resolveFleetStateLockPaths, resolveFleetStatePath } from "@cairn/contract/config";
import { readReportedMachines } from "@cairn/host-service";
import { dirname } from "node:path";
import { TEST_HANG_CEILING_MILLISECONDS, withTestDeadline } from "./helpers.mts";
import { buildInstallConfig, installLockDiagnosticPaths } from "@cairn/contract/install-config";
import { readMoveRefusal, readRecordEntries, recordMoveOutcome, recordOpenMove, resolveHostRecordPaths, saveRecordCopy, type AnnouncedRole } from "@cairn/contract/host-record";
import { waitForUplinkCondition, withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import { calibrationHarness } from "./support/lane-calibration.mts";

const CA = await readFile(new URL("./fixtures/gateway-ca.pem", import.meta.url), "utf8");
const CA_B = await readFile(new URL("./fixtures/gateway-ca-b.pem", import.meta.url), "utf8");
function normalizedCaBundle(pem: string): string {
  const reading = validatedGatewayCa(pem);
  assert.equal(reading.kind, "ok");
  return reading.kind === "ok" ? reading.bundle : "";
}
const GATEWAY: MachineCredential = { nodeId: "gateway-node", secret: "gateway-node-secret-value" };
const CLIENT: MachineCredential = { nodeId: "client-node", secret: "client-node-secret-value-x" };
// Assembled from parts so the config guard reads no deployment hostname or key material in this file.
const RELAY_HOSTNAME = ["relay", "example", "test"].join(".");
const GATEWAY_FLEET = { mode: "gateway", relayUrl: `wss://${RELAY_HOSTNAME}`, gatewayNodeId: "gateway-node" } as const;
const NOT_A_CERTIFICATE = `${["-----BEGIN", "CERTIFICATE-----"].join(" ")}\nAAAA\n${["-----END", "CERTIFICATE-----"].join(" ")}\n`;

async function scratch(): Promise<Readonly<{ directory: string; close: () => Promise<void> }>> {
  const directory = await mkdtemp(join(tmpdir(), "fleet-gateway-"));
  return { directory, close: () => rm(directory, { recursive: true, force: true }) };
}

void test("a host that runs the balancers reads its own CA from the path its gateway install recorded", async () => {
  const { directory, close } = await scratch();
  try {
    const record = join(directory, "install-record.json");
    const caPath = join(directory, "teamclaude-ca.pem");
    await writeFile(record, JSON.stringify({ version: 1, modelGateway: { resources: [], publicCaPath: caPath } }));
    assert.equal(readLocalGatewayCa(record), undefined);
    await writeFile(caPath, CA);
    assert.equal(readLocalGatewayCa(record), normalizedCaBundle(CA));
    await writeFile(caPath, "not a certificate");
    assert.equal(readLocalGatewayCa(record), undefined);
  } finally { await close(); }
});

void test("only the gateway machine's CA is kept, it survives a restart, and garbage never replaces it", async () => {
  const { directory, close } = await scratch();
  try {
    const diagnostics: string[] = [];
    const path = fleetGatewayCaPath(directory);
    const store = new FleetGatewayCa({ gatewayNodeId: "gateway-node", path, onDiagnostic: (line) => diagnostics.push(line) });
    assert.equal(store.current(), undefined);
    store.report("client-node", CA);
    assert.equal(store.current(), undefined);
    store.report("gateway-node", CA);
    const bundle = normalizedCaBundle(CA);
    assert.equal(store.current(), bundle);
    assert.deepEqual(readGatewayCaFile(path), { bundle, gatewayNodeId: "gateway-node" });
    store.report("gateway-node", NOT_A_CERTIFICATE);
    assert.equal(store.current(), bundle);
    const restarted = new FleetGatewayCa({ gatewayNodeId: "gateway-node", path, onDiagnostic: () => undefined });
    assert.equal(restarted.current(), bundle);
    assert.ok(diagnostics.some((line) => line.includes(gatewayCaFingerprint(bundle))));
    assert.equal(diagnostics.some((line) => line.includes(["BEGIN", "CERTIFICATE"].join(" "))), false, "a diagnostic carried the certificate itself");
  } finally { await close(); }
});

void test("the host announces the machine and number of its record, and exactly today's choice while the record names no gateways", async () => {
  const { directory, close } = await scratch();
  try {
    await writeFile(join(directory, "install-record.json"), JSON.stringify({ fleetModelGateway: "gateway" }));
    const said: string[] = [];
    const announce = (announced?: AnnouncedRole) => {
      const gateway = composeFleetModelGateway({ cairnState: directory, localNodeId: "host-node", gatewayNodeId: GATEWAY.nodeId, relayHostname: RELAY_HOSTNAME,
        onDiagnostic: (line) => said.push(line), readRecord: () => ({ kind: "readable", ...(announced === undefined ? {} : { announced }) }) });
      gateway.onGatewayCa(GATEWAY.nodeId, CA);
      return gateway;
    };
    const today = { ...GATEWAY_FLEET, claudeCa: normalizedCaBundle(CA) };
    assert.deepEqual(announce().modelGatewayFor(), today);
    const recorded = { role: "gateways", number: 3 } as const;
    assert.deepEqual(announce({ ...recorded, machine: GATEWAY.nodeId }).modelGatewayFor(), { ...today, recorded });
    assert.equal(said.some((line) => line.includes("without a number")), false);
    const elsewhere = announce({ ...recorded, machine: "other-node" });
    assert.deepEqual(elsewhere.modelGatewayFor(), today, "members were sent to a machine the relay does not send to");
    assert.equal(said.filter((line) => line.includes("the record names other-node (number 3)")).length, 1);
    const refused = [{ role: "gateways", number: 4, machine: "newest-node", refused: { number: 3, machine: "other-node", reason: "older" } }] as const;
    said.length = 0;
    const nextHello = [{ role: "gateways", number: 4, machine: "newest-node" }] as const;
    for (const reports of [refused, refused, nextHello, refused]) elsewhere.onRoleReports(CLIENT.nodeId, reports);
    assert.deepEqual(said, ["model gateway: client-node did not follow other-node (number 3): older"]);
  } finally { await close(); }
});

type RawLeg = Awaited<ReturnType<typeof openRawLeg>>;

async function openRawLeg(port: number, credential: MachineCredential, hello: Record<string, unknown>, register?: ResourceRegistrar) {
  const socket = new WebSocket(uplinkUrlFor(port), machineSubprotocols(credential.secret));
  register?.(() => socket.terminate());
  const received: SidecarToConnectorFrame[] = [];
  const send = (frame: unknown) => socket.send(JSON.stringify(frame));
  socket.on("message", (data) => {
    const frame = parseSidecarFrame(decodeSocketText(data));
    received.push(frame);
    if (frame.type === "connector.fence") {
      send({ type: "connector.fence.ack", fence: frame.fence, daemonGeneration: 1, legId: randomUUID() });
    }
  });
  socket.on("error", () => undefined);
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const exchange = (frame: unknown, match: (reply: SidecarToConnectorFrame) => boolean) => {
    send(frame);
    return waitForUplinkCondition(() => received.some(match), "the connector frame");
  };
  await exchange(hello, (frame) => frame.type === "connector.hello.ack");
  return { received, exchange, socket };
}

const baseHello = { type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20 };

const initialKey = "fixture-member-key";
const replacementKey = "fixture-replacement-key";
const fingerprint = (key: string) => createHash("sha256").update(key).digest("hex");
const keyReport = { state: "present", fingerprint: fingerprint(initialKey) } as const;
const version = { status: "read", value: { version: "1.2.3" } } as const;
const harness = { claudeCode: version, codex: version, routing: {} };
const sample = { sampleId: 17, sampleAgeMilliseconds: 0,
  result: { kind: "clean", commitCheck: "equal", unpublishedCommits: 0, remoteOnlyCommits: 0 } };
const rotatedSecret = "gateway-rotated-test-secret";

async function qualificationHost(register: ResourceRegistrar, legacy = false) {
  const { directory, close } = await scratch();
  register(close);
  const path = fleetGatewayCaPath(directory);
  const ca = new FleetGatewayCa({ gatewayNodeId: GATEWAY.nodeId, path, onDiagnostic: () => undefined });
  const corpus = new CorpusPublicationStore({ canonicalNodeId: GATEWAY.nodeId, monotonicNowMilliseconds: () => 0 });
  const keysPath = join(directory, "balancer-keys");
  const memberKeyPath = join(directory, "member-key");
  await Promise.all([writeFile(keysPath, initialKey), writeFile(memberKeyPath, initialKey)]);
  const actions: string[] = [];
  let report: GatewayKeyReport | undefined;
  const coordinator = new GatewayKeyCoordinator({
    gatewayNodeId: GATEWAY.nodeId, admittedNodeIds: () => [GATEWAY.nodeId], isReady: () => true, onDiagnostic: () => undefined,
    dispatch: ((_nodeId, action) => {
      actions.push(action);
      if (action === "gateway.key.issue") {
        writeFileSync(keysPath, replacementKey);
        return Promise.resolve({ kind: "ok", result: { key: replacementKey } });
      }
      if (action === "gateway.key.store") {
        writeFileSync(memberKeyPath, replacementKey);
        return Promise.resolve({ kind: "ok", result: { stored: true, fingerprint: fingerprint(replacementKey) } });
      }
      const keys = [{ nodeId: GATEWAY.nodeId, fingerprint: fingerprint(readFileSync(keysPath, "utf8")), accepted: true }];
      return Promise.resolve({ kind: "ok", result: { claude: { available: true, keys }, codex: { available: true, keys } } });
    }) as GatewayKeyDispatch,
    timer: { setTimeout: () => 1, clearTimeout: () => undefined, now: () => 0 },
  });
  register(() => coordinator.stop());
  const authority = new MachineAuthorityRegistry({ sendOnControlLeg: (nodeId, frame) => server.sendOnControlLeg(nodeId, frame) });
  const registry = new RevocableMachineRegistry();
  const setSecret = (secret: string, generation: number) => registry.applySnapshot({ generation, revokedHashes: [],
    admitted: [GATEWAY, CLIENT].map((machine) => ({ nodeId: machine.nodeId, credentialGeneration: generation,
      secretHash: machineSecretHash(machine === GATEWAY ? secret : machine.secret) })) });
  setSecret(GATEWAY.secret, 1);
  const server = await startUplink(register, {
    bindHost: "127.0.0.1", port: 0, helloTimeoutMs: TEST_HANG_CEILING_MILLISECONDS, authority, verifier: registry,
    ...(legacy ? {} : { incarnation: randomUUID(), localNodeId: "host node/ops" }), canonicalCorpusNodeId: GATEWAY.nodeId, corpusPublication: corpus,
    modelGatewayFor: () => fleetModelGatewayAck({ mode: "gateway", relayHostname: RELAY_HOSTNAME, gatewayNodeId: GATEWAY.nodeId, claudeCa: ca.current() }),
    onGatewayCa: (nodeId, bundle) => ca.report(nodeId, bundle),
    onGatewayKeyState: (nodeId, reading) => { report = reading; coordinator.helloReceived(nodeId, reading); },
    onGatewayKeyReport: (nodeId, reading) => coordinator.reportReceived(nodeId, reading),
  });
  const port = server.address().port;
  const control = () => authority.controlReadiness(GATEWAY.nodeId);
  const waitFence = () => waitForUplinkCondition(() => control().acknowledgedFence === authority.announcedFence(GATEWAY.nodeId), "fence acknowledgement");
  const connect = (extra: Record<string, unknown>, credential = GATEWAY) =>
    openRawLeg(port, credential, { ...baseHello, harness, gatewayKey: keyReport, ...extra }, register);
  const promote = async (leg: RawLeg) => {
    await leg.exchange({ type: "connector.feed.status", status: "feed-available" }, (frame) => frame.type === "connector.fence");
    await waitFence();
  };
  const beat = (leg: RawLeg, proofFence?: number, agentCliPresence?: { codex: "missing" }) => {
    const nonce = randomUUID();
    const memberLaunchVersions = proofFence === undefined ? undefined : { fence: proofFence, claudeVersion: "1.2.3", codexVersion: "1.2.3" };
    return leg.exchange({ type: "connector.heartbeat", nonce, sentAtMilliseconds: 1, harness, gatewayKey: keyReport,
      corpusPublication: sample, agentCliPresence, memberLaunchVersions }, (frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === nonce);
  };
  const initial = await connect({ gatewayCa: CA });
  await promote(initial);
  await beat(initial);
  const snapshot = async () => ({ leg: control().leg, fence: control().acknowledgedFence, feed: server.feedGenerationFor(GATEWAY.nodeId),
    corpus: corpus.evidence(), report, actions: [...actions],
    keys: await Promise.all([readFile(keysPath, "utf8"), readFile(memberKeyPath, "utf8")]), ca: await readFile(path, "utf8") });
  const raiseFence = () => authority.credentialGenerationChanged([GATEWAY.nodeId]);
  return { directory, register, port, snapshot, initial, connect, promote, beat, raiseFence, waitFence, rotate: () => setSecret(rotatedSecret, 2) };
}

async function probe(port: number, launch?: MemberLaunchExpectation, secret = GATEWAY.secret) {
  const target = memberQualificationUrl(uplinkUrlFor(port).replace(/^ws:/u, "wss:"), launch);
  target.protocol = "ws:";
  const socket = new WebSocket(target, machineSubprotocols(secret), { followRedirects: false });
  try {
    const [data] = await withTestDeadline(once(socket, "message") as Promise<[RawData]>, "qualification reply");
    return parseMemberQualification(decodeSocketText(data));
  } finally { socket.terminate(); }
}

// Test contract corrected because: the operator ruled that old versions never count, so no peer gets a shortened list.
void test("every member receives the whole gateway list and keeps all health", () =>
  withBoundedUplinkFixture(async register => {
    const gateway = { ...GATEWAY_FLEET, balancers: ["claude", "codex", "gemini"] } as const;
    const registry = new RevocableMachineRegistry();
    registry.applySnapshot({ generation: 1, revokedHashes: [], admitted: [CLIENT, GATEWAY].map(machine =>
      ({ nodeId: machine.nodeId, credentialGeneration: 1, secretHash: machineSecretHash(machine.secret) })) });
    const server = await startUplink(register, { bindHost: "127.0.0.1", port: 0, verifier: registry,
      helloTimeoutMs: TEST_HANG_CEILING_MILLISECONDS,
      incarnation: randomUUID(), localNodeId: "host-node", modelGatewayFor: () => gateway });
    const port = server.address().port;
    const client = await openRawLeg(port, CLIENT, baseHello, register);
    const host = await openRawLeg(port, GATEWAY, baseHello, register);
    return { gateway, server, port, client, host };
  }, async ({ gateway, server, port, client, host }) => {
    for (const [leg, credential] of [[client, CLIENT], [host, GATEWAY]] as const) {
      const ack = leg.received.find(frame => frame.type === "connector.hello.ack")?.modelGateway;
      assert.ok(ack?.mode === "gateway");
      assert.deepEqual(ack.balancers, gateway.balancers);
      const feedAvailable = { type: ["connector", "feed", "status"].join("."), status: "feed-available" };
      await leg.exchange(feedAvailable, () => server.hasControlLeg(credential.nodeId));
      const qualification = await probe(port, undefined, credential.secret);
      assert.ok(qualification.modelGateway?.mode === "gateway");
      assert.deepEqual(qualification.modelGateway.balancers, gateway.balancers);
      await leg.exchange({ type: "connector.heartbeat", nonce: "mixed-health", sentAtMilliseconds: 1,
        gatewayHealth: { binding: gatewayHealthBinding(ack), routes: gateway.balancers,
          claude: { reachable: true, ageMs: 0 }, codex: { reachable: true, ageMs: 0 }, gemini: { reachable: true, ageMs: 0 } },
      }, frame => frame.type === "connector.heartbeat.ack" && frame.nonce === "mixed-health");
    }
    const read = createFleetHealthReader({ hasNoAccount: () => false, hostNodeId: "host-node", members: () => [CLIENT.nodeId, GATEWAY.nodeId],
      feed: { getFeedStatuses: () => [], latestFeedObservation: () => undefined,
        displayFeedStatuses: () => [], displayFeedObservation: () => undefined }, feedTtlMs: 20_000,
      gateway: () => gateway, gatewayEvidence: (nodeId, choice) => server.gatewayHealthFor(nodeId, 1, choice) });
    const rows = await read();
    for (const credential of [CLIENT, GATEWAY]) {
      assert.deepEqual(rows.filter(row => row.nodeId === credential.nodeId && row.kind === "inference-gateway")
        .map(row => [row.route, row.state]), ["claude", "codex", "gemini"].map(route => [route, "live"]));
    }
  }));

function checkProbePurity(legacy: boolean) {
  return withBoundedUplinkFixture((register) => qualificationHost(register, legacy), async (host) => {
    const before = await host.snapshot();
    assert.ok(before.leg && before.feed !== undefined && before.corpus.kind === "sample");
    assert.deepEqual(before.keys, [initialKey, initialKey]);
    assert.deepEqual([before.report, before.actions], [keyReport, ["gateway.keys.reconcile"]]);
    if (legacy) {
      await assert.rejects(probe(host.port), /Unexpected server response: 403/u);
    } else {
      const answer = await probe(host.port);
      assert.ok(answer.nodeId === GATEWAY.nodeId && answer.controlLegId !== null);
      assert.equal(answer.hostNodeId, "host node/ops");
      assert.deepEqual(answer.modelGateway, { ...GATEWAY_FLEET, claudeCa: normalizedCaBundle(CA) });
      assert.deepEqual(await probe(host.port), answer);
    }
    const after = await host.snapshot();
    assert.equal(after.leg, before.leg);
    assert.deepEqual(after.keys, before.keys, "probes must preserve persisted keys");
    assert.deepEqual(after.corpus, before.corpus, "probes must preserve the corpus sample before the next heartbeat");
    assert.deepEqual(after, before);
    await host.beat(host.initial);
    if (legacy) return;
    host.rotate();
    const rotated = await probe(host.port, undefined, rotatedSecret);
    assert.equal(rotated.controlLegId, null, "a rotated credential must not see the old leg");
  });
}

void test("an old host refuses member qualification before changing gateway state", () => checkProbePurity(true));
void test("two member qualification probes preserve the control leg, fence, feed, corpus and gateway", () => checkProbePurity(false));

void test("member readiness refuses a hello-only leg, stale reports and a later fence", () =>
  withBoundedUplinkFixture(qualificationHost, async (host) => {
    const before = await probe(host.port);
    assert.ok(before.controlLegId !== null);
    const query = { incarnation: before.incarnation, previousLegId: before.controlLegId, launchId: randomUUID() };
    const leg = await host.connect({ memberLaunchId: query.launchId });
    await host.beat(leg, 2);
    assert.equal((await probe(host.port, query)).controlLegId, before.controlLegId, "a heartbeat before promotion leaves the predecessor in control");
    for (const [reason, arrange] of [
      ["same-version proof from before promotion", () => host.promote(leg)],
      ["same-version proof for a different fence", () => host.beat(leg, 1)],
      ["missing CLI", () => host.beat(leg, 2, { codex: "missing" })],
      ["acknowledged later fence", async () => { host.raiseFence(); await host.waitFence(); await host.beat(leg, 2); }],
    ] as const) {
      await arrange();
      assert.deepEqual((await probe(host.port, query)).readiness, { kind: "pending" }, reason);
    }
  }));

function connectorTimer() {
  const callbacks = new Set<() => void>();
  const fire = async (reason: string) => {
    await waitForUplinkCondition(() => callbacks.size === 1, reason);
    const callback = callbacks.values().next().value!;
    callbacks.delete(callback);
    callback();
  };
  return { callbacks, fire, timer: { setTimeout: (callback: () => void) => { callbacks.add(callback); return callback; },
    clearTimeout: (callback: unknown) => { if (typeof callback === "function") callbacks.delete(callback as () => void); } } };
}

void test("member readiness accepts the exact fresh managed control leg", () =>
  withBoundedUplinkFixture(qualificationHost, async (host) => {
    const before = await probe(host.port);
    const launchId = randomUUID();
    const query = { incarnation: before.incarnation, previousLegId: before.controlLegId, launchId };
    const old = Promise.withResolvers<typeof version>();
    const fresh = { claude: Promise.withResolvers<typeof version>(), codex: Promise.withResolvers<typeof version>() };
    const calls: string[] = [];
    const reconnect = connectorTimer();
    const heartbeat = connectorTimer();
    const connector = new FleetConnector({
      uplinkUrl: uplinkUrlFor(host.port), credential: GATEWAY,
      daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
      session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 1_024,
        reobserveBudget: 2, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
      feedSource: scriptedFeedSource(GATEWAY.nodeId).source, observationFactory: fakeObservations().factory,
      nodeLock: { path: join(host.directory, "owner"), ownerId: launchId, release: () => Promise.resolve() },
      reconnectInitialDelayMs: 100, reconnectMaxDelayMs: 100,
      reconnectDelayTimer: reconnect.timer, keepaliveTimer: heartbeat.timer,
      harness: { current: () => ({ ...calibrationHarness, claudeCode: version, codex: version }), refresh: () => undefined, stop: () => undefined },
      readMemberVersion: (kind) => { calls.push(kind); return calls.length <= 2 ? old.promise : fresh[kind].promise; },
    });
    host.register(() => connector.stop());
    connector.daemonGenerationChanged(1);
    connector.start();
    await waitForUplinkCondition(() => calls.length === 2, "the first promotion starts CLI reads");
    const first = await probe(host.port, query);
    assert.ok(first.controlLegId !== null && first.controlLegId !== before.controlLegId);
    await host.promote(await host.connect({}));
    await reconnect.fire("the real connector schedules a reconnect");
    await waitForUplinkCondition(() => calls.length === 4, "the new promotion starts its own reads while the original pair is pending");
    await host.waitFence();

    const beatAndRead = async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await heartbeat.fire("connector heartbeat is armed");
      await waitForUplinkCondition(() => heartbeat.callbacks.size === 1, "host acknowledged the heartbeat");
      return probe(host.port, query);
    };
    const pending = { kind: "pending" };
    assert.deepEqual((await beatAndRead()).readiness, pending, "cached harness versions are not proof");
    old.resolve(version);
    assert.deepEqual((await beatAndRead()).readiness, pending, "late results from the retired leg are not proof");
    fresh.claude.resolve(version);
    assert.deepEqual((await beatAndRead()).readiness, pending, "one fresh CLI read is not proof");
    fresh.codex.resolve(version);
    const ready = await beatAndRead();
    assert.ok(ready.controlLegId !== null && ready.controlLegId !== first.controlLegId);
    assert.deepEqual(ready.readiness, { kind: "ready", launchId, fence: 4, claudeVersion: "1.2.3", codexVersion: "1.2.3" });
    for (const [reason, change, secret] of [
      ["launch", { launchId: randomUUID() }, GATEWAY.secret], ["incarnation", { incarnation: randomUUID() }, GATEWAY.secret],
      ["predecessor", { previousLegId: ready.controlLegId }, GATEWAY.secret], ["other member", {}, CLIENT.secret],
    ] as const) {
      assert.deepEqual((await probe(host.port, { ...query, ...change }, secret)).readiness, pending, reason);
    }
  }));

async function withComposedGateway(run: (config: ReturnType<typeof configSchema.parse>, cairnState: string) => Promise<void>) {
  const { directory, close } = await scratch();
  const previousStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = directory;
  try {
    const cairnState = dirname(resolveFleetStatePath(undefined));
    await mkdir(cairnState, { recursive: true, mode: 0o700 });
    await writeFile(join(cairnState, "install-record.json"), JSON.stringify({ fleetModelGateway: "gateway" }));
    const credentialPath = join(directory, "gateway-credential.json");
    const clientPath = join(directory, "client-credential.json");
    await writeFile(credentialPath, JSON.stringify(GATEWAY));
    await writeFile(clientPath, JSON.stringify(CLIENT));
    const hostConfig = buildInstallConfig({ role: "host", nodeId: "host-node", browserOrigin: `https://${RELAY_HOSTNAME}`,
      tunnelName: "cairn", environment: { HOME: directory, XDG_STATE_HOME: directory } });
    const config = configSchema.parse({ ...hostConfig,
      sidecar: { ...hostConfig.sidecar, port: 0, fleet: { machines: [{ nodeId: GATEWAY.nodeId, credentialPath }, { nodeId: CLIENT.nodeId, credentialPath: clientPath }],
        statePath: join(await realpath(directory), "elsewhere", "fleet.json"), uplink: { bindHost: "127.0.0.1", port: 0 } } },
      daemon: { ...hostConfig.daemon, stateFeedUrl: socketFixtureAddress(process.platform, undefined, directory).socketUrl },
      tunnel: { ...hostConfig.tunnel, relayHostname: RELAY_HOSTNAME },
      modelRelay: { bindHost: "127.0.0.1", port: 4001, gatewayNodeId: GATEWAY.nodeId, balancers: ["claude", "codex", "gemini"] },
    });
    await run(config, cairnState);
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousStateHome;
    await close();
  }
}

void test("gateway trust uses the install state directory independently of a relocated fleet state file", () =>
  withComposedGateway(async (config, cairnState) => {
    const composed = await composeSidecar(config, { localClaudeSessionStatus: "none", onDiagnostic: () => undefined });
    try {
      assert.ok(existsSync(dirname(fleetGatewayCaPath(cairnState))), "the sidecar did not make the CA folder before any CA arrived");
      assert.ok(composed.connectorUplink);
      const leg = await openRawLeg(composed.connectorUplink.address().port, GATEWAY, { ...baseHello, gatewayCa: CA });
      assert.deepEqual(leg.received.find((frame) => frame.type === "connector.hello.ack")?.modelGateway,
        { ...GATEWAY_FLEET, balancers: ["claude", "codex", "gemini"], claudeCa: normalizedCaBundle(CA) });
      assert.deepEqual(readGatewayCaFile(fleetGatewayCaPath(cairnState)), { gatewayNodeId: GATEWAY.nodeId, bundle: normalizedCaBundle(CA) });
    } finally { await composed.close(); }
  }));

void test("composed gateway acknowledgments carry the whole list to every member", () =>
  withComposedGateway(async config => {
    const composed = await composeSidecar(config, { localClaudeSessionStatus: "none", onDiagnostic: () => undefined });
    try {
      const port = composed.connectorUplink!.address().port;
      const gatewayLeg = await openRawLeg(port, GATEWAY, baseHello);
      const clientLeg = await openRawLeg(port, CLIENT, baseHello);
      assert.deepEqual(clientLeg.received.find(frame => frame.type === "connector.hello.ack")?.modelGateway,
        { ...GATEWAY_FLEET, balancers: ["claude", "codex", "gemini"] });
      assert.deepEqual(gatewayLeg.received.find(frame => frame.type === "connector.hello.ack")?.modelGateway,
        { ...GATEWAY_FLEET, balancers: ["claude", "codex", "gemini"] });
    } finally { await composed.close(); }
  }));

void test("an open gateway move withholds the destination until a live numbered announcement", () =>
  withComposedGateway(async (config, cairnState) => {
    const said: string[] = [];
    const composed = await composeSidecar(config, { localClaudeSessionStatus: "none", onDiagnostic: (line) => said.push(String(line)) });
    try {
      const port = composed.connectorUplink!.address().port;
      const gateway = await openRawLeg(port, GATEWAY, { ...baseHello, gatewayCa: CA, judgeHistory: "request" });
      const connected = await openRawLeg(port, CLIENT, baseHello);
      const acknowledgments = (leg: RawLeg) => leg.received.filter(frame => frame.type === "connector.hello.ack");
      const initial = acknowledgments(connected)[0]?.modelGateway;
      assert.equal(initial?.mode, "gateway");
      await connected.exchange({ type: "connector.feed.status", status: "feed-available" }, frame => frame.type === "connector.fence");

      const move = { role: "gateways", machine: GATEWAY.nodeId, previousMachine: "old-node", by: "operator", how: "button" } as const;
      const openAndCheck = async () => {
        const open = await recordOpenMove(move);
        await waitForUplinkCondition(async () => (await probe(port, undefined, CLIENT.secret)).modelGateway === undefined, "the open gateway record");
        assert.equal(acknowledgments(connected).length, 1);
        assert.equal(said.some(line => line.includes("without a number")), false);
        return open;
      };
      const abandoned = await openAndCheck();
      await gateway.exchange({ type: "connector.feed.status", status: "feed-available" },
        frame => frame.type === "connector.hello.ack" && frame.judgeHistory === true);
      assert.deepEqual(acknowledgments(gateway).at(-1)?.modelGateway, initial);
      const rolledBack = await openRawLeg(port, CLIENT, baseHello);
      assert.equal(acknowledgments(rolledBack)[0]?.modelGateway, undefined);
      await recordMoveOutcome(abandoned, "went-back");
      await waitForUplinkCondition(async () => (await probe(port, undefined, CLIENT.secret)).modelGateway !== undefined, "the rolled back gateway record");
      await waitForUplinkCondition(() => acknowledgments(rolledBack).length > 1, "the restored unnumbered gateway");
      assert.deepEqual(acknowledgments(rolledBack)[1]?.modelGateway, initial);
      rolledBack.socket.terminate();
      assert.equal(acknowledgments(connected).length, 1);
      const entry = await openAndCheck();
      const waiting = await openRawLeg(port, CLIENT, baseHello);
      assert.equal(acknowledgments(waiting)[0]?.modelGateway, undefined);

      await recordMoveOutcome(entry, "started");
      const expected = { ...GATEWAY_FLEET, balancers: ["claude", "codex", "gemini"], claudeCa: normalizedCaBundle(CA),
        recorded: { role: "gateways", number: entry.number } };
      for (const leg of [connected, waiting]) {
        await waitForUplinkCondition(() => acknowledgments(leg).length > 1, "a connected member's gateway announcement");
        assert.deepEqual(acknowledgments(leg).at(-1)?.modelGateway, expected);
      }
      await recordMoveOutcome(entry, "done");
      await waiting.exchange({ type: "connector.feed.status", status: "feed-available" }, frame => frame.type === "connector.fence");
      assert.equal(acknowledgments(waiting).length, 2);
      const { recordPath } = resolveHostRecordPaths();
      const saved = recordPath + ".saved";
      await rename(recordPath, saved);
      await waitForUplinkCondition(async () => (await probe(port, undefined, CLIENT.secret)).modelGateway === undefined, "the missing gateway record");
      const recovering = await openRawLeg(port, CLIENT, baseHello);
      assert.equal(acknowledgments(recovering)[0]?.modelGateway, undefined);
      await rename(saved, recordPath);
      await waitForUplinkCondition(() => acknowledgments(recovering).length === 2, "the recovered gateway announcement");
      assert.deepEqual(acknowledgments(recovering)[1]?.modelGateway, expected);
      await waiting.exchange({ type: "connector.heartbeat", nonce: "recovered", sentAtMilliseconds: 1 },
        frame => frame.type === "connector.heartbeat.ack" && frame.nonce === "recovered");
      assert.equal(acknowledgments(waiting).length, 2);
      recovering.socket.terminate();
      const disconnected = once(waiting.socket, "close");
      waiting.socket.terminate();
      await disconnected;
      const returning = await openRawLeg(port, CLIENT, baseHello);
      assert.deepEqual(returning.received.find(frame => frame.type === "connector.hello.ack")?.modelGateway, expected);
      assert.equal(gateway.socket.readyState, WebSocket.OPEN);
      assert.deepEqual(readGatewayCaFile(fleetGatewayCaPath(cairnState)), { gatewayNodeId: GATEWAY.nodeId, bundle: normalizedCaBundle(CA) });
    } finally { await composed.close(); }
  }));

void test("gateway announcements recover from an unreadable record and a failed durability check", () =>
  withComposedGateway(async (_config, cairnState) => {
    const entry = await recordOpenMove({ role: "gateways", machine: GATEWAY.nodeId, previousMachine: "old-node", by: "operator", how: "button" });
    await recordMoveOutcome(entry, "started");
    const { recordPath } = resolveHostRecordPaths();
    const saved = await readFile(recordPath, "utf8");
    await writeFile(recordPath, "{", { mode: 0o600 });
    const failures: unknown[] = [];
    const diagnostics: string[] = [];
    let refuseFlush = true;
    let writeHost = true;
    const record = createGatewayRecord(process.env, error => { failures.push(error); return Promise.reject(new Error("diagnostic rejected")); }, async path => {
      if (refuseFlush) throw new Error("injected gateway record flush failure");
      await confirmConfigFileSurvives(path);
      if (!writeHost) return;
      writeHost = false;
      const entries = await readRecordEntries();
      const host = { ...entry, role: "host", machine: "host-node", previousMachine: null, outcome: "done", how: "setup" } as const;
      await saveRecordCopy([...entries, host], host);
    });
    const gateway = composeFleetModelGateway({ cairnState, localNodeId: "host-node", gatewayNodeId: GATEWAY.nodeId,
      relayHostname: RELAY_HOSTNAME, onDiagnostic: line => diagnostics.push(line), readRecord: record.current });
    await record.refresh();
    assert.equal(record.current().kind, "unavailable");
    assert.equal(gateway.modelGatewayFor(), undefined);
    await rm(recordPath);
    await record.refresh();
    assert.equal(gateway.modelGatewayFor(), undefined, "deleting the damaged record must not announce an unnumbered gateway");
    const published: NonNullable<ReturnType<typeof gateway.modelGatewayFor>>[] = [];
    const observer = record.watch(50, () => {
      const ack = gateway.modelGatewayFor();
      if (ack !== undefined) published.push(ack);
    });
    try {
      await writeFile(recordPath, saved, { mode: 0o600 });
      await waitForUplinkCondition(() => published.length > 0 || failures.some(error => String(error).includes("injected gateway record flush failure")), "the first read of the restored record");
      assert.equal(record.current().kind, "unavailable");
      assert.equal(gateway.modelGatewayFor(), undefined);
      assert.deepEqual(published, []);
      assert.deepEqual(diagnostics, []);
      refuseFlush = false;
      await waitForUplinkCondition(() => published.length > 0, "numbered announcement on fallback reread");
      assert.deepEqual(published[0]?.recorded, { role: "gateways", number: entry.number });
      assert.equal(failures.some(error => String(error).includes("changed during confirmation")), false);
      refuseFlush = true;
      await recordMoveOutcome(entry, "done");
      await waitForUplinkCondition(() => record.current().kind === "unavailable", "the unconfirmed done record");
      assert.equal(gatewayRecordMachine(record.current()), GATEWAY.nodeId);
      await writeFile(join(cairnState, "install-record.json"), JSON.stringify({ fleetModelGateway: "own-logins" }));
      assert.deepEqual(gateway.modelGatewayFor(), { mode: "own-logins" });
    } finally { observer.close(); }
  }));

void test("the gateway record watcher re-arms and a disappeared record withholds placement", async () => {
  const { directory, close } = await scratch();
  const environment = { HOME: directory, XDG_STATE_HOME: directory };
  const { recordPath } = resolveHostRecordPaths(environment);
  const state = dirname(recordPath);
  const errors: unknown[] = [];
  const record = createGatewayRecord(environment, error => { errors.push(error); throw new Error("diagnostic sink failed"); });
  const watcher = record.watch(2 * TEST_HANG_CEILING_MILLISECONDS, () => undefined);
  try {
    assert.equal((errors[0] as NodeJS.ErrnoException | undefined)?.code, "ENOENT");
    await mkdir(state, { recursive: true, mode: 0o700 });
    const entry = await recordOpenMove({ role: "gateways", machine: GATEWAY.nodeId, previousMachine: "old-node", by: "operator", how: "button" }, environment);
    watcher.refresh();
    await waitForUplinkCondition(() => gatewayRecordMachine(record.current()) === "old-node", "the open record after re-arm");
    await recordMoveOutcome(entry, "started", environment);
    await waitForUplinkCondition(() => gatewayRecordMachine(record.current()) === GATEWAY.nodeId, "the re-armed directory watcher");
    const saved = recordPath + ".saved";
    await rename(recordPath, saved);
    await waitForUplinkCondition(() => record.current().kind === "unavailable", "the missing record");
    assert.equal(gatewayRecordMachine(record.current()), GATEWAY.nodeId);
    await rename(saved, recordPath);
    await waitForUplinkCondition(() => record.current().kind === "readable", "the returning record");
  } finally { watcher.close(); await close(); }
});

void test("the composed host announces its record's number and logs a member's refusal", () =>
  withComposedGateway(async config => {
    const said: string[] = [];
    const entry = await recordOpenMove({ role: "gateways", number: 3, machine: GATEWAY.nodeId, previousMachine: "old-node", by: "operator", how: "button" });
    await recordMoveOutcome(entry, "started");
    const options = { localClaudeSessionStatus: "none", onDiagnostic: (line: unknown) => { said.push(String(line)); } } as const;
    const asked = () => {
      const asks = operatorAskDisposition(`${config.sidecar.fleet!.statePath!}.operator-asks`, undefined, true);
      try { return asks.openRoleFaultAsks().map(({ role, machine }) => [role, machine]); } finally { asks.close(); }
    };
    const composed = await composeSidecar(config, options);
    try {
      const leg = await openRawLeg(composed.connectorUplink!.address().port, CLIENT, baseHello);
      assert.deepEqual(leg.received.find(frame => frame.type === "connector.hello.ack")?.modelGateway,
        { ...GATEWAY_FLEET, balancers: ["claude", "codex", "gemini"], recorded: { role: "gateways", number: 3 } });
      await leg.exchange({ type: "connector.heartbeat", nonce: "refusal", sentAtMilliseconds: 1,
        roles: [{ role: "gateways", number: 4, machine: "newest-node", refused: { number: 3, machine: GATEWAY.nodeId, reason: "older" } }] },
      (frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === "refusal");
      assert.equal(said.filter((line) => line.includes("client-node did not follow gateway-node (number 3): older")).length, 1);
    } finally { await composed.close(); }
    assert.deepEqual(asked(), [["gateways", CLIENT.nodeId]]);

    const later = await composeSidecar(config, options);
    try {
      const leg = await openRawLeg(later.connectorUplink!.address().port, CLIENT, { ...baseHello, roles: [{ role: "gateways", number: 3, machine: GATEWAY.nodeId }] });
      await leg.exchange({ type: "connector.feed.status", status: "feed-available" }, (frame) => frame.type === "connector.fence");
    } finally { await later.close(); }
    assert.deepEqual(asked(), []);
  }));

void test("a host behind its members says so once, and again after a restart with the member away", () =>
  withComposedGateway(async config => {
    const statePath = config.sidecar.fleet!.statePath!;
    const refusal = (number: number) => `client-node knows newest-node for gateways (number ${number}); this host's record has no entry.`;
    const said: string[] = [];
    const start = () => composeSidecar(config, { localClaudeSessionStatus: "none", onDiagnostic: (line) => said.push(String(line)) });
    const count = (number: number) => said.filter((line) => line.includes(refusal(number))).length;
    const roles = (number: number) => [{ role: "gateways", number, machine: "newest-node" }];
    const first = await start();
    try {
      const leg = await openRawLeg(first.connectorUplink!.address().port, CLIENT, { ...baseHello, roles: roles(4) });
      await leg.exchange({ type: "connector.feed.status", status: "feed-available" }, (frame) => frame.type === "connector.fence");
      await waitForUplinkCondition(() => count(4) > 0, "the host takes the number from the first hello");
      for (const nonce of ["one", "two"]) {
        await leg.exchange({ type: "connector.heartbeat", nonce, sentAtMilliseconds: 1, roles: roles(5) },
          (frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === nonce);
      }
      await waitForUplinkCondition(() => count(5) > 0, "the host takes a higher number from a heartbeat");
      // A number for the other role makes the host check again, with the same refusal.
      await leg.exchange({ type: "connector.heartbeat", nonce: "three", sentAtMilliseconds: 1, roles: [...roles(5), { role: "host", number: 1, machine: "host-node" }] },
        (frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === "three");
    } finally { await first.close(); }
    assert.deepEqual([count(4), count(5)], [1, 1]);
    assert.equal(await readMoveRefusal("gateways", statePath), refusal(5));
    const second = await start();
    try { await waitForUplinkCondition(() => count(5) === 2, "the restarted host says it again"); } finally { await second.close(); }
  }));

void test("after a restart of the host nobody has reported until a machine connects again, and an unsaved start is said", () =>
  withComposedGateway(async config => {
    const statePath = config.sidecar.fleet!.statePath!;
    const { holderPath } = installLockDiagnosticPaths(resolveFleetStateLockPaths(statePath).runLockPath);
    const said: string[] = [];
    const start = () => composeSidecar(config, { localClaudeSessionStatus: "none", onDiagnostic: (line) => said.push(String(line)) });
    const reported = async () => {
      const reading = await readReportedMachines(statePath);
      return reading.kind === "unreadable" ? reading.reason : Object.fromEntries(reading.machines.map(({ nodeId, hasReported }) => [nodeId, hasReported]));
    };
    const connect = async (host: Awaited<ReturnType<typeof start>>, machine: typeof CLIENT, roles: readonly object[]) => {
      const leg = await openRawLeg(host.connectorUplink!.address().port, machine, { ...baseHello, roles });
      await leg.exchange({ type: "connector.feed.status", status: "feed-available" }, (frame) => frame.type === "connector.fence");
      await waitForUplinkCondition(async () => { const now = await reported(); return typeof now === "object" && now[machine.nodeId] === true; }, `${machine.nodeId} counts as reported`);
    };
    const first = await start();
    try {
      assert.deepEqual(await reported(), { "gateway-node": false, "client-node": false });
      await connect(first, CLIENT, [{ role: "gateways", number: 4, machine: "gateway-node" }]);
      await connect(first, GATEWAY, []);
      assert.deepEqual(await reported(), { "gateway-node": true, "client-node": true });
    } finally { await first.close(); }
    const second = await start();
    try {
      assert.deepEqual(await reported(), { "gateway-node": false, "client-node": false });
      await connect(second, GATEWAY, []);
      assert.deepEqual(await reported(), { "gateway-node": true, "client-node": false });
    } finally { await second.close(); }
    assert.ok(!said.some((line) => line.includes(holderPath)));
    // A folder in the file's place fails the save on every system.
    await mkdir(holderPath);
    const third = await start();
    try {
      assert.equal(said.filter((line) => line.startsWith(`This start could not be saved in ${holderPath}`)).length, 1);
      const reading = await reported();
      assert.ok(typeof reading === "string" && reading.startsWith(`Can't read ${resolveFleetStateLockPaths(statePath).runLockPath}: `));
    } finally { await third.close(); }
  }));

void test("qualification carries Gemini for a member without a control leg", () =>
  withComposedGateway(async config => {
    const host = await composeSidecar(config, { localClaudeSessionStatus: "none", onDiagnostic: () => undefined });
    try {
      const offline = await probe(host.connectorUplink!.address().port);
      assert.equal(offline.controlLegId, null);
      assert.deepEqual(offline.modelGateway, { ...GATEWAY_FLEET, balancers: ["claude", "codex", "gemini"] });
    } finally { await host.close(); }
  }));

void test("gateway rotation sends the new CA to every connected member leg", () =>
  withBoundedUplinkFixture(qualificationHost, async (host) => {
    const clients = await Promise.all([host.connect({}, CLIENT), host.connect({}, CLIENT)]);
    await host.connect({ gatewayCa: CA_B });
    for (const client of clients) {
      const updates = () => client.received.filter((frame) => frame.type === "connector.hello.ack");
      await waitForUplinkCondition(() => updates().length >= 2, "the rotated CA reaches the member");
      assert.deepEqual(updates().map((frame) => frame.modelGateway), [CA, CA_B].map((bundle) => ({
        ...GATEWAY_FLEET, claudeCa: normalizedCaBundle(bundle),
      })));
    }
  }));

void test("on a Windows host the gateway CA folder is made private at each start, and a failure stops CA saves", async () => {
  const root = await mkdtemp(join(tmpdir(), "cairn-fleet-ca-folder-"));
  try {
    const secured: string[][] = [];
    const diagnostics: string[] = [];
    const secure = async (directories: readonly string[]): Promise<void> => {
      secured.push([...directories]);
      for (const directory of directories) await mkdir(directory, { recursive: true });
    };
    assert.equal(await secureFleetGatewayCaDirectory(root, undefined, (line) => diagnostics.push(line), { platform: "win32", secure }), true);
    assert.deepEqual(secured, [], "a host with no gateway machine touched the CA folder");
    assert.equal(await secureFleetGatewayCaDirectory(root, "gateway-node", (line) => diagnostics.push(line), { platform: "win32", secure }), true);
    assert.equal(await secureFleetGatewayCaDirectory(root, "gateway-node", (line) => diagnostics.push(line), { platform: "win32", secure }), true);
    assert.deepEqual(secured, [[dirname(fleetGatewayCaPath(root))], [dirname(fleetGatewayCaPath(root))]], "a restart left the existing folder unrepaired");
    assert.deepEqual(diagnostics, []);

    const other = join(root, "other");
    const refused = await secureFleetGatewayCaDirectory(other, "gateway-node", (line) => diagnostics.push(line),
      { platform: "win32", secure: () => Promise.reject(new Error("private directory has a foreign owner")) });
    assert.equal(refused, false);
    assert.deepEqual(diagnostics, [`model gateway: ${dirname(fleetGatewayCaPath(other))} could not be made private (private directory has a foreign owner); `
      + "make this user its owner and remove every other account's access, then restart Harborwall"]);
    const gateway = composeFleetModelGateway({ cairnState: other, localNodeId: "host-node", gatewayNodeId: "gateway-node", relayHostname: RELAY_HOSTNAME,
      onDiagnostic: (line) => diagnostics.push(line), readRecord: () => ({ kind: "readable" }), caDirectoryPrivate: refused });
    gateway.onGatewayCa("gateway-node", CA);
    assert.equal(existsSync(dirname(fleetGatewayCaPath(other))), false, "a CA save created the folder the sidecar could not make private");
    assert.match(diagnostics.at(-1) ?? "", /could not be saved .*its folder is not private/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("a member's Gemini none report stays visible under a fleet gateway", () =>
  withBoundedUplinkFixture(async register => {
    const gateway = { mode: "gateway", relayUrl: "ws://127.0.0.1", gatewayNodeId: "gateway" } as const;
    const registry = new RevocableMachineRegistry();
    registry.applySnapshot({ generation: 1, revokedHashes: [],
      admitted: [{ nodeId: CLIENT.nodeId, credentialGeneration: 1, secretHash: machineSecretHash(CLIENT.secret) }] });
    const server = await startUplink(register, { bindHost: "127.0.0.1", port: 0, verifier: registry,
      helloTimeoutMs: TEST_HANG_CEILING_MILLISECONDS, modelGatewayFor: () => ({ ...gateway, balancers: ["claude", "gemini"] }) });
    const leg = await openRawLeg(server.address().port, CLIENT, { ...baseHello, geminiKind: true,
      launchRoutes: { claude: { route: "none" }, codex: { route: "none" }, gemini: { route: "none" } } }, register);
    leg.socket.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
    return server;
  }, async server => {
    await waitForUplinkCondition(() => server.hasControlLeg(CLIENT.nodeId), "the member takes control");
    assert.deepEqual(server.launchRoutesFor(CLIENT.nodeId)?.gemini, { route: "none" });
  }));

void test("a gateways move is said on every acknowledgment, a connected machine counts until it says it heard, and one whose record still has it running is told how it ended", () =>
  withComposedGateway(async config => {
    const composed = await composeSidecar(config, { localClaudeSessionStatus: "none", onDiagnostic: () => undefined });
    try {
      const server = composed.connectorUplink!;
      const port = server.address().port;
      const before = await openRawLeg(port, GATEWAY, baseHello);
      assert.equal(before.received.some((frame) => "gatewaysMoving" in frame), false, "no move, no field");
      const entry = await recordOpenMove({ role: "gateways", machine: "new-node", previousMachine: GATEWAY.nodeId, by: "operator", how: "button" }, process.env);
      let client = await openRawLeg(port, CLIENT, baseHello);
      assert.equal(client.received.find((frame) => frame.type === "connector.hello.ack")?.gatewaysMoving, true);
      const feed = { type: ["connector", "feed", "status"].join("."), status: "feed-available" };
      const heartbeat = async (leg: RawLeg, nonce: string, extra: object = {}) => {
        await leg.exchange({ type: "connector.heartbeat", nonce, sentAtMilliseconds: 1, ...extra },
          (frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === nonce);
        return leg.received.find((frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === nonce);
      };
      assert.deepEqual(server.machinesNotHeard().sort(), [CLIENT.nodeId, GATEWAY.nodeId], "before any feed frame");
      for (const [leg, nodeId] of [[before, GATEWAY.nodeId], [client, CLIENT.nodeId]] as const) await leg.exchange(feed, () => server.hasControlLeg(nodeId));
      assert.deepEqual(server.machinesNotHeard().sort(), [CLIENT.nodeId, GATEWAY.nodeId]);
      assert.equal((await heartbeat(before, "told")) && "gatewaysMoving" in (await heartbeat(before, "again"))!, true);
      await heartbeat(before, "heard", { gatewaysMovingHeard: true });
      assert.deepEqual(server.machinesNotHeard(), [CLIENT.nodeId]);
      client.socket.close();
      await waitForUplinkCondition(() => !server.hasControlLeg(CLIENT.nodeId), "the dropped machine");
      assert.deepEqual(server.machinesNotHeard(), [], "a dropped machine leaves the list");
      client = await openRawLeg(port, CLIENT, baseHello);
      assert.equal(client.received.find((frame) => frame.type === "connector.hello.ack")?.gatewaysMoving, true, "told before it can start anything");
      await client.exchange(feed, () => server.hasControlLeg(CLIENT.nodeId));
      assert.deepEqual(server.machinesNotHeard(), [CLIENT.nodeId]);
      const asked = { openMove: { role: "gateways", number: entry.number } };
      assert.equal("endedMove" in (await heartbeat(before, "running", asked))!, false);
      await recordMoveOutcome(entry, "went-back", process.env);
      assert.deepEqual((await heartbeat(before, "ended", asked))!.endedMove, { role: "gateways", number: entry.number, machine: "new-node", at: entry.at, outcome: "went-back" });
      assert.equal("endedMove" in (await heartbeat(before, "unknown", { openMove: { role: "host", number: 99 } }))!, false);
      assert.equal("gatewaysMoving" in (await heartbeat(before, "over", { gatewaysMovingHeard: true }))!, false, "a late echo of the ended move");
      await recordOpenMove({ role: "gateways", machine: "new-node", previousMachine: GATEWAY.nodeId, by: "operator", how: "button" }, process.env);
      assert.ok(server.machinesNotHeard().includes(GATEWAY.nodeId), "heard the last move, not this one");
      await writeFile(resolveHostRecordPaths(process.env).recordPath, "{");
      assert.equal((await heartbeat(before, "unreadable"))?.gatewaysMoving, "move-unknown");
    } finally { await composed.close(); }
  }));
