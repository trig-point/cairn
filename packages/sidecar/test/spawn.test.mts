import { encodeReadinessStarts } from "@cairn/contract/tracked-work-page";
import { repairSeats } from "@cairn/connector/review-seat-login";
import { DESIGN_START_WAIT_MS, type StartReading } from "../src/design-decision-start.ts";
import { designDecisionCompliance } from "../src/design-decision-compliance.ts";
import type { StartReason } from "@cairn/contract/lifted-stops";
import { GATEWAY_ROUTE_LABEL } from "@cairn/contract/fleet";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import fc from "fast-check";
import { parseConnectorFrame, type AgentPaidModelReadResult } from "@cairn/contract/fleet";
import { createPaidKeyRefusal, type PaidKeyRefusal } from "../src/gateway-accounts.ts";
import type { AgentSpawnManagedMessage, AgentSpawnMessage, AgentStateMessage } from "@cairn/contract";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { LaneReservations } from "../src/spawn/reservations.ts";
import { LiftedStopStore } from "../src/lifted-stops.ts";
import { ReadinessStartStore } from "../src/readiness-start-store.ts";
import { createStartJudge, type EarlierWork, type StartReasons } from "../src/tracked-work-judge-start.ts";
import { spawnHarness, steppedTimers } from "./fleet-spawn-harness.mts";
import { crewNoticeTargets, sendDecisionStartNotice } from "../src/crew-notice.ts";
import { readFleet } from "../src/tracked-work-owners.ts";
import { FeedConsumer } from "../src/feed/consumer.ts";
import { ScriptedFeedSource, agentList, rawAgent } from "./feed-question-harness.mts";
import { openFastStore } from "./support/tracked-work-fast-store.mts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
import { LINEAR_GRAPHQL_ENDPOINT } from "@cairn/contract/config";
import {
  NOT_DISPATCHED,
  START_STOP_WAIT_MS,
  SpawnHandler,
  SpawnAdapterFailure,
  type CreatedPane,
  type DaemonSpawnPort,
  type MachineDirectory,
  type PaneOccupancy,
  type SpawnClock,
  type SpawnDelay,
  type SpawnRequester,
  type SpawnTimer,
  type StartAgentOptions,
  type StartedAgent,
  type SpawnDirectoryResolver,
} from "../src/spawn/index.ts";

const SPAWN_MESSAGE: AgentSpawnMessage = {
  type: "agent.spawn",
  requestId: "request-1384",
  nodeId: "machine-a",
  name: "named-agent",
  kind: "codex",
  workingDirectory: "/workspace/project",
  parentAgentId: null,
};

void test("managed candidates match the launch prerequisites on each node", async () => {
  const paths = { mac: "/workspace/project", windows: "C:\\workspace\\project" }, nodes = ["mac", "windows"] as const;
  const state = fc.record({ runtime: fc.boolean(), route: fc.boolean(), workspace: fc.boolean(), clear: fc.boolean() });
  const available = { runtime: true, route: true, workspace: true, clear: true };
  const placement = { version: "1", mode: "automatic", startId: "14a3b319-dded-49aa-b61e-47eca196ffcc" } as const;
  const { name, kind } = SPAWN_MESSAGE;
  const pool = LaneReservations.open(":memory:", { mode: "configured", ceilings: { mac: 1, windows: 2 }, loadAllowsStart: () => true },
    () => ({ nodes: Object.fromEntries(nodes.map(node => [node, { slotOccupancy: 0, launchCredits: [] }])) }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  try {
    await fc.assert(fc.asyncProperty(state, state, fc.constantFrom("valid", "resume", "parent", "drive", "blank", "root", "gemini"), async (mac, windows, variant) => {
      const states = { mac, windows };
      const probes: [node: string, path: string][] = [];
      const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: new FakeSpawnPort(), reservations: pool,
        startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
        placement: { nodes: () => nodes, read: node => {
          const reading = states[node as keyof typeof states];
          return reading.runtime && reading.route && reading.clear
            ? { leg: reading, daemonGeneration: 1, runtime: "1.0.0", route: { label: "Own login", revision: "a".repeat(64) } } : "Machine unavailable";
        } },
        directoryResolver: { resolve: (node, path) => {
          probes.push([node, path]);
          const target = node as keyof typeof paths;
          return Promise.resolve(states[target].workspace ? { absolutePath: paths[target] } : { reason: "not_found" });
        } },
      });
      const request: AgentSpawnManagedMessage = { name, kind: variant === "gemini" ? "gemini" : kind, type: "agent.spawn.managed", requestId: variant, parentAgentId: null, placement,
        workingDirectory: variant === "drive" ? "./C:project" : variant === "blank" ? " " : variant === "root" ? "." : "./project/.",
        ...(variant === "resume" ? { resumeSessionId: placement.startId } : {}), ...(variant === "parent" ? { parentAgentId: "unqualified" } : {}) };
      const response = await handler.handleManagedMessage(request, { ownerId: "operator", admissionOwner: "operator" });
      const eligible = (variant === "valid" || variant === "root") ? nodes.filter(node => Object.values(states[node]).every(Boolean)) : [];
      assert.equal(response.type, "agent.spawn.placement");
      assert.equal(response.offer?.nodeId, eligible.at(-1));
      // Test contract corrected because: CAI-7316 places a managed gemini start on a gateway and reads each other machine's reason.
      if (variant === "gemini") assert.match(response.message ?? "", /^No eligible machine\. /u);
      assert.deepEqual(probes, variant === "valid" || variant === "root"
        ? nodes.filter(node => states[node].runtime && states[node].route && states[node].clear)
          .map(node => [node, variant === "root" ? "." : "project"]) : []);
    }), { examples: [[available, available, "valid"], [available, available, "gemini"]] });
  } finally { pool.close(); }
});

void test("a paused managed preview leaves confirmation free to claim the attempt", async () => {
  const { nodeId, ...fields } = SPAWN_MESSAGE;
  const pool = LaneReservations.open(":memory:", { ceilings: { [nodeId]: 2 }, loadAllowsStart: () => true },
    () => ({ nodes: { [nodeId]: { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  const release = Promise.withResolvers<{ absolutePath: string }>();
  const route = { label: "Own login", revision: "a".repeat(64) };
  const reading = { leg: {}, daemonGeneration: 1, runtime: "1.0.0", route };
  const creating = Promise.withResolvers<void>();
  const resumeCreate = Promise.withResolvers<void>();
  const port = new class extends FakeSpawnPort {
    public override async createPane(...args: Parameters<FakeSpawnPort["createPane"]>): Promise<CreatedPane> {
      const pane = await super.createPane(...args);
      creating.resolve();
      await resumeCreate.promise;
      return pane;
    }
  }();
  let probes = 0;
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port, reservations: pool,
    startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
    placement: { nodes: () => [nodeId], read: () => reading },
    directoryResolver: { resolve: async () => ++probes === 1 ? await release.promise : { absolutePath: "/workspace/project" } },
  });
  const placement = { mode: "automatic", version: "1", startId: "14a3b319-dded-49aa-b61e-47eca196ffcc" } as const;
  const request: AgentSpawnManagedMessage = { ...fields, type: "agent.spawn.managed", workingDirectory: ".", placement };
  const requester = { ownerId: "operator", admissionOwner: "operator" };
  const preview = handler.handleManagedMessage(request, requester, undefined, undefined, true);
  let starting: ReturnType<SpawnHandler["handleManagedMessage"]> | undefined;
  try {
    assert.equal(probes, 1);
    const confirmation = { nodeId, startId: placement.startId, kind: request.kind, route: { ...route, revision: "b".repeat(64) } };
    assert.partialDeepStrictEqual(await handler.handleManagedMessage({ ...request, placement: { ...placement, confirmation } }, requester),
      { type: "agent.spawn.placement", status: "confirm" });
    starting = handler.handleManagedMessage({ ...request, requestId: "confirmed", placement: { ...placement,
      confirmation: { ...confirmation, route } } }, { ...requester, ownerId: "second-connection" });
    await Promise.race([creating.promise, starting.then(result => assert.fail(JSON.stringify(result)))]);
    release.resolve({ absolutePath: "/workspace/project" });
    assert.deepEqual(await preview, { type: "agent.spawn.placement", requestId: request.requestId,
      status: "replay", nodeId });
    assert.deepEqual(port.calls, ["create:machine-a:/workspace/project"]);
  } finally {
    release.resolve({ absolutePath: "/workspace/project" });
    resumeCreate.resolve();
    try { await Promise.all([preview, starting]); } finally { pool.close(); }
  }
});

void test("without lane policy a managed start needs a named machine and can replay its result", async () => {
  const { nodeId, ...fields } = SPAWN_MESSAGE;
  const pool = LaneReservations.open(":memory:", undefined, () => assert.fail("No capacity reading is needed"));
  const port = new FakeSpawnPort();
  const reading = { leg: {}, daemonGeneration: 1, runtime: "1.0.0", route: { label: "Own login", revision: "a".repeat(64) } };
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: new FixedMachineDirectory(true), port, reservations: pool,
    startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
    placement: { nodes: () => [nodeId], read: () => reading },
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
  });
  const requester = { ownerId: "operator", admissionOwner: "operator" };
  const placement = { version: "1", startId: "14a3b319-dded-49aa-b61e-47eca196ffcc" } as const;
  const send = (intent: AgentSpawnManagedMessage["placement"]) =>
    handler.handleManagedMessage({ ...fields, type: "agent.spawn.managed", workingDirectory: ".", placement: intent }, requester);
  try {
    const explicit = { ...placement, mode: "explicit", nodeId } as const;
    const preview = await send(explicit);
    assert.partialDeepStrictEqual(preview, { type: "agent.spawn.placement", status: "confirm", offer: { nodeId } });
    assert.ok(preview.type === "agent.spawn.placement" && preview.offer);
    const confirmed = { ...explicit, confirmation: preview.offer };
    const started = await send(confirmed);
    assert.partialDeepStrictEqual(started, { type: "agent.spawned", nodeId, paneId: port.createdPane.paneId });
    assert.partialDeepStrictEqual(await send(confirmed), { type: "agent.spawn.placement", status: "replay",
      result: { nodeId, paneId: port.createdPane.paneId } });
    assert.partialDeepStrictEqual(await send({ ...placement, mode: "automatic", startId: "24a3b319-dded-49aa-b61e-47eca196ffcc" }),
      { type: "agent.spawn.placement", status: "reusable", message: "Automatic placement is off" });
    assert.deepEqual(port.calls, ["create:machine-a:/workspace/project", "start:machine-a:created-pane:named-agent:codex"]);
  } finally { pool.close(); }
});

void test("a numbered start takes the first free name, and two at once never take the same one", async (context) => {
  const { nodeId, ...fields } = SPAWN_MESSAGE;
  const route = { label: "Own login", revision: "a".repeat(64) };
  const world = (agentNames: readonly string[]) => {
    const pool = LaneReservations.open(":memory:", undefined, () => assert.fail("No capacity reading is needed"));
    context.after(() => pool.close());
    pool.useLiveFleet(() => ({ agents: agentNames.map((agentName) => ({ agentName }) as AgentStateMessage), panes: new Set<string>() }));
    const port = new PanePerStartPort();
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: new FixedMachineDirectory(true), port, reservations: pool,
      startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
      placement: { nodes: () => [nodeId], read: () => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0", route }) },
      directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
    });
    const start = (number: number, numberTakenName = true) => {
      const startId = `14a3b319-dded-49aa-b61e-${String(number).padStart(12, "0")}`;
      return handler.handleManagedMessage({ ...fields, name: "misc", type: "agent.spawn.managed", workingDirectory: ".",
        requestId: `request-${number}`, ...(numberTakenName ? { numberTakenName } : {}),
        placement: { version: "1", mode: "explicit", nodeId, startId, confirmation: { nodeId, startId, kind: fields.kind, route } },
      }, { ownerId: "operator", admissionOwner: "operator" });
    };
    return { handler, port, start };
  };
  const started = (port: FakeSpawnPort) => port.startOptions.map((options) => options.name);

  const gap = world(["misc", "misc-3"]);
  const both = await Promise.all([gap.start(1), gap.start(2)]);
  assert.deepEqual(both.map((reply) => reply.type === "agent.spawned" ? reply.name : reply), ["misc-2", "misc-4"]);
  assert.deepEqual(started(gap.port).toSorted(), ["misc-2", "misc-4"]);
  // The same request again is the same start under the same name, never a second one.
  assert.partialDeepStrictEqual(await gap.start(1), { type: "agent.spawn.placement", status: "replay", result: { name: "misc-2" } });
  assert.equal(gap.port.startOptions.length, 2);

  // No agent holds the name yet; only the start still open does.
  const open = world([]);
  open.port.held = Promise.withResolvers<void>();
  const first = open.start(1);
  await open.port.entered.promise;
  const release = open.port.held;
  open.port.held = undefined;
  assert.partialDeepStrictEqual(await open.start(2), { type: "agent.spawned", name: "misc-2" });
  release.resolve();
  assert.partialDeepStrictEqual(await first, { type: "agent.spawned", name: "misc" });

  const typed = world(["misc"]);
  await typed.start(1, false);
  assert.deepEqual(started(typed.port), ["misc"]);

  const full = world(["misc", ...Array.from({ length: 9 }, (_unused, index) => `misc-${index + 2}`)]);
  assert.partialDeepStrictEqual(await full.start(1), { type: "agent.spawn.placement", status: "reusable", message: "misc to misc-10 are all taken" });
  assert.deepEqual(started(full.port), []);

  const unmanaged = world(["misc"]);
  assert.partialDeepStrictEqual(await unmanaged.handler.handleClientMessage(
    { ...SPAWN_MESSAGE, name: "misc", numberTakenName: true }, { ownerId: "operator", admissionOwner: "operator", oneShot: true }),
    { type: "agent.spawned", name: "misc-2" });

  // A page's direct start gets the next name with no capacity set and no ticket.
  for (const kind of ["gemini", "muse"] as const) {
    assert.partialDeepStrictEqual(await world(["misc"]).handler.handleClientMessage(
      { ...SPAWN_MESSAGE, kind, name: "misc", numberTakenName: true }, { ownerId: "operator", admissionOwner: "operator", profileException: kind, profile: null }),
      { type: "agent.spawned", name: "misc-2" }, kind);
  }
});

void test("a browser keeps an observed start when its final write fails", async () => {
  const { nodeId, ...fields } = SPAWN_MESSAGE;
  const root = await mkdtemp(join(tmpdir(), "spawn-finalize-"));
  const path = join(root, "attempts.sqlite");
  const pool = LaneReservations.open(path, undefined, () => assert.fail("No capacity reading is needed"));
  const database = new DatabaseSync(path);
  try {
    database.exec(`CREATE TRIGGER reject_reply BEFORE UPDATE ON lane_attempts
      WHEN json_type(NEW.state, '$.reply') = 'object' BEGIN SELECT RAISE(FAIL, 'fixture write fault'); END`);
    const port = new FakeSpawnPort();
    const route = { label: "Own login", revision: "a".repeat(64) };
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: new FixedMachineDirectory(true), port, reservations: pool,
      startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
      placement: { nodes: () => [nodeId], read: () => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0", route }) },
      directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
    });
    const startId = "14a3b319-dded-49aa-b61e-47eca196ffcc";
    const request: AgentSpawnManagedMessage = { ...fields, type: "agent.spawn.managed", workingDirectory: ".",
      placement: { version: "1", mode: "explicit", nodeId, startId, confirmation: { nodeId, startId, kind: fields.kind, route } } };
    const requester = { ownerId: "operator", admissionOwner: "browser:operator" };
    assert.partialDeepStrictEqual(await handler.handleManagedMessage(request, requester, undefined, undefined, true),
      { type: "agent.spawned", nodeId, paneId: port.createdPane.paneId });
    assert.partialDeepStrictEqual(await handler.handleManagedMessage({ ...request, requestId: "retry" }, requester, undefined, undefined, true),
      { type: "agent.spawn.placement", status: "replay" });
    assert.equal(port.calls.filter(call => call.startsWith("start:")).length, 1);
  } finally { database.close(); pool.close(); await rm(root, { recursive: true, force: true }); }
});

