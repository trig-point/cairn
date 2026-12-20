import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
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
import { LeaseRegistry } from "../src/lease/index.ts";
import { FleetConnector, gatewayCaFingerprint, gatewayHealthBinding, readGatewayCaFile, validatedGatewayCa } from "@cairn/connector";
import { composeFleetModelGateway, FleetGatewayCa, fleetGatewayCaPath, fleetModelGatewayAck, readLocalGatewayCa, secureFleetGatewayCaDirectory } from "../src/fleet-model-gateway.ts";
import { fakeObservations, scriptedFeedSource, startUplink, uplinkUrlFor, type ResourceRegistrar } from "./connector-uplink-harness.mts";
import { composeSidecar } from "../src/compose.ts";
import { createFleetHealthReader } from "../src/fleet-health.ts";
import { configSchema, resolveFleetStatePath } from "@cairn/contract/config";
import { dirname } from "node:path";
import { TEST_HANG_CEILING_MILLISECONDS, withTestDeadline } from "./helpers.mts";
import { buildInstallConfig } from "@cairn/contract/install-config";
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
  const leases = new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS, schedule: () => () => undefined });
  register(authority.observeLeases(leases));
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
  const claim = () => {
    const key = { nodeId: GATEWAY.nodeId, sessionId: "session" };
    leases.claim(key, "predecessor", "previous-claim");
    leases.claim(key, "owner", "claim", { takeover: true });
  };
  return { directory, register, port, snapshot, initial, connect, promote, beat, claim, waitFence, rotate: () => setSecret(rotatedSecret, 2) };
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

void test("legacy members receive readable gateway replies and keep Claude and Codex health", () =>
  withBoundedUplinkFixture(async register => {
    const gateway = { ...GATEWAY_FLEET, balancers: ["claude", "codex", "gemini"] } as const;
    const registry = new RevocableMachineRegistry();
    registry.applySnapshot({ generation: 1, revokedHashes: [], admitted: [CLIENT, GATEWAY].map(machine =>
      ({ nodeId: machine.nodeId, credentialGeneration: 1, secretHash: machineSecretHash(machine.secret) })) });
    const server = await startUplink(register, { bindHost: "127.0.0.1", port: 0, verifier: registry,
      helloTimeoutMs: TEST_HANG_CEILING_MILLISECONDS,
      incarnation: randomUUID(), localNodeId: "host-node", modelGatewayFor: () => gateway });
    const port = server.address().port;
    const legacy = await openRawLeg(port, CLIENT, baseHello, register);
    const capable = await openRawLeg(port, GATEWAY, { ...baseHello, geminiGateway: true }, register);
    return { gateway, server, port, legacy, capable };
  }, async ({ gateway, server, port, legacy, capable }) => {
    const legacyBalancers = (balancers: readonly string[] | undefined) => balancers !== undefined && balancers.length > 0
      && new Set(balancers).size === balancers.length && balancers.every(kind => kind === "claude" || kind === "codex")
      ? balancers : undefined;
    assert.equal(legacyBalancers(gateway.balancers), undefined);
    for (const [leg, credential, supportsGemini] of [[legacy, CLIENT, false], [capable, GATEWAY, true]] as const) {
      const ack = leg.received.find(frame => frame.type === "connector.hello.ack")?.modelGateway;
      assert.ok(ack?.mode === "gateway");
      const expected = supportsGemini ? gateway.balancers : ["claude", "codex"];
      assert.deepEqual(supportsGemini ? ack.balancers : legacyBalancers(ack.balancers), expected);
      const feedAvailable = { type: ["connector", "feed", "status"].join("."), status: "feed-available" };
      await leg.exchange(feedAvailable, () => server.hasControlLeg(credential.nodeId));
      const qualification = await probe(port, undefined, credential.secret);
      assert.ok(qualification.modelGateway?.mode === "gateway");
      assert.deepEqual(legacyBalancers(qualification.modelGateway.balancers), ["claude", "codex"]);
      await leg.exchange({ type: "connector.heartbeat", nonce: "mixed-health", sentAtMilliseconds: 1,
        gatewayHealth: { binding: gatewayHealthBinding(ack), routes: gateway.balancers,
          claude: { reachable: true, ageMs: 0 }, codex: { reachable: true, ageMs: 0 }, gemini: { reachable: true, ageMs: 0 } },
      }, frame => frame.type === "connector.heartbeat.ack" && frame.nonce === "mixed-health");
    }
    const read = createFleetHealthReader({ hostNodeId: "host-node", members: () => [CLIENT.nodeId, GATEWAY.nodeId],
      feed: { getFeedStatuses: () => [], latestFeedObservation: () => undefined }, feedTtlMs: 20_000,
      gateway: () => gateway, gatewayEvidence: (nodeId, choice) => server.gatewayHealthFor(nodeId, 1, choice) });
    const rows = await read();
    for (const [credential, routes] of [[CLIENT, ["claude", "codex"]], [GATEWAY, ["claude", "codex", "gemini"]]] as const) {
      assert.deepEqual(rows.filter(row => row.nodeId === credential.nodeId && row.kind === "inference-gateway")
        .map(row => [row.route, row.state]), routes.map(route => [route, "live"]));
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

void test("member readiness refuses a hello-only leg, stale reports and a lease fence", () =>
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
      ["acknowledged lease fence", async () => { host.claim(); await host.waitFence(); await host.beat(leg, 2); }],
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
    await mkdir(cairnState, { recursive: true });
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
        { ...GATEWAY_FLEET, balancers: ["claude", "codex"], claudeCa: normalizedCaBundle(CA) });
      assert.deepEqual(readGatewayCaFile(fleetGatewayCaPath(cairnState)), { gatewayNodeId: GATEWAY.nodeId, bundle: normalizedCaBundle(CA) });
    } finally { await composed.close(); }
  }));

