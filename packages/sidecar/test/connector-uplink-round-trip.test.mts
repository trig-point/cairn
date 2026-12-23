import { createAgentProfileStore } from "../src/connector-uplink/agent-profile.ts";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentProfileStore, type ProfileStoragePrivacy } from "@cairn/corpus-core/agent-profile";
import { createProfileStoragePrivacy, measureNativeFileReads, withSharedPowerShell, type NativeFileMeasurements } from "@cairn/host-service";
import { icacls, USERS_SID } from "./support/windows-acl.mts";
import { shortHostname } from "@cairn/corpus-core/corpus-write-guard";
import type { ConnectorUplinkServerOptions } from "../src/connector-uplink/server.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import fc from "fast-check";
import WebSocket from "ws";
import {
  FleetConnector, laneCalibrationMismatch, laneEvidenceBody, laneEvidenceDigest, managedLaneWorkload, readVerifiedAgentProfile, verifyLaneEvidence,
  type FleetConnectorOptions, type UplinkTimer,
} from "@cairn/connector";
import { CONNECTOR_PROTOCOL_VERSION, decodeSocketText, machineSubprotocols, parseConnectorFrame, parseSidecarFrame, serializeHeartbeat,
  type LaneCalibrationObservation, type MachineCredential, type ProviderUsageUpdate, type ReviewCapacitySample } from "@cairn/contract/fleet";