void test("Forget before final settlement prevents a late success from changing replay", async context => {
  const { nodeId, ...fields } = SPAWN_MESSAGE;
  const pool = LaneReservations.open(":memory:", undefined, () => assert.fail("No capacity reading is needed"));
  context.after(() => pool.close());
  const launched = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const clock = new FakeSpawnClock();
  const port = new class extends FakeSpawnPort {
    public override async startAgent(...args: Parameters<FakeSpawnPort["startAgent"]>): Promise<StartedAgent> {
      const started = await super.startAgent(...args);
      launched.resolve();
      await finish.promise;
      return { ...started, sessionId: null };
    }
  }();
  const route = { label: "Own login", revision: "a".repeat(64) };
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: new FixedMachineDirectory(true), port, reservations: pool,
    startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000, clock: clock.clock, timer: clock.timer,
    placement: { nodes: () => [nodeId], read: () => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0", route }) },
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
  });
  const startId = "14a3b319-dded-49aa-b61e-47eca196ffcc";
  const request: AgentSpawnManagedMessage = { ...fields, type: "agent.spawn.managed", workingDirectory: ".",
    placement: { version: "1", mode: "explicit", nodeId, startId, confirmation: { nodeId, startId, kind: fields.kind, route } } };
  const requester = { ownerId: "operator", admissionOwner: "operator" };
  const starting = handler.handleManagedMessage(request, requester);
  try {
    await Promise.race([launched.promise, starting.then(result => assert.fail(JSON.stringify(result)))]);
    const { paneId, terminalId } = port.createdPane;
    const clear = pool.prepareForget({ type: "agent.forget", requestId: "forget", nodeId, paneId,
      agentId: terminalId, occurrenceId: STARTED_OCCURRENCE_ID }, requester.ownerId);
    assert.ok(clear);
    clear();
  } finally {
    finish.resolve();
  }
  const response = await starting;
  assert.partialDeepStrictEqual(response, { type: "agent.spawn.placement", status: "replay",
    message: "Reservation released by operator" });
  assert.deepEqual(await handler.handleManagedMessage({ ...request, requestId: "retry" }, requester),
    { type: "agent.spawn.placement", requestId: "retry", status: "replay", nodeId, message: "Reservation released by operator" });
  assert.partialDeepStrictEqual(await handler.handleManagedMessage({ ...request, requestId: "web-retry" }, requester, undefined, undefined, true),
    { type: "error", code: "spawn-failed", message: "Reservation released by operator" });
});

void test("a relay replay stays consumed when storage faults during its connector read", async () => {
  const { nodeId, ...fields } = SPAWN_MESSAGE;
  const root = await mkdtemp(join(tmpdir(), "relay-replay-fault-"));
  const path = join(root, "attempts.sqlite");
  const pool = LaneReservations.open(path, undefined, () => assert.fail("No capacity reading is needed"));
  const database = new DatabaseSync(path);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  try {
    const port = new FakeSpawnPort();
    const route = { label: "Own login", revision: "a".repeat(64) };
    const startId = "14a3b319-dded-49aa-b61e-47eca196ffcc";
    const placement = { version: "1", mode: "explicit", startId, nodeId } as const;
    const launch = { ...fields, type: "agent.spawn.managed", workingDirectory: "." } as const;
    const requester = { ownerId: "relay", admissionOwner: "relay", admissionPayload: launch };
    const unrelatedId = "8962ac36-9c4c-4955-8c6a-f9f2ff49fa19";
    const unrelated = pool.claim({ ...SPAWN_MESSAGE, requestId: unrelatedId }, requester, true);
    assert.ok("reserve" in unrelated);
    const other = unrelated.reserve(nodeId, route);
    const claim = pool.claim({ requestId: startId, name: fields.name, kind: fields.kind },
      { ...requester, admissionPayload: [placement, launch] }, true);
    assert.ok("reserve" in claim);
    const start = claim.reserve(nodeId, route);
    start.beforeCreate();
    start.bind(port.createdPane);
    start.beforeStart({});
    start.finish();
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: new FixedMachineDirectory(true), port, reservations: pool,
      startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
      placement: { nodes: () => [nodeId], read: () => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0", route }) },
      readStartAttempt: async (_nodeId, id, revoke) => {
        assert.equal(id, start.id);
        assert.equal(revoke, false);
        entered.resolve();
        await resume.promise;
        return { isCurrent: () => true, outcome: { kind: "bound", pane: port.createdPane, start: "consumed",
          receipt: { result: { paneId: port.createdPane.paneId, agentId: port.createdPane.terminalId, sessionId: "original" } } } };
      },
    });
    const reply = handler.handleManagedMessage({ ...launch, placement, requestId: "retry" }, requester);
    await Promise.race([entered.promise, reply.then(result => assert.fail(JSON.stringify(result)))]);
    try {
      database.exec(`CREATE TRIGGER reject_unrelated BEFORE UPDATE ON lane_attempts WHEN NEW.request_id = '${other.id}'
        BEGIN SELECT RAISE(FAIL, 'fixture write fault'); END`);
      assert.throws(() => other.beforeCreate(), /Lane reservation storage unavailable/u);
    } finally { resume.resolve(); }
    const result = await reply;
    assert.deepEqual(result, { type: "agent.spawn.placement", requestId: "retry", status: "replay", nodeId });
    assert.deepEqual(port.calls, []);
  } finally { database.close(); pool.close(); await rm(root, { recursive: true, force: true }); }
});

void test("a source hold after busy leaves a reserved pane open even when sampled empty", async () => {
  const { nodeId, ...fields } = SPAWN_MESSAGE;
  const pool = LaneReservations.open(":memory:", undefined, () => assert.fail("No capacity reading is needed"));
  const port = new FakeSpawnPort();
  port.startFailure = new SpawnAdapterFailure("agent.start refused: source-held", { agentPresent: false });
  const route = { label: "Own login", revision: "a".repeat(64) };
  const reading = { leg: {}, daemonGeneration: 1, runtime: "1.0.0", route };
  const recoveryReads: string[] = [];
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: new FixedMachineDirectory(true), port, reservations: pool,
    startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
    placement: { nodes: () => [nodeId], read: () => reading },
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
    readStartAttempt: (_node, id) => {
      recoveryReads.push(id);
      return Promise.resolve({ isCurrent: () => true, outcome: {
        kind: "bound", pane: port.createdPane, start: "revoked", refusal: "source-held", settlement: { kind: "no-write", attemptId: id },
      } });
    },
  });
  const startId = "14a3b319-dded-49aa-b61e-47eca196ffcc";
  try {
    const result = await handler.handleManagedMessage({ ...fields, type: "agent.spawn.managed", workingDirectory: ".",
      placement: { mode: "explicit", version: "1", nodeId, startId, confirmation: { nodeId, startId, kind: fields.kind, route } },
    }, { ownerId: "operator", admissionOwner: "operator" });
    assert.equal(port.startOptions.length, 1);
    assert.equal(recoveryReads.length, 1);
    assert.partialDeepStrictEqual(result, { type: "agent.spawn.placement", status: "consumed" });
    assert.ok(result.type === "agent.spawn.placement");
    assert.match(result.message ?? "", /was left open/u);
    assert.deepEqual(port.closeAttempts, [], "a sampled empty pane can acquire a command before close");
    assert.deepEqual(port.occupancyChecks, []);
  } finally { pool.close(); }
});

void test("a late reservation proof cannot trigger a pane close", async () => {
  const { nodeId, ...fields } = SPAWN_MESSAGE;
  const pool = LaneReservations.open(":memory:", undefined, () => assert.fail("No capacity reading is needed"));
  const port = new FakeSpawnPort();
  port.startFailure = new SpawnAdapterFailure("agent.start refused", { agentPresent: false });
  const clock = new FakeSpawnClock();
  const proofRequested = Promise.withResolvers<string>();
  const releaseProof = Promise.withResolvers<void>();
  const route = { label: "Own login", revision: "a".repeat(64) };
  const reading = { leg: {}, daemonGeneration: 1, runtime: "1.0.0", route };
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: new FixedMachineDirectory(true), port, reservations: pool,
    startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000, clock: clock.clock, timer: clock.timer,
    placement: { nodes: () => [nodeId], read: () => reading },
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
    readStartAttempt: async (_node, id) => {
      proofRequested.resolve(id);
      await releaseProof.promise;
      return { isCurrent: () => true, outcome: { kind: "bound", pane: port.createdPane, start: "revoked",
        settlement: { kind: "no-write", attemptId: id } } };
    },
  });
  const startId = "14a3b319-dded-49aa-b61e-47eca196ffcc";
  try {
    const pending = handler.handleManagedMessage({ ...fields, type: "agent.spawn.managed", workingDirectory: ".",
      placement: { mode: "explicit", version: "1", nodeId, startId, confirmation: { nodeId, startId, kind: fields.kind, route } },
    }, { ownerId: "operator", admissionOwner: "operator" });
    await proofRequested.promise;
    clock.advance(1000);
    const result = await pending;
    assert.ok(result.type === "agent.spawn.placement");
    assert.match(result.message ?? "", /close timed out/u);
    releaseProof.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(port.closeAttempts, []);
  } finally { pool.close(); }
});

class FixedMachineDirectory implements MachineDirectory {
  private readonly connected: boolean;

  public constructor(connected: boolean) {
    this.connected = connected;
  }

  public isConnected(nodeId: string): boolean {
    assert.equal(nodeId, SPAWN_MESSAGE.nodeId);
    return this.connected;
  }
}

type FakeForegroundProcess = Readonly<{
  pid: number;
  name: string;
}>;

type FakePaneProcessInfo = Readonly<{
  shellPid: number | undefined;
  foregroundProcessGroupId: number | undefined;
  foregroundProcesses: readonly FakeForegroundProcess[];
}>;

const READY_SHELL_PROCESS_INFO: FakePaneProcessInfo = {
  shellPid: 42,
  foregroundProcessGroupId: 42,
  foregroundProcesses: [{ pid: 42, name: "zsh" }],
};

const INITIALIZING_SHELL_PROCESS_INFO: FakePaneProcessInfo = {
  shellPid: 42,
  foregroundProcessGroupId: 42,
  foregroundProcesses: [
    { pid: 43, name: "bash" },
    { pid: 42, name: "zsh" },
  ],
};

function isAvailableShellProcessInfo(processInfo: FakePaneProcessInfo): boolean {
  if (
    processInfo.shellPid === undefined
    || processInfo.foregroundProcessGroupId !== processInfo.shellPid
    || processInfo.foregroundProcesses.length !== 1
  ) {
    return false;
  }
  const foregroundProcess = processInfo.foregroundProcesses[0];
  return foregroundProcess !== undefined
    && foregroundProcess.pid === processInfo.shellPid
    && [
      "sh",
      "bash",
      "dash",
      "zsh",
      "fish",
      "ksh",
      "mksh",
      "csh",
      "tcsh",
      "elvish",
      "xonsh",
      "nu",
      "pwsh",
      "powershell",
      "cmd",
    ].includes(
      foregroundProcess.name
        .split(/[\\/]/u)
        .at(-1)
        ?.replace(/^-+/u, "")
        .toLowerCase() ?? "",
    );
}

const STARTED_OCCURRENCE_ID = "occurrence-started";

class FakeSpawnPort implements DaemonSpawnPort {
  public readonly calls: string[] = [];
  public readonly closeAttempts: string[] = [];
  public readonly closedPaneIds: string[] = [];
  public readonly readinessChecks: string[] = [];
  public readonly occupancyChecks: string[] = [];
  public createFailure: unknown;
  public startFailure: unknown;
  public startFailureSequence: unknown[] = [];
  public rawStartFailure: unknown;
  public synchronousStartFailureSequence: unknown[] = [];
  public closeFailure: unknown;
  public neverSettlesOnClose = false;
  public resolveLateClose: (() => void) | undefined;
  public lateCloseSettled = false;
  public occupancyFailure: unknown;
  public neverSettlesOnOccupancy = false;
  public paneOccupancy: PaneOccupancy = { status: "empty" };
  public synchronousStartFailure: unknown;
  public rejectRawStartFailure = false;
  public readinessFailure: unknown;
  public readinessFailureAfterFirst: unknown;
  public neverSettlesOnStart = false;
  public neverSettlesOnStartAfterFirst = false;
  public resolveLateStart: (() => void) | undefined;
  public rejectLateStart: (() => void) | undefined;
  public lateStartSettled = false;
  public lateStartRejected = false;
  public deferNextStart = false;
  public resolveDeferredStart: ((agent: StartedAgent) => void) | undefined;
  public neverSettlesOnReadiness = false;
  public deferReadiness = false;
  public resolveDeferredReadiness: (() => void) | undefined;
  public paneProcessInfo: FakePaneProcessInfo = READY_SHELL_PROCESS_INFO;
  public paneProcessInfoSequence: FakePaneProcessInfo[] = [];
  /** When set, decides readiness in place of the process-info fixtures. */
  public readyWhen: (() => boolean) | undefined;
  public lastPaneReady = true;
  public startCalledBeforePaneReady = false;
  public readonly createdPane = {
    paneId: "created-pane",
    terminalId: "created-terminal",
    workspaceId: "created-workspace",
    ownership: "created-ownership",
  };
  public expectedAgentArgs: readonly string[] = [];
  public readonly startOptions: StartAgentOptions[] = [];
  public startedAgent: unknown = {
    agentId: "agent-a",
    startedState: "interactive_ready",
    sessionId: "session-a",
    paneId: "created-pane",
    occurrenceId: STARTED_OCCURRENCE_ID,
  };

  public createPane(nodeId: string, workingDirectory: string, requester?: SpawnRequester): Promise<CreatedPane> {
    this.calls.push(`create:${nodeId}:${workingDirectory}`);
    if (this.createFailure !== undefined) {
      return Promise.reject(asDaemonError(this.createFailure));
    }
    requester?.reservation?.beforeCreate(requester.replyFields);
    requester?.reservation?.bind(this.createdPane);
    return Promise.resolve(this.createdPane);
  }

  public isPaneReady(nodeId: string, pane: CreatedPane): ReturnType<DaemonSpawnPort["isPaneReady"]> {
    assert.equal(nodeId, SPAWN_MESSAGE.nodeId);
    const paneId = pane.paneId;
    this.readinessChecks.push(paneId);
    const nextProcessInfo = this.paneProcessInfoSequence.shift();
    if (nextProcessInfo !== undefined) {
      this.paneProcessInfo = nextProcessInfo;
    }
    this.lastPaneReady = this.readyWhen?.() ?? isAvailableShellProcessInfo(this.paneProcessInfo);
    const readinessFailure = this.readinessFailure
      ?? (this.readinessChecks.length > 1 ? this.readinessFailureAfterFirst : undefined);
    if (readinessFailure !== undefined) {
      return Promise.reject(asDaemonError(readinessFailure));
    }
    if (this.neverSettlesOnReadiness) {
      return new Promise<Awaited<ReturnType<DaemonSpawnPort["isPaneReady"]>>>(() => undefined);
    }
    if (this.deferReadiness) {
      return new Promise<Awaited<ReturnType<DaemonSpawnPort["isPaneReady"]>>>((resolveReadiness) => {
        this.resolveDeferredReadiness = () => resolveReadiness({ kind: this.lastPaneReady ? "ready" : "waiting" });
      });
    }
    return Promise.resolve({ kind: this.lastPaneReady ? "ready" : "waiting" });
  }

  public getPaneOccupancy(nodeId: string, pane: CreatedPane): Promise<PaneOccupancy> {
    assert.equal(nodeId, SPAWN_MESSAGE.nodeId);
    const paneId = pane.paneId;
    this.occupancyChecks.push(paneId);
    if (this.occupancyFailure !== undefined) {
      return Promise.reject(asDaemonError(this.occupancyFailure));
    }
    if (this.neverSettlesOnOccupancy) {
      return new Promise<PaneOccupancy>(() => undefined);
    }
    return Promise.resolve(this.paneOccupancy);
  }