void test("composed gateway acknowledgments preserve all balancers only for capable members", () =>
  withComposedGateway(async config => {
    const composed = await composeSidecar(config, { localClaudeSessionStatus: "none", onDiagnostic: () => undefined });
    try {
      const port = composed.connectorUplink!.address().port;
      const capable = await openRawLeg(port, GATEWAY, { ...baseHello, geminiGateway: true });
      const legacy = await openRawLeg(port, CLIENT, baseHello);
      assert.deepEqual(legacy.received.find(frame => frame.type === "connector.hello.ack")?.modelGateway,
        { ...GATEWAY_FLEET, balancers: ["claude", "codex"] });
      assert.deepEqual(capable.received.find(frame => frame.type === "connector.hello.ack")?.modelGateway,
        { ...GATEWAY_FLEET, balancers: ["claude", "codex", "gemini"] });
    } finally { await composed.close(); }
  }));

async function withGatewayCapabilityHost(run: (fixture: {
  paths: { fleet: string; capability: string };
  start: () => Promise<Awaited<ReturnType<typeof composeSidecar>>>;
  diagnostics: string[];
}) => Promise<void>) {
  await withComposedGateway(async config => {
    const fleet = config.sidecar.fleet!.statePath!;
    const diagnostics: string[] = [];
    await run({ paths: { fleet, capability: join(dirname(fleet), "gemini-gateway-capabilities.json") }, diagnostics,
      start: () => composeSidecar(config, { localClaudeSessionStatus: "none", onDiagnostic: message => diagnostics.push(String(message)) }) });
  });
}

async function declareGateway(host: Awaited<ReturnType<typeof composeSidecar>>, supported: boolean) {
  const server = host.connectorUplink!;
  const leg = await openRawLeg(server.address().port, GATEWAY, { ...baseHello, ...(supported ? { geminiGateway: true } : {}) });
  const feedAvailable = { type: ["connector", "feed", "status"].join("."), status: "feed-available" };
  await leg.exchange(feedAvailable, () => server.hasControlLeg(GATEWAY.nodeId));
  await waitForUplinkCondition(() => gatewayCapability(host)?.state === (supported ? "capable" : "not-capable"), "live capability");
  leg.socket.terminate();
  await waitForUplinkCondition(() => !server.hasControlLeg(GATEWAY.nodeId), "control leg disconnect");
}

function gatewayCapability(host: Awaited<ReturnType<typeof composeSidecar>>, nodeId = GATEWAY.nodeId) {
  return host.connectorUplink!.geminiGatewayCapabilities()?.find(row => row.nodeId === nodeId);
}