import { getProviderUsageSource } from "@cairn/contract/config";
import { LaneCalibrationReadings } from "../src/connector-uplink/lane-calibration.ts";
import { reportReviewCapacity, reviewCapacityClock, ReviewCapacityReadings } from "../src/connector-uplink/review-capacity.ts";
import { ProviderUsageReadings } from "../src/connector-uplink/provider-usage.ts";
import { machineSecretHash, RevocableMachineRegistry, StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import {
  fakeObservations,
  openUplinkSocket,
  scriptedFeedSource,
  startUplink,
  uplinkUrlFor,
  type ResourceRegistrar,
} from "./connector-uplink-harness.mts";
import {
  waitForUplinkCondition,
  withBoundedUplinkFixture,
} from "./connector-uplink-test-deadline.mts";
import { calibrationFixture, calibrationHarness as harness, calibrationLaunch as launch } from "./support/lane-calibration.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "a-machine-secret-value" };

const reviewEpoch = 100_000;
const reviewProfile = { workloadVersion: "workload-1", rosterVersion: "roster-1" };
const reviewMeasurement = { ...reviewProfile, maxConcurrentPanels: 3, minStartSpacingMs: 250,
  measuredAt: reviewEpoch - 60_000, expiresAt: reviewEpoch + 2_000, evidenceRef: "ab".repeat(32) };
const reviewCalibration = { revision: 0, profile: reviewProfile, measurement: reviewMeasurement };
const reviewActivity = (revision: number, observedAt: number) => ({ revision, observation: { activePanelCount: 0, observedAt } });

function reviewReceiver() {
  const time = { wallMs: reviewEpoch, monotonicMs: 0 };
  const receiver = new ReviewCapacityReadings(reviewCapacityClock(() => time));
  const receiveText = (text: string) => {
    const frame = parseConnectorFrame(text);
    assert.ok(frame.type === "connector.heartbeat" && frame.reviewCapacity !== undefined);
    return receiver.receive(frame.reviewCapacity);
  };
  const receive = (sample: ReviewCapacitySample) => receiveText(serializeHeartbeat({ nonce: "1", sentAtMilliseconds: 0, reviewCapacity: sample }));
  return { time, receive, receiveText, read: () => receiver.read() };
}

void test("a 29-second-old review count expires after one receiver second", () => {
  const { time, receive, read } = reviewReceiver();
  const activity = reviewActivity(0, reviewEpoch - 29_000);
  assert.deepEqual(receive({ calibration: reviewCalibration, activity }), { calibrationRevision: 0, activityRevision: 0 });
  time.wallMs -= 10_000;
  time.monotonicMs = 999;
  assert.deepEqual(read().activity, { kind: "current", value: activity.observation, receivedAt: reviewEpoch });
  time.monotonicMs += 1;
  assert.deepEqual(read(), { calibration: { kind: "current", value: reviewMeasurement, receivedAt: reviewEpoch },
    activity: { kind: "unknown", reason: "expired" } });
  const timing = { kind: "current", observedAt: reviewMeasurement.measuredAt, receivedAt: reviewEpoch, expiresAt: reviewMeasurement.expiresAt };
  assert.deepEqual(reportReviewCapacity(read()), { source: "review-service",
    maxConcurrentPanels: { ...timing, value: 3 }, minStartSpacingMs: { ...timing, value: 250 },
    activePanelCount: { kind: "unknown", reason: "expired" } });
  receive({ calibration: { ...reviewCalibration, revision: 1, measurement: { ...reviewMeasurement, measuredAt: time.wallMs, minStartSpacingMs: 0 } } });
  assert.partialDeepStrictEqual(reportReviewCapacity(read()).minStartSpacingMs, { kind: "current", value: 0 });
  assert.equal(receive({ activity: { ...activity, revision: 1 } }), undefined);
});

void test("future and boundary-age review activity become unknown without accepting replays", () => {
  const { time, receive, receiveText, read } = reviewReceiver();
  receive({ activity: reviewActivity(0, reviewEpoch) });
  const future = reviewActivity(1, reviewEpoch + 1);
  assert.deepEqual(receive({ calibration: reviewCalibration, activity: future }), { calibrationRevision: 0 });
  assert.deepEqual(read().activity, { kind: "unknown", reason: "future" });
  time.wallMs += 1;
  assert.equal(receive({ activity: future }), undefined);
  assert.deepEqual(read().activity, { kind: "unknown", reason: "future" });
  receive({ activity: reviewActivity(2, time.wallMs) });
  assert.equal(receive({ activity: reviewActivity(3, time.wallMs - 30_000) }), undefined);
  assert.deepEqual(read().activity, { kind: "unknown", reason: "expired" });
  assert.equal(read().calibration.kind, "current");
  assert.deepEqual(receiveText(JSON.stringify({ type: "connector.heartbeat", nonce: "2", sentAtMilliseconds: 0,
    reviewCapacity: { activity: { revision: 4 }, calibration: { ...reviewCalibration, revision: 1 } } })), { calibrationRevision: 1 });
  assert.deepEqual(read().activity, { kind: "unknown", reason: "invalid" });
});

void test("review calibration expires independently and refuses invalid windows", () => {
  const { time, receive, read } = reviewReceiver();
  receive({ calibration: reviewCalibration, activity: reviewActivity(0, reviewEpoch) });
  time.wallMs -= 100;
  time.monotonicMs = 2_000;
  assert.deepEqual(read().calibration, { kind: "unknown", reason: "expired" });
  assert.equal(read().lastCalibration, undefined);
  assert.equal(read().activity.kind, "current");
  const report = reportReviewCapacity(read());
  assert.deepEqual(report.maxConcurrentPanels, { kind: "unknown", reason: "expired" });
  assert.deepEqual(report.minStartSpacingMs, report.maxConcurrentPanels);
  assert.deepEqual(report.activePanelCount, { kind: "current", value: 0, observedAt: reviewEpoch,
    receivedAt: reviewEpoch, expiresAt: reviewEpoch + 30_000 });
  assert.equal(receive({ calibration: { ...reviewCalibration, revision: 1 } }), undefined);
  assert.equal(receive({ calibration: { ...reviewCalibration, revision: 2, measurement: { ...reviewMeasurement, measuredAt: reviewEpoch } } }), undefined);
  assert.deepEqual(read().calibration, { kind: "unknown", reason: "future" });
  assert.equal(receive({ calibration: { ...reviewCalibration, revision: 3, measurement: { ...reviewMeasurement, expiresAt: reviewEpoch - 90_000 } } }), undefined);
  assert.deepEqual(read().calibration, { kind: "unknown", reason: "expired" });
});

void test("a review roster change withdraws a still-valid measurement while activity reports zero", () => {
  const { receive, read } = reviewReceiver();
  receive({ calibration: reviewCalibration });
  assert.deepEqual(receive({ calibration: { revision: 1, profile: { ...reviewProfile, rosterVersion: "roster-2" } },
    activity: reviewActivity(0, reviewEpoch) }), { calibrationRevision: 1, activityRevision: 0 });
  assert.deepEqual(read().calibration, { kind: "unknown", reason: "incompatible-profile" });
  assert.deepEqual(reportReviewCapacity(read()).maxConcurrentPanels, { kind: "unknown", reason: "incompatible-profile" });
  assert.equal("lastCalibration" in reportReviewCapacity(read()), false);
  assert.deepEqual(read().activity, { kind: "current", value: reviewActivity(0, reviewEpoch).observation, receivedAt: reviewEpoch });
  assert.deepEqual(receive({ calibration: { revision: 2, profile: null, measurement: null },
    activity: { revision: 1, observation: null } }), { calibrationRevision: 2, activityRevision: 1 });
  assert.deepEqual(read(), { calibration: { kind: "unknown", reason: "withdrawn" }, activity: { kind: "unknown", reason: "withdrawn" } });
  assert.deepEqual(reportReviewCapacity(read()).activePanelCount, { kind: "unknown", reason: "withdrawn" });
  receive({ calibration: { ...reviewCalibration, revision: 3, profile: { ...reviewProfile, workloadVersion: "workload-2" } } });
  assert.deepEqual(reportReviewCapacity(read()).maxConcurrentPanels, { kind: "unknown", reason: "incompatible-profile" });
});

void test("duplicate and stale invalid review revisions leave both lifetimes untouched", () => {
  const { time, receive, receiveText, read } = reviewReceiver();
  const calibration = { ...reviewCalibration, revision: 1 };
  receive({ calibration, activity: reviewActivity(1, reviewEpoch - 29_000) });
  const initial = read();
  time.wallMs += 500;
  time.monotonicMs += 500;
  assert.equal(receive({ calibration: { ...calibration, measurement: { ...reviewMeasurement, expiresAt: reviewEpoch + 3_000 } },
    activity: reviewActivity(1, time.wallMs) }), undefined);
  assert.equal(receiveText(JSON.stringify({ type: "connector.heartbeat", nonce: "2", sentAtMilliseconds: 0,
    reviewCapacity: { calibration: { revision: 0 }, activity: { revision: 0 } } })), undefined);
  assert.deepEqual(read(), initial);
  time.monotonicMs = 1_000;
  assert.equal(read().activity.kind, "unknown");
  time.monotonicMs = 2_000;
  assert.equal(read().calibration.kind, "unknown");
});

void test("the admitted connector publishes review capacity after its probe and keeps matching receipts", async (context) => {
  const now = { wallMs: reviewEpoch, monotonicMs: 0 };
  const usageTime = { ...now };
  const usageConfig = { sidecar: { providerUsage: { claude: { mode: "explicit", nodeId: "gateway-member" } } },
    modelRelay: { gatewayNodeId: CREDENTIAL.nodeId, balancers: ["claude"] } } as const;
  const usage = new ProviderUsageReadings({ clock: () => usageTime, admittedGeneration: () => 0,
    sourceFor: provider => getProviderUsageSource(usageConfig, provider) });
  const observedAt = new Date(reviewEpoch).toISOString();
  const reading = Promise.withResolvers<ProviderUsageUpdate>();
  const sendWire = Object.getOwnPropertyDescriptor(WebSocket.prototype, "send")!.value as WebSocket["send"];
  let replay: { nonce: string; send: () => void } | undefined;
  let echoes = 0;
  context.mock.method(WebSocket.prototype, "send", function(this: WebSocket, ...args: Parameters<typeof sendWire>) {
    const [text] = args;
    if (typeof text === "string" && text.includes('"providerUsageProbe"') && replay === undefined) {
      replay = { nonce: (JSON.parse(text) as { nonce: string }).nonce, send: () => sendWire.apply(this, args) };
    }
    if (typeof text === "string" && text.includes('"connector.heartbeat.ack"') && text.includes(`"nonce":"${replay?.nonce}"`)) echoes += 1;
    if (typeof text === "string" && text.startsWith('{"type":"connector.provider-usage"')) {
      const { type, ...fields } = JSON.parse(text) as Record<string, unknown>;
      args[0] = JSON.stringify({ ...fields, type });
    }
    return sendWire.apply(this, args);
  });
  await withBoundedUplinkFixture(async register => {
    const server = await startUplink(register, { bindHost: "127.0.0.1", port: 0,
      verifier: new StaticMachineRegistry([CREDENTIAL]), helloTimeoutMs: 2_000, reviewCapacityClock: () => now, providerUsage: usage });
    const intervalMs = 100;
    const scheduled = new Map<symbol, { send: () => void; delay: number }>();
    const receipts: unknown[] = [];
    let revision = 0;
    let samples = 0;
    const connector = new FleetConnector({
      uplinkUrl: uplinkUrlFor(server.address().port), credential: CREDENTIAL,
      daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
      session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 1_024,
        reobserveBudget: 2, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
      feedSource: scriptedFeedSource(CREDENTIAL.nodeId).source, observationFactory: fakeObservations().factory,
      reconnectInitialDelayMs: 60_000, reconnectMaxDelayMs: 60_000,
      keepaliveIntervalMs: intervalMs, keepaliveTimeoutMs: 75,
      keepaliveTimer: {
        setTimeout: (send, delay) => { const key = Symbol(); scheduled.set(key, { send, delay }); return key; },
        clearTimeout: key => { if (typeof key === "symbol") scheduled.delete(key); },
      },
      providerUsage: { now: () => usageTime.monotonicMs, sources: { claude: { port: 1234 } },
        readers: { claude: () => Promise.resolve({ read: () => reading.promise, isCurrent: () => Promise.resolve(true) }) } },
      reviewCapacity: { sample: () => { samples += 1; return { calibration: reviewCalibration, activity: reviewActivity(revision++, reviewEpoch) }; },
        acknowledge: receipt => receipts.push(receipt) },
    });
    register(() => connector.stop());
    connector.start();
    const heartbeatArmed = () => scheduled.size === 1 && scheduled.values().next().value?.delay === intervalMs;
    const beat = async () => {
      await waitForUplinkCondition(heartbeatArmed, "review heartbeat armed");
      const [key, { send }] = scheduled.entries().next().value!;
      scheduled.delete(key);
      send();
      await waitForUplinkCondition(heartbeatArmed, "review heartbeat echoed");
    };
    return { server, beat, receipts, samples: () => samples, register };
  }, async ({ server, beat, receipts, samples, register }) => {
    await waitForUplinkCondition(() => server.hasControlLeg(CREDENTIAL.nodeId), "review publisher admitted");
    await beat();
    assert.equal(samples(), 0);
    usageTime.monotonicMs = 50;
    assert.ok(replay);
    replay.send();
    await waitForUplinkCondition(() => echoes === 2, "duplicate usage heartbeat echoed");
    assert.deepEqual(usage.read().providers.claude, { status: "unavailable", reason: "waiting-for-observation", lastObservedAt: null });
    reading.resolve({ version: 2, status: "available", provider: "claude", observedAt, accounts: [] });
    await waitForUplinkCondition(() => usage.read().providers.claude.status === "fresh", "fresh managed Claude observation received");
    assert.deepEqual(usage.read().providers.claude, { status: "fresh", observedAt, accounts: [] }, "a successful empty pool is fresh");
    assert.equal(usage.read().nextFreshnessInMs, 179_950);
    await beat();
    await beat();
    assert.deepEqual(receipts, [{ calibrationRevision: 0, activityRevision: 0 }, { activityRevision: 1 }]);
    assert.equal(server.reviewCapacityFor(CREDENTIAL.nodeId).calibration.kind, "current");
    assert.equal(server.reviewCapacityFor("other-node").activity.kind, "unknown");
    assert.deepEqual(reportReviewCapacity(server.reviewCapacityFor("other-node")).maxConcurrentPanels, { kind: "unknown", reason: "disconnected" });
    usageTime.monotonicMs = 180_000;
    assert.deepEqual(usage.read().providers.claude, { status: "unavailable", reason: "stale", lastObservedAt: observedAt });
    const replacement = await openUplinkSocket(register, server.address().port, machineSubprotocols(CREDENTIAL.secret));
    const replies: ReturnType<typeof parseSidecarFrame>[] = [];
    replacement.on("message", data => replies.push(parseSidecarFrame(decodeSocketText(data))));
    replacement.send(JSON.stringify({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION - 1,
      forkCommit: "8504e5cf", daemonProtocolVersion: 20 }));
    replacement.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
    await waitForUplinkCondition(() => server.reviewCapacityFor(CREDENTIAL.nodeId).activity.kind === "unknown", "review publisher replaced");
    assert.deepEqual(server.reviewCapacityFor(CREDENTIAL.nodeId).calibration, { kind: "unknown", reason: "awaiting-sample" });
    for (const nonce of ["combined-probe", "legacy-send"]) {
      replacement.send(JSON.stringify({ type: "connector.heartbeat", nonce, sentAtMilliseconds: 0,
        ...(nonce === "combined-probe" ? { reviewCapacityProbe: true } : {}), reviewCapacity: { calibration: reviewCalibration } }));
      const reply = () => replies.find(frame => frame.type === "connector.heartbeat.ack" && frame.nonce === nonce);
      await waitForUplinkCondition(() => reply() !== undefined, "legacy heartbeat echoed");
      const echoed = reply();
      assert.ok(echoed?.type === "connector.heartbeat.ack");
      assert.equal(echoed.reviewCapacitySupported, undefined);
      assert.equal(echoed.reviewCapacityReceipt, undefined);
      assert.equal(server.reviewCapacityFor(CREDENTIAL.nodeId).calibration.kind, "unknown");
    }
  });
});

void test("a dial with an unknown credential is refused before any frame is read", async () => {
  await withBoundedUplinkFixture(
    async (register) => {
      const server = await startUplink(register, {
        bindHost: "127.0.0.1",
        port: 0,
        verifier: new StaticMachineRegistry([CREDENTIAL]),
        helloTimeoutMs: 2_000,
      });
      const world = fakeObservations();
      const feed = scriptedFeedSource("node-b");
      const diagnostics: string[] = [];
      const connector = new FleetConnector({
    uplinkUrl: uplinkUrlFor(server.address().port),
    credential: { nodeId: "node-b", secret: "an-unregistered-secret" },
    daemon: {
      clientSocketPath: "/unused",
      protocolVersion: 20,
      forkCommit: "8504e5cf",
      helloTimeoutMs: 1_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8,
      maxPendingBytes: 1_024,
      reobserveBudget: 2,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource: feed.source,
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    onDiagnostic: (message) => diagnostics.push(message),
        observationFactory: world.factory,
      });
      register(() => {
        void connector.stop();
      });
      return { server, connector, diagnostics };
    },
    async ({ server, connector, diagnostics }) => {
      connector.start();
      await waitForUplinkCondition(
        () => diagnostics.some((entry) => entry.includes("failed")),
        "the refused dial to be reported loudly",
      );
      assert.equal(
        server.open({ nodeId: "node-b", sessionId: "s", paneId: "p" }, 1_024).kind,
        "unavailable",
      );
    },
  );
});

async function profileStore(register: ResourceRegistrar) {
  const folder = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "fleet-profile-")));
  register(() => fs.rm(folder, { recursive: true, force: true }));
  const authoringRoot = join(folder, "corpus");
  const configPath = join(folder, "publisher.json");
  await fs.mkdir(authoringRoot);
  await fs.writeFile(configPath, JSON.stringify({
    corpusHome: join(folder, "publisher"), fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
    canonical: { host: shortHostname(), authoringRoot },
  }));
  const store = new AgentProfileStore({
    authoringRoot, hostId: "profile-host", hookHandlers: ["record-start"],
    // A Windows temp folder can grant other accounts access, so the lock goes in a private folder the store creates.
    env: { ...process.env, AIDB_CORPUS_CONFIG: configPath, CAIRN_CORPUS_WRITE_LOCK_DB: join(folder, "lock", "corpus.lock") },
    ...(process.platform === "win32" ? { privacy: createProfileStoragePrivacy() } : {}),
  });
  const files = [
    { kind: "markdown", path: "AGENTS.md", content: "Review the lane.\n" },
    { kind: "hook", path: "hooks/start.json", handler: "record-start" },
  ] as const;
  const proposal = await store.submitProposal((await store.approved()).head, { author: "operator", files });
  return { store, head: await store.publish(proposal.base, proposal.digest, () => true), configPath, authoringRoot, folder, digest: proposal.digest,
    statePath: join(authoringRoot, ".cairn-agent-profile", "approved.json") };
}
async function profileUplink(
  register: ResourceRegistrar, reader?: NonNullable<ConnectorUplinkServerOptions["agentProfile"]>["reader"], member: Partial<FleetConnectorOptions> = {},
) {
  const secretHash = machineSecretHash(CREDENTIAL.secret);
  const registry = new RevocableMachineRegistry({ generation: 1, admitted: [{ nodeId: CREDENTIAL.nodeId, secretHash, credentialGeneration: 1 }], revokedHashes: [] });
  const server = await startUplink(register, {
    bindHost: "127.0.0.1", port: 0, verifier: registry, helloTimeoutMs: 2_000,
    ...(reader === undefined ? {} : { agentProfile: {
      reader, isCurrentCredential: (nodeId, generation) => registry.admittedGenerations().get(nodeId) === generation,
    } }),
  });
  let admitted = false;
  const connector = new FleetConnector({
    uplinkUrl: uplinkUrlFor(server.address().port), credential: CREDENTIAL,
    daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
    session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 1_024, reobserveBudget: 2, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
    feedSource: scriptedFeedSource(CREDENTIAL.nodeId).source,
    onDiagnostic: (message) => { if (message === `connector admitted as node ${CREDENTIAL.nodeId}`) admitted = true; },
    reconnectInitialDelayMs: 60_000, reconnectMaxDelayMs: 60_000, ...member,
  });
  register(() => connector.stop());
  connector.start();
  await waitForUplinkCondition(() => admitted && server.hasControlLeg(CREDENTIAL.nodeId), "member control registration");
  return { connector, server, registry, secretHash };
}
async function profileWorld(register: ResourceRegistrar) {
  const fixture = await profileStore(register);
  return { ...fixture, ...await profileUplink(register, fixture.store) };
}
class HandTimer implements UplinkTimer {
  #nextId = 0;
  readonly #callbacks = new Map<number, { callback: () => void; delay: number }>();
  setTimeout(callback: () => void, delay: number): number { this.#callbacks.set(++this.#nextId, { callback, delay }); return this.#nextId; }
  clearTimeout(timer: unknown): void { this.#callbacks.delete(Number(timer)); }
  scheduled(delay: number): boolean { return [...this.#callbacks.values()].some((entry) => entry.delay === delay); }
  fire(delay: number): void {
    const found = [...this.#callbacks].find(([, entry]) => entry.delay === delay);
    assert.ok(found !== undefined, `no ${String(delay)} ms timer`);
    this.#callbacks.delete(found[0]);
    found[1].callback();
  }
}
const windowsOnly = { skip: process.platform === "win32" ? false : "needs Windows access lists and PowerShell" };
void test("an admitted member reads the desired manifest and its exact approved bytes", async () => {
  await withBoundedUplinkFixture(profileWorld, async ({ connector }) => {
    const desired = await connector.requestAgentProfile({ operation: "desired" });
    assert.equal(desired.outcome, "desired");
    assert.deepEqual(desired.manifest.entries.map((entry) => entry.path), ["AGENTS.md", "hooks/start.json"]);
    for (const entry of desired.manifest.entries) {
      const file = await connector.requestAgentProfile({ operation: "file", identity: desired.identity, entry });
      assert.equal(file.outcome, "file");
      assert.equal(createHash("sha256").update(file.content, "utf8").digest("hex"), entry.sha256);
      assert.equal(file.content, entry.path === "AGENTS.md" ? "Review the lane.\n" : '{"handler":"record-start"}\n');
    }
  }, "approved profile delivery");
});
void test("restore invalidates old file requests and readiness receipts even at the same revision", async () => {
  await withBoundedUplinkFixture(profileWorld, async ({ connector, server, store, statePath, head }) => {
    const desired = await connector.requestAgentProfile({ operation: "desired" });
    assert.equal(desired.outcome, "desired");
    const request = { operation: "receipt", receipt: {
      status: "ready", harness: "codex", active: desired.identity, desired: desired.identity,
    } } as const;
    assert.equal(await server.agentProfileReceiptFor(CREDENTIAL.nodeId, "codex"), undefined);
    assert.equal((await connector.requestAgentProfile(request)).outcome, "receipt");
    assert.deepEqual(await server.agentProfileReceiptFor(CREDENTIAL.nodeId, "codex"), request.receipt);
    const bytes = await fs.readFile(statePath);
    const restored = await store.restore(head, store.verifyBackup(bytes).digest, bytes, () => true);
    assert.equal(restored.revision, head.revision);
    assert.deepEqual(await connector.requestAgentProfile(request), { outcome: "refused", reason: "stale" });
    assert.deepEqual(await connector.requestAgentProfile({
      operation: "file", identity: desired.identity, entry: desired.manifest.entries[0]!,
    }), { outcome: "refused", reason: "stale" });
    assert.equal(await server.agentProfileReceiptFor(CREDENTIAL.nodeId, "codex"), undefined);
  }, "same-revision restore");
});
void test("replacing the approved file during open yields retryable unavailability", async (context) => {
  await withBoundedUplinkFixture(profileWorld, async ({ connector, statePath }) => {
    const replacement = statePath + ".replacement";
    await fs.copyFile(statePath, replacement);
    const open = fs.open;
    let replaced = false;
    const intercepted = context.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      if (args[0] === statePath && !replaced) { await fs.rename(replacement, statePath); replaced = true; }
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(await connector.requestAgentProfile({ operation: "desired" }), { outcome: "refused", reason: "unavailable" });
      assert.equal((await connector.requestAgentProfile({ operation: "desired" })).outcome, "desired");
    } finally {
      intercepted.mock.restore();
      syncBuiltinESMExports();
    }
  }, "approved file rename");
});
void test("a member store bootstraps from absent, syncs the host publication and follows a host rollback", {
  skip: process.platform === "win32" && "the member store checks POSIX modes",
}, async () => {
  const heartbeats = new HandTimer();
  await withBoundedUplinkFixture(async (register) => {
    const fixture = await profileStore(register);
    const stateRoot = join(fixture.authoringRoot, "..", "member-state");
    const statuses: string[] = [];
    const observe = () => {
      const read = readVerifiedAgentProfile(stateRoot, CREDENTIAL.nodeId);
      statuses.push(read.status);
      return read;
    };
    observe();
    // Each host read is a sync step, so the member store is sampled at every step, not on a timer.
    const reader = { approved: () => { observe(); return fixture.store.approved(); } };
    const world = await profileUplink(register, reader, {
      agentProfileStateRoot: stateRoot, nodeLock: { path: join(stateRoot, "node.lock"), release: () => Promise.resolve() },
      keepaliveTimer: heartbeats, keepaliveIntervalMs: 20, keepaliveTimeoutMs: 10,
    });
    return { ...fixture, ...world, stateRoot, statuses, observe };
  }, async ({ store, head, stateRoot, statuses, observe }) => {
    const synced = async (revision: string | null, content: string, description: string) => {
      await waitForUplinkCondition(() => {
        const read = observe();
        return read.status === "verified" && read.profile.identity.revision === revision
          && read.profile.files.find((file) => file.path === "AGENTS.md")?.content === content;
      }, description);
    };
    const heartbeat = async () => {
      await waitForUplinkCondition(() => heartbeats.scheduled(20), "member heartbeat scheduled");
      heartbeats.fire(20);
    };
    await synced(head.revision, "Review the lane.\n", "member bootstrap from an absent store");
    const folder = join(stateRoot, "agent-profiles");
    const [profileFolder] = await fs.readdir(folder);
    assert.ok(profileFolder !== undefined);
    for (const path of [stateRoot, folder, join(folder, profileFolder)]) assert.equal((await fs.stat(path)).mode & 0o777, 0o700, path);
    assert.equal((await fs.stat(join(folder, profileFolder, "current.json"))).mode & 0o777, 0o600);

    const files = [{ kind: "markdown", path: "AGENTS.md", content: "Second revision.\n" }] as const;
    const proposal = await store.submitProposal(head, { author: "operator", files });
    const next = await store.publish(proposal.base, proposal.digest, () => true);
    await heartbeat();
    await synced(next.revision, "Second revision.\n", "member sync of the second publication");

    const rollback = await store.previewRollback(head.revision!, "operator");
    const rolledBack = await store.rollback(next, head.revision!, "operator", rollback.digest, () => true);
    assert.notEqual(rolledBack.revision, next.revision);
    await heartbeat();
    await synced(rolledBack.revision, "Review the lane.\n", "member sync of the host rollback");
    const read = observe();
    assert.equal(read.status, "verified");
    assert.deepEqual(read.profile.files.map((file) => file.path), ["AGENTS.md", "hooks/start.json"]);
    assert.equal(statuses[0], "absent");
    assert.deepEqual([...new Set(statuses)].sort(), ["absent", "verified"]);
  }, "member profile store bootstrap and rollback");
});
void test("an uplink without an approved reader never falls back to the publisher environment", async () => {
  await withBoundedUplinkFixture(async (register) => {
    const { configPath, authoringRoot } = await profileStore(register);
    const previous = process.env.AIDB_CORPUS_CONFIG;
    process.env.AIDB_CORPUS_CONFIG = configPath;
    register(() => {
      if (previous === undefined) delete process.env.AIDB_CORPUS_CONFIG;
      else process.env.AIDB_CORPUS_CONFIG = previous;
    });
    const diagnosed: unknown[] = [];
    const reader = createAgentProfileStore(authoringRoot, "host".repeat(33), (error) => diagnosed.push(error));
    assert.equal(diagnosed.length, 1);
    return profileUplink(register, reader);
  }, async ({ connector }) => {
    assert.deepEqual(await connector.requestAgentProfile({ operation: "desired" }), { outcome: "refused", reason: "unavailable" });
  }, "missing approved reader");
});

// The store as the sidecar wires it, with its lock in a folder the store must create.
async function wiredProfileStore(context: TestContext, privacy?: ProfileStoragePrivacy) {
  const folder = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "wired-profile-")));
  context.after(() => fs.rm(folder, { recursive: true, force: true }));
  const authoringRoot = join(folder, "corpus");
  const configPath = join(folder, "publisher.json");
  await fs.mkdir(authoringRoot);
  await fs.writeFile(configPath, JSON.stringify({
    corpusHome: join(folder, "publisher"), fetchIntervalMinutes: 5, freshnessWindowMinutes: 15,
    canonical: { host: shortHostname(), authoringRoot },
  }));
  const lockPath = join(folder, "lock", "corpus.lock");
  const environment = { ...process.env, AIDB_CORPUS_CONFIG: configPath, CAIRN_CORPUS_WRITE_LOCK_DB: lockPath };
  const store = createAgentProfileStore(authoringRoot, "profile-host", (error) => { throw error; }, environment, privacy);
  assert.ok(store !== undefined);
  const profile = join(authoringRoot, ".cairn-agent-profile");
  return { store, profile, lockPath, draft: (content: string) => ({ author: "operator", files: [{ kind: "markdown", path: "AGENTS.md", content }] } as const) };
}

async function publishedProfileStore(context: TestContext) {
  const world = await wiredProfileStore(context);
  const proposal = await world.store.submitProposal((await world.store.history()).head, world.draft("Review the lane.\n"));
  return { ...world, head: await world.store.publish(proposal.base, proposal.digest, () => true) };
}

void test("files the wired host store writes pass the Windows privacy judgment", windowsOnly, async (context) => {
  await withSharedPowerShell(async () => {
    const world = await publishedProfileStore(context);
    const pending = await world.store.submitProposal(world.head, world.draft("Pending draft.\n"));
    const privacy = createProfileStoragePrivacy();
    const written = [[world.profile, "directory"], [join(world.profile, "proposals"), "directory"], [join(world.profile, "approved.json"), "file"],
      [join(world.profile, "proposals", pending.digest + ".json"), "file"], [dirname(world.lockPath), "directory"], [world.lockPath, "file"]] as const;
    assert.deepEqual(await Promise.all(written.map(([path, kind]) => privacy.judge(path, kind))), written.map(() => true));
    assert.deepEqual((await fs.readdir(world.profile)).filter((name) => name.endsWith(".tmp")), []);
  });
});

const foreignGrants = [
  { object: "the store directory", path: (world: Awaited<ReturnType<typeof publishedProfileStore>>) => world.profile, refusal: "Unsafe profile directory" },
  { object: "the proposals directory", path: (world: Awaited<ReturnType<typeof publishedProfileStore>>) => join(world.profile, "proposals"), refusal: "Unsafe profile directory" },
  { object: "approved.json", path: (world: Awaited<ReturnType<typeof publishedProfileStore>>) => join(world.profile, "approved.json"), refusal: "Unsafe profile file" },
  { object: "the lock directory", path: (world: Awaited<ReturnType<typeof publishedProfileStore>>) => dirname(world.lockPath), refusal: "Unsafe profile lock directory" },
  { object: "the lock file", path: (world: Awaited<ReturnType<typeof publishedProfileStore>>) => world.lockPath, refusal: "Unsafe profile lock file" },
];
for (const grant of foreignGrants) {
  void test(`the wired host store refuses a foreign grant on ${grant.object}`, windowsOnly, async (context) => {
    await withSharedPowerShell(async () => {
      const world = await publishedProfileStore(context);
      const proposals = await fs.readdir(join(world.profile, "proposals"));
      await icacls(grant.path(world), "/grant", `*${USERS_SID}:R`);
      await assert.rejects(world.store.submitProposal(world.head, world.draft("Another draft.\n")), { code: "UNSAFE", message: grant.refusal });
      assert.deepEqual(await fs.readdir(join(world.profile, "proposals")), proposals);
    });
  });
}

void test("a foreign grant on an existing lock directory refuses before any lock file is created", windowsOnly, async (context) => {
  await withSharedPowerShell(async () => {
    const world = await wiredProfileStore(context);
    await createProfileStoragePrivacy().createPrivateDirectory(dirname(world.lockPath));
    await icacls(dirname(world.lockPath), "/grant", `*${USERS_SID}:R`);
    await assert.rejects(world.store.submitProposal((await world.store.history()).head, world.draft("First draft.\n")),
      { code: "UNSAFE", message: "Unsafe profile lock directory" });
    assert.deepEqual(await fs.readdir(dirname(world.lockPath)), []);
  });
});

void test("a foreign grant on a store directory without proposals refuses before the proposals directory is created", windowsOnly, async (context) => {
  await withSharedPowerShell(async () => {
    const real = createProfileStoragePrivacy();
    // The grant lands right after this operation creates the store directory, before it is judged.
    const world = await wiredProfileStore(context, { judge: real.judge, createPrivateDirectory: async (path) => {
      await real.createPrivateDirectory(path);
      if (path.endsWith(".cairn-agent-profile")) await icacls(path, "/grant", `*${USERS_SID}:R`);
    } });
    await assert.rejects(world.store.submitProposal((await world.store.history()).head, world.draft("First draft.\n")),
      { code: "UNSAFE", message: "Unsafe profile directory" });
    assert.equal((await fs.readdir(world.profile)).includes("proposals"), false);
  });
});

void test("each wired store operation costs one inspection request per phase", windowsOnly, async (context) => {
  await withSharedPowerShell(async () => {
    const world = await publishedProfileStore(context);
    const requests = new Map<string, number>();
    const measured = async <T,>(name: string, operation: () => Promise<T>): Promise<T> => measureNativeFileReads(operation,
      (measurements: Readonly<NativeFileMeasurements>) => { requests.set(name, measurements.requests); });
    const proposal = await measured("submitProposal", () => world.store.submitProposal(world.head, world.draft("Second draft.\n")));
    await measured("readProposal", () => world.store.readProposal(proposal.digest));
    const published = await measured("publish", () => world.store.publish(proposal.base, proposal.digest, () => true));
    await measured("approved", () => world.store.approved());
    await measured("history", () => world.store.history());
    await measured("withApproved", () => world.store.withApproved(() => undefined));
    // Pruning the other pending draft after the write is its own phase.
    const next = await world.store.submitProposal(published, world.draft("Third draft.\n"));
    await world.store.submitProposal(published, world.draft("Fourth draft.\n"));
    await measured("publishWithPending", () => world.store.publish(next.base, next.digest, () => true));
    const counts = JSON.stringify(Object.fromEntries(requests));
    context.diagnostic(`inspection requests per operation: ${counts}`);
    assert.deepEqual(["approved", "history", "readProposal", "withApproved"].map((name) => requests.get(name)), [1, 1, 1, 2]);
    assert.deepEqual(["publish", "publishWithPending"].map((name) => requests.get(name)), [2, 3], counts);
    assert.ok((requests.get("submitProposal") ?? Infinity) <= 2, counts);
  });
});
void test("a member revoked during an approved read gets no profile reply", async () => {
  const started = Promise.withResolvers<void>();
  const read = Promise.withResolvers<Awaited<ReturnType<AgentProfileStore["approved"]>>>();
  await withBoundedUplinkFixture((register) => profileUplink(register, {
    approved: () => { started.resolve(); return read.promise; },
  }), async ({ connector, registry, server, secretHash }) => {
    const pending = connector.requestAgentProfile({ operation: "desired" });
    await started.promise;
    registry.applySnapshot({ generation: 2, admitted: [], revokedHashes: [secretHash] });
    read.resolve({ head: { hostId: "profile-host", epoch: null, revision: null }, revision: null });
    await new Promise<void>((resolve) => setImmediate(resolve));
    server.closeRevokedLegs(registry.admittedGenerations());
    assert.deepEqual(await pending, { outcome: "disconnected" });
  }, "member revocation");
});

const dayMs = 24 * 60 * 60 * 1000;

void test("the admitted connector publishes and withdraws lane calibration on the live uplink", async () => {
  await withBoundedUplinkFixture(async register => {
    const root = await fs.mkdtemp(join(tmpdir(), "calibration-uplink-"));
    register(() => fs.rm(root, { recursive: true, force: true }));
    const admissions: string[] = [];
    const server = await startUplink(register, {
      bindHost: "127.0.0.1", port: 0, verifier: new StaticMachineRegistry([CREDENTIAL]), helloTimeoutMs: 2_000,
      onDiagnostic: message => { if (message.includes('"control-admit"')) admissions.push(message); },
    });
    let currentLaunch = launch;
    const scheduled = new Map<symbol, () => void>();
    const beat = async () => {
      await waitForUplinkCondition(() => scheduled.size === 1, "heartbeat interval armed");
      const [key, send] = scheduled.entries().next().value!;
      scheduled.delete(key);
      send();
      await waitForUplinkCondition(() => scheduled.size === 1, "heartbeat acknowledged");
    };
    const connector = new FleetConnector({
      uplinkUrl: uplinkUrlFor(server.address().port), credential: CREDENTIAL,
      daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
      session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 1_024,
        reobserveBudget: 2, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
      feedSource: scriptedFeedSource(CREDENTIAL.nodeId).source, observationFactory: fakeObservations().factory,
      reconnectInitialDelayMs: 60_000, reconnectMaxDelayMs: 60_000,
      keepaliveIntervalMs: 100, keepaliveTimeoutMs: 75,
      keepaliveTimer: {
        setTimeout: callback => { const key = Symbol(); scheduled.set(key, callback); return key; },
        clearTimeout: key => { if (typeof key === "symbol") scheduled.delete(key); },
      },
      laneCalibrationStateRoot: root, laneCalibrationLaunch: () => currentLaunch,
      harness: { current: () => harness, refresh: () => undefined, stop: () => undefined },
    });
    register(() => connector.stop());
    return { root, server, connector, admissions, register, beat,
      changeRuntime: (changed: boolean) => {
        currentLaunch = changed ? { ...launch, codex: { ...launch.codex, route: laneEvidenceDigest("gateway/profile-b") } } : launch;
      } };
  }, async ({ root, server, connector, changeRuntime, register, admissions, beat }) => {
    const { evidence } = calibrationFixture(CREDENTIAL.nodeId, Date.now());
    assert.equal(connector.publishLaneCalibration(evidence).kind, "stored");
    connector.start();
    const read = () => server.laneCalibrationFor(CREDENTIAL.nodeId);
    await waitForUplinkCondition(() => server.hasControlLeg(CREDENTIAL.nodeId), "control leg open");
    await beat();
    assert.equal(read().kind, "unavailable");
    await beat();
    const accepted = read();
    assert.equal(accepted.kind === "current" && accepted.record.maxVerifiedLanes, 1);
    assert.equal(server.laneCalibrationFor(CREDENTIAL.nodeId, Number.MAX_SAFE_INTEGER).kind, "unavailable");
    changeRuntime(true);
    await beat();
    assert.deepEqual(read(), { kind: "unavailable", reason: "runtime-changed", recalibration: true });
    changeRuntime(false);
    await beat();
    assert.equal(read().kind, "current");
    await fs.unlink(join(root, "lane-calibration", "latest.json"));
    await beat();
    assert.deepEqual(read(), { kind: "unavailable", reason: "evidence-unavailable", recalibration: false });
    assert.equal(connector.publishLaneCalibration(evidence).kind, "stored");
    await beat();
    assert.equal(read().kind, "current");
    const replacement = await openUplinkSocket(register, server.address().port, machineSubprotocols(CREDENTIAL.secret));
    replacement.send(JSON.stringify({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      forkCommit: "8504e5cf", daemonProtocolVersion: 20 }));
    replacement.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
    await waitForUplinkCondition(() => admissions.length === 2, "replacement admitted");
    assert.deepEqual(read(), { kind: "unavailable", reason: "awaiting-evidence", recalibration: false });
    replacement.close();
    await waitForUplinkCondition(() => !server.hasControlLeg(CREDENTIAL.nodeId), "control leg closed");
    assert.deepEqual(read(), { kind: "unavailable", reason: "disconnected", recalibration: false });
  });
});

void test("calibration refuses evidence for another node", () => {
  const { evidence, observation } = calibrationFixture(CREDENTIAL.nodeId, dayMs);
  assert.deepEqual(verifyLaneEvidence({ ...evidence, nodeId: "another-node" }, CREDENTIAL.nodeId, observation, dayMs),
    { kind: "refused", reason: "wrong-node" });
});

void test("calibration refuses a different workload profile or pinned commit", () => {
  const { evidence, observation } = calibrationFixture(CREDENTIAL.nodeId, dayMs);
  const otherRevision = structuredClone(evidence);
  otherRevision.commit = "0".repeat(40);
  for (const repeat of otherRevision.levels[0]!.repeats) {
    const copy = repeat.copies[0]!;
    copy.build = { ...copy.build!, commit: otherRevision.commit };
  }
  for (const candidate of [{ ...evidence, profile: "another-profile" }, otherRevision]) {
    assert.deepEqual(verifyLaneEvidence(candidate, CREDENTIAL.nodeId, observation, dayMs),
      { kind: "refused", reason: "workload-changed" });
  }
});

void test("calibration refuses evidence at its expiry", () => {
  const { evidence, observation } = calibrationFixture(CREDENTIAL.nodeId, dayMs);
  assert.deepEqual(verifyLaneEvidence(evidence, CREDENTIAL.nodeId, observation, 31 * dayMs), { kind: "refused", reason: "expired" });
});

void test("calibration invalidation agrees with the applicable workload and machine model", () => {
  const { evidence, observation } = calibrationFixture(CREDENTIAL.nodeId, dayMs);
  const verified = verifyLaneEvidence(evidence, CREDENTIAL.nodeId, observation, dayMs);
  assert.equal(verified.kind, "verified");
  fc.assert(fc.property(fc.record({ workload: fc.boolean(), machine: fc.boolean(), runtime: fc.boolean(), expired: fc.boolean() }), flags => {
    const current: LaneCalibrationObservation = { ...observation,
      fingerprint: flags.machine ? "d".repeat(64) : observation.fingerprint,
      claude: flags.runtime ? { ...observation.claude, version: "4.0" } : observation.claude };
    const workload = flags.workload ? { version: "other", commit: managedLaneWorkload.commit } : managedLaneWorkload;
    const now = (flags.expired ? 31 : 30) * dayMs;
    const model = [
      ["workload-changed", flags.workload], ["machine-changed", flags.machine],
      ["expired", flags.expired], ["runtime-changed", flags.runtime],
    ] as const;
    const reason = model.find(([, changed]) => changed)?.[0];
    assert.equal(laneCalibrationMismatch(verified.record, current, now, workload), reason);
    const receiver = new LaneCalibrationReadings(1_000, () => now);
    const body = laneEvidenceBody(flags.workload ? { ...evidence, profile: "other" } : evidence);
    receiver.receive(CREDENTIAL.nodeId, "1", { kind: "evidence", observation: current, digest: laneEvidenceDigest(body), body });
    const reading = receiver.read();
    if (reason === undefined) assert.equal(reading.kind, "current");
    else assert.deepEqual(reading, { kind: "unavailable", reason, recalibration: true });
  }));
});

void test("calibration binds the CPU count to the independent hardware reading", () => {
  const { evidence, observation } = calibrationFixture(CREDENTIAL.nodeId, dayMs);
  assert.deepEqual(verifyLaneEvidence({ ...evidence, cpuCount: observation.cpuCount + 1 }, CREDENTIAL.nodeId, observation, dayMs),
    { kind: "refused", reason: "machine-changed" });
});

void test("calibration wire evidence removes paths and unmodeled receipt data", () => {
  const { evidence, observation } = calibrationFixture(CREDENTIAL.nodeId, dayMs);
  const first = evidence.levels[0]!.repeats[0]!.copies[0]!;
  const workspace = first.attempt.workspace;
  Object.assign(first.build!, { output: "private build output" });
  const body = laneEvidenceBody(evidence);
  assert.equal(body.includes(JSON.stringify(workspace).slice(1, -1)), false);
  assert.equal(body.includes("private build output"), false);
  assert.equal(verifyLaneEvidence(JSON.parse(body), CREDENTIAL.nodeId, observation, dayMs).kind, "verified");
});