  public startAgent(
    nodeId: string,
    pane: CreatedPane,
    options: StartAgentOptions,
    requester?: SpawnRequester,
  ): Promise<StartedAgent> {
    requester?.reservation?.beforeStart(options);
    this.calls.push(`start:${nodeId}:${pane.paneId}:${options.name}:${options.kind}`);
    this.startOptions.push(options);
    if (!this.lastPaneReady) {
      this.startCalledBeforePaneReady = true;
    }
    assert.deepEqual(options.args, this.expectedAgentArgs);
    const nextStartFailure = this.startFailureSequence.shift();
    if (nextStartFailure !== undefined) {
      return Promise.reject(asDaemonError(nextStartFailure));
    }
    if (this.deferNextStart) {
      this.deferNextStart = false;
      return new Promise<StartedAgent>((resolveStart) => {
        this.resolveDeferredStart = resolveStart;
      });
    }
    const startAttemptCount = this.calls.filter((call) => call.startsWith("start:")).length;
    if (this.neverSettlesOnStart || (this.neverSettlesOnStartAfterFirst && startAttemptCount > 1)) {
      return new Promise<StartedAgent>((resolveStart, rejectStart) => {
        this.resolveLateStart = () => {
          this.lateStartSettled = true;
          resolveStart(this.startedAgent as StartedAgent);
        };
        this.rejectLateStart = () => {
          this.lateStartRejected = true;
          rejectStart(new Error("late start rejection"));
        };
      });
    }
    if (this.synchronousStartFailure !== undefined) {
      throw asDaemonError(this.synchronousStartFailure);
    }
    const nextSynchronousStartFailure = this.synchronousStartFailureSequence.shift();
    if (nextSynchronousStartFailure !== undefined) {
      throw asDaemonError(nextSynchronousStartFailure);
    }
    if (this.rejectRawStartFailure) {
      return Promise.resolve().then(() => {
        throw this.rawStartFailure;
      });
    }
    if (this.startFailure !== undefined) {
      return Promise.reject(asDaemonError(this.startFailure));
    }
    return Promise.resolve(this.startedAgent as StartedAgent);
  }

  public closePane(nodeId: string, pane: CreatedPane): Promise<void> {
    const paneId = pane.paneId;
    this.calls.push(`close:${nodeId}:${paneId}`);
    this.closeAttempts.push(paneId);
    if (this.closeFailure !== undefined) {
      return Promise.reject(asDaemonError(this.closeFailure));
    }
    if (this.neverSettlesOnClose) {
      return new Promise<void>((resolveClose) => {
        this.resolveLateClose = () => {
          this.lateCloseSettled = true;
          resolveClose();
        };
      });
    }
    this.closedPaneIds.push(paneId);
    return Promise.resolve();
  }
}

type ScheduledFakeTimer = {
  dueMs: number;
  callback: () => void;
  cancelled: boolean;
};

class FakeSpawnClock {
  public nowMs = 0;
  public timerScheduleCount = 0;
  public timerCancelCount = 0;
  public readonly delayCalls: number[] = [];
  public readonly clock: SpawnClock = () => this.nowMs;
  public readonly delay: SpawnDelay = async (delayMs) => {
    this.delayCalls.push(delayMs);
    this.advance(delayMs);
    await Promise.resolve();
  };
  public readonly timer: SpawnTimer = (callback, delayMs) => {
    this.timerScheduleCount += 1;
    const scheduledTimer: ScheduledFakeTimer = {
      dueMs: this.nowMs + delayMs,
      callback,
      cancelled: false,
    };
    this.scheduledTimers.push(scheduledTimer);
    this.runDueTimers();
    return () => {
      scheduledTimer.cancelled = true;
      this.timerCancelCount += 1;
    };
  };
  private readonly scheduledTimers: ScheduledFakeTimer[] = [];

  public get activeTimerCount(): number {
    return this.scheduledTimers.filter((scheduledTimer) => !scheduledTimer.cancelled).length;
  }

  public advance(delayMs: number): void {
    this.nowMs += delayMs;
    this.runDueTimers();
  }

  private runDueTimers(): void {
    while (true) {
      const dueTimer = this.scheduledTimers.find(
        (scheduledTimer) => !scheduledTimer.cancelled && scheduledTimer.dueMs <= this.nowMs,
      );
      if (dueTimer === undefined) {
        return;
      }
      dueTimer.cancelled = true;
      dueTimer.callback();
    }
  }
}

type TestSpawnHandler = SpawnHandler & Readonly<{
  fakeClock: FakeSpawnClock;
  resolverCalls: Array<Readonly<{ nodeId: string; path: string }>>;
  diagnostics: string[];
}>;

// Written out by hand so a change to the handler's wording cannot pass by changing both sides.
const READINESS_TIMEOUT_MESSAGE = "The shell on machine-a took too long to start.";

function handlerFor(
  port: FakeSpawnPort,
  connected = true,
  startTimeoutMs = 1000,
  allowedKinds: readonly string[] | undefined = ["codex"],
  agentArgs: readonly string[] = [],
  readinessTimeoutMs = startTimeoutMs,
  daemonCallTimeoutMs = 1000,
  runtime: Readonly<{
    clock?: SpawnClock;
    delay?: SpawnDelay;
    timer?: SpawnTimer;
    busyRetryBackoffMs?: number;
    bypassFor?: (nodeId: string) => "allowed" | "not-allowed" | undefined;
  }> = {},
): TestSpawnHandler {
  const fakeClock = new FakeSpawnClock();
  const resolverCalls: Array<Readonly<{ nodeId: string; path: string }>> = [];
  const diagnostics: string[] = [];
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: new FixedMachineDirectory(connected),
    port,
    directoryResolver: {
      resolve: (nodeId, path) => {
        resolverCalls.push({ nodeId, path });
        return Promise.resolve({ absolutePath: path });
      },
    },
    allowedKinds,
    startTimeoutMs,
    readinessTimeoutMs,
    daemonCallTimeoutMs,
    agentArgs,
    ...(runtime.busyRetryBackoffMs === undefined
      ? {}
      : { busyRetryBackoffMs: runtime.busyRetryBackoffMs }),
    ...(runtime.bypassFor === undefined ? {} : { bypassFor: runtime.bypassFor }),
    clock: runtime.clock ?? fakeClock.clock,
    delay: runtime.delay ?? fakeClock.delay,
    timer: runtime.timer ?? fakeClock.timer,
    onDiagnostic: (diagnostic) => {
      diagnostics.push(diagnostic);
    },
  });
  return Object.assign(handler, { fakeClock, resolverCalls, diagnostics });
}

async function flushMicrotasks(): Promise<void> {
  for (let pass = 0; pass < 100; pass += 1) {
    await Promise.resolve();
  }
}

function daemonFailure(
  message: string,
  details: Readonly<Record<string, unknown>> = {},
): Error & Readonly<Record<string, unknown>> {
  return Object.assign(new Error(message), details);
}

function asDaemonError(failure: unknown): Error {
  if (failure instanceof Error) {
    return failure;
  }
  if (typeof failure === "object" && failure !== null && !Array.isArray(failure)) {
    return Object.assign(new Error("fake daemon failure"), failure);
  }
  return new Error(String(failure));
}

void test("disconnected machine returns a specific error before touching the daemon", async () => {
  const port = new FakeSpawnPort();
  const response = await handlerFor(port, false).handleClientMessage(SPAWN_MESSAGE);

  assert.deepEqual(response, {
    type: "error",
    requestId: SPAWN_MESSAGE.requestId,
    code: "machine-not-connected",
    message: "Machine machine-a is not connected",
    dispatch: "not dispatched",
  });
  assert.deepEqual(port.calls, []);
});

void test("herdr v0.9.1 agent-name vectors are checked before directory resolution or pane creation", async () => {
  const vectors = [
    { valid: true, names: ["a", "reviewer-one", "reviewer_2", "a".repeat(32)] },
    { valid: false, names: ["", " reviewer", "reviewer ", "reviewer one", "Reviewer", "1reviewer", "reviewer.one", "a".repeat(33), "switch-0123456789abcdefghijklmno"] },
  ];
  for (const vector of vectors) {
    for (const name of vector.names) {
      const port = new FakeSpawnPort();
      const handler = handlerFor(port);
      const response = await handler.handleClientMessage({ ...SPAWN_MESSAGE, name });
      if (vector.valid) {
        assert.equal(response.type, "agent.spawned", JSON.stringify(name));
        assert.ok(port.calls[0]?.startsWith("create:"));
        assert.equal(handler.resolverCalls.length, 1);
      } else {
        assert.equal(response.type, "error", JSON.stringify(name));
        assert.equal(response.code, "validation-failed");
        assert.equal(response.fieldPath, "name");
        assert.deepEqual(port.calls, []);
        assert.deepEqual(handler.resolverCalls, []);
      }
    }
  }
});

void test("out-of-root working directories are refused before workspace creation", async () => {
  const port = new FakeSpawnPort();
  const resolver: SpawnDirectoryResolver = {
    resolve: () => Promise.resolve({ reason: "outside_root" }),
  };
  const fakeClock = new FakeSpawnClock();
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: new FixedMachineDirectory(true),
    port,
    directoryResolver: resolver,
    startTimeoutMs: 50,
    readinessTimeoutMs: 50,
    daemonCallTimeoutMs: 50,
    clock: fakeClock.clock,
    delay: fakeClock.delay,
    timer: fakeClock.timer,
  });
  const response = await handler.handleClientMessage({ ...SPAWN_MESSAGE, workingDirectory: "/outside" });
  assert.deepEqual(response, {
    type: "error",
    requestId: SPAWN_MESSAGE.requestId,
    code: "validation-failed",
    message: "The working directory is invalid: outside_root. Nothing was created.",
    dispatch: "not dispatched",
    fieldPath: "workingDirectory",
  });
  assert.deepEqual(port.calls, []);
});

void test("agent_name_taken with unknown presence closes only after an empty occupancy read", async () => {
  const port = new FakeSpawnPort();
  port.startFailure = daemonFailure("agent name is already in use", {
    code: "agent_name_taken",
  });
  port.paneOccupancy = { status: "empty" };

  const response = await handlerFor(port).handleClientMessage(SPAWN_MESSAGE);

  assert.equal(response.type, "error");
  assert.equal(response.code, "agent-name-taken");
  assert.deepEqual(port.occupancyChecks, ["created-pane"]);
  assert.deepEqual(port.closeAttempts, ["created-pane"]);
  assert.deepEqual(port.closedPaneIds, ["created-pane"]);
  assert.match(response.message, /Pane created-pane was closed\./u);
});

void test("red condition: agent_pane_busy is retried until the next start succeeds", async () => {
  for (const failureStyle of ["rejected", "thrown"] as const) {
    const port = new FakeSpawnPort();
    const failures = failureStyle === "rejected"
      ? port.startFailureSequence
      : port.synchronousStartFailureSequence;
    failures.push({
      error: {
        code: "agent_pane_busy",
        message: "pane is busy while the shell settles",
      },
    });
    const handler = handlerFor(port, true, 20, ["codex"], [], 5, 7, { busyRetryBackoffMs: 1 });
    const response = await handler.handleClientMessage(SPAWN_MESSAGE);

    assert.equal(response.type, "agent.spawned", failureStyle);
    assert.equal(port.calls.filter((call) => call.startsWith("start:")).length, 2, failureStyle);
    assert.deepEqual(port.occupancyChecks, [], failureStyle);
    assert.deepEqual(port.closeAttempts, [], failureStyle);
    assert.deepEqual(handler.fakeClock.delayCalls, [1], failureStyle);
  }
});

void test("red condition: non-busy start failures are not retried", async () => {
  for (const agentPresent of [false, true]) {
    const port = new FakeSpawnPort();
    port.startFailure = {
      error: {
        code: "daemon-start-failed",
        message: "ordinary start failure",
        agentPresent,
      },
    };
    const response = await handlerFor(port).handleClientMessage(SPAWN_MESSAGE);
    const expectedClosedPanes = agentPresent ? [] : ["created-pane"];

    assert.equal(response.type, "error");
    assert.equal(response.code, "spawn-failed");
    assert.match(response.message, /ordinary start failure/u);
    assert.equal(port.calls.filter((call) => call.startsWith("start:")).length, 1);
    assert.deepEqual(port.occupancyChecks, []);
    assert.deepEqual(port.closeAttempts, expectedClosedPanes);
    assert.deepEqual(port.closedPaneIds, expectedClosedPanes);
  }
});

void test("every way out of a start is recorded, a repeat adds no row, and the store never stands in the way", async context => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-spawn-starts-"));
  // Hooks run in the order added, and Windows cannot delete an open SQLite file, so one hook closes and then removes.
  const open: { close(): void }[] = [];
  context.after(async () => { for (const each of open) each.close(); await rm(folder, { recursive: true, force: true }); });
  const path = join(folder, "starts.sqlite");
  const starts = new ReadinessStartStore({ path, lookup: () => ({ kind: "none" }), schedule: () => undefined });
  open.push(starts);
  const pool = LaneReservations.open(":memory:", undefined, () => assert.fail("Capacity policy is disabled"));
  context.after(() => pool.close());
  const port = new FakeSpawnPort();
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: new FixedMachineDirectory(true), port, reservations: pool, starts,
    directoryResolver: { resolve: (_node, resolved) => Promise.resolve({ absolutePath: resolved }) },
    startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000, onDiagnostic: () => undefined });
  const requester: SpawnRequester = { ownerId: "operator", admissionOwner: "operator", ticket: "CAI-1", source: { via: "command", machine: "source" } };
  const start = (requestId: string, name: string) => handler.handleClientMessage({ ...SPAWN_MESSAGE, requestId, name }, requester);
  port.createFailure = new SpawnAdapterFailure("refused", { dispatch: "not dispatched" });
  await start("retried", "first-agent");
  delete port.createFailure;
  assert.equal((await start("retried", "first-agent")).type, "agent.spawned");
  await start("retried", "first-agent");
  port.startFailure = { message: "agent exited" };
  assert.equal((await start("broken", "second-agent")).type, "error");
  port.createFailure = { message: "reply lost" };
  await start("lost", "third-agent");
  starts.close();
  const database = new DatabaseSync(path);
  open.push(database);
  // Test contract corrected because: review round one, a start error that leaves the pane open proves no failure.
  assert.deepEqual(database.prepare("SELECT start_id, outcome, ticket, via FROM readiness_starts ORDER BY started_ms, rowid").all().map(row => Object.values(row)), [
    ["retried", "started", "CAI-1", "command"], ["broken", "unconfirmed", "CAI-1", "command"], ["lost", "unconfirmed", "CAI-1", "command"],
  ]);
});

void test("a start refused for its own copy reads not sent, and its repeat goes on in that row", async context => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-spawn-copy-"));
  const open: { close(): void }[] = [];
  context.after(async () => { for (const each of open) each.close(); await rm(folder, { recursive: true, force: true }); });
  const path = join(folder, "starts.sqlite");
  const starts = new ReadinessStartStore({ path, lookup: () => ({ kind: "none" }), schedule: () => undefined });
  const pool = LaneReservations.open(":memory:", undefined, () => assert.fail("Capacity policy is disabled"));
  open.push(starts, pool);
  let refused = true;
  const port = new class extends FakeSpawnPort {
    public laneCopy(_nodeId: string, payload: { op: string }) {
      if (payload.op === "remove") return Promise.resolve({ kind: "removed" as const });
      return Promise.resolve(refused ? { kind: "refused" as const, line: "No room for a copy" } : { kind: "as-today" as const, line: "Runs in the folder it named" });
    }
  }();
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: new FixedMachineDirectory(true), port, reservations: pool, starts,
    directoryResolver: { resolve: (_node, resolved) => Promise.resolve({ absolutePath: resolved }) },
    startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000, onDiagnostic: () => undefined });
  const start = () => handler.handleClientMessage({ ...SPAWN_MESSAGE, requestId: "copied", name: "lane" }, { ownerId: "operator", admissionOwner: "operator", ticket: "CAI-1" });
  const rows = () => { starts.drain(); const database = new DatabaseSync(path);
    try { return database.prepare("SELECT start_id, outcome FROM readiness_starts").all().map(row => Object.values(row)); } finally { database.close(); } };
  assert.equal((await start()).type, "error");
  assert.deepEqual([rows(), port.calls.filter(call => call.startsWith("start:")).length], [[["copied", "not-sent"]], 0]);
  refused = false;
  assert.equal((await start()).type, "agent.spawned");
  await start();
  assert.deepEqual(rows(), [["copied", "started"]]);
});