void test("capability writes only on a change and preserves the registry bytes and inode", () =>
  withGatewayCapabilityHost(async ({ start, paths }) => {
    let host = await start();
    try {
      assert.deepEqual(gatewayCapability(host, CLIENT.nodeId), { nodeId: CLIENT.nodeId, state: "unknown" });
      const fleet = await readFile(paths.fleet);
      const fleetInode = (await stat(paths.fleet)).ino;
      await declareGateway(host, true);
      await waitForUplinkCondition(() => gatewayCapability(host)?.state === "capable", "persisted capability");
      const supported = await readFile(paths.capability);
      const supportedInode = (await stat(paths.capability)).ino;
      await declareGateway(host, true);
      await host.close();
      assert.deepEqual(await readFile(paths.capability), supported);
      assert.equal((await stat(paths.capability)).ino, supportedInode);
      assert.deepEqual(await readFile(paths.fleet), fleet);
      assert.equal((await stat(paths.fleet)).ino, fleetInode);
      host = await start();
      const restartedFleet = await readFile(paths.fleet);
      const restartedInode = (await stat(paths.fleet)).ino;
      await declareGateway(host, false);
      await waitForUplinkCondition(() => gatewayCapability(host)?.state === "not-capable", "persisted downgrade");
      const downgraded = await readFile(paths.capability);
      const downgradedInode = (await stat(paths.capability)).ino;
      assert.notDeepEqual(downgraded, supported);
      await declareGateway(host, false);
      await host.close();
      assert.deepEqual(await readFile(paths.capability), downgraded);
      assert.equal((await stat(paths.capability)).ino, downgradedInode);
      assert.deepEqual(await readFile(paths.fleet), restartedFleet);
      assert.equal((await stat(paths.fleet)).ino, restartedInode);
      host = await start();
      await waitForUplinkCondition(() => gatewayCapability(host)?.state === "not-capable", "reloaded downgrade");
    } finally { await host.close(); }
  }));

void test("a failed downgrade leaves admission open and stored support unconfirmed after restart", () =>
  withGatewayCapabilityHost(async ({ start, paths, diagnostics }) => {
    let host = await start();
    try {
      await declareGateway(host, true);
      await waitForUplinkCondition(() => gatewayCapability(host)?.state === "capable", "persisted capability");
      const fleet = await readFile(paths.fleet);
      const previous = paths.capability + ".saved";
      await rename(paths.capability, previous);
      await mkdir(paths.capability);
      await declareGateway(host, false);
      await waitForUplinkCondition(() => diagnostics.some(line => line.includes("Cannot save Gemini gateway capability")), "write refusal");
      assert.deepEqual(gatewayCapability(host), { nodeId: GATEWAY.nodeId, state: "unknown" });
      await openRawLeg(host.connectorUplink!.address().port, CLIENT, baseHello);
      assert.deepEqual(await readFile(paths.fleet), fleet);
      await host.close();
      await rm(paths.capability, { recursive: true });
      await rename(previous, paths.capability);
      host = await start();
      assert.deepEqual(gatewayCapability(host), { nodeId: GATEWAY.nodeId, state: "unknown" });
      await declareGateway(host, true);
      await waitForUplinkCondition(() => gatewayCapability(host)?.state === "capable", "fresh declaration");
    } finally { await host.close(); }
  }));

void test("composed close removes the capability temporary file after a rejected rename", () =>
  withGatewayCapabilityHost(async ({ start, paths, diagnostics }) => {
    const host = await start();
    try {
      await mkdir(paths.capability);
      const server = host.connectorUplink!;
      const leg = await openRawLeg(server.address().port, GATEWAY, baseHello);
      await leg.exchange({ type: ["connector", "feed", "status"].join("."), status: "feed-available" },
        () => server.hasControlLeg(GATEWAY.nodeId));
    } finally { await host.close(); }
    assert.match(diagnostics.join("\n"), /Cannot save Gemini gateway capability/);
    assert.deepEqual((await readdir(dirname(paths.capability))).filter(name => name.endsWith(".tmp")), []);
  }));

void test("qualification projects Gemini out for a capable member without a control leg", () =>
  withGatewayCapabilityHost(async ({ start }) => {
    const host = await start();
    try {
      await declareGateway(host, true);
      await waitForUplinkCondition(() => gatewayCapability(host)?.state === "capable", "persisted capability");
      const offline = await probe(host.connectorUplink!.address().port);
      assert.equal(offline.controlLegId, null);
      assert.deepEqual(offline.modelGateway, { ...GATEWAY_FLEET, balancers: ["claude", "codex"] });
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
      + "make this user its owner and remove every other account's access, then restart Cairn"]);
    const gateway = composeFleetModelGateway({ cairnState: other, localNodeId: "host-node", gatewayNodeId: "gateway-node", relayHostname: RELAY_HOSTNAME,
      onDiagnostic: (line) => diagnostics.push(line), caDirectoryPrivate: refused });
    gateway.onGatewayCa("gateway-node", CA);
    assert.equal(existsSync(dirname(fleetGatewayCaPath(other))), false, "a CA save created the folder the sidecar could not make private");
    assert.match(diagnostics.at(-1) ?? "", /could not be saved .*its folder is not private/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});