void test("after a pane exists a start reads failed or not sent only when that is proven, and a later proof of started wins", async context => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-spawn-proof-"));
  // Hooks run in the order added, and Windows cannot delete an open SQLite file, so one hook closes and then removes.
  const open: { close(): void }[] = [];
  context.after(async () => { for (const each of open) each.close(); await rm(folder, { recursive: true, force: true }); });
  const path = join(folder, "starts.sqlite");
  const starts = new ReadinessStartStore({ path, lookup: () => ({ kind: "none" }), schedule: () => undefined });
  open.push(starts);
  const fakeClock = new FakeSpawnClock();
  const port = new class extends FakeSpawnPort {
    public sent = Promise.withResolvers<void>();
    public override startAgent(...args: Parameters<FakeSpawnPort["startAgent"]>) {
      args[2].onSent?.("start-1");
      this.sent.resolve();
      return super.startAgent(...args);
    }
  }();
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: new FixedMachineDirectory(true), port, starts,
    directoryResolver: { resolve: (_node, resolved) => Promise.resolve({ absolutePath: resolved }) },
    startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000, onDiagnostic: () => undefined,
    clock: fakeClock.clock, delay: fakeClock.delay, timer: fakeClock.timer });
  const start = (name: string) => handler.handleClientMessage({ ...SPAWN_MESSAGE, requestId: name, name }, { ownerId: "operator" });
  port.neverSettlesOnStart = true;
  const hung = start("timed-out");
  await port.sent.promise;
  fakeClock.advance(1000);
  assert.equal((await hung).type, "error");
  port.neverSettlesOnStart = false;
  port.startFailure = new SpawnAdapterFailure("name taken", { code: "agent_name_taken", agentPresent: false });
  await start("closed-again");
  port.startFailure = new SpawnAdapterFailure("never left", { dispatch: "not dispatched" });
  await start("never-sent");
  starts.drain();
  const database = new DatabaseSync(path);
  open.push(database);
  const outcomes = () => database.prepare("SELECT request_id, outcome FROM readiness_starts ORDER BY rowid").all().map(row => Object.values(row));
  assert.deepEqual(outcomes(), [["timed-out", "unconfirmed"], ["closed-again", "failed"], ["never-sent", "not-sent"]]);
  starts.close();
});

void test("a start the ledger would have refused still starts, and the record says so", async context => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-spawn-judged-"));
  const open: { close(): void }[] = [];
  context.after(async () => { for (const each of open) each.close(); await rm(folder, { recursive: true, force: true }); });
  const starts = new ReadinessStartStore({ path: join(folder, "starts.sqlite"), lookup: () => ({ kind: "none" }), schedule: () => undefined });
  open.push(starts);
  const judged = Promise.withResolvers<void>();
  starts.judgeWith(createStartJudge({ schedule: () => () => undefined, diagnostics: () => undefined, earlier: {} as EarlierWork,
    reasons: () => () => Promise.resolve({ issue: { connectionId: "work", issueId: "uuid-CAI-1" }, keys: ["CAI-1"], status: "unstarted", factsAt: 1, unread: [],
      reasons: [{ kind: "wait", words: "a key", where: "description", holds: true }] }),
    save: (start, judgment) => { starts.judged(start, judgment); judged.resolve(); } }));
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: new FixedMachineDirectory(true), port: new FakeSpawnPort(), starts,
    directoryResolver: { resolve: (_node, resolved) => Promise.resolve({ absolutePath: resolved }) },
    startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000, onDiagnostic: () => undefined });
  assert.equal((await handler.handleClientMessage(SPAWN_MESSAGE, { ownerId: "operator", ticket: "CAI-1" })).type, "agent.spawned");
  starts.drain();
  await judged.promise;
  assert.deepEqual(starts.read({ wouldRefuse: true }).rows.map(row => [row.outcome, row.answer, row.wouldRefuse]), [["started", "waits", true]]);
});

void test("create-pane failure returns one spawn failure and never starts an agent", async () => {
  const port = new FakeSpawnPort();
  port.createFailure = { error: { message: "pane split failed" } };

  const response = await handlerFor(port).handleClientMessage(SPAWN_MESSAGE);

  assert.deepEqual(response, {
    type: "error",
    requestId: SPAWN_MESSAGE.requestId,
    code: "spawn-failed",
    message: "Could not create a pane for agent named-agent on machine machine-a: pane split failed",
    dispatch: "dispatch unconfirmed",
  });
  assert.deepEqual(port.calls, ["create:machine-a:/workspace/project"]);
});

void test("agent arguments pass through to the daemon port", async () => {
  const port = new FakeSpawnPort();
  const agentArgs = ["--sandbox", "read-only", "-a", "never"] as const;
  port.expectedAgentArgs = agentArgs;

  const response = await handlerFor(port, true, 50, ["codex"], agentArgs)
    .handleClientMessage(SPAWN_MESSAGE);

  assert.equal(response.type, "agent.spawned");
});

void test("agent arguments off the launch allowlist refuse the spawn before any workspace is created", async () => {
  for (const agentArgs of [["--json"], ["--"], ["--sandbox"], ["resume"], ["-c", "model_provider=\"openai\""]]) {
    const port = new FakeSpawnPort();

    const response = await handlerFor(port, true, 50, ["codex"], agentArgs).handleClientMessage(SPAWN_MESSAGE);

    assert.equal(response.type, "error", agentArgs.join(" "));
    assert.equal(response.type === "error" ? response.code : undefined, "validation-failed");
    assert.deepEqual(port.calls, [], agentArgs.join(" "));
  }
});

void test("pane cleanup settlement reports confirmed and unconfirmed outcomes", async () => {
  const cleanupCases = [
    {
      name: "confirmed close",
      closeFailure: undefined,
      neverSettlesOnClose: false,
      expectedMessage: /Pane created-pane was closed\./u,
    },
    {
      name: "rejected close",
      closeFailure: { error: { message: "pane close failed" } },
      neverSettlesOnClose: false,
      expectedMessage: /close unconfirmed, pane created-pane is possibly live: pane close failed/u,
    },
    {
      name: "timed-out close",
      closeFailure: undefined,
      neverSettlesOnClose: true,
      expectedMessage: /close unconfirmed, pane created-pane is possibly live \(close timed out after 7ms\)/u,
    },
  ] as const;

  for (const cleanupCase of cleanupCases) {
    const fakeClock = cleanupCase.neverSettlesOnClose ? new FakeSpawnClock() : undefined;
    const port = new FakeSpawnPort();
    port.startFailure = daemonFailure("agent start failed", { agentPresent: false });
    port.closeFailure = cleanupCase.closeFailure;
    port.neverSettlesOnClose = cleanupCase.neverSettlesOnClose;
    const handler = fakeClock === undefined
      ? handlerFor(port)
      : handlerFor(port, true, 20, ["codex"], [], 20, 7, fakeClock);
    const responsePromise = handler.handleClientMessage(SPAWN_MESSAGE);
    if (fakeClock !== undefined) {
      await flushMicrotasks();
      fakeClock.advance(7);
    }
    const response = await responsePromise;
    port.resolveLateClose?.();
    await flushMicrotasks();

    assert.equal(response.type, "error", cleanupCase.name);
    assert.equal(response.code, "spawn-failed", cleanupCase.name);
    assert.match(response.message, cleanupCase.expectedMessage, cleanupCase.name);
    assert.match(response.message, /agent start failed/u, cleanupCase.name);
    assert.deepEqual(port.calls, [
      "create:machine-a:/workspace/project",
      "start:machine-a:created-pane:named-agent:codex",
      "close:machine-a:created-pane",
    ], cleanupCase.name);
    if (cleanupCase.neverSettlesOnClose) {
      assert.doesNotMatch(response.message, /was closed/u, cleanupCase.name);
      assert.deepEqual(port.closedPaneIds, [], cleanupCase.name);
      assert.equal(port.lateCloseSettled, true, cleanupCase.name);
    } else if (cleanupCase.closeFailure === undefined) {
      assert.deepEqual(port.closedPaneIds, ["created-pane"], cleanupCase.name);
    } else {
      assert.deepEqual(port.closedPaneIds, [], cleanupCase.name);
    }
  }
});

void test("a pane the daemon reports as agent-occupied at the readiness timeout is retained, not closed; red: readiness timeout asserts emptiness", async () => {
  const fakeClock = new FakeSpawnClock();
  const port = new FakeSpawnPort();
  port.paneProcessInfo = INITIALIZING_SHELL_PROCESS_INFO;
  port.paneOccupancy = {
    status: "occupied",
    detail: "daemon reported an agent record for pane created-pane",
    agentRecord: "present",
  };
  const neverSettlingDelay: SpawnDelay = () => new Promise<void>(() => undefined);
  const handler = handlerFor(
    port,
    true,
    20,
    ["codex"],
    [],
    5,
    7,
    { clock: fakeClock.clock, delay: neverSettlingDelay, timer: fakeClock.timer },
  );
  const responsePromise = handler.handleClientMessage(SPAWN_MESSAGE);

  await flushMicrotasks();
  fakeClock.advance(5);
  await flushMicrotasks();
  const response = await responsePromise;

  assert.equal(response.type, "error");
  assert.equal(response.message, READINESS_TIMEOUT_MESSAGE);
  assert.match(handler.diagnostics.join("\n"), /occupancy is occupied: daemon reported an agent record.*left open/u);
  assert.deepEqual(port.closeAttempts, [], "an occupied pane is never closed");
  assert.deepEqual(port.occupancyChecks, ["created-pane"]);
});

function installedSpawnLimits(): Readonly<{ startTimeoutMs: number; readinessTimeoutMs: number }> {
  const installed = buildInstallConfig({
    role: "member",
    nodeId: SPAWN_MESSAGE.nodeId,
    uplinkUrl: "wss://localhost/ws",
    environment: { HOME: tmpdir() },
  });
  return {
    startTimeoutMs: installed.spawn.startTimeoutMilliseconds,
    readinessTimeoutMs: installed.spawn.readinessTimeoutMilliseconds,
  };
}

function installedLimitHandler(port: FakeSpawnPort): TestSpawnHandler {
  const limits = installedSpawnLimits();
  return handlerFor(
    port,
    true,
    limits.startTimeoutMs,
    ["codex"],
    [],
    limits.readinessTimeoutMs,
    1000,
    { busyRetryBackoffMs: 1000 },
  );
}

void test("a shell that becomes ready after 30 s but within the installed limits spawns; red: readiness gave up at 30 s", async () => {
  const port = new FakeSpawnPort();
  const handler = installedLimitHandler(port);
  // The brochuregenie shell measured 81 s to start at load 68 (CAI-2425).
  port.readyWhen = () => handler.fakeClock.nowMs >= 81_000;

  const response = await handler.handleClientMessage(SPAWN_MESSAGE);

  assert.equal(response.type, "agent.spawned");
  assert.equal(port.calls.filter((call) => call.startsWith("start:")).length, 1);
  assert.deepEqual(port.closeAttempts, []);
  assert.deepEqual(handler.diagnostics, []);
});

function bypassHandler(port: FakeSpawnPort, bypass: "allowed" | "not-allowed" | undefined): TestSpawnHandler {
  return handlerFor(port, true, 1000, ["codex"], [], 1000, 1000, { bypassFor: () => bypass });
}

void test("a bypass spawn on a machine that does not allow it is refused before any pane exists", async () => {
  for (const [bypass, message] of [
    ["not-allowed", "Bypass is not allowed on machine-a."],
    [undefined, "Update Harborwall on machine-a to use bypass."],
  ] as const) {
    const port = new FakeSpawnPort();
    const response = await bypassHandler(port, bypass).handleClientMessage({ ...SPAWN_MESSAGE, permissionMode: "bypass" });
    assert.deepEqual(response, {
      type: "error",
      requestId: SPAWN_MESSAGE.requestId,
      code: "validation-failed",
      message,
      dispatch: "not dispatched",
      fieldPath: "permissionMode",
    });
    assert.deepEqual(port.calls, []);
  }
});

void test("a bypass spawn on a machine that allows it asks the connector for bypass and reports it", async () => {
  const port = new FakeSpawnPort();
  const response = await bypassHandler(port, "allowed").handleClientMessage({ ...SPAWN_MESSAGE, permissionMode: "bypass" });
  assert.equal(response.type, "agent.spawned");
  assert.equal(response.type === "agent.spawned" ? response.permissionMode : undefined, "bypass");
  assert.equal(port.startOptions[0]?.permissionMode, "bypass");
});

void test("a start the gateway has no account for is refused before any pane exists", async () => {
  const port = new FakeSpawnPort();
  const message = "No Codex account on the gateway. Add one in Settings.";
  const handler = new SpawnHandler({ machines: new FixedMachineDirectory(true), port,
    accountRefusalFor: () => message,
    directoryResolver: { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) },
    allowedKinds: ["codex"], startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000, agentArgs: [] });
  assert.deepEqual(await handler.handleClientMessage(SPAWN_MESSAGE), {
    type: "error", requestId: SPAWN_MESSAGE.requestId, code: "validation-failed", message, dispatch: "not dispatched",
  });
  assert.deepEqual(port.calls, []);
});

void test("an automatic lane start says why no machine takes it when the gateway has no account", async () => {
  const { nodeId, ...fields } = SPAWN_MESSAGE;
  const message = "No Codex account on the gateway. Add one in Settings.";
  const pool = LaneReservations.open(":memory:", { ceilings: { [nodeId]: 1, "machine-b": 1 }, loadAllowsStart: () => true },
    () => ({ nodes: { [nodeId]: { slotOccupancy: 0, launchCredits: [] }, "machine-b": { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  const port = new FakeSpawnPort();
  const reading = { leg: {}, daemonGeneration: 1, runtime: "1.0.0", route: { label: "model gateway", revision: "a".repeat(64) } };
  const handler = new SpawnHandler({ machines: new FixedMachineDirectory(true), port, reservations: pool, accountRefusalFor: () => message,
    startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
    placement: { nodes: () => [nodeId], read: () => reading },
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
  });
  try {
    const placement = { mode: "automatic", version: "1", startId: "14a3b319-dded-49aa-b61e-47eca196ffcc" } as const;
    assert.partialDeepStrictEqual(await handler.handleManagedMessage({ ...fields, type: "agent.spawn.managed", workingDirectory: ".", placement },
      { ownerId: "operator", admissionOwner: "operator" }), { type: "agent.spawn.placement", status: "reusable", message });
    assert.deepEqual(port.calls, []);
    const shared = new SpawnHandler({ machines: { isConnected: () => true }, port, reservations: pool,
      accountRefusalFor: (node) => node === nodeId ? message : undefined,
      startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
      placement: { nodes: () => [nodeId, "machine-b"], read: () => reading },
      directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
    });
    assert.partialDeepStrictEqual(await shared.handleManagedMessage({ ...fields, type: "agent.spawn.managed", workingDirectory: ".", placement },
      { ownerId: "operator", admissionOwner: "operator" }), { type: "agent.spawn.placement", status: "confirm", offer: { nodeId: "machine-b" } });
  } finally { pool.close(); }
});

void test("a paid start carries the key's name to the connector, and only for the operator and Claude", async () => {
  const claude = { ...SPAWN_MESSAGE, kind: "claude", paidKey: "work" } as const;
  const run = async (message: typeof claude | typeof SPAWN_MESSAGE, refusal: string | undefined, requester: Readonly<{ ownerId: string; fromLane?: true; operator?: true }>) => {
    const port = new FakeSpawnPort();
    const asked: string[] = [];
    const handler = new SpawnHandler({ machines: new FixedMachineDirectory(true), port,
      // A paid start must not depend on there being a subscription.
      accountRefusalFor: () => message.kind === "claude" ? "No Claude account on the gateway. Add one in Settings." : undefined,
      paidKeyRefusalFor: (nodeId, name) => { asked.push(`${nodeId} ${name}`); return Promise.resolve(refusal === undefined ? undefined : { message: refusal, scope: "start" as const }); },
      directoryResolver: { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) },
      allowedKinds: ["codex", "claude"], startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000, agentArgs: [] });
    const reply = await handler.handleClientMessage(message, requester);
    return { reply, port, asked };
  };
  const operator = { ownerId: "operator", operator: true } as const;
  const started = await run(claude, undefined, operator);
  assert.deepEqual([started.asked, started.port.startOptions.map((options) => options.paidKey)], [[`${claude.nodeId} work`], ["work"]]);
  for (const [message, refusal, requester, said] of [
    [claude, "Paid key work is not in Settings.", operator, "Paid key work is not in Settings."],
    [claude, undefined, { ownerId: "lane", fromLane: true }, "Only the operator can start on a paid key."],
    [{ ...claude, kind: "codex" }, undefined, operator, "A paid Codex agent starts from the start form."],
    [claude, undefined, { ownerId: "setup-host" }, "Only the operator can start on a paid key."],
  ] as const) {
    const refused = await run(message, refusal, requester);
    assert.partialDeepStrictEqual(refused.reply, { type: "error", message: said });
    assert.deepEqual(refused.port.calls, [], said);
  }
  const subscription = await run(SPAWN_MESSAGE, undefined, operator);
  assert.deepEqual([subscription.asked, subscription.port.startOptions.map((options) => "paidKey" in options)], [[], [false]]);
});

void test("a paid start Cairn places says why no machine took it", async () => {
  const route = { label: "Cairn gateway", revision: "a".repeat(64) };
  const unusable = "Launch route unavailable (unreadable)";
  const missingFolder = "The working directory is invalid: invalid. Nothing was created.";
  const rows: ReadonlyArray<{ why: string; requester?: Partial<SpawnRequester>; kind?: string; refusal?: string; reading?: string; second?: string; routeChanged?: true }> = [
    { why: "Only the operator can start on a paid key.", requester: { fromLane: true, operator: false } },
    { why: "Choose a model for a paid key.", kind: "codex" },
    { why: "A pinned profile cannot use a paid key.", requester: { profile: { harness: "claude", identity: { hostId: "machine-a", epoch: "51a3b319-dded-49aa-b61e-47eca196ffcc", revision: route.revision } } } },
    { why: "No eligible machine. machine-a: This machine has no gateway for a paid key.", refusal: "This machine has no gateway for a paid key." },
    { why: `No eligible machine. machine-a: ${unusable}`, reading: unusable },
    { why: "Paid key work is not in Settings.", refusal: "This machine has no gateway for a paid key.", second: "Paid key work is not in Settings." },
    { why: `No eligible machine. machine-a: This machine has no gateway for a paid key.; machine-b: ${missingFolder}`, refusal: "This machine has no gateway for a paid key.", second: "folder" },
    { why: `No eligible machine. machine-a: ${unusable}; machine-b: ${missingFolder}`, reading: unusable, second: "folder" },
    { why: `No eligible machine. machine-a: The claude launch route on machine machine-a is unusable: unreadable; machine-b: ${missingFolder}`, routeChanged: true, second: "folder" },
  ];
  for (const { why, requester = {}, kind = "claude", refusal, reading, second, routeChanged } of rows) {
    const { nodeId, ...fields } = { ...SPAWN_MESSAGE, kind };
    const nodes = second === undefined ? [nodeId] : [nodeId, "machine-b"];
    const pool = LaneReservations.open(":memory:", { ceilings: { [nodeId]: 2, "machine-b": 2 }, loadAllowsStart: () => true },
      () => ({ nodes: Object.fromEntries(nodes.map(node => [node, { slotOccupancy: 0, launchCredits: [] }])) }) as unknown as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
    let routeUnusable = false;
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
      paidKeyRefusalFor: routeChanged ? createPaidKeyRefusal({
        launchRoutesFor: node => node === nodeId && routeUnusable ? { claude: { route: "unusable", reason: "unreadable" } } : { claude: { route: "configured", label: GATEWAY_ROUTE_LABEL } },
        listAccounts: () => Promise.resolve({ status: "available", observedAt: "2026-12-25T00:00:00.000Z",
          accounts: [{ handle: "a".repeat(43), accountState: "off", displayLabel: "paid-work", paidKey: { switchedOn: true } }] }),
      }) : (node) => {
        const message = node === nodeId ? refusal : second === "folder" ? undefined : second;
        const result: PaidKeyRefusal | undefined = message === undefined ? undefined
          : { message, scope: node === nodeId ? "machine" : "start" };
        return Promise.resolve(result);
      },
      machines: { isConnected: () => true }, port: new FakeSpawnPort(), reservations: pool, allowedKinds: ["claude", "codex"],
      startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000, agentArgs: [],
      ...(reading === undefined ? {} : { launchRouteFor: () => ({ route: "unusable" as const, reason: "unreadable" as const }) }),
      placement: { nodes: () => nodes, read: (node) => node === nodeId && reading !== undefined ? reading : { leg: route, daemonGeneration: 1, runtime: "1.0.0", route } },
      directoryResolver: { resolve: (target) => target !== nodeId && second === "folder"
        ? Promise.resolve({ reason: "invalid" }) : Promise.resolve({ absolutePath: "/workspace/project" }) },
    });
    try {
      const anywhere = await handler.handleManagedMessage({ ...fields, type: "agent.spawn.managed", paidKey: "work", workingDirectory: ".",
        placement: { mode: "automatic", version: "1", startId: "44a3b319-dded-49aa-b61e-47eca196ffcc" } },
        { ownerId: "operator", admissionOwner: "operator", operator: true, ...requester,
          ...(routeChanged ? { ticketRefusal: () => { routeUnusable = true; return Promise.resolve(undefined); } } : {}) });
      assert.partialDeepStrictEqual(anywhere, { status: "reusable", message: why }, why);
    } finally { pool.close(); }
  }
});

void test("an automatic start no machine can take names each reason once with its machines", async () => {
  const { nodeId, ...fields } = { ...SPAWN_MESSAGE, kind: "muse" };
  void nodeId;
  const reasons = new Map([["machine-a", "Muse is not installed on this machine"],
    ["machine-b", "Muse is not installed on this machine"], ["machine-c", "Launch route unavailable (route-missing)"]]);
  const pool = LaneReservations.open(":memory:", { ceilings: {}, loadAllowsStart: () => true },
    () => ({ nodes: {} }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: new FakeSpawnPort(),
    reservations: pool, startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
    placement: { nodes: () => reasons.keys(), read: node => reasons.get(node)! } });
  try {
    const response = await handler.handleManagedMessage({ ...fields, type: "agent.spawn.managed", workingDirectory: ".",
      placement: { mode: "automatic", version: "1", startId: "54a3b319-dded-49aa-b61e-47eca196ffcc" } },
    { ownerId: "operator", admissionOwner: "operator" });
    assert.partialDeepStrictEqual(response, { status: "reusable",
      message: "No eligible machine. machine-a, machine-b: Muse is not installed on this machine; machine-c: Launch route unavailable (route-missing)" });
  } finally { pool.close(); }
});

void test("automatic Muse bypass placement reports missing marks and picks a machine with one", async () => {
  const nodes = ["machine-a", "machine-b"];
  const route = { label: "Muse gateway", revision: "a".repeat(64) };
  const rechecked = new Set<string>();
  const readOnce = new Set<string>();
  let supportedNode: string | undefined;
  const pool = LaneReservations.open(":memory:", { ceilings: { "machine-a": 2, "machine-b": 2 }, loadAllowsStart: () => true },
    () => ({ nodes: { "machine-a": { slotOccupancy: 0, launchCredits: [] }, "machine-b": { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: new FakeSpawnPort(),
    reservations: pool, startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
    bypassFor: () => "allowed", museReadFor: node => node === supportedNode || !rechecked.has(node),
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
    placement: { nodes: () => nodes, read: node => {
      if (readOnce.has(node)) rechecked.add(node);
      readOnce.add(node);
      return { leg: route, daemonGeneration: 1, runtime: "1.0.0", route };
    } } });
  const message: AgentSpawnManagedMessage = {
    type: "agent.spawn.managed", requestId: SPAWN_MESSAGE.requestId, name: SPAWN_MESSAGE.name, kind: "muse",
    parentAgentId: null, workingDirectory: ".", permissionMode: "bypass",
    placement: { mode: "automatic", version: "1", startId: "54a3b319-dded-49aa-b61e-47eca196ffcd" },
  };
  const requester = { ownerId: "operator", admissionOwner: "operator", profileException: "muse", profile: null } as const;
  try {
    const refused = await handler.handleManagedMessage(message, requester);
    assert.partialDeepStrictEqual(refused, { status: "reusable",
      message: "No eligible machine. machine-a: Muse can't run in bypass on machine-a yet: Harborwall can't show its Bypass mark there.; "
        + "machine-b: Muse can't run in bypass on machine-b yet: Harborwall can't show its Bypass mark there." });
    supportedNode = "machine-b";
    assert.partialDeepStrictEqual(await handler.handleManagedMessage(message, requester),
      { status: "confirm", offer: { nodeId: supportedNode } });
  } finally { pool.close(); }
});

void test("automatic Muse orchestrator placement skips machines that do not read Muse and picks one that does", async () => {
  const nodes = ["machine-a", "machine-b"];
  const route = { label: "Muse gateway", revision: "a".repeat(64) };
  const rechecked = new Set<string>();
  const readOnce = new Set<string>();
  let supportedNode: string | undefined;
  const pool = LaneReservations.open(":memory:", { ceilings: { "machine-a": 2, "machine-b": 2 }, loadAllowsStart: () => true },
    () => ({ nodes: { "machine-a": { slotOccupancy: 0, launchCredits: [] }, "machine-b": { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: new FakeSpawnPort(),
    reservations: pool, startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
    museReadFor: (node) => node === supportedNode || !rechecked.has(node),
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
    placement: { nodes: () => nodes, read: (node) => {
      if (readOnce.has(node)) rechecked.add(node);
      readOnce.add(node);
      return { leg: route, daemonGeneration: 1, runtime: "1.0.0", route };
    } } });
  const message: AgentSpawnManagedMessage = {
    type: "agent.spawn.managed", requestId: SPAWN_MESSAGE.requestId, name: SPAWN_MESSAGE.name, kind: "muse",
    parentAgentId: null, workingDirectory: ".", orchestrator: true,
    placement: { mode: "automatic", version: "1", startId: "54a3b319-dded-49aa-b61e-47eca196ffce" },
  };
  const requester = { ownerId: "operator", admissionOwner: "operator", profileException: "muse", profile: null, orchestrator: true } as const;
  try {
    const refused = await handler.handleManagedMessage(message, requester);
    assert.partialDeepStrictEqual(refused, { status: "reusable",
      message: "No eligible machine. machine-a: Muse can't be an orchestrator on machine-a yet.; "
        + "machine-b: Muse can't be an orchestrator on machine-b yet." });
    supportedNode = "machine-b";
    assert.partialDeepStrictEqual(await handler.handleManagedMessage(message, requester),
      { status: "confirm", offer: { nodeId: supportedNode } });
  } finally { pool.close(); }
});

void test("automatic placement reports the other machine's reason beside a directory or capacity refusal", async () => {
  const { nodeId, ...fields } = { ...SPAWN_MESSAGE, kind: "gemini" };
  const otherNode = "machine-b";
  const loadedNode = "machine-c";
  const route = { label: "Gemini gateway", revision: "a".repeat(64) };
  const noGateway = "This machine offers no Gemini gateway now";
  const pool = LaneReservations.open(":memory:", { ceilings: { [nodeId]: 1, [loadedNode]: 1 }, loadAllowsStart: target => target !== loadedNode },
    () => ({ nodes: { [nodeId]: { slotOccupancy: 1, launchCredits: [] }, [loadedNode]: { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  let missingDirectory = true;
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: new FakeSpawnPort(),
    reservations: pool, startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
    directoryResolver: { resolve: () => Promise.resolve(missingDirectory ? { reason: "missing" } : { absolutePath: "/workspace/project" }) },
    placement: { nodes: () => missingDirectory ? [nodeId, otherNode] : [nodeId, loadedNode, otherNode], read: node => node === otherNode ? noGateway : { leg: route, daemonGeneration: 1, runtime: "1.0.0", route } } });
  const message: AgentSpawnManagedMessage = { ...fields, type: "agent.spawn.managed", workingDirectory: ".",
    placement: { mode: "automatic", version: "1", startId: "51a3b319-dded-49aa-b61e-47eca196ffcc" } };
  const requester = { ownerId: "operator", admissionOwner: "operator", profileException: "gemini", profile: null } as const;
  try {
    assert.partialDeepStrictEqual(await handler.handleManagedMessage(message, requester), { status: "reusable",
      message: `No eligible machine. ${nodeId}: The working directory is invalid: missing. Nothing was created.; ${otherNode}: ${noGateway}` });
    missingDirectory = false;
    assert.partialDeepStrictEqual(await handler.handleManagedMessage(message, requester), { status: "reusable",
      message: `Lane capacity unavailable. ${nodeId}: Machine at lane capacity; ${loadedNode}: Machine load too high; ${otherNode}: ${noGateway}` });
  } finally { pool.close(); }
});

for (const [kind, label] of [["gemini", "Gemini gateway"], ["muse", "Muse gateway"]] as const) {
  void test(`a confirmed managed ${kind} start reaches the machine with its gateway route`, async () => {
    const { nodeId, ...fields } = { ...SPAWN_MESSAGE, kind };
    const pool = LaneReservations.open(":memory:", { ceilings: { [nodeId]: 2 }, loadAllowsStart: () => true },
      () => ({ nodes: { [nodeId]: { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
    const dispatchedRoutes: Array<SpawnRequester["expectedRoute"]> = [];
    const port = new class extends FakeSpawnPort {
      public override startAgent(...args: Parameters<FakeSpawnPort["startAgent"]>): Promise<StartedAgent> {
        dispatchedRoutes.push(args[3]?.expectedRoute);
        return super.startAgent(...args);
      }
    }();
    const route = { label, revision: "a".repeat(64) };
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: new FixedMachineDirectory(true), port,
      reservations: pool, startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000, agentArgs: [],
      placement: { nodes: () => [nodeId], read: () => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0", route }) },
      directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
    });
    // The profile exception is what the relay and the page's socket give these kinds.
    const requester = { ownerId: "operator", admissionOwner: "operator", profileException: kind, profile: null } as const;
    const placement = { mode: "explicit", nodeId, version: "1", startId: "64a3b319-dded-49aa-b61e-47eca196ffcc" } as const;
    const message: AgentSpawnManagedMessage = { ...fields, type: "agent.spawn.managed", placement };
    try {
      const preview = await handler.handleManagedMessage(message, requester);
      assert.equal(preview.type, "agent.spawn.placement");
      assert.deepEqual(preview.offer?.route, route);
      await handler.handleManagedMessage({ ...message, placement: { ...placement, confirmation: preview.offer } }, requester);
      assert.equal(port.startOptions.length, 1);
      assert.partialDeepStrictEqual(port.startOptions[0], { kind });
      assert.deepEqual(dispatchedRoutes, [{ kind, route }]);
    } finally { pool.close(); }
  });
}

void test("a managed paid start is checked on the chosen machine and keeps its key through the confirmation", async () => {
  const { nodeId, ...fields } = { ...SPAWN_MESSAGE, kind: "claude" };
  const pool = LaneReservations.open(":memory:", { ceilings: { [nodeId]: 2 }, loadAllowsStart: () => true },
    () => ({ nodes: { [nodeId]: { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  const port = new FakeSpawnPort();
  const route = { label: "Cairn gateway", revision: "a".repeat(64) };
  const asked: string[] = [];
  let refusal: string | undefined;
  let subscription: string | undefined;
  const handler = new SpawnHandler({ accountRefusalFor: () => subscription,
    machines: new FixedMachineDirectory(true), port, reservations: pool, allowedKinds: ["claude"],
    paidKeyRefusalFor: (target, name) => { asked.push(`${target} ${name}`); return Promise.resolve(refusal === undefined ? undefined : { message: refusal, scope: "start" as const }); },
    startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000, agentArgs: [],
    placement: { nodes: () => [nodeId], read: () => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0", route }) },
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
  });
  const operator = { ownerId: "operator", admissionOwner: "operator", operator: true } as const;
  const placement = { mode: "explicit", nodeId, version: "1", startId: "14a3b319-dded-49aa-b61e-47eca196ffcc" } as const;
  const paid: AgentSpawnManagedMessage = { ...fields, type: "agent.spawn.managed", placement, paidKey: "work" };
  const unpaid: AgentSpawnManagedMessage = { ...fields, type: "agent.spawn.managed", placement };
  const confirmed = async (message: AgentSpawnManagedMessage, offered: AgentSpawnManagedMessage) => {
    const preview = await handler.handleManagedMessage(offered, operator);
    assert.equal(preview.type, "agent.spawn.placement");
    return await handler.handleManagedMessage({ ...message, placement: { ...placement, confirmation: preview.offer! } }, operator);
  };
  try {
    for (const [message, offered] of [[unpaid, paid], [paid, unpaid]] as const) {
      assert.partialDeepStrictEqual(await confirmed(message, offered), { status: "confirm" });
      assert.deepEqual(port.calls, []);
    }
    const lane = await handler.handleManagedMessage({ ...paid, placement: { ...placement, startId: "24a3b319-dded-49aa-b61e-47eca196ffcc" } },
      { ownerId: "lane", admissionOwner: "lane", fromLane: true });
    assert.partialDeepStrictEqual(lane, { status: "reusable", message: "Only the operator can start on a paid key." });
    // From here on there is no subscription, which a paid start must not need.
    subscription = "No Claude account on the gateway. Add one in Settings.";
    refusal = "Paid key work is not in Settings.";
    assert.partialDeepStrictEqual(await handler.handleManagedMessage(paid, operator), { status: "reusable", message: refusal });
    const anywhere = await handler.handleManagedMessage({ ...paid, workingDirectory: ".", placement: { mode: "automatic", version: "1", startId: "34a3b319-dded-49aa-b61e-47eca196ffcc" } }, operator);
    assert.partialDeepStrictEqual(anywhere, { status: "reusable", message: refusal });
    assert.deepEqual(port.calls, []);
    refusal = undefined;
    asked.length = 0;
    await confirmed(paid, paid);
    assert.deepEqual([[...new Set(asked)], port.startOptions.map((options) => options.paidKey)], [[`${nodeId} work`], ["work"]]);
  } finally { pool.close(); }
});

void test("a placed paid Codex start asks its machine before a pane, and takes the route that came over the wire", async () => {
  const { nodeId, ...fields } = { ...SPAWN_MESSAGE, kind: "codex" };
  const route = { label: "Cairn gateway", revision: "a".repeat(64) };
  const paidRoute = { label: "paid-work", revision: "b".repeat(64) };
  const wire = (result: unknown): AgentPaidModelReadResult => {
    const frame = parseConnectorFrame(JSON.stringify({ type: "connector.action.reply", requestId: "question", nodeId, fence: 1,
      action: "agent.paid-model.read", outcome: "ok", result }));
    assert.ok(frame.type === "connector.action.reply" && frame.outcome === "ok" && frame.action === "agent.paid-model.read");
    return frame.result;
  };
  const rows = [
    ["served, a new start", { model: "gpt-5.5" }, { answer: "served", route: paidRoute }, { name: "work", model: "gpt-5.5" }, undefined],
    ["served, a resume with no model", { resumeSessionId: "0195b7c4-4b1e-7d4a-9c1f-2f6c8f3a9b10" }, { answer: "served", route: paidRoute },
      { name: "work", sessionId: "0195b7c4-4b1e-7d4a-9c1f-2f6c8f3a9b10" }, undefined],
    ["not served", { model: "gpt-5.5" }, { answer: "not-served" }, { name: "work", model: "gpt-5.5" }, "This paid key does not serve that model."],
    ["thrown", { model: "gpt-5.5" }, "thrown", { name: "work", model: "gpt-5.5" }, "The paid key's model list could not be read."],
    ["unreadable", { model: "gpt-5.5" }, { answer: "unreadable" }, { name: "work", model: "gpt-5.5" }, "The paid key's model list could not be read."],
  ] as const;
  for (const [name, extra, answer, question, refused] of rows) {
    const pool = LaneReservations.open(":memory:", { ceilings: { [nodeId]: 2 }, loadAllowsStart: () => true },
      () => ({ nodes: { [nodeId]: { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
    const requesters: SpawnRequester[] = [];
    const port = new class extends FakeSpawnPort {
      public override createPane(...args: Parameters<FakeSpawnPort["createPane"]>): Promise<CreatedPane> {
        requesters.push(args[2]!);
        return super.createPane(...args);
      }
    }();
    const asked: unknown[] = [];
    const handler = new SpawnHandler({ accountRefusalFor: () => "No Codex account on this gateway.",
      // As the host builds it: it knows Claude's keys and routes only, so it holds none for Codex.
      paidKeyRefusalFor: createPaidKeyRefusal({ launchRoutesFor: () => undefined, listAccounts: () => Promise.resolve(undefined) }),
      resumeFor: () => true,
      readPaidModel: (_nodeId, payload) => {
        asked.push(payload);
        return answer === "thrown" ? Promise.reject(new Error("link lost")) : Promise.resolve(wire(answer));
      },
      machines: new FixedMachineDirectory(true), port, reservations: pool, allowedKinds: ["codex"],
      startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000, agentArgs: [],
      placement: { nodes: () => [nodeId], read: () => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0", route }) },
      directoryResolver: { resolve: () => Promise.resolve({ absolutePath: "/workspace/project" }) },
    });
    const operator = { ownerId: "operator", admissionOwner: "operator", operator: true } as const;
    const placement = { mode: "explicit", nodeId, version: "1", startId: "54a3b319-dded-49aa-b61e-47eca196ffcc" } as const;
    const message: AgentSpawnManagedMessage = { ...fields, ...extra, type: "agent.spawn.managed", placement, paidKey: "work" };
    try {
      const preview = await handler.handleManagedMessage(message, operator);
      assert.deepEqual(asked, [question], name);
      if (refused !== undefined) {
        assert.partialDeepStrictEqual(preview, { status: "reusable", message: refused }, name);
        assert.deepEqual(port.calls, [], name);
        continue;
      }
      assert.ok(preview.type === "agent.spawn.placement" && preview.offer !== undefined, name);
      await handler.handleManagedMessage({ ...message, placement: { ...placement, confirmation: preview.offer } }, operator);
      assert.deepEqual([requesters[0]?.paidCodexKey, requesters[0]?.expectedRoute], ["work", { kind: "codex", route: paidRoute }], name);
    } finally { pool.close(); }
  }
});

class PanePerStartPort extends FakeSpawnPort {
  /** While set, a start waits for it, so another can be sent meanwhile. */
  public held: PromiseWithResolvers<void> | undefined;
  public readonly entered = Promise.withResolvers<void>();
  #panes = 0;

  public override createPane(_nodeId: string, _workingDirectory: string, requester?: SpawnRequester): Promise<CreatedPane> {
    this.#panes += 1;
    const pane = { paneId: `pane-${this.#panes}`, terminalId: `terminal-${this.#panes}`, workspaceId: "workspace", ownership: "ownership" };
    requester?.reservation?.beforeCreate(requester.replyFields);
    requester?.reservation?.bind(pane);
    return Promise.resolve(pane);
  }

  public override async startAgent(...args: Parameters<FakeSpawnPort["startAgent"]>): Promise<StartedAgent> {
    const [, pane] = args;
    const gate = this.held;
    const started = await super.startAgent(...args);
    this.entered.resolve();
    await gate?.promise;
    return { ...started, agentId: pane.terminalId, paneId: pane.paneId, sessionId: `session-${pane.paneId}` };
  }
}

async function startStopWorld(context: test.TestContext, options: { pool?: LaneReservations; read: () => Promise<StartReasons>; onSave?: (start: Parameters<ReadinessStartStore["judged"]>[0], judgment: Parameters<ReadinessStartStore["judged"]>[1]) => void; liftsForJudge?: (issue: NonNullable<StartReasons["issue"]>) => ReturnType<LiftedStopStore["list"]>;
  design?: Pick<ConstructorParameters<typeof SpawnHandler>[0], "readDecisionStart" | "resumeTicket" | "decisionNotice"> }) {
  const folder = await mkdtemp(join(tmpdir(), "cairn-spawn-switch-"));
  const startsPath = join(folder, "starts.sqlite");
  const liftsPath = join(folder, "lifts.sqlite");
  const clock = steppedTimers();
  const lifts = new LiftedStopStore(liftsPath, clock.clock);
  const starts = new ReadinessStartStore({ path: startsPath, lookup: () => ({ kind: "none" }), now: clock.clock, schedule: (drain) => { setImmediate(drain); } });
  const diagnostics: string[] = [];
  context.after(async () => { starts.close(); lifts.close(); options.pool?.close(); await rm(folder, { recursive: true, force: true }); });
  const none = { workedOn: () => "no" as const, sessionWorkedOn: () => undefined };
  starts.judgeWith(createStartJudge({
    reasons: () => options.read,
    lifts: (issue) => (options.liftsForJudge ?? ((subject) => lifts.list({ kind: "start", ...subject })))(issue),
    earlier: { attempts: none, sessions: { forTickets: () => ({ kind: "read", rows: [] }), forSession: () => ({ kind: "read", rows: [] }) }, starts, pulls: () => Promise.resolve("no") },
    save: (start, judgment) => (options.onSave ?? ((row, judged) => starts.judged(row, judged)))(start, judgment),
    schedule: (delayMs, callback) => clock.timer(callback, delayMs), now: clock.clock, diagnostics: () => undefined,
  }));
  const route = { label: "Own login", revision: "a".repeat(64) };
  const copies: string[] = [];
  const laneCopy: NonNullable<DaemonSpawnPort["laneCopy"]> = nodeId => {
    copies.push(nodeId);
    return Promise.resolve("unoffered");
  };
  const port = Object.assign(new FakeSpawnPort(), { laneCopy });
  const handler = new SpawnHandler({
    starts, startStops: lifts, resumeFor: () => true, ...options.design, ...(options.pool === undefined ? {} : { reservations: options.pool }),
    accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port,
    directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) },
    placement: { nodes: () => ["machine-a"], read: () => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0", route }) },
    startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000, clock: clock.clock, timer: clock.timer,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  return { startsPath, liftsPath, diagnostics, clock, lifts, starts, port, handler, copies };
}

void test("start switch off never waits, and on refuses each hold reason on web and managed starts with ticket-waits and frees slot", async (context) => {
  const pool = LaneReservations.open(":memory:", { ceilings: { "machine-a": 2 }, loadAllowsStart: () => true },
    () => ({ nodes: { "machine-a": { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  let nextReasons: StartReasons = {
    issue: { connectionId: "work", issueId: "uuid-CAI-1" }, keys: ["CAI-1"], status: "unstarted", factsAt: 0,
    reasons: [{ kind: "blocker", connectionId: "work", issueId: "uuid-CAI-2", ticket: "CAI-2", holds: true }], unread: [],
  };
  const { startsPath, clock, lifts, starts, port, handler } = await startStopWorld(context, { pool, read: () => Promise.resolve(nextReasons) });
  const caller = { ownerId: "op", admissionOwner: "op", ticket: "CAI-1" };

  assert.equal((await handler.handleClientMessage({ ...SPAWN_MESSAGE, requestId: "off-1", name: "lane-off" }, caller)).type, "agent.spawned");
  assert.equal(clock.armed(), 0);
  port.calls.length = 0;

  lifts.setStartStops(true, "operator@cairn.invalid");
  for (const [label, reasons, clause] of [
    ["blocker", [{ kind: "blocker", connectionId: "work", issueId: "uuid-CAI-2", ticket: "CAI-2", holds: true }] as const, "blocked by CAI-2"],
    ["plan-task", [{ kind: "plan-task", repository: "acme/app", change: "plan", task: "3.2", holds: true }] as const, "waits for task 3.2 of its plan"],
    ["wait", [{ kind: "wait", where: "description", words: "the release", holds: true }] as const, "waits for the release"],
  ] as const) {
    nextReasons = { issue: { connectionId: "work", issueId: "uuid-CAI-1" }, keys: ["CAI-1"], status: "unstarted", factsAt: 0, reasons: [...reasons], unread: [] };
    const direct = await handler.handleClientMessage({ ...SPAWN_MESSAGE, requestId: `web-${label}`, name: `lane-${label}` }, caller);
    assert.equal(direct.type, "error", label);
    assert.deepEqual([direct.code, direct.fieldPath, direct.dispatch], ["ticket-waits", "ticket", NOT_DISPATCHED], label);
    assert.ok(direct.message.includes(clause) && direct.message.includes("Stops on Operator asks."), direct.message);
  }
  for (const [index, browserOutcome] of ([true, false] as const).entries()) {
    const startId = `14a3b319-dded-49aa-b61e-47eca196ffc${String(index)}`;
    const managedMsg: AgentSpawnManagedMessage = { ...SPAWN_MESSAGE, type: "agent.spawn.managed", requestId: `m-${String(index)}`, name: "shared-lane", placement: { version: "1", mode: "explicit", nodeId: "machine-a", startId } };
    const preview = await handler.handleManagedMessage(managedMsg, caller, undefined, undefined, browserOutcome);
    assert.ok(preview.type === "agent.spawn.placement" && preview.offer !== undefined);
    const refused = await handler.handleManagedMessage({ ...managedMsg, placement: { ...managedMsg.placement, confirmation: preview.offer } }, caller, undefined, undefined, browserOutcome);
    assert.equal(refused.type, "error");
    assert.deepEqual([refused.code, refused.fieldPath, refused.dispatch], ["ticket-waits", "ticket", NOT_DISPATCHED]);
  }
  assert.deepEqual(port.calls, []);

  nextReasons = { keys: ["CAI-1"], factsAt: 0, reasons: [{ kind: "blocker", connectionId: "work", issueId: "uuid-CAI-2", ticket: "CAI-2", holds: true }], unread: [{ kind: "ticket" }] };
  assert.equal((await handler.handleClientMessage({ ...SPAWN_MESSAGE, requestId: "unread-1", name: "shared-lane" }, caller)).type, "agent.spawned");
  starts.drain();
  const database = new DatabaseSync(startsPath);
  const refusedCount = (database.prepare("SELECT COUNT(*) AS total FROM refused_starts WHERE cause = 'ticket-waits'").get() as { total: number }).total;
  database.close();
  assert.equal(refusedCount, 5);

  // Managed refusal still returns ticket-waits when recording the reservation settlement fails.
  nextReasons = {
    issue: { connectionId: "work", issueId: "uuid-CAI-1" }, keys: ["CAI-1"], status: "unstarted", factsAt: 0,
    reasons: [{ kind: "blocker", connectionId: "work", issueId: "uuid-CAI-2", ticket: "CAI-2", holds: true }], unread: [],
  };
  for (const [index, browserOutcome] of ([true, false] as const).entries()) {
    const failingPath = join(dirname(startsPath), `failing-reservations-${String(index)}.sqlite`);
    const failingPool = LaneReservations.open(failingPath, { ceilings: { "machine-a": 2 }, loadAllowsStart: () => true },
      () => ({ nodes: { "machine-a": { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
    try {
      const triggerDb = new DatabaseSync(failingPath);
      try { triggerDb.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON lane_attempts BEGIN SELECT RAISE(ABORT, 'disk full'); END"); }
      finally { triggerDb.close(); }
      const route = { label: "Own login", revision: "a".repeat(64) };
      const failingDiagnostics: string[] = [];
      const failingHandler = new SpawnHandler({
        starts, startStops: lifts, reservations: failingPool,
        accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port,
        directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) },
        placement: { nodes: () => ["machine-a"], read: () => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0", route }) },
        startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000, clock: clock.clock, timer: clock.timer,
        onDiagnostic: (message) => failingDiagnostics.push(message),
      });
      const startId = `24a3b319-dded-49aa-b61e-47eca196ffc${String(index)}`;
      const managedMsg: AgentSpawnManagedMessage = { ...SPAWN_MESSAGE, type: "agent.spawn.managed", requestId: `m-fail-${String(index)}`, name: "shared-lane", placement: { version: "1", mode: "explicit", nodeId: "machine-a", startId } };
      const preview = await failingHandler.handleManagedMessage(managedMsg, caller, undefined, undefined, browserOutcome);
      assert.ok(preview.type === "agent.spawn.placement" && preview.offer !== undefined);
      const refused = await failingHandler.handleManagedMessage({ ...managedMsg, placement: { ...managedMsg.placement, confirmation: preview.offer } }, caller, undefined, undefined, browserOutcome);
      assert.equal(refused.type, "error");
      assert.deepEqual([refused.code, refused.fieldPath, refused.dispatch], ["ticket-waits", "ticket", NOT_DISPATCHED]);
      assert.ok(failingDiagnostics.some((line) => line.includes("Could not record start settlement")), failingDiagnostics.join("\n"));
    } finally { failingPool.close(); }
  }
});

void test("start wait handles 11s timeout, 9.9s judgment, switch off, sender disconnect, and lift given during wait", async (context) => {
  const blockerReason = { kind: "blocker", connectionId: "work", issueId: "uuid-CAI-2", ticket: "CAI-2", holds: true } as const;
  const heldFacts: StartReasons = { issue: { connectionId: "work", issueId: "uuid-CAI-1" }, keys: ["CAI-1"], status: "unstarted", factsAt: 0, reasons: [blockerReason], unread: [] };
  const clearFacts: StartReasons = { issue: { connectionId: "work", issueId: "uuid-CAI-1" }, keys: ["CAI-1"], status: "unstarted", factsAt: 0, reasons: [], unread: [] };
  let gate = Promise.withResolvers<StartReasons>();
  let entered = Promise.withResolvers<void>();
  let beforeSave: (() => void) | undefined;
  const { startsPath, liftsPath, diagnostics, clock, lifts, starts, port, handler } = await startStopWorld(context, {
    read: () => { entered.resolve(); return gate.promise; },
    onSave: (start, judgment) => { beforeSave?.(); beforeSave = undefined; starts.judged(start, judgment); },
  });
  lifts.setStartStops(true, "operator@cairn.invalid");
  const beginWait = (requestId: string, extra: Partial<SpawnRequester> = {}) => {
    gate = Promise.withResolvers();
    entered = Promise.withResolvers();
    return handler.handleClientMessage({ ...SPAWN_MESSAGE, requestId }, { ownerId: "op", ticket: "CAI-1", ...extra });
  };

  // 9.9s judgment reaches web caller as refusal and as start before time limits.
  const slowRefuse = beginWait("slow-9900-refuse");
  await entered.promise;
  clock.stepTo(clock.clock() + 9_900);
  gate.resolve(heldFacts);
  const slowReply = await slowRefuse;
  assert.equal(slowReply.type === "error" && slowReply.code, "ticket-waits");

  const slowClear = beginWait("slow-9900-clear");
  await entered.promise;
  clock.stepTo(clock.clock() + 9_900);
  gate.resolve(clearFacts);
  assert.equal((await slowClear).type, "agent.spawned");

  // 11s timeout goes on; late answer refuses nothing.
  const stalled = beginWait("stall-11s");
  await entered.promise;
  clock.stepTo(clock.clock() + START_STOP_WAIT_MS);
  assert.equal((await stalled).type, "agent.spawned");
  gate.resolve(heldFacts);
  await new Promise(setImmediate);

  // Switch turned off during wait ends wait immediately.
  const switchedOff = beginWait("switch-off");
  await entered.promise;
  lifts.setStartStops(false, "operator@cairn.invalid");
  assert.equal((await switchedOff).type, "agent.spawned");
  gate.resolve(heldFacts);
  await new Promise(setImmediate);
  lifts.setStartStops(true, "operator@cairn.invalid");

  // Sender disconnects during wait or right before refusal: no pane and no refusal row written.
  port.calls.length = 0;
  for (const raceAtSave of [false, true]) {
    let connected = true;
    const senderAbort = new AbortController();
    const pending = beginWait(`sender-gone-${String(raceAtSave)}`, {
      signal: senderAbort.signal, isCurrent: () => connected && !senderAbort.signal.aborted,
    });
    await entered.promise;
    if (raceAtSave) { beforeSave = () => { connected = false; }; gate.resolve(heldFacts); }
    else { senderAbort.abort(); }
    const goneReply = await pending;
    assert.equal(goneReply.type === "error" && goneReply.code, "machine-not-connected");
    if (!raceAtSave) { gate.resolve(heldFacts); await new Promise(setImmediate); }
  }
  assert.deepEqual(port.calls, []);

  // Lift lands after judge returned wouldRefuse=true and before refusal check: start proceeds.
  let racedLiftId = "";
  beforeSave = () => {
    racedLiftId = lifts.lift({ subject: { kind: "start", connectionId: "work", issueId: "uuid-CAI-1" }, ticket: "CAI-1", why: "approved", by: "operator@cairn.invalid", reasons: [blockerReason] })!.id;
  };
  const lifted = beginWait("raced-lift");
  await entered.promise;
  gate.resolve(heldFacts);
  assert.equal((await lifted).type, "agent.spawned");

  // Two reasons where one was lifted at judgment time, then taken back before refusal: both are named.
  const secondBlocker = { kind: "blocker", connectionId: "work", issueId: "uuid-CAI-3", ticket: "CAI-3", holds: true } as const;
  beforeSave = () => { lifts.takeBack(racedLiftId, "operator@cairn.invalid"); };
  const takenBack = beginWait("taken-back-lift");
  await entered.promise;
  gate.resolve({ ...heldFacts, reasons: [blockerReason, secondBlocker] });
  const takenBackReply = await takenBack;
  assert.equal(takenBackReply.type, "error");
  assert.equal(takenBackReply.code, "ticket-waits");
  assert.ok(takenBackReply.message.includes("blocked by CAI-2") && takenBackReply.message.includes("blocked by CAI-3"), takenBackReply.message);

  // Lifts unreadable at the last look right before refusal: logs diagnostic, refuses nothing, and starts.
  beforeSave = () => {
    const tamper = new DatabaseSync(liftsPath);
    try { tamper.exec("DROP TABLE lifts"); } finally { tamper.close(); }
  };
  const unreadableLifts = beginWait("unreadable-lifts-recheck");
  await entered.promise;
  gate.resolve(heldFacts);
  assert.equal((await unreadableLifts).type, "agent.spawned");
  assert.ok(diagnostics.some((line) => line.includes("Could not recheck lifted stops for CAI-1")), diagnostics.join("\n"));

  starts.drain();
  const database = new DatabaseSync(startsPath);
  const refusedRows = database.prepare("SELECT cause FROM refused_starts").all();
  database.close();
  assert.equal(refusedRows.length, 2);
});

const designIssue = { connectionId: "work", issueId: "muse" };
const museStop = { kind: "design-decision", decisionId: "muse-proxy", evidenceHash: "two-model-proof",
  holds: true, words: "Run Muse through the proxy", saidAt: "2026-12-26", line: "Use the direct Muse API" } as const;
const emptyJudgment = () => Promise.resolve({ keys: [], factsAt: 0, reasons: [], unread: [] });

void test("the day-one decision stops all four spawn paths even when start recording is locked", async context => {
  const pool = LaneReservations.open(":memory:", { ceilings: { "machine-a": 2 }, loadAllowsStart: () => true },
    () => ({ nodes: { "machine-a": { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  const requested: string[] = [], notices: string[] = [];
  const models = designDecisionCompliance({
    decisions: () => ({ kind: "read", decisions: [{ entry: { id: museStop.decisionId, words: museStop.words, saidAt: museStop.saidAt, writtenAt: museStop.saidAt,
      node: "host", covers: "Muse", proof: "Logs", tickets: [], receipt: { kind: "none", reason: "fixture", conversation: "test" } }, check: { result: "found" } }] }),
    cache: { get: () => undefined, put: () => false }, diagnostics: () => undefined,
    inventory: () => ({ seats: repairSeats.filter(seat => seat.kind === "claude" || seat.kind === "codex"), multipleCompanies: true, login: { kind: "own" } }),
    run: ({ seat }) => Promise.resolve({ exitCode: 0, observedModel: seat.model, text: JSON.stringify([{ decisionId: museStop.decisionId, verdict: "against", quote: museStop.line }]) }),
  });
  let latest: StartReason | undefined, lookupLocked = false;
  const { handler, port, startsPath, starts, lifts, copies, diagnostics } = await startStopWorld(context, { pool, read: emptyJudgment, design: {
    resumeTicket: () => { if (lookupLocked) throw new Error("database is locked"); return { kind: "ticket", key: "CAI-7632", from: "session" }; },
    readDecisionStart: async (key, signal) => {
      requested.push(key);
      if (key === "CAI-1") return { kind: "clear" };
      const ticket = { ...designIssue, title: "Update Muse", description: museStop.line, updatedAt: "2026-12-27" };
      const reading = models.startResult(ticket, await models.read(ticket, signal), () => true);
      if (reading.kind === "read") latest = reading.current()[0];
      return reading;
    },
    decisionNotice: (_parent, _source, key) => { notices.push(key); },
  } });
  starts.drain();
  const lock = new DatabaseSync(startsPath); lock.exec("BEGIN IMMEDIATE");
  const caller = { ownerId: "op", admissionOwner: "op" };
  const send = (name: string, ticket?: string, resumeSessionId?: string) => handler.handleClientMessage({
    ...SPAWN_MESSAGE, requestId: name, name, ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
  }, { ...caller, source: { via: name === "browser" ? "web" : "command", ticket }, ...(ticket === undefined ? {} : { ticket }) });
  try {
    const placement = { mode: "explicit", nodeId: "machine-a", version: "1", startId: "54a3b319-dded-49aa-b61e-47eca196ffcc" } as const;
    const managed = { ...SPAWN_MESSAGE, type: "agent.spawn.managed", placement } as const;
    const managedCaller = { ...caller, ticket: "CAI-7618" };
    const preview = await handler.handleManagedMessage(managed, managedCaller);
    assert.ok(preview.type === "agent.spawn.placement" && preview.offer !== undefined);
    for (const refusal of [
      await handler.handleManagedMessage({ ...managed, placement: { ...placement, confirmation: preview.offer } }, managedCaller),
      await send("browser", "CAI-7618"), await send("targeted", "CAI-7630"),
      await send("resume", undefined, "fc6ddb56-fabd-483c-9d4c-33d92451785b"),
      await send("reticketed", "CAI-1", "fc6ddb56-fabd-483c-9d4c-33d92451785b"),
    ]) {
      assert.partialDeepStrictEqual(refusal, { type: "error", code: "ticket-waits", dispatch: NOT_DISPATCHED });
      if (refusal.type !== "error") assert.fail("Expected a recorded conflict");
      assert.match(refusal.message, /"Run Muse through the proxy" \(2026-12-26\) conflicts with "Use the direct Muse API"/u);
    }
    assert.deepEqual(requested, ["CAI-7618", "CAI-7618", "CAI-7630", "CAI-7632", "CAI-7632", "CAI-1"]);
    assert.deepEqual([notices, port.calls, copies], [requested.slice(0, -1), [], []]);
    pool.checkCapacity("machine-a", 2);
  } finally { lock.close(); }
  const { matching, ...history } = starts.read({ wouldRefuse: true }); assert.equal(matching, 5);
  assert.partialDeepStrictEqual(history.rows.find(row => row.requestId === "reticketed"), { ticket: "CAI-7632", ticketFrom: "session" });
  assert.equal(encodeReadinessStarts({ ...history, readAt: new Date(0).toISOString(), leftOut: 0 }).ok, true);
  assert.ok(latest);
  const lift = lifts.lift({ subject: { kind: "start", ...designIssue }, ticket: "CAI-7618", why: "Operator approved", by: "operator", reasons: [latest] }); assert.ok(lift);
  assert.deepEqual([(await send("lifted", "CAI-7618")).type, copies], ["agent.spawned", ["machine-a"]]);
  const calls: string[] = [];
  port.laneCopy = (_node, payload) => {
    calls.push(payload.op);
    if (payload.op === "remove") return Promise.resolve({ kind: "removed" });
    lifts.takeBack(lift.id, "operator");
    return Promise.resolve({ kind: "copy", startFolder: "/copy", branch: "agent/muse", mainCheckout: "/workspace/project", others: [] });
  };
  port.calls.length = 0;
  assert.partialDeepStrictEqual(await send("taken-back", "CAI-7618"), { code: "ticket-waits" });
  assert.deepEqual([calls, port.calls], [["make", "remove"], []]);
  const duringDispatch = lifts.lift({ subject: { kind: "start", ...designIssue }, ticket: "CAI-7618", why: "Approved", by: "operator", reasons: [museStop] })!;
  const remote = spawnHarness("machine-a", { managedStartRefusal: (_node, start) => {
    if (start.action === "agent.start") lifts.takeBack(duringDispatch.id, "operator"); return undefined;
  } });
  const remoteHandler = new SpawnHandler({ machines: { isConnected: () => true }, port: remote.port, startStops: lifts,
    accountRefusalFor: () => undefined, startTimeoutMs: 5000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000,
    directoryResolver: { resolve: (_node, path) => Promise.resolve({ absolutePath: path }) },
    readDecisionStart: () => Promise.resolve({ kind: "read", issue: designIssue, current: () => [museStop] }),
  });
  assert.partialDeepStrictEqual(await remoteHandler.handleClientMessage(SPAWN_MESSAGE, { ownerId: "op", ticket: "CAI-7618" }), { code: "ticket-waits", dispatch: NOT_DISPATCHED });
  assert.deepEqual([remote.dispatcher.actions.at(-1), remote.dispatcher.actions.includes("agent.start")], ["pane.close", false]);
  lookupLocked = true; assert.equal((await send("lookup-locked", "CAI-1", "fc6ddb56-fabd-483c-9d4c-33d92451785b")).type, "agent.spawned");
  assert.match(diagnostics.join(" "), /Resume ticket not read:.*database is locked/u);
});
void test("a late reading only alerts for a successful start with a live receipt and no lift", async context => {
  for (const condition of ["conflict", "receipt changed", "lifted", "sender gone", "read failed"] as const) {
    const answer = Promise.withResolvers<StartReading>(), reading = Promise.withResolvers<void>(), sender = new AbortController();
    const notices: boolean[] = [];
    const { handler, clock, lifts, diagnostics } = await startStopWorld(context, { read: emptyJudgment, design: {
      readDecisionStart: async (_key, signal) => {
        reading.resolve(); const value = await answer.promise;
        if (condition === "conflict") assert.equal(signal.aborted, false); return value;
      },
      decisionNotice: (_parent, _source, _key, late) => { notices.push(late); },
    } });
    const start = handler.handleClientMessage(SPAWN_MESSAGE, { ownerId: "op", ticket: "CAI-7618", signal: sender.signal });
    await reading.promise;
    if (condition === "sender gone") sender.abort();
    if (condition === "read failed") answer.resolve({ kind: "not-read", cause: "Model failed" });
    else clock.stepTo(DESIGN_START_WAIT_MS);
    assert.equal((await start).type, condition === "sender gone" ? "error" : "agent.spawned");
    if (condition !== "sender gone") assert.match(diagnostics.join(" "), condition === "read failed" ? /Model failed/u : /No answer/u);
    if (condition === "lifted") lifts.lift({ subject: { kind: "start", ...designIssue }, ticket: "CAI-7618", why: "Approved", by: "operator", reasons: [museStop] });
    sender.abort(); clock.stepTo(DESIGN_START_WAIT_MS + 1);
    answer.resolve({ kind: "read", issue: designIssue, current: () => condition === "receipt changed" ? [] : [museStop] });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(notices, condition === "conflict" ? [true] : [], condition);
  }
});
void test("long decision refusals keep both ways forward", async context => {
  const reasons: Extract<StartReason, { kind: "design-decision" }>[] = Array.from({ length: 8 }, (_, index) => ({
    ...museStop, decisionId: "decision-" + index, words: "Proxy " + "x".repeat(5000), line: "Direct " + "y".repeat(5000),
  }));
  const { handler } = await startStopWorld(context, { read: emptyJudgment, design: {
    readDecisionStart: () => Promise.resolve({ kind: "read", issue: designIssue, current: () => reasons }),
  } });
  const refusal = await handler.handleClientMessage(SPAWN_MESSAGE, { ownerId: "op", ticket: "CAI-7618" });
  assert.equal(refusal.type, "error");
  assert.deepEqual([(refusal.message + " (not dispatched)").length < 4000, refusal.message.match(/conflicts with "Direct/gu)?.length],
    [true, reasons.length]);
  assert.match(refusal.message, /Change the ticket or bring the proposed change to the operator\.$/u);
});

void test("decision start notices follow the starting crew and its tracked project", () => {
  const source = new ScriptedFeedSource("node-crew"), manager = new ScriptedFeedSource("node-director"), away = new ScriptedFeedSource("node-away");
  const feed = new FeedConsumer([source, manager, away], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  const readers = { fleet: () => readFleet(feed, () => undefined), policyFor: () => ({ derive: { refreshIntervalMs: { project: Infinity, membership: Infinity }, reviewStates: new Map<string, never>() }, staleAfterMs: null }) };
  const opened = openFastStore(":memory:");
  assert.equal(opened.kind, "opened");
  if (opened.kind !== "opened") return;
  const store = opened.store;
  const projectRef = { connectionId: "tracker", externalId: "project" };
  const registered = store.register({ projectRef, words: "Build the project", tier: "now", doneCheck: { kind: "merged-prs" } });
  assert.equal(registered.kind, "registered");
  if (registered.kind !== "registered") return;
  const itemId = registered.itemId;
  assert.equal(store.setOrchestratorName(itemId, "crew-one").kind, "saved");
  const at = new Date(0).toISOString();
  for (const [scope, snapshot] of [
    [{ role: "project" }, { name: "Project", url: new URL("/project", LINEAR_GRAPHQL_ENDPOINT).href }],
    [{ role: "membership" }, { members: [{ issueRef: { connectionId: "tracker", externalId: "issue" }, presence: "present", identifier: "FOX-1",
      title: "Ticket", url: new URL("/issue", LINEAR_GRAPHQL_ENDPOINT).href, teamId: "team", workflowStateId: "todo", workflowStateName: "Todo", category: "unstarted",
      priorityRank: 2, transitions: [], blockedBy: [], descriptionWait: null, sourceChangedAt: at, completedAt: null }] }],
  ] as const) {
    const begun = store.beginRefresh(projectRef, scope, at);
    assert.equal(begun.kind, "begun");
    if (begun.kind !== "begun") throw new Error("Refresh did not start");
    assert.equal(store.commitRefresh(begun.ticket, { readAt: at, sourceChangedAt: null, outcome: "read", snapshot } as never).kind, "accepted");
  }
  const director = rawAgent("director", { name: "director", role: "director", agent_status: "idle" });
  const crew = rawAgent("crew", { name: "crew-one", role: "orchestrator", agent_status: "idle" });
  const lane = rawAgent("lane", { name: "worker", role: "lane", parent_agent_id: crew.terminal_id });
  const designation = { ref: { kind: "session" as const, node: manager.nodeId, value: JSON.stringify(["claude", "session-director"]) },
    label: "director", updatedAt: at };
  try {
    source.open(1); manager.open(1);
    manager.emit(agentList([director]));
    let awayGeneration = 0;
    const scenarios = [
      { name: "project lanes on a never-connected machine", subject: "web-hidden", directed: false, late: false, expected: [], waiting: true, neverConnected: true },
      { name: "project lanes on an offline machine", subject: "web-hidden", directed: false, late: false, expected: [], waiting: true, offlineLane: true },
      { name: "project lane with unread parent links", subject: "web-unread-parent", directed: false, late: false, expected: [], waiting: true },
      { name: "closed foreign starter", subject: "closed", directed: false, late: true, expected: [], foreignOffline: true },
      { name: "tracked project fleet read throws", subject: "web-fleet-fails", directed: false, late: true, expected: [], waiting: true },
      { name: "foreign project lanes with another machine offline", subject: "web-lanes", directed: false, late: false, expected: ["session-crew"], thirdAway: true },
      { name: "web unnamed project follows foreign lanes", subject: "web-lanes", directed: false, late: false, expected: ["session-crew"] },
      { name: "web unnamed project waits for lane list", subject: "web-stale", directed: false, late: false, expected: [], waiting: true },
      { name: "untracked web start with unread fleet", subject: "web-no-fleet", directed: false, late: false, expected: ["session-director"], unknown: true },
      { name: "web found project beside unread project", subject: "web-unread", directed: false, late: false, expected: ["session-director"], unknown: true },
      { name: "closed starter remains a known crew", subject: "closed", directed: true, late: true, expected: ["session-director"], missingCrew: true },
      { name: "crew without a session is logged", subject: "sessionless", directed: true, late: true, expected: ["session-director"], missingCrew: true },
      { name: "directed lane, refused", subject: "lane", directed: true, late: false, expected: ["session-crew", "session-director"] },
      { name: "foreign lane, late", subject: "lane", directed: false, late: true, expected: ["session-crew"] },
      { name: "directed orchestrator", subject: "crew", directed: true, late: true, expected: ["session-crew", "session-director"] },
      { name: "foreign orchestrator", subject: "crew", directed: false, late: false, expected: ["session-crew"] },
      { name: "web project directed", subject: "web", directed: true, late: false, expected: ["session-crew", "session-director"] },
      { name: "web project foreign", subject: "web", directed: false, late: true, expected: ["session-crew"] },
      { name: "web foreign project with another machine away", subject: "web", directed: false, late: false, expected: ["session-crew"], thirdAway: true },
      { name: "web directed project with another machine away", subject: "web", directed: true, late: false, expected: ["session-crew", "session-director"], thirdAway: true },
      { name: "web directed offline crew with another machine away", subject: "web-missing", directed: true, late: false, expected: ["session-director"], thirdAway: true, missingCrew: true },
      { name: "web without project and another machine away", subject: "web-untracked", directed: false, late: false, expected: ["session-director"], thirdAway: true, unknown: true },
      { name: "named source absent with another machine away", subject: "gone-untracked", directed: false, late: false, expected: ["session-director"], thirdAway: true, unknown: true },
      { name: "unscoped name with another machine away", subject: "unscoped", directed: false, late: false, expected: [], thirdAway: true, waiting: true },
      { name: "web project with unreadable list", subject: "web", directed: true, late: false, expected: ["session-crew"], unread: true },
      { name: "web project with offline foreign crew", subject: "web-missing", directed: false, late: false, expected: [], foreignOffline: true },
      { name: "web project with unlisted crew", subject: "web-missing", directed: true, late: false, expected: ["session-director"] },
      { name: "gone agent with offline foreign crew", subject: "gone", directed: false, late: true, expected: [], foreignOffline: true },
      { name: "web project has no crew", subject: "web-unnamed", directed: true, late: false, expected: ["session-director"], unknown: true },
      { name: "project store unreadable", subject: "web", directed: true, late: false, expected: [], missingStore: true },
      { name: "source roster unreadable", subject: "lost", directed: true, late: false, expected: [], missingRoster: true },
      { name: "director starts", subject: "director", directed: false, late: false, expected: ["session-director"] },
      { name: "unknown crew", subject: "unknown", directed: false, late: false, expected: ["session-director"], unknown: true },
      { name: "unreadable list", subject: "crew", directed: false, late: false, expected: ["session-crew"], unread: true },
      { name: "unreadable director", subject: "crew", directed: true, late: false, expected: ["session-crew"], unreadDirector: true },
      { name: "crew identified by agent ID", subject: "duplicate", directed: true, late: false, expected: ["session-crew", "session-director"] },
      { name: "no receiver", subject: "unknown", directed: false, late: false, expected: [], noReceiver: true },
    ] as const;
    function finishScenario(scenario: typeof scenarios[number], errors: readonly unknown[]) {
      if ("unread" in scenario || "unreadDirector" in scenario) assert.ok(errors.length > 0, scenario.name);
      if ("noReceiver" in scenario) assert.ok(errors.some(error => String(error).includes("not sent")), scenario.name);
      if ("foreignOffline" in scenario) assert.ok(errors.some(error => /not sent.*foreign/u.test(String(error)) && String(error).includes(scenario.subject === "closed" ? "crew-one" : "missing-crew")), scenario.name);
      if ("missingStore" in scenario || "missingRoster" in scenario) assert.ok(errors.some(error => String(error).includes("not sent")), scenario.name);
      if ("waiting" in scenario) assert.ok(errors.some(error => String(error).includes("not sent")), scenario.name);
      if ("missingRoster" in scenario) source.open(2);
      if ("thirdAway" in scenario || "neverConnected" in scenario || "offlineLane" in scenario) { away.open(++awayGeneration); away.emit(agentList([])); }
      if ("missingCrew" in scenario) assert.ok(errors.some(error => /not sent.*crew/u.test(String(error)) && String(error).includes(scenario.subject === "web-missing" ? "missing-crew" : "crew-one")), scenario.name);
    }
    function sourceForScenario(scenario: typeof scenarios[number]) {
      if (scenario.subject === "director") return { via: "command" as const, machine: manager.nodeId, agent: "director" };
      if (scenario.subject === "unknown" || scenario.subject === "gone" || scenario.subject === "lost")
        return { via: "command" as const, machine: source.nodeId, agent: "missing" };
      if (scenario.subject === "gone-untracked") return { via: "command" as const, machine: source.nodeId, agent: "missing" };
      if (scenario.subject === "unscoped") return { via: "command" as const, agent: "missing" };
      return undefined;
    }
    function rowsForScenario(scenario: typeof scenarios[number]) {
      if (scenario.subject === "closed" || scenario.subject === "web-hidden") return [];
      return [scenario.subject === "sessionless" ? { ...crew, agent_session: null } : crew,
        scenario.subject === "web-unread-parent" ? { ...lane, lane_ticket: "FOX-1", parent_agent_id: null, dispatch_roster_unavailable: true } : scenario.subject === "web-lanes" ? { ...lane, lane_ticket: "FOX-1" } : lane,
        ...(scenario.subject === "duplicate" ? [rawAgent("duplicate", { name: "crew-one", role: "orchestrator" })] : [])];
    }
    function prepareScenario(scenario: typeof scenarios[number]) {
      const missing = scenario.subject === "web-missing" || scenario.subject === "gone";
      const unnamed = ["web-unread-parent", "web-hidden", "web-fleet-fails", "web-unnamed", "web-lanes", "web-stale", "web-unread", "lost"].includes(scenario.subject);
      assert.equal(store.setOrchestratorName(itemId, unnamed ? null : missing ? "missing-crew" : "crew-one").kind, "saved");
      source.emit(agentList(rowsForScenario(scenario)));
      manager.emit(agentList("noReceiver" in scenario ? [] : [director]));
      const unreadProject = scenario.subject === "web-unread" ? store.register({ projectRef: { connectionId: "tracker", externalId: "unread" }, words: "Other project", tier: "now", doneCheck: { kind: "merged-prs" } }) : undefined;
      if (scenario.subject === "web-unread-parent") { away.open(++awayGeneration); away.emit(agentList([])); assert.equal(feed.parentRosterUnread(source.nodeId, lane.terminal_id), true); assert.equal(readers.fleet().notReporting.size, 0); }
      if ("offlineLane" in scenario) { away.open(++awayGeneration); away.emit(agentList([crew, { ...lane, lane_ticket: "FOX-1" }])); away.close("test feed lost"); }
      if ("neverConnected" in scenario || "offlineLane" in scenario) assert.equal(readers.fleet().notReporting.get(away.nodeId)?.reason, "neverConnected" in scenario ? "never-connected" : "offline");
      if (scenario.subject === "web-stale") source.open(2);
      if ("missingRoster" in scenario) source.close("test feed lost");
      if ("thirdAway" in scenario) away.close("test feed lost");
      return { missing, unreadProject };
    }
    function verifyScenario(scenario: typeof scenarios[number]) {
      const { missing, unreadProject } = prepareScenario(scenario);
      const writes: { sessionId: string; text: string }[] = [], errors: unknown[] = [];
      const recipients = (subject: Parameters<typeof crewNoticeTargets>[1]) => crewNoticeTargets(feed, subject, () => {
        if ("unreadDirector" in scenario) throw new Error("Director unreadable");
        return designation;
      }, () => {
        if ("unread" in scenario) throw new Error("Crew list unreadable");
        return scenario.directed ? [missing ? "missing-crew" : "crew-one"] : [];
      }, "missingStore" in scenario ? undefined : store, error => errors.push(error), (scenario.subject === "web-no-fleet" || scenario.subject === "web-fleet-fails") ? { ...readers, fleet: () => { throw new Error("Fleet unreadable"); } } : readers);
      const row = scenario.subject === "lane" ? lane : crew;
      const parent = scenario.subject === "lane" || scenario.subject === "crew" || scenario.subject === "duplicate" || scenario.subject === "closed" || scenario.subject === "sessionless"
        ? { kind: "grouped" as const, parentName: "crew-one", parentNode: source.nodeId, parentAgentId: row.terminal_id }
        : { kind: "standalone" as const };
      const key = scenario.subject === "web-unread-parent" || scenario.subject === "web" || scenario.subject === "web-hidden" || scenario.subject === "web-fleet-fails" || scenario.subject === "web-unnamed" || scenario.subject === "web-lanes" || scenario.subject === "web-stale" || scenario.subject === "web-unread" || scenario.subject === "lost" || missing ? "FOX-1" : "FOX-2";
      sendDecisionStartNotice(parent, sourceForScenario(scenario), key, scenario.late, undefined, recipients,
        { submitNotice: (target, text, receipts) => { assert.equal(receipts?.wanted?.(), "unread" in scenario || "unreadDirector" in scenario ? "wait" : true); writes.push({ sessionId: target.sessionId, text }); } },
        error => errors.push(error));
      assert.deepEqual(writes.map(write => write.sessionId), scenario.expected, scenario.name);
      assert.equal(writes.some(write => write.text.includes("No crew could be determined")), "unknown" in scenario, scenario.name);
      finishScenario(scenario, errors);
      if (unreadProject?.kind === "registered") assert.equal(store.updateInputs(unreadProject.itemId, store.item(unreadProject.itemId)!.version, { abandoned: true }).kind, "updated");
      if (scenario.subject === "web-stale") source.open(3);
    }
    for (const scenario of scenarios) verifyScenario(scenario);
    source.emit(agentList([crew, lane])); manager.emit(agentList([director]));
    assert.equal(store.setOrchestratorName(itemId, "crew-one").kind, "saved");
    const attempts: { sessionId: string; wanted: () => boolean | "wait" }[] = [], failures: unknown[] = [];
    let failRead = false;
    const recipients = (subject: Parameters<typeof crewNoticeTargets>[1]) => {
      if (failRead) throw new Error("Store unreadable");
      return crewNoticeTargets(feed, subject, () => designation, () => ["crew-one"], store, error => failures.push(error), readers);
    };
    sendDecisionStartNotice({ kind: "grouped", parentName: "crew-one", parentNode: source.nodeId, parentAgentId: crew.terminal_id }, undefined,
      "FOX-1", false, undefined, recipients, { submitNotice: (target, _text, receipts) => {
        assert.ok(receipts?.wanted); attempts.push({ sessionId: target.sessionId, wanted: receipts.wanted });
      } }, error => failures.push(error));
    assert.deepEqual(attempts.map(attempt => attempt.sessionId), ["session-crew", "session-director"]);
    assert.equal(attempts[0]!.wanted(), true);
    source.emit(agentList([rawAgent("replacement", { name: "crew-one", role: "orchestrator" })]));
    assert.equal(attempts[0]!.wanted(), false);
    manager.emit(agentList([rawAgent("new-director", { name: "director", role: "director" })]));
    assert.equal(attempts[1]!.wanted(), false);
    failRead = true;
    assert.equal(attempts[0]!.wanted(), "wait");
    assert.ok(failures.some(error => String(error).includes("Store unreadable")));
  } finally { feed.close(); store.close(); }
});
