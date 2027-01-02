import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DatabaseSync, StatementSync } from "node:sqlite";
import fc from "fast-check";
import { SPAWN_RELAY_TIMEOUT_MS, type ManagedRoute } from "@cairn/contract/fleet";
import { PROTOCOL_VERSION_MAX, type AgentSpawnedMessage, type AgentSpawnReleaseMessage, type AgentStateMessage, type ServerMessage } from "@cairn/contract";
import { type ManagedStartSettlement } from "@cairn/contract/fleet";
import type { WorkflowCategory } from "@cairn/contract/tracked-work";
import { FeedConsumer, type DaemonFeedSource, type FeedDiagnostic, type FeedEventListener, type FeedSourceLifecycle } from "../src/feed/index.ts";
import type { readFleetOccupancy } from "../src/feed/lane-counts.ts";
import type { AgentLaunchRecord } from "../src/feed/launch-records.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { FeedLeaseRouterController, type RouterHandlerContext } from "../src/router/index.ts";
import { ReadinessStartStore, resumeTicketLookup } from "../src/readiness-start-store.ts";
import { createStartJudge, type Judgment } from "../src/tracked-work-judge-start.ts";
import { decideStartReplay, LaneReservations, OnboardingAlreadyStarted, PANE_GONE_REASON, ReservationRefused, StartIdUsed, StartDispatched, UNCONFIRMED_REASON, type LaneReservation, type LiveFleetInventory, type OnboardingClaim, type RecoveredAttempt } from "../src/spawn/reservations.ts";
import { TEST_OPERATOR_ACCESS, TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
import { fenceHarness, HARNESS_NODE_ID } from "./fleet-fence-harness.mts";
import { RemoteSpawnPort } from "../src/spawn/remote-port.ts";
import { SpawnHandler } from "../src/spawn/index.ts";

const nodeId = "node-reservations";
const caller = { ownerId: "connection", admissionOwner: "browser:operator" };
const request = { requestId: "logical", nodeId, name: "lane", kind: "codex" };
const policy = { ceilings: { [nodeId]: 2 }, loadAllowsStart: () => true };
const binding = { paneId: "pane", terminalId: "terminal", workspaceId: "workspace" };
const agent = { paneId: "pane", agentId: "terminal", agentName: "lane", agentKind: "codex",
  occurrenceId: "occurrence", cairnAgentId: "identity", cairnAgentIdStatus: "bound", sessionId: "session" } as const;
const anonymous = { ...agent, cairnAgentId: null, cairnAgentIdStatus: "unproven", sessionId: null } as AgentStateMessage;
const receipt = { result: { paneId: binding.paneId, agentId: binding.terminalId, sessionId: null } };
const start = { name: "lane", kind: "codex", args: [], deadlineMs: 0, cairnAgentId: "identity" };

function reading(pool: LaneReservations | undefined, otherSlots: number, online = true) {
  const launchCredits = [...pool?.credits(nodeId) ?? []].map(([requestId, occurrenceId]) => ({ requestId, occurrenceId }));
  return { nodes: { [nodeId]: {
    slotOccupancy: online ? otherSlots : null, launchCredits,
  } } } as unknown as ReturnType<typeof readFleetOccupancy>;
}

function observe(pool: LaneReservations, sequence: number, visible: boolean, panePresent = visible) {
  pool.observe(nodeId, { position: { sessionId: "feed", sequence },
    agents: visible ? [agent as AgentStateMessage] : [], panes: new Set(panePresent ? [binding.paneId] : []), deferred: undefined });
}

function claim(pool: LaneReservations, requestId = request.requestId) {
  const claimed = pool.claim({ ...request, requestId }, caller);
  assert.ok(claimed && "reserve" in claimed);
  return claimed;
}

function beginStart(pool: LaneReservations, requestId?: string, identity: Parameters<LaneReservation["beforeStart"]>[0] = {}) {
  const hold = claim(pool, requestId).reserve();
  hold.beforeCreate();
  hold.bind(binding);
  hold.beforeStart(identity);
  return hold;
}

async function reservationDatabase(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-reservation-lock-"));
  const path = join(directory, "attempts.sqlite");
  const connections: { pool?: LaneReservations; locker?: DatabaseSync } = {};
  context.after(async () => {
    connections.locker?.close();
    connections.pool?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const pool = connections.pool = LaneReservations.open(path, { ...policy, ceilings: { [nodeId]: 1 } }, () => reading(connections.pool, 0));
  const locker = connections.locker = new DatabaseSync(path);
  return { pool, locker, path };
}

function assertDatabaseLocked(error: unknown): void {
  assert.ok(error instanceof Error && "code" in error && "errcode" in error);
  assert.equal(error.code, "ERR_SQLITE_ERROR");
  assert.equal(error.errcode, 5);
}

function isBusyRefusal(error: unknown): boolean {
  assert.ok(error instanceof ReservationRefused);
  assert.match(error.message, /storage (?:busy|unavailable)/i);
  assertDatabaseLocked(error.cause);
  return true;
}

void test("a reservation retries after SQLite releases a write lock", async (context) => {
  const { pool, locker } = await reservationDatabase(context);
  const run = Object.getOwnPropertyDescriptors(StatementSync.prototype).run.value;
  assert.ok(run);
  let contention: unknown;
  locker.exec("BEGIN IMMEDIATE");
  context.mock.method(StatementSync.prototype, "run", function (this: StatementSync, ...args: Parameters<typeof run>) {
    try { return run.apply(this, args); }
    catch (error) {
      if (this.sourceSQL.startsWith("INSERT INTO lane_attempts") && locker.isTransaction) {
        contention = error;
        locker.exec("ROLLBACK");
      }
      throw error;
    }
  });
  const held = claim(pool).reserve();
  assertDatabaseLocked(contention);
  assert.equal(locker.prepare("SELECT request_id FROM lane_attempts").get()?.request_id, request.requestId);
  held.finish();
});

void test("a reservation refused under a persistent SQLite lock leaves the next start writable", async (context) => {
  const { pool, locker } = await reservationDatabase(context);
  const first = claim(pool);
  locker.exec("BEGIN IMMEDIATE");
  assert.throws(() => first.reserve(), isBusyRefusal);
  first.finish();
  locker.exec("ROLLBACK");
  assert.equal(locker.prepare("SELECT count(*) AS total FROM lane_attempts").get()?.total, 0);
  const next = beginStart(pool, "next-start");
  assert.equal(next.dispatched(), true);
  next.finish();
});

void test("a busy create and cleanup leave room for the next management start", async (context) => {
  const { pool, locker } = await reservationDatabase(context);
  const launch = { target: { nodeId, generation: 7, management: true }, record: { agentName: request.name, harness: request.kind } };
  const held = claim(pool).reserve();
  locker.exec("BEGIN IMMEDIATE");
  assert.throws(() => held.beforeCreate(undefined, undefined, undefined, launch), isBusyRefusal);
  assert.equal(held.dispatched(), false);
  assert.throws(() => held.finish(), isBusyRefusal);
  locker.exec("ROLLBACK");
  const next = claim(pool, "next-management-start").reserve();
  next.beforeCreate(undefined, undefined, undefined, launch);
  assert.equal(next.dispatched(), true);
  assert.deepEqual(locker.prepare("SELECT request_id FROM lane_attempts").all().map(row => row.request_id), ["next-management-start"]);
  next.finish();
});

void test("a busy member create retries the launch and reservation together", async (context) => {
  const { pool, locker } = await reservationDatabase(context);
  const held = claim(pool).reserve();
  const launch = { target: { nodeId, generation: 7, management: false }, record: { agentName: request.name, harness: request.kind } };
  const exec = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).exec.value;
  assert.ok(exec);
  let contention: unknown;
  let busyAttemptsBeforeUnlock = 1;
  locker.exec("BEGIN IMMEDIATE");
  context.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    try { return exec.call(this, sql); }
    catch (error) {
      if (sql === "BEGIN IMMEDIATE" && locker.isTransaction) {
        contention = error;
        busyAttemptsBeforeUnlock -= 1;
        if (busyAttemptsBeforeUnlock === 0) locker.exec("ROLLBACK");
      }
      throw error;
    }
  });
  held.beforeCreate(undefined, undefined, undefined, launch);
  assertDatabaseLocked(contention);
  assert.equal(held.dispatched(), true);
  assert.equal(pool.launches.read(held.id)?.phase, "pending");
  held.closed();
  held.finish();

  const next = claim(pool, "busy-member").reserve();
  busyAttemptsBeforeUnlock = 2;
  locker.exec("BEGIN IMMEDIATE");
  assert.throws(() => next.beforeCreate(undefined, undefined, undefined, launch), isBusyRefusal);
  assert.equal(locker.isTransaction, false);
  assert.equal(next.dispatched(), false);
  assert.equal(pool.launches.read(next.id), undefined);
  next.finish();
});

void test("the next management start finishes a launch whose cleanup was busy", async (context) => {
  const { pool, locker } = await reservationDatabase(context);
  const launch = { target: { nodeId, generation: 7, management: true }, record: { agentName: request.name, harness: request.kind } };
  const held = claim(pool).reserve();
  held.beforeCreate(undefined, undefined, undefined, launch);
  held.closed();
  locker.exec("BEGIN IMMEDIATE");
  held.finish();
  assert.equal(pool.launches.read(held.id)?.held, 1);
  locker.exec("ROLLBACK");
  const next = claim(pool, "next-management-start").reserve();
  next.beforeCreate(undefined, undefined, undefined, launch);
  assert.deepEqual(pool.launches.held(nodeId).map(row => row.id), [next.id]);
  assert.equal(pool.launches.read(held.id)?.phase, "ended");
  next.closed();
  next.finish();
});

void test("a standalone launch retries after SQLite releases a write lock", async (context) => {
  const { pool, locker } = await reservationDatabase(context);
  const target = { nodeId, generation: 7, management: true };
  const exec = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).exec.value;
  assert.ok(exec);
  let contention: unknown;
  locker.exec("BEGIN IMMEDIATE");
  context.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    try { return exec.call(this, sql); }
    catch (error) {
      if (sql === "BEGIN IMMEDIATE" && locker.isTransaction) {
        contention = error;
        locker.exec("ROLLBACK");
      }
      throw error;
    }
  });
  const key = pool.beginLaunch(target, { agentName: request.name, harness: request.kind });
  assertDatabaseLocked(contention);
  assert.ok(key);
  assert.deepEqual(pool.launches.held(nodeId).map(row => row.id), [key.id]);
});

void test("waiting launch shares a slot only with its exact live source", () => {
  for (const row of [
    { name: "exact", source: {}, allowed: true },
    { name: "pane", source: { paneId: "other" }, allowed: false },
    { name: "terminal", source: { terminalId: "other" }, allowed: false },
    { name: "identity", source: { cairnAgentId: "other" }, allowed: false },
    { name: "generation", source: {}, generation: 8, allowed: false },
    { name: "not live", source: {}, live: false, allowed: false },
  ]) {
    const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 0));
    try {
      const target = { nodeId, generation: 7, management: true };
      const source = { ...binding, cairnAgentId: "source-id", ...row.source };
      const old = pool.beginLaunch(target, { agentName: "source", harness: "claude" });
      assert.ok(old);
      assert.ok(pool.launches.bind(old, binding.paneId, binding.terminalId));
      assert.ok(pool.launches.arm(old, binding.paneId, "source-id"));
      if (row.live !== false) pool.launches.live(old, binding.paneId, binding.terminalId, "source-id");
      const startWaiting = () => pool.beginLaunch({ ...target, generation: row.generation ?? 7 },
        { agentName: "replacement", harness: "codex" }, { id: "replacement", source });
      if (row.allowed) assert.ok(startWaiting(), row.name);
      else assert.throws(startWaiting, /launch/u, row.name);
    } finally { pool.close(); }
  }
});

void test("waiting launch records keep their identity and refusal through recovery", () => {
  for (const management of [true, false]) {
    const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 0));
    try {
      const target = { nodeId, generation: 7, management };
      const source = { nodeId, ...binding, cairnAgentId: "source-id", occurrenceId: "source-occurrence" };
      const waitingStart = { source, workingDirectory: "/work", permissionMode: "default", repository: "example/repo" } as const;
      const record = { agentName: "replacement", harness: "codex", waitingStart };
      const launch = pool.beginLaunch(target, record, { id: "replacement-id", source });
      assert.ok(launch);
      assert.throws(() => pool.beginLaunch(target, record, { id: "replacement-id", source }));
      assert.throws(() => pool.beginLaunch(target, record, { id: "another-id", source }));
      assert.ok(pool.launches.bind(launch, "new-pane", "new-terminal"));
      assert.ok(pool.launches.arm(launch, "new-pane", "new-id"));
      pool.launches.finish(launch);
      pool.launches.recordWaitingRefusal(launch, "refused");
      pool.launches.describe(nodeId, "new-pane", { agentName: "replacement", harness: "codex" });
      const saved = JSON.parse(pool.launches.read(launch.id)!.record) as AgentLaunchRecord;
      assert.deepEqual(saved.waitingStart, { ...waitingStart, refusal: "refused" });
      assert.ok(pool.launches.recoverable(nodeId).some(row => row.id === launch.id));
      const occupant = { paneId: "new-pane", terminalId: "new-terminal", cairnAgentId: "new-id" };
      for (const mismatch of [{ paneId: "other" }, { terminalId: "other" }, { cairnAgentId: "other" }]) {
        assert.equal(pool.launches.endReplacement(target, { ...occupant, ...mismatch }), false);
      }
      assert.equal(pool.launches.endReplacement({ ...target, generation: 8 }, occupant), false);
      assert.equal(pool.launches.endReplacement(target, occupant), true);
      assert.partialDeepStrictEqual(pool.launches.read(launch.id), { phase: "ended", held: 0 });
      assert.equal(pool.launches.endReplacement(target, occupant), true);
      assert.equal(pool.launches.recoverable(nodeId).some(row => row.id === launch.id), false);
    } finally { pool.close(); }
  }
});

void test("a busy optional launch read still saves the reservation binding", async (context) => {
  const { pool, locker, path } = await reservationDatabase(context);
  const reader = new DatabaseSync(path);
  const held = claim(pool).reserve();
  held.beforeCreate();
  let attempts = 0;
  try {
    context.mock.method(pool.launches, "read", () => {
      try { reader.prepare("SELECT id FROM launches").get(); }
      catch (error) {
        assertDatabaseLocked(error);
        attempts += 1;
        if (attempts === 2) locker.exec("ROLLBACK");
        throw error;
      }
      assert.fail("Expected the launch read to be locked");
    });
    locker.exec("BEGIN EXCLUSIVE");
    held.bind(binding);
    const saved = locker.prepare("SELECT state FROM lane_attempts").get();
    assert.partialDeepStrictEqual(JSON.parse(String(saved?.state)), { binding });

    attempts = 0;
    locker.exec("BEGIN EXCLUSIVE");
    assert.throws(() => pool.launchForRelease(nodeId, held.id), isBusyRefusal);
  } finally { reader.close(); }
});

void test("a changed launch leaves management starts and member release available", () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 0));
  try {
    pool.useLaunchGeneration(() => 8);
    const member = claim(pool).reserve();
    const target = { nodeId, generation: 7, management: false };
    const record = { agentName: request.name, harness: request.kind };
    member.beforeCreate(undefined, undefined, undefined, { target, record });
    member.bind(binding);
    member.beforeStart(start);
    assert.equal(pool.launches.read(member.id)?.armed, 0);
    member.finish();
    const pending = beginStart(pool, "plain-member");
    pending.finish();
    assert.equal(pool.releaseStart(nodeId, pending.id, "operator"), true);
    assert.ok(pool.beginLaunch({ ...target, generation: 8, management: true }, record));
  } finally { pool.close(); }
});

void test("operator release requires a fresh preview and allows disconnected nodes", async (context) => {
  let occupiedSlots = 0;
  const pool = LaneReservations.open(":memory:", policy, () => reading(pool, occupiedSlots));
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  let pane: "unknown" | "live" | "missing" = "unknown";
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }),
    assert.ifError, { startRelease: pool,
      listStuckStarts: node => pool.listStuckStarts(node), checkStartPane: () => Promise.resolve(pane) });
  context.after(() => { controller.close(); consumer.close(); pool.close(); });
  const audit = context.mock.method(pool, "releaseStart");
  const pending = beginStart(pool);
  const other = beginStart(pool, "other");
  pending.finish();
  other.finish();
  const disposition = controller.createDispositionTable()["agent.spawn.release"];
  assert.equal(disposition.kind, "handler");
  const replies: ServerMessage[] = [];
  const operator: RouterHandlerContext = { ownerId: "operator", inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS,
    nodeIdDefault: nodeId, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], send: reply => replies.push(reply),
    sendWithCompletion: () => Promise.reject(new Error("Unexpected completion send")), terminate: assert.fail };
  const anotherOperator = { ...operator, ownerId: "another-operator" };
  for (const sender of [operator, anotherOperator]) controller.openConnection(sender);
  const send = async (fields: Partial<AgentSpawnReleaseMessage>, sender = operator) => {
    await disposition.handle({ type: "agent.spawn.release", requestId: "release", nodeId,
      startAttemptId: pending.id, confirmed: false, ...fields }, sender);
    return replies.pop()!;
  };
  assert.equal((await send({ nodeId: "different-node" })).type, "error");
  pane = "live";
  assert.partialDeepStrictEqual(await send({}), { type: "error", message: "Pane is still live" });
  pane = "unknown";
  const preview = await send({});
  assert.equal(preview.type, "agent.spawn.release.result");
  assert.partialDeepStrictEqual(preview, { outcome: "confirm", nodeId, startAttemptId: pending.id,
    reservation: { name: request.name, kind: request.kind, phase: "start", paneId: binding.paneId } });
  assert.partialDeepStrictEqual(await send({ confirmed: true }), { type: "error", code: "unauthorized" });
  const confirmation = { confirmed: true, confirmationToken: preview.confirmationToken! };
  assert.equal((await send({ ...confirmation, startAttemptId: other.id })).type, "error");
  assert.equal((await send(confirmation, anotherOperator)).type, "error");
  context.mock.timers.enable({ apis: ["Date"], now: Number(confirmation.confirmationToken.split(".")[0]) });
  assert.equal((await send(confirmation)).type, "error");
  const fresh = await send({});
  assert.equal(fresh.type, "agent.spawn.release.result");
  assert.partialDeepStrictEqual(await send({ ...confirmation, confirmationToken: fresh.confirmationToken! }),
    { type: "agent.spawn.release.result", outcome: "operator-release" });
  assert.equal(audit.mock.calls.at(-1)?.arguments[2], "local operator");
  assert.equal(pool.charge(nodeId), 1);
  const listing = controller.createDispositionTable()["agent.spawn.stuck.list"];
  assert.equal(listing.kind, "handler");
  const list = async (node: string, sender = operator) => {
    await listing.handle({ type: "agent.spawn.stuck.list", requestId: "list", nodeId: node }, sender);
    return replies.pop();
  };
  const automation: RouterHandlerContext = { ...operator, ownerId: "automation", inputOrigin: "automation" };
  controller.openConnection(automation);
  assert.partialDeepStrictEqual(await list(nodeId, automation),
    { type: "error", code: "unauthorized" });
  assert.deepEqual(await list("different-node"),
    { type: "agent.spawn.stuck.listed", requestId: "list", nodeId: "different-node", starts: [] });
  const listed = await list(nodeId);
  assert.ok(listed?.type === "agent.spawn.stuck.listed");
  assert.deepEqual({ ...listed, starts: listed.starts.map(({ startAttemptId, name, paneId }) => ({ startAttemptId, name, paneId })) },
    { type: "agent.spawn.stuck.listed", requestId: "list", nodeId, starts: [
      { startAttemptId: other.id, name: request.name, paneId: binding.paneId },
    ] });
  const web = { checkPane: true, startAttemptId: other.id };
  const webPreview = await send(web);
  assert.equal(webPreview.type, "agent.spawn.release.result");
  assert.equal(webPreview.message, "Could not verify the pane");
  const webConfirmation = { ...web, confirmed: true, confirmationToken: webPreview.confirmationToken! };
  pane = "live";
  assert.partialDeepStrictEqual(await send(web), { type: "error", message: "Pane is still live" });
  assert.partialDeepStrictEqual(await send(webConfirmation), { type: "error", message: "Pane is still live" });
  assert.equal(pool.charge(nodeId), 1);
  occupiedSlots = 1;
  const blocked = claim(pool, "blocked");
  assert.throws(() => blocked.reserve(), /Machine at lane capacity/u);
  blocked.finish();
  pane = "unknown";
  assert.partialDeepStrictEqual(await send(webConfirmation), { outcome: "operator-release" });
  assert.deepEqual(await list(nodeId), { type: "agent.spawn.stuck.listed", requestId: "list", nodeId, starts: [] });
  assert.ok(claim(pool, "next").reserve());

  await context.test("a lane credential must verify the pane again before clearing a start", async () => {
    occupiedSlots = 0;
    const stale = beginStart(pool, "stale");
    stale.finish();
    const lane: RouterHandlerContext = {
      ownerId: "lane", nodeIdDefault: nodeId, version: operator.version, peerCapabilities: [],
      inputOrigin: "automation", laneNodeId: nodeId, laneCredentialCurrent: () => true,
      send: operator.send, sendWithCompletion: operator.sendWithCompletion, terminate: operator.terminate,
    };
    controller.openConnection(lane);
    assert.partialDeepStrictEqual(await list(nodeId, lane), {
      type: "agent.spawn.stuck.listed", starts: [{ startAttemptId: stale.id, name: request.name }],
    });
    const target = { startAttemptId: stale.id, checkPane: true };
    pane = "missing";
    const verified = await send(target, lane);
    assert.equal(verified.type, "agent.spawn.release.result");
    assert.equal(verified.paneVerified, true);
    const confirm = { ...target, confirmed: true, confirmationToken: verified.confirmationToken! };
    pane = "unknown";
    assert.partialDeepStrictEqual(await send(confirm, lane), { type: "error", message: "Could not verify the pane" });
    assert.partialDeepStrictEqual(await send({ ...target, checkPane: false }, lane),
      { type: "error", message: "Could not verify the pane" });
    pane = "live";
    assert.partialDeepStrictEqual(await send(confirm, lane), { type: "error", message: "Pane is still live" });
    assert.equal(pool.charge(nodeId), 2);
    pane = "missing";
    assert.partialDeepStrictEqual(await send(confirm, lane), { type: "agent.spawn.release.result", outcome: "operator-release" });
    assert.equal(audit.mock.calls.at(-1)?.arguments[2], "local:lane");
    assert.equal(pool.charge(nodeId), 1);
  });
});

void test("legacy settled starts release only after the live Fleet shows absence", async () => {
  const root = await mkdtemp(join(tmpdir(), "legacy-start-"));
  const path = join(root, "attempts.sqlite");
  const logical = { ...request, requestId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261" };
  const occupancy = () => reading(undefined, 0);
  let pool = LaneReservations.open(path, undefined, occupancy);
  try {
    const claim = pool.claim(logical, caller, true);
    assert.ok("reserve" in claim);
    const start = claim.reserve(nodeId, { label: "Own login", revision: "a".repeat(64) });
    start.beforeCreate();
    start.bind(binding);
    start.finish();
    pool.close();
    const database = new DatabaseSync(path);
    try { database.prepare("UPDATE lane_attempts SET state = json_set(state, '$.phase', 'done')").run(); }
    finally { database.close(); }
    pool = LaneReservations.open(path, undefined, occupancy);
    let fleet: LiveFleetInventory;
    pool.useLiveFleet(() => fleet);
    const replay = pool.readManaged(logical, caller)!;
    const browser = { owner: caller.admissionOwner };
    assert.deepEqual(await replay.replay(undefined, browser), { nodeId, refusal: "Start no longer pending" });
    fleet = { agents: [agent as AgentStateMessage], panes: new Set([binding.paneId]) };
    assert.deepEqual(await replay.replay(undefined, browser), { nodeId, refusal: "Start no longer pending" });
    fleet = { agents: [], panes: new Set([binding.paneId]) };
    assert.deepEqual(await replay.replay(undefined, browser), { nodeId, refusal: "Start no longer pending" });
    fleet = { agents: [], panes: new Set() };
    assert.deepEqual(await replay.replay(undefined, browser), { nodeId, released: true });
    assert.deepEqual(await replay.replay(undefined, browser), { nodeId, released: true });
    assert.deepEqual(await replay.replay(), { nodeId, refusal: "Reservation released by operator" });
  } finally { pool.close(); await rm(root, { recursive: true, force: true }); }
});

void test("legacy cleanup holds the original ID while a live start finishes", async () => {
  const pool = LaneReservations.open(":memory:", undefined, () => reading(undefined, 0));
  const logical = { ...request, requestId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261" };
  try {
    const claimed = pool.claim(logical, caller, true);
    assert.ok("reserve" in claimed);
    const start = claimed.reserve(nodeId, { label: "Own login", revision: "a".repeat(64) });
    start.beforeCreate();
    start.bind(binding);
    start.beforeStart({ cairnAgentId: agent.cairnAgentId });
    observe(pool, 1, true);
    assert.equal(pool.credits(nodeId).get(start.id), agent.occurrenceId);
    observe(pool, 2, false);
    pool.useLiveFleet(() => ({ agents: [], panes: new Set() }));
    const browser = { owner: caller.admissionOwner };
    const replay = pool.readManaged(logical, caller)!;
    assert.deepEqual(await replay.replay(undefined, browser), { nodeId, refusal: "Start no longer pending" });
    start.finish();
    assert.deepEqual(await replay.replay(undefined, browser), { nodeId, released: true });
  } finally { pool.close(); }
});

void test("abort before dispatch releases the hold and permits another admission", () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(undefined, 0));
  try {
    const hold = claim(pool).reserve();
    assert.equal(pool.charge(nodeId), 1);
    hold.finish();
    assert.equal(pool.charge(nodeId), 0);
    assert.notEqual(claim(pool).reserve().id, hold.id);
  } finally { pool.close(); }
});

void test("sessionless credit requires current foreground proof and leaves replay pending", async () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 1));
  try {
    const selected = pool.claim(request, caller, true);
    assert.ok("reserve" in selected);
    const hold = selected.reserve(nodeId, { label: "Own login", revision: "a".repeat(64) });
    hold.beforeCreate();
    hold.bind(binding);
    hold.beforeStart(start);
    hold.finish();
    const foreground = { kind: "codex", name: null, sequence: 1 } as const;
    const observation = (sequence: number) => ({
      position: { sessionId: "feed", sequence }, agents: [anonymous], panes: new Set([binding.paneId]),
      deferred: undefined, foregrounds: new Map([[binding.paneId, { ...binding, ...foreground }]]),
    });
    let current = true;
    const outcome = { kind: "bound", pane: binding, start: "consumed", foreground, receipt } as const;
    pool.observe(nodeId, observation(1));
    const replay = pool.claim(request, caller, true);
    assert.ok("replay" in replay);
    const recover = async () => await replay.replay(() => Promise.resolve({ outcome, isCurrent: () => current }));
    assert.deepEqual(await recover(), { nodeId });
    assert.equal(pool.credits(nodeId).get(hold.id), agent.occurrenceId);
    assert.equal(pool.charge(nodeId), 1);
    current = false;
    assert.equal(pool.credits(nodeId).size, 0);
    current = true;
    pool.observe(nodeId, observation(2));
    assert.equal(pool.charge(nodeId), 2);
    await pool.recover(() => Promise.resolve({ outcome: { ...outcome, foreground: { ...foreground, sequence: 2 } }, isCurrent: () => true }));
    assert.equal(pool.credits(nodeId).size, 0);
  } finally { pool.close(); }
});

void test("only the current matching fence releases an unobserved consumed slot", async () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 0));
  try {
    observe(pool, 1, false);
    const hold = beginStart(pool);
    hold.delivered(receipt.result);
    hold.closed();
    hold.finish();
    observe(pool, 2, true);
    assert.equal(pool.charge(nodeId), 1);
    observe(pool, 3, false);
    const recover = async (settlement?: ManagedStartSettlement, current = true) => {
      await pool.recover(() => Promise.resolve({ outcome: { kind: "bound", pane: binding, start: "consumed", receipt,
        ...(settlement === undefined ? {} : { settlement }) }, isCurrent: () => current }));
    };
    await recover();
    await recover({ kind: "fenced", attemptId: "different" });
    await recover({ kind: "fenced", attemptId: hold.id }, false);
    assert.equal(pool.charge(nodeId), 1);
    await recover({ kind: "fenced", attemptId: hold.id });
    assert.equal(pool.charge(nodeId), 0);
    const closing = beginStart(pool, "next-attempt");
    closing.closed({ outcome: { kind: "bound", pane: binding, start: "revoked",
      settlement: { kind: "no-write", attemptId: closing.id } }, isCurrent: () => true });
    assert.equal(pool.charge(nodeId), 0);
  } finally { pool.close(); }
});

void test("a management launch ignores cleanup for another launch or credential", async () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 0));
  try {
    pool.useLaunchGeneration?.(() => 7);
    const hold = claim(pool).reserve();
    hold.beforeCreate(undefined, undefined, undefined, { target: { nodeId, generation: 7, management: true },
      record: { agentName: request.name, harness: request.kind } });
    hold.bind(binding);
    hold.beforeStart(start);
    hold.finish();
    const recover = (id: string, generation: number) => pool.recover(() => Promise.resolve({
      outcome: { kind: "bound", pane: binding, start: "revoked", settlement: { kind: "no-write", attemptId: hold.id } },
      isCurrent: () => true, launch: { id, nodeId, generation },
    }));
    await recover("other-launch", 7);
    assert.ok(pool.previewStartRelease(nodeId, hold.id));
    await recover(hold.id, 6);
    assert.ok(pool.previewStartRelease(nodeId, hold.id));
    await recover(hold.id, 7);
    assert.equal(pool.previewStartRelease(nodeId, hold.id), undefined);
    assert.equal(pool.launches.read(hold.id)?.held, 0);
  } finally { pool.close(); }
});

void test("only the operator can confirm release of a management launch", async (context) => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 0));
  pool.useLaunchGeneration?.(() => 7);
  const hold = claim(pool).reserve();
  hold.beforeCreate(undefined, undefined, undefined, { target: { nodeId, generation: 7, management: true },
    record: { agentName: request.name, harness: request.kind } });
  hold.bind(binding);
  hold.beforeStart(start);
  hold.finish();
  let pane: "unknown" | "missing" = "missing";
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }),
    assert.ifError, { startRelease: pool, checkStartPane: () => Promise.resolve(pane) });
  context.after(() => { controller.close(); consumer.close(); pool.close(); });
  const route = controller.createDispositionTable()["agent.spawn.release"];
  assert.equal(route.kind, "handler");
  const replies: ServerMessage[] = [];
  const operator: RouterHandlerContext = { ownerId: "operator", inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS,
    nodeIdDefault: nodeId, version: 45, peerCapabilities: [], send: reply => replies.push(reply),
    sendWithCompletion: () => Promise.reject(new Error("Unexpected completion send")), terminate: assert.fail };
  const lane: RouterHandlerContext = { ...operator, ownerId: "lane", inputOrigin: "automation", laneNodeId: nodeId, laneCredentialCurrent: () => true };
  const send = async (sender: RouterHandlerContext, confirmationToken?: string) => {
    await route.handle({ type: "agent.spawn.release", requestId: "release", nodeId, startAttemptId: hold.id,
      confirmed: confirmationToken !== undefined, ...(confirmationToken === undefined ? {} : { confirmationToken }) }, sender);
    return replies.pop();
  };
  for (const sender of [operator, lane]) controller.openConnection(sender);
  const offer = await send(lane);
  assert.ok(offer?.type === "agent.spawn.release.result" && offer.confirmationToken !== undefined);
  assert.partialDeepStrictEqual(await send(lane, offer.confirmationToken), { type: "error", code: "unauthorized" });
  assert.equal(pool.releaseStart(nodeId, hold.id, "lane"), false);
  await context.test("matching missing pane proof still requires operator confirmation", () => {
    assert.equal(pool.releaseStart(nodeId, hold.id, "lane", {
      paneId: binding.paneId, generation: 7, operatorConfirmed: false, pane: "missing",
    }), false);
    assert.partialDeepStrictEqual(pool.launches.read(hold.id), { phase: "uncertain", held: 1 });
  });
  pane = "unknown";
  const operatorOffer = await send(operator);
  assert.ok(operatorOffer?.type === "agent.spawn.release.result" && operatorOffer.confirmationToken !== undefined);
  assert.partialDeepStrictEqual(await send(operator, operatorOffer.confirmationToken),
    { outcome: "operator-release", message: "Launch slot is still held" });
  assert.partialDeepStrictEqual(pool.launches.read(hold.id), { phase: "ended", held: 1 });
  assert.deepEqual(pool.listStuckStarts(nodeId),
    [{ startAttemptId: hold.id, name: request.name, paneId: binding.paneId, held: true }]);
  // The write the plane's launch recovery makes once the pane is missing.
  assert.equal(pool.launches.end(pool.launches.read(hold.id)!, binding.paneId, true), true);
  assert.deepEqual(pool.listStuckStarts(nodeId), []);
});

void test("release checks a moved waiting launch by terminal identity", async context => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 0));
  pool.useLaunchGeneration(() => 7);
  const source = { nodeId, ...binding, cairnAgentId: "source-id", occurrenceId: "source-occurrence" };
  const waitingStart = { source, workingDirectory: "/work", permissionMode: "default", repository: "example/repo" } as const;
  const launch = pool.launches.transaction(() => pool.launches.insert("replacement", { nodeId, generation: 7, management: true },
    { agentName: "replacement", harness: "codex", waitingStart }, source));
  pool.launches.bind(launch, "old-pane", "old-terminal");
  pool.launches.arm(launch, "old-pane", "new-id");
  pool.launches.finish(launch);
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  const checkedTerminals: (string | null | undefined)[] = [];
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }),
    assert.ifError, { startRelease: pool, checkStartPane: (_node, _pane, _fence, _generation, terminal) => {
      checkedTerminals.push(terminal);
      return Promise.resolve(terminal === "old-terminal" ? "live" : "missing");
    } });
  context.after(() => { controller.close(); consumer.close(); pool.close(); });
  const route = controller.createDispositionTable()["agent.spawn.release"];
  assert.equal(route.kind, "handler");
  const replies: ServerMessage[] = [];
  const operator: RouterHandlerContext = { ownerId: "operator", inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS,
    nodeIdDefault: nodeId, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], send: reply => replies.push(reply),
    sendWithCompletion: () => Promise.reject(new Error("Unexpected completion send")), terminate: assert.fail };
  controller.openConnection(operator);
  await route.handle({ type: "agent.spawn.release", requestId: "release", nodeId, startAttemptId: launch.id, confirmed: false }, operator);
  assert.partialDeepStrictEqual(replies.pop(), { type: "error", code: "operation-conflict", message: "Pane is still live" });
  assert.equal(pool.launches.read(launch.id)?.held, 1);
  const stored = pool.launchForRelease(nodeId, launch.id)!;
  context.mock.method(pool, "launchForRelease", () => ({ ...stored, terminalId: null }));
  await route.handle({ type: "agent.spawn.release", requestId: "preview", nodeId, startAttemptId: launch.id, confirmed: false }, operator);
  const preview = replies.pop();
  assert.ok(preview?.type === "agent.spawn.release.result" && preview.confirmationToken);
  assert.equal(preview.message, "Could not verify the pane");
  await route.handle({ type: "agent.spawn.release", requestId: "confirm", nodeId, startAttemptId: launch.id,
    confirmed: true, confirmationToken: preview.confirmationToken }, operator);
  assert.partialDeepStrictEqual(replies.pop(), { outcome: "operator-release", message: "Launch slot is still held" });
  assert.equal(pool.launches.read(launch.id)?.held, 1);
  assert.ok(pool.launches.recoverable(nodeId).some(row => row.id === launch.id));
  assert.deepEqual(checkedTerminals, ["old-terminal"]);
});

void test("a retired waiting launch keeps its slot without terminal proof", () => {
  for (const row of [{ pane: "unknown", current: 8, held: 1 }, { pane: "missing", current: 8, held: 0 },
    { pane: "missing", current: 8, held: 1, occupied: true }, { pane: "missing", current: 8, held: 0, occupied: true, ordinary: true },
    { pane: "missing", current: 9, held: 1 }, { pane: "live", current: 8, held: 1 }] as const) {
  const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 0));
  try {
    const source = { nodeId, ...binding, cairnAgentId: "source-id", occurrenceId: "source-occurrence" };
    const waitingStart = { source, workingDirectory: "/work", permissionMode: "default", repository: "example/repo" } as const;
    const launch = pool.launches.transaction(() => pool.launches.insert("retired-replacement", { nodeId, generation: 7, management: true },
      { agentName: "replacement", harness: "codex", ...("ordinary" in row ? {} : { waitingStart }) }, "ordinary" in row ? undefined : source));
    pool.launches.bind(launch, "old-pane", "old-terminal");
    pool.launches.arm(launch, "old-pane", "new-id");
    pool.launches.finish(launch);
    assert.equal(pool.launches.end(launch, "old-pane", false), true);
    pool.useLaunchGeneration(() => row.current);
    if ("occupied" in row) pool.useLiveFleet(() => ({ agents: [{ ...agent, paneId: "old-pane", agentId: "new-terminal" }], panes: new Set(["old-pane"]) }));
    pool.releaseStart(nodeId, launch.id, "operator", { paneId: "old-pane", pane: row.pane, generation: 7, proofGeneration: 8, operatorConfirmed: true });
    assert.equal(pool.launches.read(launch.id)?.held, row.held, JSON.stringify(row));
  } finally { pool.close(); }
  }
});

void test("retired waiting release uses one current generation for terminal proof", async () => {
  for (const mode of ["stable", "during-read", "between-requests"] as const) {
    const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 0));
    let currentGeneration = 8;
    pool.useLaunchGeneration(() => currentGeneration);
    const source = { nodeId, ...binding, cairnAgentId: "source-id", occurrenceId: "source-occurrence" };
    const waitingStart = { source, workingDirectory: "/work", permissionMode: "default", repository: "example/repo" } as const;
    const launch = pool.launches.transaction(() => pool.launches.insert("retired-waiting", { nodeId, generation: 7, management: true },
      { agentName: "replacement", harness: "codex", waitingStart }, source));
    pool.launches.bind(launch, "old-pane", "old-terminal");
    pool.launches.arm(launch, "old-pane", "new-id");
    pool.launches.finish(launch);
    pool.launches.end(launch, "old-pane", false);
    const consumer = new FeedConsumer([], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
    const generations: (number | undefined)[] = [];
    const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }),
      assert.ifError, { startRelease: pool, checkStartPane: (_node, _pane, _fence, generation, terminal) => {
        generations.push(generation);
        assert.equal(terminal, "old-terminal");
        if (mode === "during-read") currentGeneration = 9;
        return Promise.resolve("missing");
      } });
    try {
      const route = controller.createDispositionTable()["agent.spawn.release"];
      assert.equal(route.kind, "handler");
      const replies: ServerMessage[] = [];
      const operator: RouterHandlerContext = { ownerId: "operator", inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS,
        nodeIdDefault: nodeId, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], send: reply => replies.push(reply),
        sendWithCompletion: () => Promise.reject(new Error("Unexpected completion send")), terminate: assert.fail };
      controller.openConnection(operator);
      await route.handle({ type: "agent.spawn.release", requestId: "preview", nodeId, startAttemptId: launch.id, confirmed: false }, operator);
      const preview = replies.pop();
      assert.deepEqual(generations, [8]);
      if (mode === "during-read") assert.partialDeepStrictEqual(preview, { type: "error", message: "Reservation unavailable" });
      else {
        assert.ok(preview?.type === "agent.spawn.release.result" && preview.confirmationToken);
        if (mode === "between-requests") currentGeneration = 9;
        await route.handle({ type: "agent.spawn.release", requestId: "confirm", nodeId, startAttemptId: launch.id,
          confirmed: true, confirmationToken: preview.confirmationToken }, operator);
        assert.partialDeepStrictEqual(replies.pop(), mode === "stable" ? { outcome: "operator-release" }
          : { type: "error", message: "Preview the reservation again" });
      }
      assert.equal(pool.launches.read(launch.id)?.held, mode === "stable" ? 0 : 1);
    } finally { controller.close(); consumer.close(); pool.close(); }
  }
});

void test("operator release clears a current launch slot when the pane is missing", () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 0));
  try {
    pool.useLaunchGeneration(() => 7);
    const launch = pool.beginLaunch({ nodeId, generation: 7, management: true },
      { agentName: request.name, harness: request.kind });
    assert.ok(launch);
    assert.equal(pool.launches.bind(launch, binding.paneId, binding.terminalId), true);
    assert.equal(pool.launches.arm(launch, binding.paneId), true);
    pool.launches.finish(launch);
    assert.partialDeepStrictEqual(pool.launches.read(launch.id), { phase: "uncertain", held: 1 });
    assert.equal(pool.releaseStart(nodeId, launch.id, "operator", {
      paneId: binding.paneId, generation: 7, operatorConfirmed: true, pane: "missing",
    }), true);
    assert.partialDeepStrictEqual(pool.launches.read(launch.id), { phase: "ended", held: 0 });
  } finally { pool.close(); }
});

void test("lane release refuses a management reservation when launches cannot be read", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-launch-release-"));
  const path = join(directory, "attempts.sqlite");
  const pool = LaneReservations.open(path, policy, () => reading(pool, 0));
  try {
    pool.useLaunchGeneration(() => 7);
    const hold = claim(pool).reserve();
    hold.beforeCreate(undefined, undefined, undefined, { target: { nodeId, generation: 7, management: true },
      record: { agentName: request.name, harness: request.kind } });
    hold.bind(binding);
    hold.beforeStart(start);
    hold.finish();
    const database = new DatabaseSync(path);
    try { database.exec("DROP TABLE launches"); } finally { database.close(); }
    assert.ok(pool.previewStartRelease(nodeId, hold.id));
    assert.equal(pool.releaseStart(nodeId, hold.id, "lane", {
      paneId: binding.paneId, generation: undefined, operatorConfirmed: false, pane: "missing",
    }), false);
    assert.ok(pool.previewStartRelease(nodeId, hold.id));
  } finally {
    pool.close();
    await rm(directory, { recursive: true, force: true });
  }
});

void test("a failed management release leaves member reservations writable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-launch-release-"));
  const path = join(directory, "attempts.sqlite");
  const pool = LaneReservations.open(path, policy, () => reading(pool, 0));
  try {
    pool.useLaunchGeneration(() => 7);
    const management = pool.beginLaunch({ nodeId, generation: 7, management: true },
      { agentName: request.name, harness: request.kind });
    assert.ok(management);
    assert.equal(pool.launches.bind(management, binding.paneId, binding.terminalId), true);
    assert.equal(pool.launches.arm(management, binding.paneId), true);
    pool.launches.finish(management);
    const member = beginStart(pool);
    member.finish();
    const database = new DatabaseSync(path);
    try {
      database.exec(`CREATE TRIGGER reject_launch_end BEFORE UPDATE ON launches WHEN NEW.phase = 'ended'
        BEGIN SELECT RAISE(ABORT, 'launch update failed'); END`);
      assert.throws(() => pool.releaseStart(nodeId, management.id, "operator", {
        paneId: binding.paneId, generation: 7, operatorConfirmed: true, pane: "missing",
      }), /storage unavailable/i);
      assert.equal(pool.releaseStart(nodeId, member.id, "operator"), true);
      assert.equal(database.prepare("SELECT held FROM launches WHERE id = ?").get(management.id)?.held, 1);
    } finally { database.close(); }
  } finally {
    pool.close();
    await rm(directory, { recursive: true, force: true });
  }
});

void test("a ready start becomes live only on its exact row and releases only on proven exit before conversion", async () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 0));
  try {
    const started = (requestId: string, resumeSessionId?: string) => {
      const hold = beginStart(pool, requestId, resumeSessionId === undefined ? {} : { resumeSessionId });
      hold.delivered(receipt.result); hold.closed(); hold.finish();
      return hold;
    };
    const row = { ...binding, kind: "codex", name: "lane", sequence: 9, sessionId: null } as const;
    const observation = { position: { sessionId: "feed", sequence: 1 }, agents: [anonymous], panes: new Set([binding.paneId]),
      deferred: undefined, readyRows: new Map([[binding.paneId, row]]) };
    const recover = async (id: string, settlement: ManagedStartSettlement) => await pool.recover(() => Promise.resolve({
      outcome: { kind: "bound", pane: binding, start: "consumed", receipt, settlement: { ...settlement, attemptId: id } }, isCurrent: () => true }));
    const resumed = started("resumed-start", "original-session");
    const successor = { ...observation, agents: [{ ...anonymous, sessionId: "successor-session" }],
      readyRows: new Map([[binding.paneId, { ...row, sessionId: "successor-session" }]]) };
    pool.observe(nodeId, successor);
    await recover(resumed.id, { kind: "ready", attemptId: resumed.id, process: "running", sequence: 9, name: "lane" });
    assert.equal(pool.credits(nodeId).has(resumed.id), false);
    await recover(resumed.id, { kind: "ready", attemptId: resumed.id, process: "exited" });
    pool.observe(nodeId, { ...observation, agents: [], readyRows: new Map() });
    const hold = started("ready-start");
    pool.observe(nodeId, observation);
    for (const mismatch of [{ sequence: 8, name: "lane" }, { sequence: 9, name: null }]) {
      await recover(hold.id, { kind: "ready", attemptId: hold.id, process: "running", ...mismatch });
      assert.equal(pool.credits(nodeId).size, 0);
    }
    assert.equal(pool.charge(nodeId), 1);
    await recover(hold.id, { kind: "ready", attemptId: hold.id, process: "running", sequence: 9, name: "lane" });
    assert.equal(pool.credits(nodeId).get(hold.id), agent.occurrenceId);
    await recover(hold.id, { kind: "ready", attemptId: hold.id, process: "exited" });
    assert.equal(pool.credits(nodeId).get(hold.id), agent.occurrenceId);
    const unconverted = started("exited-start");
    assert.equal(pool.charge(nodeId), 1);
    await recover(unconverted.id, { kind: "ready", attemptId: unconverted.id, process: "running", sequence: 9, name: "lane" });
    assert.equal(pool.credits(nodeId).has(unconverted.id), false);
    await recover(unconverted.id, { kind: "ready", attemptId: unconverted.id, process: "exited" });
    assert.equal(pool.charge(nodeId), 0);
  } finally { pool.close(); }
});

void test("managed start replay chooses a single outcome from stored and current evidence", () => {
  const reply: AgentSpawnedMessage = { type: "agent.spawned", requestId: request.requestId, nodeId, name: request.name,
    agentId: binding.terminalId, paneId: binding.paneId, sessionId: "session", occurrenceId: agent.occurrenceId, parentAgentId: null };
  const starting = { phase: "start" } as const;
  const settled = { phase: "done" } as const;
  const observed = { phase: "live", live: { occurrenceId: agent.occurrenceId, sessionId: null } } as const;
  const departed = { ...observed, phase: "done" } as const;
  const withReceipt = { start: { receipt: { result: { ...receipt.result, sessionId: "session" } } } };
  const present = { kind: "present", occurrence: agent as AgentStateMessage } as const;
  const sessionless = { kind: "present", occurrence: anonymous } as const;
  const successor = { kind: "present", occurrence: { ...present.occurrence, occurrenceId: "successor" } } as const;
  const wrongSession = { kind: "present", occurrence: { ...present.occurrence, sessionId: "other-session" } } as const;
  const absent = { kind: "absent" } as const;
  const gone = { kind: "departed" } as const;
  const unavailable = { kind: "unavailable" } as const;
  const ready = { kind: "ready" } as const;
  const matchedReceipt = { kind: "receipt" } as const;
  const noWrite = { kind: "terminal", failure: { kind: "no-write", reason: "Start refused" } } as const;
  const exit = { kind: "terminal", failure: { kind: "exited", reason: "Agent exited after starting" } } as const;
  const active = { active: true } as const;
  const release = { allowRelease: true } as const;
  const released = { by: "operator", at: "2026-11-28T00:00:00Z" };
  const cases = [
    ["saved result wins over contradictory proof", { ...departed, reply }, gone, exit, release, "replay"],
    ["saved result survives missing Fleet and connector", { ...settled, reply }, unavailable, undefined, undefined, "replay"],
    ["held duplicate keeps its ID", { phase: "held" }, unavailable, undefined, active, "unknown"],
    ["active dispatch ignores a recovery candidate", { ...starting, ...withReceipt }, present, ready, active, "unknown"],
    ["legacy cleanup waits for the active claim", departed, gone, undefined, { ...active, ...release }, "unknown"],
    ["legacy cleanup releases after observed departure", departed, gone, undefined, release, "released"],
    ["legacy cleanup also handles older rows without an occurrence", settled, absent, undefined, release, "released"],
    ["legacy cleanup keeps a visible agent", settled, present, undefined, release, "unknown"],
    ["legacy cleanup waits for a current Fleet", settled, unavailable, undefined, release, "unknown"],
    ["fresh unclassified pane blocks legacy release", settled, { kind: "pane-present" }, undefined, release, "unknown"],
    ["expired empty inventory cannot authorize legacy release", settled, { kind: "stale" }, undefined, release, "unknown"],
    ["stale inventory cannot prove a recovered occurrence", { ...starting, ...withReceipt }, { kind: "stale" }, ready, undefined, "unknown"],
    ["stale inventory cannot resolve a connector exit", starting, { kind: "stale" }, exit, undefined, "unknown"],
    ["owned consumed fence settles the reservation", { ...starting, ...withReceipt }, absent, { kind: "fence" }, undefined, "released"],
    ["a weaker receipt after a stored fence cannot recover a successor", { ...settled, ...withReceipt, fenced: true },
      successor, matchedReceipt, release, "unknown"],
    ["an acknowledged receipt can recover directly from Fleet after the request finishes", { ...starting, start: {
      ...withReceipt.start, acknowledged: true } }, present, { kind: "observation" }, undefined, "recover"],
    ["active acknowledgement cannot save the first same-session occupant", { ...starting, start: {
      ...withReceipt.start, acknowledged: true } }, successor, { kind: "observation" }, active, "unknown"],
    ["provisional occupancy cannot become launch provenance after the request finishes", { ...observed, launchOccurrence: null,
      start: { ...withReceipt.start, acknowledged: true } }, successor, { kind: "observation" }, undefined, "unknown"],
    ["a provisional receipt cannot recover from Fleet without a current proof", { ...starting, ...withReceipt },
      present, { kind: "observation" }, undefined, "unknown"],
    ["legacy diagnostic cannot release", { ...settled, refusal: "Old diagnostic" }, absent, undefined, release, "unknown"],
    ["legacy release is replayable", { ...settled, operatorRelease: { ...released, legacyCleanup: true } }, unavailable, undefined, release, "released"],
    ["manual release does not masquerade as launch failure", { ...settled, operatorRelease: released }, absent, noWrite, release, "unknown"],
    ["owned no-write is a named failure", starting, unavailable, noWrite, undefined, "replay"],
    ["saved failure keeps its disposition", { ...settled, failure: noWrite.failure }, absent, undefined, release, "replay"],
    ["stale or unsupported proof cannot settle", starting, present, undefined, undefined, "unknown"],
    ["current acknowledged receipt recovers a session", { ...starting, start: { ...withReceipt.start, acknowledged: true } },
      present, matchedReceipt, undefined, "recover"],
    ["exact ready proof cannot replace receipt session", { ...starting, ...withReceipt }, wrongSession, ready, undefined, "unknown"],
    ["receipt fallback cannot replace receipt session", { ...starting, ...withReceipt }, wrongSession, matchedReceipt, undefined, "unknown"],
    ["provisional ready proof can credit the sessionless occurrence", starting, sessionless, ready, undefined, "recover"],
    ["later ready proof recovers the same enriched live occurrence", observed, present, ready, undefined, "recover"],
    ["live successor cannot inherit the result", { ...observed, ...withReceipt }, successor, ready, undefined, "unknown"],
    ["departed successor cannot inherit the result via ready proof", { ...departed, ...withReceipt }, successor, ready, release, "unknown"],
    ["departed successor cannot inherit the result via receipt", { ...departed, ...withReceipt }, successor, matchedReceipt, release, "unknown"],
    ["predecessor cannot be recovered", { ...starting, start: { predecessor: agent.occurrenceId } }, present, ready, undefined, "unknown"],
    ["exit cannot settle a still-live reservation", observed, sessionless, exit, undefined, "unknown"],
    ["exit cannot settle a starting reservation with its sessionless occurrence visible", starting, sessionless,
      { ...exit, receipt: withReceipt.start.receipt }, undefined, "unknown"],
    ["exit with an enriched occurrence and a matching receipt remains unknown", { ...observed, ...withReceipt }, present,
      { ...exit, receipt: withReceipt.start.receipt }, undefined, "unknown"],
    ["exact exit for an unconverted start reports what happened", starting, absent, exit, undefined, "replay"],
    ["disagreeing resume and acknowledged session stay unresolved", { ...starting, start: {
      ...withReceipt.start, resumeSessionId: "other-session" } }, present, ready, undefined, "unknown"],
    ["disagreeing expected and acknowledged session stay unresolved", { ...starting, start: {
      receipt: { ...withReceipt.start.receipt, expectedSessionId: "other-session" } } }, present, matchedReceipt, undefined, "unknown"],
    ["disagreeing resume and expected session stay unresolved", { ...starting, start: { resumeSessionId: "other-session",
      receipt: { result: receipt.result, expectedSessionId: "session" } } }, present, ready, undefined, "unknown"],
    ["conflicting fresh receipt cannot unlock a legacy row", settled, absent, { kind: "conflict" }, release, "unknown"],
    ["a saved sessionless reply can earn credit without changing the result", { ...starting,
      reply: { ...reply, sessionId: null } }, sessionless, ready, undefined, "replay-with-credit"],
    ["a saved sessionless reply cannot credit a successor", { ...starting, reply: { ...reply, sessionId: null } },
      successor, ready, undefined, "replay"],
    ["current ready proof blocks release even if Fleet is empty", settled, absent, ready, release, "unknown"],
    ["current foreground proof blocks release even if Fleet is empty", settled, absent, { kind: "foreground" }, release, "unknown"],
    ["owned running proof still vetoes release after the row observes departure", { ...departed,
      launchOccurrence: agent.occurrenceId }, gone, ready, release, "unknown"],
    ["remapped occupancy cannot change an immutable launch occurrence", { ...observed, ...withReceipt,
      launchOccurrence: agent.occurrenceId, live: { ...observed.live, occurrenceId: "successor" } }, successor, ready, undefined, "unknown"],
    ["accepted exit remains durable after a successor appears", { ...settled, failure: exit.failure }, successor, undefined, undefined, "replay"],
  ] satisfies readonly (readonly [string, Parameters<typeof decideStartReplay>[0], Parameters<typeof decideStartReplay>[1],
    Parameters<typeof decideStartReplay>[2], Parameters<typeof decideStartReplay>[3], string])[];
  for (const [name, row, fleet, proof, options, expected] of cases) {
    const decision = decideStartReplay(row, fleet, proof, options);
    const credited = decision.kind === "replay" && "reply" in decision && decision.occurrence !== undefined;
    assert.equal(credited ? "replay-with-credit" : decision.kind, expected, name);
    if (decision.kind === "recover" && fleet.kind === "present") {
      assert.equal(decision.occurrence, fleet.occurrence, name);
      assert.equal(decision.save, "start" in row && "acknowledged" in row.start && fleet.occurrence?.sessionId != null, name);
    }
    if (credited) assert.equal(decision.reply, "reply" in row ? row.reply : undefined, name);
  }
});

function readyReplayFixture(acknowledgedSession: string | null, options: { resumeSessionId?: string; saveSessionless?: boolean; path?: string; acknowledge?: boolean; active?: boolean } = {}) {
  const pool: LaneReservations = LaneReservations.open(options.path ?? ":memory:", undefined, () => reading(pool, 0));
  const logical = { ...request, requestId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261" };
  const claim = pool.claim(logical, caller, true);
  assert.ok("reserve" in claim);
  const start = claim.reserve(nodeId, { label: "Own login", revision: "a".repeat(64) });
  start.beforeCreate({ name: request.name, parentAgentId: null });
  start.bind(binding);
  start.beforeStart(options);
  if (options.acknowledge === true) start.delivered({ ...receipt.result, sessionId: acknowledgedSession });
  const saved: AgentSpawnedMessage | undefined = options.saveSessionless === true ? {
    type: "agent.spawned", requestId: logical.requestId, nodeId, ...receipt.result, name: request.name,
    parentAgentId: null, occurrenceId: agent.occurrenceId,
  } : undefined;
  if (options.active !== true) start.finish(saved);
  let sequence = 0;
  const observeReady = (sessionId: string | null, occurrenceId: string | null = agent.occurrenceId) => {
    const live = { ...anonymous, sessionId, occurrenceId: occurrenceId ?? "" };
    const agents = occurrenceId === null ? [] : [live];
    const panes = new Set(occurrenceId === null ? [] : [binding.paneId]);
    pool.useLiveFleet(() => ({ agents, panes }));
    pool.observe(nodeId, { position: { sessionId: "feed", sequence: ++sequence }, agents,
      panes, deferred: undefined,
      sessionWorkspaces: new Map([[binding.paneId, binding.workspaceId]]),
      readyRows: new Map([[binding.paneId, { ...binding, kind: "codex", name: request.name, sequence, sessionId }]]) });
  };
  const read = (proof: "running" | "exited" | "receipt" | "fenced" = "running", sessionId = acknowledgedSession) => Promise.resolve({
    isCurrent: () => true, outcome: { kind: "bound", pane: binding, start: "consumed",
      receipt: { result: { ...receipt.result, sessionId }, ...(options.resumeSessionId === undefined ? {} : { expectedSessionId: options.resumeSessionId }) },
      ...(proof === "receipt" ? {} : { settlement: proof === "running"
        ? { kind: "ready", attemptId: start.id, process: "running", sequence, name: request.name }
        : proof === "fenced" ? { kind: "fenced", attemptId: start.id }
          : { kind: "ready", attemptId: start.id, process: "exited" } }) },
  } as const);
  const replay = (...args: Parameters<typeof read>) => pool.readManaged(logical, caller)!.replay(() => read(...args), { owner: caller.admissionOwner });
  return { pool, logical, start, observeReady, replay, read, saved };
}

void test("ready replay rejects a successor session in the acknowledged pane", async () => {
  const { pool, logical, observeReady, replay } = readyReplayFixture("original-session");
  try {
    observeReady("successor-session");
    assert.deepEqual(await replay(), { nodeId });
    assert.deepEqual(await pool.readManaged(logical, caller)!.replay(), { nodeId });
    observeReady("original-session");
    assert.equal((await replay()).reply?.sessionId, "original-session");
  } finally { pool.close(); }
});

void test("ready replay saves a live occurrence after its session appears", async () => {
  const { pool, logical, start, observeReady, replay } = readyReplayFixture(null);
  try {
    observeReady(null);
    assert.deepEqual(await replay(), { nodeId });
    assert.equal(pool.credits(nodeId).get(start.id), agent.occurrenceId);
    observeReady("original-session");
    assert.deepEqual(await replay(), { nodeId });
    const recovered = await replay("running", "original-session");
    assert.partialDeepStrictEqual(recovered.reply, { sessionId: "original-session", occurrenceId: agent.occurrenceId });
    assert.deepEqual(await pool.readManaged(logical, caller)!.replay(), recovered);
  } finally { pool.close(); }
});

void test("replay keeps a departed occurrence pinned across ready and receipt proofs", async () => {
  for (const proof of ["running", "receipt"] as const) {
    const { pool, observeReady, replay } = readyReplayFixture("original-session");
    try {
      observeReady(null);
      assert.deepEqual(await replay(), { nodeId });
      observeReady(null, null);
      observeReady("original-session", "successor");
      assert.deepEqual(await replay(proof), { nodeId, refusal: "Start no longer pending" });
    } finally { pool.close(); }
  }
});

void test("connector exit cannot unlock a start still live in Fleet", async () => {
  const { pool, observeReady, replay } = readyReplayFixture(null);
  try {
    observeReady(null);
    assert.deepEqual(await replay(), { nodeId });
    assert.deepEqual(await replay("exited"), { nodeId });
  } finally { pool.close(); }
});

async function verifyExitReplayLeavesReservationUntouched(phase: "start" | "live"): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "exit-replay-"));
  const path = join(root, "attempts.sqlite");
  const { pool, observeReady, replay } = readyReplayFixture("original-session", { path });
  const database = new DatabaseSync(path);
  const state = () => database.prepare("SELECT state FROM lane_attempts").get()?.state;
  try {
    observeReady(null);
    if (phase === "live") {
      assert.deepEqual(await replay("running", null), { nodeId });
      observeReady("original-session");
    }
    const before = state();
    assert.equal(database.prepare("SELECT json_extract(state, '$.phase') AS phase FROM lane_attempts").get()?.phase, phase);
    const version = database.prepare("PRAGMA data_version");
    const beforeVersion = version.get();
    const charge = pool.charge(nodeId);
    const response = await replay("exited");
    assert.deepEqual(version.get(), beforeVersion, phase);
    assert.deepEqual(state(), before, phase);
    assert.equal(pool.charge(nodeId), charge, phase);
    assert.deepEqual(response, { nodeId }, phase);
  } finally {
    database.close();
    pool.close();
    await rm(root, { recursive: true, force: true });
  }
}

void test("exit replay leaves a starting sessionless reservation and its charge untouched", async () => {
  await verifyExitReplayLeavesReservationUntouched("start");
});

void test("exit replay leaves an enriched live reservation and its charge untouched", async () => {
  await verifyExitReplayLeavesReservationUntouched("live");
});

void test("ready replay leaves conflicting provider session evidence unresolved", async () => {
  const { pool, logical, observeReady, replay } = readyReplayFixture("reported-session", { resumeSessionId: "requested-session" });
  try {
    observeReady("reported-session");
    assert.deepEqual(await replay(), { nodeId });
    assert.deepEqual(await pool.readManaged(logical, caller)!.replay(), { nodeId });
  } finally { pool.close(); }
});

void test("background ready proof credits a saved sessionless success without replacing it", async () => {
  const { pool, start, saved, observeReady, replay, read } = readyReplayFixture(null, { saveSessionless: true });
  try {
    observeReady(null);
    await pool.recover(() => read());
    assert.equal(pool.credits(nodeId).get(start.id), agent.occurrenceId);
    assert.deepEqual((await replay()).reply, saved);
  } finally { pool.close(); }
});

void test("a fenced provisional receipt cannot recover a later matching session", async () => {
  const root = await mkdtemp(join(tmpdir(), "fenced-replay-"));
  const path = join(root, "attempts.sqlite");
  const { pool, observeReady, replay } = readyReplayFixture("original-session", { path });
  const database = new DatabaseSync(path);
  const state = () => database.prepare("SELECT state FROM lane_attempts").get()?.state;
  try {
    await replay("receipt");
    assert.deepEqual(await replay("fenced"), { nodeId, refusal: "Start no longer pending" });
    const settled = state();
    assert.equal(database.prepare("SELECT json_extract(state, '$.fenced') AS fenced FROM lane_attempts").get()?.fenced, 1);
    observeReady("original-session", "later-occurrence");
    assert.deepEqual(await replay("receipt"), { nodeId, refusal: "Start no longer pending" });
    assert.equal(state(), settled);
    observeReady(null, null);
    assert.deepEqual(await replay("receipt"), { nodeId, refusal: "Start no longer pending" });
  } finally {
    database.close();
    pool.close();
    await rm(root, { recursive: true, force: true });
  }
});

void test("Fleet saves an acknowledged start before its observed occurrence departs", async () => {
  const { pool, logical, observeReady } = readyReplayFixture("original-session", { acknowledge: true });
  try {
    observeReady("original-session");
    observeReady(null, null);
    const replay = await pool.readManaged(logical, caller)!.replay(undefined, { owner: caller.admissionOwner });
    assert.partialDeepStrictEqual(replay.reply, { sessionId: "original-session", occurrenceId: agent.occurrenceId });
  } finally { pool.close(); }
});

void test("an owned running proof blocks legacy release while Fleet is empty", async () => {
  const { pool, observeReady, replay } = readyReplayFixture(null);
  try {
    observeReady(null);
    await replay();
    observeReady(null, null);
    assert.deepEqual(await replay(), { nodeId, refusal: "Start no longer pending" });
  } finally { pool.close(); }
});

void test("owned foreground proof blocks legacy release while Fleet is empty", async () => {
  const { pool, logical, observeReady, replay, read } = readyReplayFixture(null);
  try {
    observeReady(null);
    assert.deepEqual(await replay(), { nodeId });
    observeReady(null, null);
    const settled = await pool.readManaged(logical, caller)!.replay(async () => {
      const proof = await read("receipt");
      return { ...proof, outcome: { ...proof.outcome,
        foreground: { kind: "codex", name: request.name, sequence: 1 } } };
    }, { owner: caller.admissionOwner });
    assert.deepEqual(settled, { nodeId, refusal: "Start no longer pending" });
    assert.deepEqual(await pool.readManaged(logical, caller)!.replay(), settled);
  } finally { pool.close(); }
});

void test("occupancy remapping cannot replace the recorded launch occurrence", async () => {
  const { pool, start, observeReady, replay } = readyReplayFixture("original-session", { resumeSessionId: "original-session" });
  try {
    await replay("receipt", null);
    observeReady("original-session");
    assert.equal(pool.credits(nodeId).get(start.id), agent.occurrenceId);
    observeReady("original-session", "successor");
    assert.equal(pool.credits(nodeId).get(start.id), "successor");
    assert.deepEqual(await replay(), { nodeId });
  } finally { pool.close(); }
});

void test("accepted exit replies and stays durable when another session is in the pane", async () => {
  const { pool, logical, observeReady, replay } = readyReplayFixture("exited-session");
  try {
    observeReady("different-session", "successor");
    const expected = { nodeId, refusal: "Agent exited after starting", ended: true,
      failure: { kind: "exited", reason: "Agent exited after starting" } };
    assert.deepEqual(await replay("exited"), expected);
    assert.deepEqual(await pool.readManaged(logical, caller)!.replay(undefined, { owner: caller.admissionOwner }), expected);
    assert.equal(pool.charge(nodeId), 0);
  } finally { pool.close(); }
});

void test("CLI replay marks an interrupted start ended only with proof of no launch", async () => {
  const { pool, logical, start } = readyReplayFixture(null);
  try {
    const replay = (isCurrent: boolean) => pool.readManaged(logical, caller)!.replay(() => Promise.resolve({
      outcome: { kind: "bound", pane: binding, start: "revoked", settlement: { kind: "no-write", attemptId: start.id } },
      isCurrent: () => isCurrent,
    }));
    assert.equal((await replay(false)).ended, undefined);
    const settled = { nodeId, refusal: "Start stopped before launch", ended: true };
    assert.deepEqual(await replay(true), settled);
    assert.deepEqual(await pool.readManaged(logical, caller)!.replay(), settled);
  } finally { pool.close(); }
});

void test("a running proof vetoes release after Fleet empties during the read", async () => {
  const { pool, logical, start, observeReady, replay, read } = readyReplayFixture(null);
  try {
    observeReady(null);
    await replay();
    assert.equal(pool.credits(nodeId).get(start.id), agent.occurrenceId);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const pending = pool.readManaged(logical, caller)!.replay(async () => {
      entered.resolve();
      await resume.promise;
      return await read();
    }, { owner: caller.admissionOwner });
    await entered.promise;
    observeReady(null, null);
    resume.resolve();
    assert.deepEqual(await pending, { nodeId, refusal: "Start no longer pending" });
  } finally { pool.close(); }
});

void test("an active start cannot save its first same-session successor", async () => {
  const { pool, logical, start, observeReady } = readyReplayFixture("original-session", { acknowledge: true, active: true });
  try {
    observeReady("original-session", "successor");
    const facts = () => pool.readManaged(logical, caller)!.replay();
    assert.deepEqual(await facts(), { nodeId });
    start.finish();
    observeReady("original-session", "successor");
    assert.deepEqual(await facts(), { nodeId });
  } finally { pool.close(); }
});

void test("ticket-only holds and unresolved starts allow fresh ordinary starts across reload while still counting toward capacity", async context => {
  const directory = await mkdtemp(join(tmpdir(), "ticket-only-reservations-"));
  const path = join(directory, "pool.sqlite");
  let pool: LaneReservations | undefined;
  context.after(async () => { pool?.close(); await rm(directory, { recursive: true, force: true }); });
  const occupancy = () => reading(pool, 0);
  const ticketed = { ...caller, ticket: "CAI-6024" };
  const claimTicket = (requestId: string) => {
    const claimed = pool!.claim({ ...request, requestId }, ticketed);
    assert.ok(claimed && "reserve" in claimed);
    return claimed;
  };
  const assertFreshStarts = (stage: string) => {
    assert.equal(pool!.claim({ ...request, requestId: `unticketed-${stage}` }, caller), undefined);
    const fresh = claimTicket(`ticketed-${stage}`);
    fresh.reserve();
    fresh.finish();
    assert.equal(pool!.charge(nodeId), 1);
  };

  pool = LaneReservations.open(path, undefined, occupancy);
  const pending = claimTicket("tracked").reserve();
  assertFreshStarts("held");
  pending.beforeCreate();
  pending.bind(binding);
  pending.beforeStart(start);
  assertFreshStarts("dispatched");
  pending.finish();
  assertFreshStarts("unresolved");

  pool.close();
  pool = LaneReservations.open(path, undefined, occupancy);
  assertFreshStarts("reloaded");
  assert.throws(() => pool!.claim({ ...request, requestId: "tracked" }, caller), /Start already pending/u);
  assert.ok(pool.listStuckStarts(nodeId).some(attempt => attempt.startAttemptId === pending.id));

  pool.close();
  pool = LaneReservations.open(path, { ...policy, ceilings: { [nodeId]: 1 } }, occupancy);
  assert.equal(pool.charge(nodeId), 1);
  const next = claim(pool, "policy-enabled");
  assert.throws(() => next.reserve(), /Machine at lane capacity/u);
  next.finish();
});

void test("restart and disabled policy retain dispatched holds until ordered reconciliation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lane-reservations-"));
  const path = join(directory, "pool.sqlite");
  let pool: LaneReservations | undefined;
  const occupancy = () => reading(pool, 0);
  try {
    pool = LaneReservations.open(path, policy, occupancy);
    const relay = { ...request, firstPrompt: "private prompt for this attempt" };
    const claimed = pool.claim(relay, { ...caller, admissionPayload: relay });
    assert.ok(claimed && "reserve" in claimed);
    const hold = claimed.reserve();
    hold.beforeCreate();
    hold.finish();
    claim(pool, "unsent").reserve();
    assert.equal(pool.charge(nodeId), 2);
    pool.close();
    assert.equal((await readFile(path)).includes(relay.firstPrompt), false);
    pool = LaneReservations.open(path, undefined, occupancy);
    assert.equal(pool.charge(nodeId), 1);
    assert.throws(() => pool!.claim(relay, { ...caller, admissionPayload: relay }), /Start already pending/u);
    const other = { ...request, requestId: "other" };
    assert.throws(() => pool!.claim(other, caller), {
      message: `Previous starts are unresolved: ${request.name} (${hold.id}). Close any open pane, then run cairn lane starts list --machine ${nodeId} and cairn lane starts clear <attempt-id> --machine ${nodeId}; if Cairn can't verify the pane or needs operator confirmation, use Stuck starts in Settings`,
    });
    observe(pool, 1, false);
    const outcome = { kind: "bound", pane: binding, start: "revoked" } as const;
    await pool.recover(() => Promise.resolve({ outcome }));
    observe(pool, 2, false);
    assert.equal(pool.charge(nodeId), 1);
    await pool.recover(() => Promise.resolve({ outcome, startRevokedAndPaneEmpty: true }));
    assert.equal(pool.charge(nodeId), 0);
    assert.equal(pool.claim(other, caller), undefined);
  } finally {
    pool?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

void test("command-line starts without policy refuse only web-page starts listed as stuck", async context => {
  const directory = await mkdtemp(join(tmpdir(), "lane-reservations-stuck-"));
  const path = join(directory, "pool.sqlite");
  let pool: LaneReservations | undefined;
  context.after(async () => {
    pool?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const occupancy = () => reading(pool, 0);
  const expectedRefusal = (name: string, id: string) =>
    `Previous starts are unresolved: ${name} (${id}). Close any open pane, then run cairn lane starts list --machine ${nodeId} and cairn lane starts clear <attempt-id> --machine ${nodeId}; if Cairn can't verify the pane or needs operator confirmation, use Stuck starts in Settings`;
  const other = { ...request, requestId: "cli-next" };

  pool = LaneReservations.open(path, policy, occupancy);
  const confirmed = beginStart(pool, "web-confirmed", { resumeSessionId: "session", cairnAgentId: "identity" });
  confirmed.finish();
  observe(pool, 1, true);
  assert.equal(pool.credits(nodeId).has(confirmed.id), true);
  pool.close();

  pool = LaneReservations.open(path, undefined, occupancy);
  assert.deepEqual(pool.listStuckStarts(nodeId), []);
  assert.equal(pool.claim(other, caller), undefined, "confirmed start with no agent list must not block");
  assert.equal(pool.charge(nodeId), 1, "hidden confirmed start still counts toward capacity");

  pool.observe(nodeId, {
    position: { sessionId: "feed-after-reconnect", sequence: 1 },
    agents: [],
    panes: new Set([binding.paneId]),
    deferred: new Set([binding.terminalId]),
  });
  assert.deepEqual(pool.listStuckStarts(nodeId), []);
  assert.equal(pool.claim(other, caller), undefined, "confirmed start deferred after reconnect must not block");
  assert.equal(pool.charge(nodeId), 1, "deferred confirmed start still counts toward capacity");

  pool.observe(nodeId, {
    position: { sessionId: "feed-after-reconnect", sequence: 2 },
    agents: [],
    panes: new Set([binding.paneId]),
    deferred: undefined,
  });
  assert.deepEqual(pool.listStuckStarts(nodeId).map(item => item.startAttemptId), [confirmed.id]);
  assert.throws(() => pool.claim(other, caller), { message: expectedRefusal(request.name, confirmed.id) });

  pool.endInventory(nodeId);
  assert.deepEqual(pool.listStuckStarts(nodeId), []);
  assert.equal(pool.claim(other, caller), undefined);

  const activeClaim = pool.claim({ ...request, requestId: "web-active", name: "active-lane" }, caller, true);
  assert.ok(activeClaim && "reserve" in activeClaim);
  const activeHold = activeClaim.reserve(nodeId, { label: "Own login", revision: "a".repeat(64) });
  activeHold.beforeCreate();
  activeHold.bind(binding);
  activeHold.beforeStart(start);
  assert.deepEqual(pool.listStuckStarts(nodeId), []);
  assert.equal(pool.claim(other, caller), undefined, "in-flight start is not stuck and must not block");
  assert.equal(pool.charge(nodeId), 2);

  activeHold.finish();
  assert.deepEqual(pool.listStuckStarts(nodeId).map(item => item.startAttemptId), [activeHold.id]);
  assert.throws(() => pool.claim(other, caller), { message: expectedRefusal("active-lane", activeHold.id) });
});

void test("refusal text matches clear answer for a start without a pane", async context => {
  const pool = LaneReservations.open(":memory:", undefined, () => reading(pool, 0));
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }),
    assert.ifError, { startRelease: pool, listStuckStarts: node => pool.listStuckStarts(node),
      checkStartPane: () => Promise.resolve("unknown") });
  context.after(() => { controller.close(); consumer.close(); pool.close(); });
  const noPaneClaim = pool.claim({ ...request, requestId: "web-no-pane", name: "pane-less" }, caller, true);
  assert.ok(noPaneClaim && "reserve" in noPaneClaim);
  const noPane = noPaneClaim.reserve(nodeId, { label: "Own login", revision: "a".repeat(64) });
  noPane.beforeCreate();
  noPane.finish();

  let refusalMessage = "";
  assert.throws(() => pool.claim({ ...request, requestId: "cli-next" }, caller), error => {
    assert.ok(error instanceof ReservationRefused);
    refusalMessage = error.message;
    return true;
  });
  assert.equal(refusalMessage,
    `Previous starts are unresolved: pane-less (${noPane.id}). Close any open pane, then run cairn lane starts list --machine ${nodeId} and cairn lane starts clear <attempt-id> --machine ${nodeId}; if Cairn can't verify the pane or needs operator confirmation, use Stuck starts in Settings`);

  const replies: ServerMessage[] = [];
  const lane: RouterHandlerContext = {
    ownerId: "lane", nodeIdDefault: nodeId, version: PROTOCOL_VERSION_MAX, peerCapabilities: [],
    inputOrigin: "automation", laneNodeId: nodeId, laneCredentialCurrent: () => true,
    send: reply => replies.push(reply),
    sendWithCompletion: () => Promise.reject(new Error("Unexpected completion send")),
    terminate: assert.fail,
  };
  const operator: RouterHandlerContext = {
    ownerId: "operator", nodeIdDefault: nodeId, version: PROTOCOL_VERSION_MAX, peerCapabilities: [],
    inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS,
    send: reply => replies.push(reply),
    sendWithCompletion: () => Promise.reject(new Error("Unexpected completion send")),
    terminate: assert.fail,
  };
  controller.openConnection(lane);
  controller.openConnection(operator);
  const release = controller.createDispositionTable()["agent.spawn.release"];
  assert.equal(release.kind, "handler");

  await release.handle({ type: "agent.spawn.release", requestId: "clear-preview", nodeId,
    startAttemptId: noPane.id, checkPane: true, confirmed: false }, lane);
  const cliReply = replies.pop();
  assert.partialDeepStrictEqual(cliReply, { type: "error", code: "operation-conflict", message: "Could not verify the pane" });
  assert.match(refusalMessage, /can't verify the pane.*Stuck starts in Settings/u);

  await release.handle({ type: "agent.spawn.release", requestId: "settings-preview", nodeId,
    startAttemptId: noPane.id, checkPane: true, confirmed: false }, operator);
  const preview = replies.pop();
  assert.ok(preview?.type === "agent.spawn.release.result" && preview.outcome === "confirm" && preview.confirmationToken !== undefined);
  assert.equal(preview.message, "Could not verify the pane");

  await release.handle({ type: "agent.spawn.release", requestId: "settings-confirm", nodeId,
    startAttemptId: noPane.id, checkPane: true, confirmed: true, confirmationToken: preview.confirmationToken }, operator);
  assert.partialDeepStrictEqual(replies.pop(), { type: "agent.spawn.release.result", outcome: "operator-release" });
  assert.deepEqual(pool.listStuckStarts(nodeId), []);
});

void test("answered start with sessionId null does not block without an agent list", async context => {
  const directory = await mkdtemp(join(tmpdir(), "lane-reservations-answered-"));
  const path = join(directory, "pool.sqlite");
  let pool: LaneReservations | undefined;
  context.after(async () => {
    pool?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const occupancy = () => reading(pool, 0);
  const other = { ...request, requestId: "cli-next" };

  pool = LaneReservations.open(path, policy, occupancy);
  const answered = beginStart(pool, "web-answered", { cairnAgentId: "identity" });
  const savedReply: AgentSpawnedMessage = {
    type: "agent.spawned", requestId: "web-answered", nodeId, name: request.name,
    agentId: binding.terminalId, paneId: binding.paneId, sessionId: null,
    occurrenceId: agent.occurrenceId, parentAgentId: null,
  };
  answered.finish(savedReply);
  pool.close();

  pool = LaneReservations.open(path, undefined, occupancy);
  assert.deepEqual(pool.listStuckStarts(nodeId), []);
  assert.equal(pool.claim(other, caller), undefined, "answered sessionless start with no agent list must not block");
  assert.equal(pool.charge(nodeId), 1, "answered sessionless start still counts toward capacity");

  pool.observe(nodeId, {
    position: { sessionId: "feed-after-restart", sequence: 1 },
    agents: [],
    panes: new Set([binding.paneId]),
    deferred: new Set([binding.terminalId]),
  });
  assert.deepEqual(pool.listStuckStarts(nodeId), []);
  assert.equal(pool.claim(other, caller), undefined, "answered sessionless start deferred after reconnect must not block");
  assert.equal(pool.charge(nodeId), 1);

  pool.observe(nodeId, {
    position: { sessionId: "feed-after-restart", sequence: 2 },
    agents: [],
    panes: new Set([binding.paneId]),
    deferred: undefined,
  });
  assert.deepEqual(pool.listStuckStarts(nodeId).map(item => item.startAttemptId), [answered.id]);
  assert.throws(() => pool.claim(other, caller), {
    message: `Previous starts are unresolved: ${request.name} (${answered.id}). Close any open pane, then run cairn lane starts list --machine ${nodeId} and cairn lane starts clear <attempt-id> --machine ${nodeId}; if Cairn can't verify the pane or needs operator confirmation, use Stuck starts in Settings`,
  });
});

void test("live charges agree with the admission model after each transition", () => {
  const limit = fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined });
  fc.assert(fc.property(fc.array(fc.integer({ min: 0, max: 11 }), { maxLength: 40 }), limit, limit, (schedule, measured, ceiling) => {
    let otherSlots = 0;
    let online = true;
    let sequence = 0;
    let allowed: number | undefined = 2;
    const canAdmit = () => online && allowed !== undefined && otherSlots < allowed;
    const model: { state: "free" | "held" | "created" | "sent" | "visible" | "gone" } = { state: "free" };
    const pool: LaneReservations = LaneReservations.open(":memory:", policy, () =>
      reading(pool, otherSlots + Number(model.state === "visible"), online));
    let hold: LaneReservation | undefined;
    const reserve = () => {
      if (model.state !== "free") return;
      const attempt = claim(pool);
      if (canAdmit()) { hold = attempt.reserve(); model.state = "held"; }
      else { assert.throws(attempt.reserve, ReservationRefused); attempt.finish(); }
    };
    const dispatch = () => {
      if (model.state !== "held" || !online) return;
      if (!canAdmit()) { assert.throws(hold!.beforeCreate, ReservationRefused); return; }
      hold!.beforeCreate(); hold!.bind(binding); model.state = "created";
    };
    const beginStart = () => {
      if (model.state !== "created" || !online) return;
      if (!canAdmit()) { assert.throws(() => hold!.beforeStart(start), ReservationRefused); return; }
      hold!.beforeStart(start); hold!.finish(); model.state = "sent";
    };
    const apply = (event: number): void => {
      switch (event) {
        case 0:
          reserve(); break;
        case 1:
          if (model.state === "held") { hold!.finish(); model.state = "free"; }
          break;
        case 2:
          dispatch(); break;
        case 3:
          if (online && (model.state === "sent" || model.state === "visible")) { observe(pool, ++sequence, true); model.state = "visible"; }
          break;
        case 4:
          if (!online) break;
          observe(pool, ++sequence, false);
          if (model.state === "visible") model.state = "gone";
          break;
        case 5:
          pool.endInventory(nodeId); online = false; break;
        case 6:
          online = true; observe(pool, ++sequence, model.state === "visible"); break;
        case 7:
          otherSlots = (otherSlots + 1) % 3; break;
        case 8:
          if (model.state !== "free") assert.throws(() => pool.claim(request, caller), ReservationRefused);
          break;
        case 9:
          pool.updatePolicy({ ...policy, mode: "measured", ceilings: ceiling === undefined ? {} : { [nodeId]: ceiling }, measuredLimit: () => measured });
          allowed = ceiling !== undefined && measured !== undefined && ceiling < measured ? ceiling : measured;
          break;
        case 10:
          pool.updatePolicy(policy); allowed = 2; break;
        case 11:
          beginStart(); break;
      }
    };
    try {
      for (const event of schedule) {
        apply(event);
        const charge = model.state === "free" || model.state === "gone" ? 0 : 1;
        assert.equal(pool.charge(nodeId), online ? otherSlots + charge : null);
      }
    } finally { pool.close(); }
  }), { examples: [[[9, 0], 3, 0], [[0, 2, 9, 11, 10, 11, 3, 4], undefined, 2]] });
});

async function openCloseRig(context: test.TestContext, initialNow: string, seedRows: readonly [string, Record<string, unknown>][] = []) {
  const dir = await mkdtemp(join(tmpdir(), "cairn-close-"));
  const path = join(dir, "lane-attempts.sqlite");
  let now = initialNow;
  if (seedRows.length > 0) {
    const seed = new DatabaseSync(path);
    seed.exec("CREATE TABLE lane_attempts (request_id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
    const insert = seed.prepare("INSERT INTO lane_attempts VALUES (?, ?)");
    for (const [id, row] of seedRows) insert.run(id, JSON.stringify(row));
    seed.close();
  }
  let pool: LaneReservations = LaneReservations.open(path, policy, () => reading(pool, 0));
  const diagnostics: FeedDiagnostic[] = [], events: ServerMessage[] = [];
  let emit: FeedEventListener | undefined, lifecycle: FeedSourceLifecycle | undefined;
  const source: DaemonFeedSource = { nodeId, subscribe: (listener, next) => { emit = listener; lifecycle = next; return () => undefined; } };
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS, now: () => now, onDiagnostic: (event) => diagnostics.push(event) });
  consumer.useLaneReservations(pool);
  consumer.subscribe(({ message }) => { if (message.type === "agent.gone" || message.type === "agent.state") events.push(message); });
  context.after(async () => { consumer.close(); pool.close(); await rm(dir, { recursive: true, force: true }); });
  lifecycle?.open(1);
  lifecycle?.inventorySession("feed-1");
  const startLane = (requestId: string, folder: string, sessionValue = "session") => {
    const hold = claim(pool, requestId).reserve();
    hold.beforeCreate(undefined, folder); hold.bind(binding); hold.beforeStart({ resumeSessionId: sessionValue }); hold.finish();
    emit?.({ event: "agent.list", agents: [{ terminal_id: binding.terminalId, pane_id: binding.paneId, workspace_id: binding.workspaceId, agent: "codex", name: "lane", agent_status: "idle", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: sessionValue } }] });
  };
  const readFields = (requestId: string) => {
    const verify = new DatabaseSync(path, { readOnly: true });
    try {
      const parsed = JSON.parse(String((verify.prepare("SELECT state FROM lane_attempts WHERE request_id = ?").get(requestId) as { state: string }).state)) as { phase?: string; workingDirectory?: string; endedAt?: string };
      return { phase: parsed.phase, workingDirectory: parsed.workingDirectory, endedAt: parsed.endedAt };
    } finally { verify.close(); }
  };
  /** The feed is lost and the store really closed and opened again, as across a host restart. */
  let restarts = 1;
  const restart = () => {
    lifecycle?.closed("host restarted");
    pool.close();
    pool = LaneReservations.open(path, policy, () => reading(pool, 0));
    consumer.useLaneReservations(pool);
    lifecycle?.open(2);
    // A new feed session each time: the store compares positions only within one.
    lifecycle?.inventorySession(`feed-${restarts += 1}`);
  };
  return { restart, path, get pool() { return pool; }, consumer, diagnostics, events, startLane, readFields, setNow: (next: string) => { now = next; }, emit: (event: Parameters<FeedEventListener>[0]) => emit?.(event) };
}

void test("launch saves folder, agent.gone stamps endedAt, and pre-existing rows without them stay readable", async (context) => {
  const rig = await openCloseRig(context, "2026-12-09T13:50:00.000Z", [["legacy-old", {
    request: { requestId: "legacy-old", nodeId, name: "old-lane", kind: "claude" }, principal: "p", digest: "d", id: "id-old", phase: "done",
  }]]);
  rig.startLane("req-close", "/work/project");
  rig.emit({ event: "pane.closed", data: { pane_id: binding.paneId, workspace_id: binding.workspaceId } });
  const closed = rig.readFields("req-close");
  const legacy = rig.readFields("legacy-old");
  assert.deepEqual({ workingDirectory: closed.workingDirectory, endedAt: closed.endedAt }, { workingDirectory: "/work/project", endedAt: "2026-12-09T13:50:00.000Z" });
  assert.deepEqual({ workingDirectory: legacy.workingDirectory, endedAt: legacy.endedAt }, { workingDirectory: undefined, endedAt: undefined });
});

void test("returning to live clears endedAt so a subsequent close records the new end time", async (context) => {
  const rig = await openCloseRig(context, "2026-12-09T13:50:00.000Z");
  rig.startLane("req-resume", "/work/project", "sess-resume");
  rig.emit({ event: "pane.exited", data: { pane_id: binding.paneId, workspace_id: binding.workspaceId } });
  assert.deepEqual(rig.readFields("req-resume"), { phase: "live", workingDirectory: "/work/project", endedAt: "2026-12-09T13:50:00.000Z" });
  rig.setNow("2026-12-09T13:55:00.000Z");
  rig.emit({ event: "agent.list", agents: [{ terminal_id: binding.terminalId, pane_id: binding.paneId, workspace_id: binding.workspaceId, agent: "codex", name: "lane", agent_status: "idle", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: "sess-resume" } }] });
  assert.deepEqual(rig.readFields("req-resume"), { phase: "live", workingDirectory: "/work/project", endedAt: undefined });
  rig.setNow("2026-12-09T14:00:00.000Z");
  rig.emit({ event: "pane.closed", data: { pane_id: binding.paneId, workspace_id: binding.workspaceId } });
  rig.emit({ event: "agent.list", agents: [] });
  assert.deepEqual(rig.readFields("req-resume"), { phase: "done", workingDirectory: "/work/project", endedAt: "2026-12-09T14:00:00.000Z" });
});

void test("resuming in place after settlement clears endedAt, returns the row to live, and records the second close", async (context) => {
  const rig = await openCloseRig(context, "2026-12-09T13:50:00.000Z");
  rig.startLane("req-settle-resume", "/work/project", "sess-settled");
  rig.emit({ event: "pane.exited", data: { pane_id: binding.paneId, workspace_id: binding.workspaceId } });
  rig.emit({ event: "agent.list", agents: [] });
  assert.deepEqual(rig.readFields("req-settle-resume"), { phase: "done", workingDirectory: "/work/project", endedAt: "2026-12-09T13:50:00.000Z" });
  rig.setNow("2026-12-09T13:55:00.000Z");
  rig.emit({ event: "agent.list", agents: [{ terminal_id: binding.terminalId, pane_id: binding.paneId, workspace_id: binding.workspaceId, agent: "codex", name: "lane", agent_status: "idle", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: "sess-settled" } }] });
  assert.deepEqual(rig.readFields("req-settle-resume"), { phase: "live", workingDirectory: "/work/project", endedAt: undefined });
  rig.setNow("2026-12-09T14:00:00.000Z");
  rig.emit({ event: "pane.closed", data: { pane_id: binding.paneId, workspace_id: binding.workspaceId } });
  rig.emit({ event: "agent.list", agents: [] });
  assert.deepEqual(rig.readFields("req-settle-resume"), { phase: "done", workingDirectory: "/work/project", endedAt: "2026-12-09T14:00:00.000Z" });
});

void test("clear records predecessor close and successor close never matches a different session on pane alone", async (context) => {
  const rig = await openCloseRig(context, "2026-12-09T13:50:00.000Z", [["req-unstamped", {
    request: { requestId: "req-unstamped", nodeId, name: "prior-lane", kind: "codex" }, principal: "p", digest: "d", id: "id-prior", phase: "done",
    binding, live: { occurrenceId: "occ-prior", sessionId: "sess-prior", confirmed: true },
  }]]);
  rig.startLane("req-clear", "/work/project", "sess-1");
  rig.setNow("2026-12-09T13:52:00.000Z");
  rig.emit({ event: "agent.list", agents: [{ terminal_id: binding.terminalId, pane_id: binding.paneId, workspace_id: binding.workspaceId, agent: "codex", name: "lane", agent_status: "idle", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: "sess-2" } }] });
  assert.deepEqual(rig.readFields("req-clear"), { phase: "done", workingDirectory: "/work/project", endedAt: "2026-12-09T13:52:00.000Z" });
  rig.setNow("2026-12-09T13:59:00.000Z");
  rig.emit({ event: "pane.closed", data: { pane_id: binding.paneId, workspace_id: binding.workspaceId } });
  assert.equal(rig.pool.recordClose(nodeId, { agentId: binding.terminalId, paneId: binding.paneId, occurrenceId: "occ-none" }, "2026-12-09T13:59:30.000Z").ok, true);
  assert.equal(rig.readFields("req-unstamped").endedAt, undefined);
  assert.equal(rig.readFields("req-clear").endedAt, "2026-12-09T13:52:00.000Z");
});

void test("recordClose updates endedAt in place without dropping a replay proof in flight", async () => {
  const { pool, logical, observeReady, read, replay } = readyReplayFixture("original-session");
  try {
    observeReady(null);
    await replay("running", null);
    observeReady("original-session");
    const response = await pool.readManaged(logical, caller)!.replay(async () => {
      await Promise.resolve();
      assert.deepEqual(pool.recordClose(nodeId, { agentId: binding.terminalId, paneId: binding.paneId, occurrenceId: agent.occurrenceId, sessionId: "original-session" }, "2026-12-09T14:05:00.000Z"), { ok: true, updated: true });
      return read("fenced");
    }, { owner: caller.admissionOwner });
    assert.deepEqual(response, { nodeId, refusal: "Start no longer pending" });
  } finally { pool.close(); }
});

void test("failed close-time write logs a diagnostic without breaking agent.gone, the feed, or reservations", async (context) => {
  const rig = await openCloseRig(context, "2026-12-09T13:51:00.000Z");
  rig.startLane("req-fail", "/work/app");
  const blocker = new DatabaseSync(rig.path);
  blocker.exec("CREATE TRIGGER fail_close BEFORE UPDATE ON lane_attempts WHEN json_extract(NEW.state, '$.endedAt') IS NOT NULL BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  blocker.close();
  rig.emit({ event: "pane.closed", data: { pane_id: binding.paneId, workspace_id: binding.workspaceId } });
  assert.ok(rig.events.some((message) => message.type === "agent.gone" && message.paneId === binding.paneId));
  assert.ok(rig.diagnostics.some((event) => event.kind === "lane-close-record-failed" && event.nodeId === nodeId && event.paneId === binding.paneId));
  rig.emit({ event: "agent.list", agents: [{ terminal_id: "term-2", pane_id: "pane-2", workspace_id: "ws-2", agent: "claude", name: "next", agent_status: "idle" }] });
  assert.ok(rig.events.some((message) => message.type === "agent.state" && message.paneId === "pane-2"));
  assert.ok(rig.pool.claim({ ...request, requestId: "req-after" }, caller));
});

void test("CAI-5779: free lanes sums admission headroom over the policy's connected machines, and any unreadable input makes the count unknown", () => {
  type Machine = { ceiling?: number; measured?: number; slots?: number | null; load?: false | "stale"; admitted?: false; connected?: false };
  type Setup = { mode?: "measured"; machines: Record<string, Machine>; roster?: "unreadable"; ledger?: "no policy" | "invalidated" | "closed" };
  const lanes = (setup: Setup) => {
    const entries = Object.entries(setup.machines);
    const ceilings = Object.fromEntries(entries.flatMap(([name, machine]) => (machine.ceiling === undefined ? [] : [[name, machine.ceiling]])));
    const loadAllowsStart = (name: string) => (setup.machines[name]?.load === "stale" ? undefined : setup.machines[name]?.load ?? true);
    const shared = { ceilings, loadAllowsStart };
    let reads = 0;
    const occupancy = () => {
      reads += 1;
      return { nodes: Object.fromEntries(entries.map(([name, machine]) => [name, { slotOccupancy: machine.slots === undefined ? 0 : machine.slots, launchCredits: [] }])) } as unknown as ReturnType<typeof readFleetOccupancy>;
    };
    const pool = LaneReservations.open(":memory:", setup.ledger === "no policy" ? undefined
      : setup.mode === "measured" ? { ...shared, mode: "measured", measuredLimit: (name) => setup.machines[name]?.measured } : shared, occupancy);
    if (setup.ledger === "invalidated") pool.invalidatePolicy();
    if (setup.ledger === "closed") pool.close();
    const fleet = { admitted: entries.flatMap(([name, machine]) => (machine.admitted === false ? [] : [name])), connected: new Set(entries.flatMap(([name, machine]) => (machine.connected === false ? [] : [name]))) };
    const reading = pool.freeLanes(setup.roster === "unreadable" ? undefined : fleet);
    if (setup.ledger !== "closed") pool.close();
    assert.ok(reads <= 1, "one occupancy read per call");
    return reading.kind === "known" ? reading.count : reading.kind;
  };
  const two = { alpha: { ceiling: 3, slots: 1 }, beta: { ceiling: 2 } };
  for (const [name, setup, expected] of [
    ["configured: each ceiling minus its charged occupancy", { machines: two }, 4],
    ["a connected machine without a ceiling entry is not counted in configured mode", { machines: { ...two, gamma: { slots: 0 } } }, 4],
    ["a disconnected or unadmitted machine adds 0", { machines: { alpha: two.alpha, beta: { ...two.beta, connected: false }, gamma: { ceiling: 9, admitted: false } } }, 2],
    ["a nonempty roster that is all disconnected is 0", { machines: { alpha: { ...two.alpha, connected: false } } }, 0],
    ["load too high, a 0 ceiling and over-occupancy each add 0", { machines: { alpha: { ceiling: 3, load: false }, beta: { ceiling: 0 }, gamma: { ceiling: 1, slots: 4 }, delta: { ceiling: 2 } } }, 2],
    ["measured: the calibration, capped by a ceiling, for every admitted machine", { mode: "measured", machines: { alpha: { measured: 4, slots: 1 }, beta: { measured: 5, ceiling: 2 } } }, 5],
    ["measured with no current calibration", { mode: "measured", machines: { alpha: { measured: 4 }, beta: {} } }, "unknown"],
    ["no lane policy", { machines: two, ledger: "no policy" }, "unknown"],
    ["an invalidated policy", { machines: two, ledger: "invalidated" }, "unknown"],
    ["failed or closed storage", { machines: two, ledger: "closed" }, "unknown"],
    ["an unreadable roster", { machines: two, roster: "unreadable" }, "unknown"],
    ["a policy that names no machine", { machines: { alpha: { slots: 0 } } }, "unknown"],
    ["a ceiling on a machine no longer admitted, with nobody admitted", { machines: { alpha: { ceiling: 8, admitted: false } } }, "unknown"],
    ["measured with no admitted machine", { mode: "measured", machines: {} }, "unknown"],
    ["a connected machine without fresh occupancy", { machines: { ...two, beta: { ceiling: 2, slots: null } } }, "unknown"],
    ["a connected machine without a fresh load reading", { machines: { ...two, beta: { ceiling: 2, load: "stale" } } }, "unknown"],
    ["a sum past the safe-integer range", { machines: { alpha: { ceiling: Number.MAX_SAFE_INTEGER }, beta: { ceiling: Number.MAX_SAFE_INTEGER } } }, "unknown"],
  ] as const satisfies readonly (readonly [string, Setup, number | "unknown"])[]) {
    assert.equal(lanes(setup), expected, name);
  }
});

void test("a live start re-credits on a new terminal in its pane and is stuck only when a current inventory lacks it", () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 1));
  try {
    const hold = beginStart(pool, undefined, { resumeSessionId: "session", cairnAgentId: "identity" });
    hold.finish();
    observe(pool, 1, true);
    assert.equal(pool.credits(nodeId).has(hold.id), true);
    const restored = { ...agent, agentId: "new-terminal", occurrenceId: "restored", cairnAgentIdStatus: "unproven" } as AgentStateMessage;
    const inventory = (sequence: number, agents: AgentStateMessage[], deferred?: Set<string>) => pool.observe(nodeId,
      { position: { sessionId: "feed-after-restart", sequence }, agents, panes: new Set([binding.paneId]), deferred });
    inventory(1, [restored]);
    assert.equal(pool.credits(nodeId).has(hold.id), true);
    assert.equal(pool.charge(nodeId), 1);
    assert.deepEqual(pool.listStuckStarts(nodeId), []);
    pool.endInventory(nodeId);
    assert.deepEqual(pool.listStuckStarts(nodeId), []);
    assert.equal(pool.releaseStart(nodeId, hold.id, "operator"), false);
    inventory(2, [], new Set(["new-terminal"]));
    assert.deepEqual(pool.listStuckStarts(nodeId), []);
    assert.equal(pool.releaseStart(nodeId, hold.id, "operator"), false);
    inventory(3, []);
    const [stuck, extra] = pool.listStuckStarts(nodeId);
    assert.equal(extra, undefined);
    assert.partialDeepStrictEqual(stuck, { startAttemptId: hold.id, name: request.name, paneId: binding.paneId });
    assert.match(stuck?.createdAt ?? "", /^\d{4}-\d{2}-\d{2}T/u);
    assert.match(stuck?.liveAt ?? "", /^\d{4}-\d{2}-\d{2}T/u);
    assert.equal(pool.releaseStart(nodeId, hold.id, "operator"), true);
    assert.equal(pool.charge(nodeId), 1);
  } finally { pool.close(); }
});

void test("the same agent session in another pane does not credit a live start", () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(pool, 1));
  try {
    const hold = beginStart(pool, undefined, { resumeSessionId: "session", cairnAgentId: "identity" });
    hold.finish();
    observe(pool, 1, true);
    const moved = { ...agent, paneId: "other-pane", agentId: "new-terminal", occurrenceId: "moved", cairnAgentIdStatus: "unproven" } as AgentStateMessage;
    pool.observe(nodeId, { position: { sessionId: "feed", sequence: 2 }, agents: [moved],
      panes: new Set([binding.paneId, moved.paneId]), deferred: undefined });
    assert.equal(pool.credits(nodeId).has(hold.id), false);
  } finally { pool.close(); }
});

void test("a start's row carries oneShot only when the start set it", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-one-shot-"));
  context.after(async () => { await rm(folder, { recursive: true, force: true }); });
  const path = join(folder, "lane-attempts.sqlite");
  const pool: LaneReservations = LaneReservations.open(path, policy, () => reading(pool, 0));
  try {
    claim(pool, "one-shot").reserve().beforeCreate(undefined, "/work", true);
    claim(pool, "closes").reserve().beforeCreate(undefined, "/work");
  } finally {
    pool.close();
  }
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const states = new Map(database.prepare("SELECT request_id, state FROM lane_attempts").all()
      .map(row => [String(row.request_id), JSON.parse(String(row.state)) as Record<string, unknown>]));
    assert.equal(states.get("one-shot")?.oneShot, true);
    assert.equal(states.has("closes"), true);
    assert.equal("oneShot" in states.get("closes")!, false);
  } finally {
    database.close();
  }
});

const onboarding = { repository: "owner/name", newestPullRequest: null };

function onboardingStart(pool: LaneReservations, sequence: number, claimed?: OnboardingClaim) {
  const startId = `0d64dda8-17ab-4b62-85d7-726fb7ad72${String(sequence).padStart(2, "0")}`;
  const logical = { requestId: startId, name: request.name, kind: request.kind };
  const requester = { ...caller, ...(claimed === undefined ? {} : { onboarding: claimed }) };
  const held = pool.claim(logical, requester, true);
  assert.ok("reserve" in held);
  return { logical, requester, held, reserve: () => held.reserve(nodeId, { label: "Own login", revision: "a".repeat(64) }) };
}

function sendOnboarding(pool: LaneReservations, sequence: number, claimed = onboarding) {
  const attempt = onboardingStart(pool, sequence, claimed);
  const hold = attempt.reserve();
  hold.beforeCreate();
  hold.bind(binding);
  hold.beforeStart({ resumeSessionId: "session", cairnAgentId: "identity" });
  hold.finish();
  return { ...attempt, hold };
}

const openOnboardingPool = (path = ":memory:") => {
  const pool: LaneReservations = LaneReservations.open(path, undefined, () => reading(pool, 0));
  return pool;
};

void test("of two onboarding starts for one repository at once, one is reserved", () => {
  const pool = openOnboardingPool();
  try {
    const first = onboardingStart(pool, 1, onboarding);
    const second = onboardingStart(pool, 2, onboarding);
    first.reserve();
    assert.throws(second.reserve, OnboardingAlreadyStarted);
    // Nothing was sent for the first one, so giving it up gives the repository up too.
    first.held.finish();
    second.reserve();
  } finally { pool.close(); }
});

void test("an onboarding claim blocks only its own repository and newest pull request", () => {
  const pool = openOnboardingPool();
  try {
    sendOnboarding(pool, 1);
    onboardingStart(pool, 2, { ...onboarding, repository: "owner/other" }).reserve();
    onboardingStart(pool, 3, { ...onboarding, newestPullRequest: 7 }).reserve();
    onboardingStart(pool, 4).reserve();
    assert.throws(onboardingStart(pool, 5, { ...onboarding, newestPullRequest: 7 }).reserve, OnboardingAlreadyStarted);
  } finally { pool.close(); }
});

void test("a sent onboarding start keeps its claim after a lost reply and a host restart", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-onboarding-"));
  const path = join(folder, "lane-attempts.sqlite");
  let pool = openOnboardingPool(path);
  context.after(async () => { pool.close(); await rm(folder, { recursive: true, force: true }); });
  sendOnboarding(pool, 1);
  assert.throws(onboardingStart(pool, 2, onboarding).reserve, OnboardingAlreadyStarted);
  pool.close();
  pool = openOnboardingPool(path);
  assert.throws(onboardingStart(pool, 3, onboarding).reserve, OnboardingAlreadyStarted);
});

void test("a proven ended or released onboarding start frees the repository", () => {
  const pool = openOnboardingPool();
  try {
    sendOnboarding(pool, 1);
    observe(pool, 1, true);
    observe(pool, 2, false);
    const unsent = onboardingStart(pool, 2, onboarding);
    const hold = unsent.reserve();
    hold.beforeCreate();
    hold.finish();
    assert.equal(pool.releaseStart(nodeId, hold.id, "operator"), true);
    onboardingStart(pool, 3, onboarding).reserve();
  } finally { pool.close(); }
});

void test("a stamped close time alone keeps the onboarding claim", () => {
  const pool = openOnboardingPool();
  try {
    sendOnboarding(pool, 1);
    observe(pool, 1, true);
    assert.deepEqual(pool.recordClose(nodeId, { agentId: binding.terminalId, paneId: binding.paneId,
      occurrenceId: agent.occurrenceId, sessionId: agent.sessionId }, "2026-12-09T14:05:00.000Z"), { ok: true, updated: true });
    assert.throws(onboardingStart(pool, 2, onboarding).reserve, OnboardingAlreadyStarted);
  } finally { pool.close(); }
});

void test("a repeated start ID with another onboarding claim is a changed request", () => {
  const pool = openOnboardingPool();
  try {
    const { logical, requester } = sendOnboarding(pool, 1);
    assert.ok(pool.readManaged(logical, requester));
    assert.throws(() => pool.readManaged(logical, { ...requester, onboarding: { ...onboarding, newestPullRequest: 7 } }), StartIdUsed);
    assert.throws(() => pool.readManaged(logical, caller), StartIdUsed);
  } finally { pool.close(); }
});

void test("an onboarding claim that could not be read back is not saved", () => {
  const pool = openOnboardingPool();
  try {
    const attempt = onboardingStart(pool, 1, { ...onboarding, repository: "Owner/Name" });
    assert.throws(attempt.reserve, ReservationRefused);
    assert.equal(attempt.held.finish(), undefined);
    assert.deepEqual(pool.readSavedAttempts(0), { kind: "rows", rows: [] });
  } finally { pool.close(); }
});

void test("a saved onboarding claim that does not parse stops the store from opening", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-onboarding-invalid-"));
  context.after(async () => { await rm(folder, { recursive: true, force: true }); });
  for (const [index, invalid] of [null, { repository: "Owner/Name", newestPullRequest: null },
    { ...onboarding, newestPullRequest: 0 }, { ...onboarding, newestPullRequest: "7" }].entries()) {
    const path = join(folder, `${index}.sqlite`);
    const seed = new DatabaseSync(path);
    seed.exec("CREATE TABLE lane_attempts (request_id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT");
    seed.prepare("INSERT INTO lane_attempts VALUES (?, ?)").run("saved", JSON.stringify({
      request: { requestId: "saved", nodeId, name: "lane", kind: "codex" }, principal: "p", digest: "d", id: "id", phase: "done", onboarding: invalid,
    }));
    seed.close();
    assert.throws(() => openOnboardingPool(path), /Invalid lane attempt record/u, JSON.stringify(invalid));
  }
});

function newSessionInPane(pool: LaneReservations, sequence: number) {
  pool.observe(nodeId, { position: { sessionId: "feed", sequence }, panes: new Set([binding.paneId]), deferred: undefined,
    agents: [{ ...anonymous, sessionId: "cleared", occurrenceId: "cleared" }] });
}

void test("a new session in the pane keeps the onboarding claim until the pane is gone", () => {
  const pool = openOnboardingPool();
  try {
    sendOnboarding(pool, 1);
    observe(pool, 1, true);
    newSessionInPane(pool, 2);
    const blocked = onboardingStart(pool, 2, onboarding);
    assert.throws(blocked.reserve, OnboardingAlreadyStarted);
    observe(pool, 3, false);
    blocked.reserve();
  } finally { pool.close(); }
});

void test("a new session in the pane still ends an attempt without a claim", () => {
  const pool: LaneReservations = LaneReservations.open(":memory:", policy, () => reading(pool, 0));
  try {
    beginStart(pool, undefined, { resumeSessionId: "session", cairnAgentId: "identity" }).finish();
    observe(pool, 1, true);
    newSessionInPane(pool, 2);
    assert.equal(pool.charge(nodeId), 0);
  } finally { pool.close(); }
});

void test("a freed onboarding claim admits the next start, also after a host restart", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-onboarding-freed-"));
  const path = join(folder, "lane-attempts.sqlite");
  let pool = openOnboardingPool(path);
  context.after(async () => { pool.close(); await rm(folder, { recursive: true, force: true }); });
  // Stopped before launch: done, and still saved with its claim.
  const stopped = onboardingStart(pool, 3, onboarding);
  const stoppedHold = stopped.reserve();
  stoppedHold.beforeCreate();
  stoppedHold.closed();
  stoppedHold.finish();
  const saved = () => {
    const store = new DatabaseSync(path, { readOnly: true });
    try {
      return store.prepare("SELECT state FROM lane_attempts WHERE request_id = ?").get(stoppedHold.id)?.["state"];
    } finally { store.close(); }
  };
  const done = saved();
  assert.match(String(done), /"onboarding"/u);
  const { hold } = sendOnboarding(pool, 1);
  observe(pool, 1, true);
  const freed = pool.releaseOnboardingClaim(onboarding.repository);
  assert.equal(saved(), done);
  assert.equal(freed, 1);
  assert.equal(pool.releaseOnboardingClaim(onboarding.repository), 0);
  // The attempt itself runs on: its lane is still credited.
  assert.equal(pool.credits(nodeId).has(hold.id), true);
  pool.close();
  pool = openOnboardingPool(path);
  onboardingStart(pool, 2, onboarding).reserve();
});

void test("freeing one repository leaves the onboarding claim on another", () => {
  const pool = openOnboardingPool();
  try {
    const other = { ...onboarding, repository: "owner/other" };
    sendOnboarding(pool, 1);
    sendOnboarding(pool, 2, other);
    assert.equal(pool.releaseOnboardingClaim(onboarding.repository), 1);
    assert.throws(onboardingStart(pool, 3, other).reserve, OnboardingAlreadyStarted);
  } finally { pool.close(); }
});

void test("a confirmed brief is saved for its own claimed start only, and a failed write of it is no failure", async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-onboarding-briefed-"));
  const path = join(folder, "lane-attempts.sqlite");
  let pool = openOnboardingPool(path);
  context.after(async () => { pool.close(); await rm(folder, { recursive: true, force: true }); });
  const other = { ...onboarding, repository: "owner/other" };
  const first = sendOnboarding(pool, 1);
  const second = sendOnboarding(pool, 2, other);
  assert.equal(pool.confirmOnboardingBrief(first.logical.requestId), true);
  assert.deepEqual([pool.onboardingAttempt(onboarding)?.briefed, pool.onboardingAttempt(other)?.briefed], [true, false]);
  pool.close();
  pool = openOnboardingPool(path);
  assert.equal(pool.onboardingAttempt(onboarding)?.briefed, true);
  const blocker = new DatabaseSync(path);
  blocker.exec("CREATE TRIGGER fail_brief BEFORE UPDATE ON lane_attempts BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  blocker.close();
  assert.equal(pool.confirmOnboardingBrief(second.logical.requestId), false);
  assert.equal(pool.onboardingAttempt(other)?.briefed, true);
});

type SlotPhase = "create" | "start" | "live";
type SlotEvidence = Readonly<{
  sessions?: readonly (string | null)[]; pane?: "absent" | "listed"; stale?: true; deferred?: true; onboarding?: true;
  proof?: (attemptId: string) => RecoveredAttempt;
}>;
const current = () => true;
const bound = (start: "consumed" | "revoked", settlement?: (id: string) => ManagedStartSettlement, empty?: true) =>
  (id: string): RecoveredAttempt => ({ isCurrent: current, ...(empty ? { startRevokedAndPaneEmpty: empty } : {}),
    outcome: { kind: "bound", pane: binding, start, ...(settlement === undefined ? {} : { settlement: settlement(id) }) } });
const noWrite = (attemptId: string) => ({ kind: "no-write", attemptId }) as ManagedStartSettlement;
const fenced = (attemptId: string) => ({ kind: "fenced", attemptId }) as ManagedStartSettlement;
const exited = (attemptId: string) => ({ kind: "ready", attemptId, process: "exited" }) as ManagedStartSettlement;

const slotRule: readonly [SlotPhase, string, SlotEvidence, "held" | "freed"][] = [
  ["create", "a roster without its pane", { pane: "absent" }, "held"],
  ["create", "a revoked attempt", { proof: () => ({ isCurrent: current, outcome: { kind: "revoked" } }) }, "held"],
  ["create", "a connector no-write", { proof: bound("revoked", noWrite) }, "freed"],
  ["start", "a roster without its pane", { pane: "absent" }, "held"],
  ["start", "a listed pane with no agent", { pane: "listed" }, "held"],
  ["start", "a consumed start with nothing settled", { proof: bound("consumed") }, "held"],
  ["start", "a connector no-write", { proof: bound("revoked", noWrite) }, "freed"],
  ["start", "a revoked start with an empty pane", { proof: bound("revoked", undefined, true) }, "freed"],
  ["start", "a revoked start with an unread pane", { proof: bound("revoked") }, "held"],
  ["start", "a matching fence", { proof: bound("consumed", fenced) }, "freed"],
  ["start", "a fence for another attempt", { proof: bound("consumed", () => fenced("another")) }, "held"],
  ["start", "an exited agent", { proof: bound("consumed", exited) }, "freed"],
  ["live", "an absent pane, shell open or closed", { pane: "absent" }, "freed"],
  ["live", "a listed pane with no agent", { pane: "listed" }, "held"],
  ["live", "a roster no newer than the lane", { pane: "absent", stale: true }, "held"],
  ["live", "the same session", { sessions: ["session"] }, "held"],
  ["live", "an agent with no session", { sessions: [null] }, "held"],
  ["live", "only another known session", { sessions: ["other"] }, "freed"],
  ["live", "another and the same session", { sessions: ["other", "session"] }, "held"],
  ["live", "a deferred terminal", { pane: "absent", deferred: true }, "held"],
  ["live", "another session on an onboarding claim", { sessions: ["other"], onboarding: true }, "held"],
  ["live", "an absent pane on an onboarding claim", { pane: "absent", onboarding: true }, "freed"],
];

async function slotOutcome(phase: SlotPhase, evidence: SlotEvidence): Promise<"held" | "freed"> {
  const pool = LaneReservations.open(":memory:", policy, () => reading(undefined, 0));
  try {
    const claimed = pool.claim(request, { ...caller,
      ...(evidence.onboarding ? { onboarding: { repository: "owner/name", newestPullRequest: null } } : {}) });
    assert.ok(claimed && "reserve" in claimed);
    const hold = claimed.reserve();
    hold.beforeCreate();
    hold.bind(binding);
    if (phase !== "create") hold.beforeStart({ cairnAgentId: "identity" });
    hold.finish();
    if (phase === "live") observe(pool, 1, true);
    if (evidence.proof !== undefined) await pool.recover(() => Promise.resolve(evidence.proof!(hold.id)));
    else {
      const agents = (evidence.sessions ?? []).map((sessionId, index) =>
        ({ ...agent, occurrenceId: `next-${index}`, sessionId, cairnAgentId: null, cairnAgentIdStatus: "unproven" }) as AgentStateMessage);
      pool.observe(nodeId, { position: { sessionId: "feed", sequence: evidence.stale ? 1 : 2 }, agents,
        panes: new Set(evidence.pane === "absent" ? [] : [binding.paneId]),
        deferred: evidence.deferred ? new Set([binding.terminalId]) : undefined });
    }
    return pool.charge(nodeId) === 0 ? "freed" : "held";
  } finally { pool.close(); }
}

void test("a slot is freed only by evidence the rule allows", async () => {
  for (const [phase, name, evidence, expected] of slotRule) {
    assert.equal(`${phase}, ${name}: ${await slotOutcome(phase, evidence)}`, `${phase}, ${name}: ${expected}`);
  }
});

const listedOf = (pool: LaneReservations) => pool.listStuckStarts(nodeId).map(({ name, reason, settled }) => ({ name, reason, settled }));
const paneGoneProof = (): RecoveredAttempt => ({ ...bound("consumed")("unused"), paneGone: true });
const managedRoute = { revision: "r", label: "route" } as unknown as ManagedRoute;

function managedStart(pool: LaneReservations) {
  const claimed = pool.claim({ requestId: "0b4c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3", name: "lane", kind: "codex" }, caller, true);
  assert.ok("reserve" in claimed);
  const hold = claimed.reserve(nodeId, managedRoute);
  hold.beforeCreate();
  hold.bind(binding);
  hold.beforeStart({});
  return hold;
}

async function repeatedStart(pool: LaneReservations) {
  const claimed = pool.readManaged({ requestId: "0b4c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3", name: "lane", kind: "codex" }, caller);
  assert.ok(claimed);
  return await claimed.replay();
}

void test("an unconfirmed start reads as failed after three minutes, also after a restart, and a late reply wins", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T12:00:00.000Z") });
  const directory = await mkdtemp(join(tmpdir(), "cairn-unconfirmed-"));
  const path = join(directory, "attempts.sqlite");
  let pool = LaneReservations.open(path, policy, () => reading(undefined, 0));
  context.after(async () => { pool.close(); await rm(directory, { recursive: true, force: true }); });
  const pending = beginStart(pool);
  context.mock.timers.tick(SPAWN_RELAY_TIMEOUT_MS);
  assert.equal(listedOf(pool).length, 0);
  pending.finish();
  context.mock.timers.setTime(Date.parse("2026-12-24T12:00:00.000Z") + SPAWN_RELAY_TIMEOUT_MS - 1);
  assert.equal(listedOf(pool)[0]?.reason, undefined);
  assert.throws(() => pool.claim(request, caller), (error: unknown) => error instanceof ReservationRefused && !(error instanceof StartDispatched));
  context.mock.timers.tick(1);
  assert.equal(listedOf(pool)[0]?.reason, UNCONFIRMED_REASON);
  assert.equal(UNCONFIRMED_REASON, "Start unconfirmed after 3 minutes");
  pool.close();
  pool = LaneReservations.open(path, policy, () => reading(undefined, 0));
  assert.equal(listedOf(pool)[0]?.reason, UNCONFIRMED_REASON);
  assert.equal(pool.charge(nodeId), 1);
  assert.throws(() => pool.claim(request, caller), { constructor: StartDispatched, message: UNCONFIRMED_REASON });

  const late = LaneReservations.open(":memory:", policy, () => reading(undefined, 0));
  try {
    const hold = managedStart(late);
    context.mock.timers.tick(SPAWN_RELAY_TIMEOUT_MS);
    assert.equal((await repeatedStart(late).catch(() => undefined))?.reason, undefined);
    hold.finish();
    context.mock.timers.tick(SPAWN_RELAY_TIMEOUT_MS);
    const repeated = await repeatedStart(late);
    assert.deepEqual([repeated.reason, repeated.refusal, repeated.failure], [UNCONFIRMED_REASON, undefined, undefined]);
  } finally { late.close(); }
  const replied = LaneReservations.open(":memory:", policy, () => reading(undefined, 0));
  try {
    const hold = managedStart(replied);
    context.mock.timers.tick(SPAWN_RELAY_TIMEOUT_MS);
    const reply = { type: "agent.spawned", requestId: "late", nodeId, name: "lane", agentId: binding.terminalId,
      paneId: binding.paneId, sessionId: null, occurrenceId: "occurrence" } as AgentSpawnedMessage;
    const proofs: unknown[] = [];
    replied.onAttemptProof((attemptId, outcome) => proofs.push([attemptId === hold.id, outcome]));
    hold.finish(reply);
    const repeated = await repeatedStart(replied);
    assert.deepEqual([repeated.reply, repeated.reason], [reply, undefined]);
    assert.deepEqual(proofs, [[true, "started"]]);
    assert.equal(listedOf(replied)[0]?.reason, undefined);
  } finally { replied.close(); }
});

void test("only an attempt that got an answer or was seen knows a conversation, and silence never reads as no ticket", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-who-knows-"));
  const path = join(directory, "attempts.sqlite");
  const open = () => LaneReservations.open(path, { ceilings: { [nodeId]: 10 }, loadAllowsStart: () => true }, () => reading(undefined, 0));
  let pool = open();
  context.after(async () => { pool.close(); await rm(directory, { recursive: true, force: true }); });
  const attempt = (session: string, ticket: string | undefined, answered: boolean, resume = true, requestId = session) => {
    const claimed = pool.claim({ ...request, requestId }, { ...caller, ...(ticket === undefined ? {} : { ticket }) });
    assert.ok(claimed !== undefined && "reserve" in claimed);
    const hold = claimed.reserve();
    hold.beforeCreate();
    hold.bind(binding);
    hold.beforeStart(resume ? { resumeSessionId: session } : {});
    if (answered) hold.finish({ type: "agent.spawned", requestId, nodeId, name: "lane", agentId: binding.terminalId,
      paneId: binding.paneId, sessionId: session, occurrenceId: session, parentAgentId: null });
    else hold.finish(undefined, "Resume refused");
  };
  attempt("ticket", "CAI-9", true);
  attempt("none", undefined, true);
  attempt("asked", "CAI-8", false);
  attempt("twice", undefined, true);
  attempt("twice", undefined, true, true, "twice-again");
  attempt("fresh", undefined, true, false);
  attempt("silent", undefined, true, false);
  attempt("old-with-ticket", "CAI-7", true);
  pool.close();
  // Rows as a build before this one saved them: no word on a named ticket.
  const database = new DatabaseSync(path);
  database.exec("UPDATE lane_attempts SET state = json_remove(state, '$.namedTicket') WHERE json_extract(state, '$.request.requestId') IN ('silent', 'old-with-ticket')");
  database.close();
  pool = open();
  const answer = (session: string, history: "none" | "empty") => {
    const rows = history === "empty" ? [] : [{ nodeId, agentKind: "codex", sessionId: session, name: null, reading: { kind: "none" as const }, firstSeenMs: 0, lastSeenMs: 0 }];
    const found = resumeTicketLookup({ forSession: () => ({ kind: "read", rows }) }, pool)(session, Number.MAX_SAFE_INTEGER);
    return found.kind === "ticket" ? found.key : found.kind === "none" ? "No ticket" : found.cause;
  };
  // With the history saying "none", then with no history.
  assert.deepEqual(["ticket", "none", "twice", "fresh", "silent", "asked", "old-with-ticket", "never"].map(session => [session, answer(session, "none"), answer(session, "empty")]), [
    ["ticket", "CAI-9", "CAI-9"],
    ["none", "No ticket", "conversation-unseen"],
    ["twice", "No ticket", "conversation-unseen"],
    ["fresh", "No ticket", "No ticket"],
    ["silent", "conversation-unseen", "conversation-unseen"],
    ["asked", "No ticket", "conversation-unseen"],
    ["old-with-ticket", "CAI-7", "CAI-7"],
    ["never", "No ticket", "conversation-unseen"],
  ]);
});

void test("a sighting while the start's answer is outstanding leaves the record to the answer", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-outstanding-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const words = (["failed", "lost"] as const).map((answer) => {
    const pool = LaneReservations.open(":memory:", policy, () => reading(undefined, 0));
    const starts = new ReadinessStartStore({ path: join(directory, `${answer}.sqlite`), lookup: () => ({ kind: "none" }), schedule: () => undefined });
    try {
      pool.onAttemptProof((attemptId, outcome) => starts.settled(attemptId, outcome));
      const hold = beginStart(pool, undefined, { cairnAgentId: agent.cairnAgentId });
      const started = starts.accepted({ startId: hold.startId, requestId: undefined, attemptId: hold.id, via: "web",
        requesterNode: undefined, requesterName: undefined, nodeId, agentName: "lane", agentKind: "codex",
        resumeSessionId: undefined, ticket: undefined });
      observe(pool, 1, true);
      const listed = [starts.read({}).rows[0]?.outcome, pool.attemptProofs().has(hold.id)];
      hold.finish(undefined, answer === "failed" ? "Start failed" : "Connection lost");
      started.ended(answer === "failed" ? "failed" : "unconfirmed");
      observe(pool, 2, answer === "lost");
      return [answer, ...listed, starts.read({}).rows[0]?.outcome];
    } finally { starts.close(); pool.close(); }
  });
  assert.deepEqual(words, [["failed", null, false, "failed"], ["lost", null, false, "started"]]);
});

void test("a confirmed sighting proves a start that never got a reply", () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(undefined, 0));
  try {
    const hold = beginStart(pool, undefined, { cairnAgentId: agent.cairnAgentId });
    const proofs: unknown[] = [];
    pool.onAttemptProof((attemptId, outcome) => proofs.push([attemptId === hold.id, outcome]));
    hold.finish();
    observe(pool, 1, true);
    observe(pool, 2, true);
    assert.deepEqual([proofs, pool.attemptProofs().get(hold.id)], [[[true, "started"]], "started"]);
  } finally { pool.close(); }
});

void test("a resume finds a web start's ticket, and only an attempt that got an answer knows the conversation", () => {
  const pool = LaneReservations.open(":memory:", { ceilings: { [nodeId]: 10 }, loadAllowsStart: () => true }, () => reading(undefined, 0));
  try {
    const proofs: unknown[] = [];
    pool.onAttemptProof((_attemptId, outcome) => proofs.push(outcome));
    const asked = beginStart(pool, "asked", { resumeSessionId: "refused-session" });
    assert.equal(pool.newestTicketOfSession("refused-session", Number.MAX_SAFE_INTEGER), undefined);
    asked.finish(undefined, "Resume refused");
    const web = pool.claim({ ...request, requestId: "web" }, { ...caller, source: { ticket: "CAI-9" } });
    assert.ok(web !== undefined && "reserve" in web);
    const hold = web.reserve();
    hold.beforeCreate();
    hold.bind(binding);
    hold.beforeStart({});
    assert.deepEqual(pool.openStartsForTicket("CAI-9").starts, []);
    hold.finish({ type: "agent.spawned", requestId: "web", nodeId, name: "lane", agentId: binding.terminalId,
      paneId: binding.paneId, sessionId: "web-session", occurrenceId: "occurrence" } as AgentSpawnedMessage);
    assert.equal(pool.newestTicketOfSession("web-session", Number.MAX_SAFE_INTEGER), "CAI-9");
    const closed = claim(pool, "closed").reserve();
    closed.beforeCreate();
    closed.bind(binding);
    closed.closed();
    assert.deepEqual(proofs, ["started", "not-sent"]);
  } finally { pool.close(); }
});

void test("a refusal the handler reported reads at once and before any other reason", async () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(undefined, 0));
  try {
    const hold = beginStart(pool);
    hold.finish(undefined, "Agent start timed out");
    assert.equal(listedOf(pool)[0]?.reason, "Agent start timed out");
    assert.equal(pool.charge(nodeId), 1);
    const proofs: unknown[] = [];
    pool.onAttemptProof((attemptId, outcome) => proofs.push([attemptId === hold.id, outcome]));
    await pool.recover(() => Promise.resolve(paneGoneProof()));
    assert.deepEqual([proofs, pool.attemptProofs().get(hold.id)], [[[true, "failed"]], "failed"]);
    assert.deepEqual(listedOf(pool), [{ name: request.name, reason: "Agent start timed out", settled: true }]);
    assert.throws(() => pool.claim(request, caller), { constructor: StartDispatched, message: "Agent start timed out" });
  } finally { pool.close(); }
});

void test("a start whose pane is gone frees its slot and stays listed for a day", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T12:00:00.000Z") });
  const directory = await mkdtemp(join(tmpdir(), "cairn-pane-gone-"));
  const path = join(directory, "attempts.sqlite");
  let pool = LaneReservations.open(path, policy, () => reading(undefined, 0));
  context.after(async () => { pool.close(); await rm(directory, { recursive: true, force: true }); });
  const hold = managedStart(pool);
  hold.finish();
  pool.useLiveFleet(() => "stale");
  await pool.recover(() => Promise.resolve(paneGoneProof()));
  assert.equal(pool.charge(nodeId), 1);
  pool.useLiveFleet(() => ({ agents: [], panes: new Set() }));
  await pool.recover(() => Promise.resolve(paneGoneProof()));
  assert.equal(pool.charge(nodeId), 0);
  pool.close();
  pool = LaneReservations.open(path, policy, () => reading(undefined, 0));
  assert.deepEqual(listedOf(pool), [{ name: request.name, reason: PANE_GONE_REASON, settled: true }]);
  assert.equal(pool.previewStartRelease(nodeId, hold.id), undefined);
  assert.equal(pool.startEnded(nodeId, hold.id), true);
  assert.equal(pool.startEnded(nodeId, "another-attempt"), false);
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }),
    assert.ifError, { startRelease: pool });
  context.after(() => { controller.close(); consumer.close(); });
  const route = controller.createDispositionTable()["agent.spawn.release"];
  assert.equal(route.kind, "handler");
  const replies: ServerMessage[] = [];
  const operator: RouterHandlerContext = { ownerId: "operator", inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS,
    nodeIdDefault: nodeId, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], send: sent => replies.push(sent),
    sendWithCompletion: () => Promise.reject(new Error("Unexpected completion send")), terminate: assert.fail };
  controller.openConnection(operator);
  await route.handle({ type: "agent.spawn.release", requestId: "release", nodeId, startAttemptId: hold.id, confirmed: false }, operator);
  assert.partialDeepStrictEqual(replies.pop(), { type: "error", message: "Start already ended" });
  const repeated = await repeatedStart(pool);
  assert.deepEqual([repeated.reason, repeated.refusal, repeated.failure], [undefined, PANE_GONE_REASON, undefined]);
  context.mock.timers.tick(24 * 60 * 60 * 1000);
  assert.deepEqual(listedOf(pool), []);
});

void test("only a closed pane, read through the connector, settles a consumed start", async (context) => {
  const daemonPanes = [
    { pane_id: "starting", terminal_id: "term-starting", workspace_id: "w1" },
    { pane_id: "shell", terminal_id: "term-shell", workspace_id: "w1" },
    { pane_id: "moved-to", terminal_id: "term-moved", workspace_id: "w2" },
  ];
  const harness = await fenceHarness({ withActionExecutor: true, relayReplies: true, daemonResults: {
    "workspace.list": { type: "workspace_list", workspaces: [] }, "pane.list": { type: "pane_list", panes: daemonPanes } } });
  context.after(() => harness.stop());
  const port = new RemoteSpawnPort({ authority: harness.authority, records: { getRoster: () => [] } as never,
    capabilitiesFor: () => [], callDeadlineMs: 5_000, createdEntryLifetimeMs: TEST_HANG_CEILING_MILLISECONDS } as unknown as ConstructorParameters<typeof RemoteSpawnPort>[0]);
  const outcomes: string[] = [];
  for (const [paneId, terminalId] of [["starting", "term-starting"], ["shell", "term-shell"], ["moved-from", "term-moved"], ["closed", "term-closed"]] as const) {
    const pane = { paneId, terminalId, workspaceId: "w1" };
    const proof = await port.checkPaneGone({ phase: "start", request: { nodeId: HARNESS_NODE_ID }, binding: pane },
      { isCurrent: current, outcome: { kind: "bound", pane, start: "consumed" } });
    outcomes.push(`${paneId}: ${proof.paneGone === true ? "gone" : "held"}`);
  }
  assert.deepEqual(outcomes, ["starting: held", "shell: held", "moved-from: held", "closed: gone"]);
});

void test("a running lane without a session keeps one slot across a replaced control connection", async (context) => {
  const rig = await openCloseRig(context, "2026-12-24T12:00:00.000Z");
  const held = () => rig.readFields("req-sessionless").phase;
  const row = { terminal_id: binding.terminalId, pane_id: binding.paneId, workspace_id: binding.workspaceId, agent: "codex", name: "lane", agent_status: "idle" } as const;
  const hold = claim(rig.pool, "req-sessionless").reserve();
  hold.beforeCreate();
  hold.bind(binding);
  hold.beforeStart({});
  rig.emit({ event: "agent.list", agents: [row] });
  const occurrenceId = rig.consumer.getRoster()[0]!.message.occurrenceId;
  hold.finish({ type: "agent.spawned", requestId: "req-sessionless", nodeId, name: "lane", agentId: binding.terminalId,
    paneId: binding.paneId, sessionId: null, occurrenceId } as AgentSpawnedMessage);
  assert.equal(held(), "live");
  assert.equal(rig.pool.credits(nodeId).size, 1);
  rig.consumer.evictSessionlessRecords(nodeId);
  assert.equal(held(), "live");
  for (const other of [{ ...row, name: "other" }, { ...row, agent: "claude" }]) {
    rig.emit({ event: "agent.list", agents: [other] });
    assert.deepEqual([held(), rig.pool.credits(nodeId).size], ["live", 0]);
  }
  rig.emit({ event: "agent.list", agents: [row] });
  assert.equal(held(), "live");
  assert.equal(rig.pool.credits(nodeId).size, 1);
  rig.emit({ event: "agent.list", agents: [] });
  assert.equal(held(), "done");
});

void test("the web form's repeat of an ended start fails with its reason, and the terminal keeps a replay", async (context) => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(undefined, 0));
  context.after(() => { pool.close(); });
  const placement = { version: "1", mode: "explicit", nodeId, startId: "5d1c7a2e-9b34-4f68-a1c0-2e3f4a5b6c7d" } as const;
  const claimed = pool.claim({ requestId: placement.startId, name: "lane", kind: "codex" },
    { ...caller, admissionPayload: [placement, "launch"] }, true);
  assert.ok("reserve" in claimed);
  const hold = claimed.reserve(nodeId, managedRoute);
  hold.beforeCreate();
  hold.bind(binding);
  hold.beforeStart({});
  hold.finish();
  await pool.recover(() => Promise.resolve(paneGoneProof()));
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, reservations: pool, machines: { isConnected: () => true }, port: {} as never,
    placement: { nodes: () => [nodeId], read: () => "unused" }, startTimeoutMs: 1000, readinessTimeoutMs: 1000, daemonCallTimeoutMs: 1000 });
  const repeat = (browser: boolean) => handler.handleManagedMessage({ type: "agent.spawn.managed", requestId: "repeat", placement,
    name: "lane", kind: "codex", workingDirectory: ".", parentAgentId: null },
  { ...caller, admissionPayload: "launch" }, undefined, undefined, browser);
  assert.partialDeepStrictEqual(await repeat(true), { type: "error", code: "spawn-failed", message: PANE_GONE_REASON });
  assert.partialDeepStrictEqual(await repeat(false), { type: "agent.spawn.placement", status: "replay", message: PANE_GONE_REASON });
});

void test("an ended start that a resumed agent reopens is no longer listed as ended", async () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(undefined, 0));
  try {
    const hold = beginStart(pool, undefined, { resumeSessionId: "session" });
    hold.finish();
    await pool.recover(() => Promise.resolve(paneGoneProof()));
    assert.partialDeepStrictEqual(pool.recordClose(nodeId, { agentId: binding.terminalId, paneId: binding.paneId,
      occurrenceId: agent.occurrenceId, sessionId: "session" }, "2026-12-24T12:00:00.000Z"), { updated: true });
    observe(pool, 1, true);
    assert.equal(pool.charge(nodeId), 1);
    assert.equal(listedOf(pool).filter(start => start.settled === true).length, 0);
  } finally { pool.close(); }
});

const ticket = "CAI-6986";

function ticketStart(pool: LaneReservations, requestId: string, paneId = binding.paneId, wanted: string | null = ticket) {
  const claimed = pool.claim({ ...request, requestId }, { ...caller, ...(wanted === null ? {} : { ticket: wanted }) });
  assert.ok(claimed && "reserve" in claimed);
  const hold = claimed.reserve();
  hold.beforeCreate();
  hold.bind({ ...binding, paneId });
  hold.beforeStart({ cairnAgentId: `identity-${requestId}` });
  return hold;
}

async function ticketPool(context: test.TestContext) {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T12:00:00.000Z") });
  const folder = await mkdtemp(join(tmpdir(), "cairn-ticket-start-"));
  const path = join(folder, "lane-attempts.sqlite");
  let pool: LaneReservations | undefined;
  context.after(async () => { pool?.close(); await rm(folder, { recursive: true, force: true }); });
  const reopen = (): LaneReservations => {
    pool?.close();
    pool = undefined;
    pool = LaneReservations.open(path, { ...policy, ceilings: { [nodeId]: 9 } }, () => reading(undefined, 0));
    return pool;
  };
  const edit = (statement: string, ...values: string[]) => {
    const database = new DatabaseSync(path);
    try { return database.prepare(statement).all(...values); } finally { database.close(); }
  };
  return { reopen, edit };
}

const openStart = { name: request.name, machine: nodeId, since: "2026-12-24T12:00:00.000Z" };

void test("a start that got no answer is found by its ticket after a restart", async (context) => {
  const { reopen } = await ticketPool(context);
  let pool = reopen();
  const hold = ticketStart(pool, "silent");
  assert.deepEqual(pool.openStartsForTicket(ticket), { starts: [{ ...openStart, state: "sending" }], ticketNotRecorded: 0 });
  hold.finish();
  pool = reopen();
  assert.deepEqual(pool.openStartsForTicket(ticket).starts, [{ ...openStart, state: "unconfirmed", reason: undefined }]);
  context.mock.timers.tick(SPAWN_RELAY_TIMEOUT_MS);
  assert.deepEqual(pool.openStartsForTicket(ticket).starts, [{ ...openStart, state: "unconfirmed", reason: UNCONFIRMED_REASON }]);
  assert.deepEqual(pool.openStartsForTicket("CAI-1"), { starts: [], ticketNotRecorded: 0 });
});

void test("only proof about the same start ends a ticket's open start", async (context) => {
  const { reopen } = await ticketPool(context);
  let pool = reopen();
  ticketStart(pool, "first").finish();
  context.mock.timers.tick(1);
  ticketStart(pool, "second", "pane-second").finish();
  pool = reopen();
  const confirm = (requestId: string, paneId: string, sequence: number) => {
    pool.observe(nodeId, { position: { sessionId: "feed", sequence }, panes: new Set([binding.paneId, "pane-second"]), deferred: undefined,
      agents: [{ ...agent, paneId, cairnAgentId: `identity-${requestId}`, occurrenceId: requestId } as AgentStateMessage] });
  };
  confirm("second", "pane-second", 1);
  assert.deepEqual(pool.openStartsForTicket(ticket).starts.map(({ since }) => since), [openStart.since]);
  confirm("first", binding.paneId, 2);
  assert.deepEqual(pool.openStartsForTicket(ticket).starts, []);
  const never = ticketStart(pool, "never", "pane-never");
  never.closed({ isCurrent: () => true,
    outcome: { kind: "bound", pane: { ...binding, paneId: "pane-never" }, start: "revoked" }, startRevokedAndPaneEmpty: true });
  never.finish();
  assert.deepEqual(pool.openStartsForTicket(ticket).starts, []);
});

void test("an open start saved before tickets were counts as ticket not recorded, and one without a ticket does not", async (context) => {
  const { reopen, edit } = await ticketPool(context);
  let pool = reopen();
  ticketStart(pool, "old").finish();
  ticketStart(pool, "untracked", "pane-untracked", null).finish();
  pool = reopen();
  edit("UPDATE lane_attempts SET state = json_remove(state, '$.ticket') WHERE request_id = 'old'");
  pool = reopen();
  assert.deepEqual(pool.openStartsForTicket(ticket), { starts: [], ticketNotRecorded: 1 });
});

void test("a start is found from its claim on, and its row holds the ticket before anything is sent", async (context) => {
  const { reopen, edit } = await ticketPool(context);
  const pool = reopen();
  const claimed = pool.claim(request, { ...caller, ticket });
  assert.ok(claimed && "reserve" in claimed);
  const sending = { starts: [{ ...openStart, state: "sending" }], ticketNotRecorded: 0 };
  assert.deepEqual(pool.openStartsForTicket(ticket), sending);
  claimed.reserve();
  assert.deepEqual(pool.openStartsForTicket(ticket), sending);
  assert.deepEqual({ ...edit("SELECT state ->> '$.phase' AS phase, state ->> '$.ticket' AS ticket FROM lane_attempts")[0] }, { phase: "held", ticket });
  claimed.finish();
  assert.deepEqual(pool.openStartsForTicket(ticket).starts, []);
});

void test("a damaged saved ticket stops the store from opening", async (context) => {
  const { reopen, edit } = await ticketPool(context);
  ticketStart(reopen(), "damaged").finish();
  for (const damaged of [7, "", "cai-1", {}]) {
    edit("UPDATE lane_attempts SET state = json_set(state, '$.ticket', json(?))", JSON.stringify(damaged));
    assert.throws(reopen, /Invalid lane attempt record/u, JSON.stringify(damaged));
  }
});

void test("a complete list carries the ids of the open permission switches", async (context) => {
  const rig = await openCloseRig(context, "2026-12-26T13:00:00.000Z");
  const named: string[][] = [];
  rig.consumer.onAuthoritativeList((list) => named.push([...list.openSwitches ?? []]));
  rig.emit({ event: "agent.list", agents: [], open_switches: openSwitches });
  rig.emit({ event: "agent.list", agents: [], open_switches: [] });
  assert.deepEqual(named, [["switch"], []]);
});

const switchedLane = { terminal_id: binding.terminalId, pane_id: binding.paneId, workspace_id: binding.workspaceId, agent: "codex", name: "lane",
  agent_status: "idle", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: "session" } } as const;
const openSwitches = [{ id: "switch", state: "waiting", permissionMode: "bypass", pane_id: binding.paneId, terminal_id: binding.terminalId,
  session_id: "session" }] as const;

for (const [name, seenAway] of [["after the agent was listed away", true], ["before any list showed the agent away", false]] as const) {
  void test(`a switch that closes unseen without its agent gives the lane a closing time, with the host lost ${name}`, async (context) => {
    const rig = await openCloseRig(context, "2026-12-27T13:00:00.000Z");
    rig.startLane("req-switch", "/work/project");
    rig.emit({ event: "agent.list", agents: [switchedLane], open_switches: openSwitches });
    if (seenAway) rig.emit({ event: "agent.list", agents: [], open_switches: openSwitches });
    rig.restart();
    rig.setNow("2026-12-27T13:05:00.000Z");
    rig.emit({ event: "agent.list", agents: [], open_switches: openSwitches });
    assert.equal(rig.readFields("req-switch").endedAt, undefined);
    rig.emit({ event: "agent.list", agents: [], open_switches: [] });
    assert.equal(rig.readFields("req-switch").endedAt, "2026-12-27T13:05:00.000Z");
  });
}

void test("another session in a switching pane does not take the lane, which closes with the switch", async (context) => {
  const rig = await openCloseRig(context, "2026-12-27T13:00:00.000Z");
  rig.startLane("req-switch", "/work/project");
  rig.emit({ event: "agent.list", agents: [switchedLane], open_switches: openSwitches });
  const other = { ...switchedLane, name: "other", agent_session: { ...switchedLane.agent_session, value: "other-session" } };
  rig.emit({ event: "agent.list", agents: [other], open_switches: openSwitches });
  assert.deepEqual([rig.readFields("req-switch").phase, rig.readFields("req-switch").endedAt], ["live", undefined]);
  rig.setNow("2026-12-27T13:05:00.000Z");
  rig.emit({ event: "agent.list", agents: [other], open_switches: [] });
  assert.deepEqual([rig.readFields("req-switch").phase, rig.readFields("req-switch").endedAt], ["done", "2026-12-27T13:05:00.000Z"]);
});

void test("a switch that closes on another conversation under the lane's identity ends the lane", async (context) => {
  const rig = await openCloseRig(context, "2026-12-27T13:00:00.000Z");
  rig.startLane("req-switch", "/work/project");
  const bound = { ...switchedLane, cairn_agent_id: "identity", cairn_agent_id_status: "bound" as const };
  rig.emit({ event: "agent.list", agents: [bound], open_switches: openSwitches });
  rig.emit({ event: "agent.list", agents: [{ ...bound, agent_session: { ...bound.agent_session, value: "another" } }], open_switches: [] });
  assert.equal(rig.readFields("req-switch").phase, "done");
});

void test("a lane whose pane closes during its switch ends for good, also after the host forgot its row", async (context) => {
  const rig = await openCloseRig(context, "2026-12-27T13:00:00.000Z");
  rig.startLane("req-switch", "/work/project");
  rig.emit({ event: "agent.list", agents: [switchedLane], open_switches: openSwitches });
  rig.restart();
  rig.emit({ event: "pane.closed", data: { pane_id: binding.paneId, workspace_id: binding.workspaceId } });
  assert.deepEqual([rig.readFields("req-switch").phase, rig.readFields("req-switch").endedAt], ["done", "2026-12-27T13:00:00.000Z"]);
});

void test("a lane switched twice is held by the second switch too", async (context) => {
  const rig = await openCloseRig(context, "2026-12-27T13:00:00.000Z");
  rig.startLane("req-switch", "/work/project");
  for (const id of ["first", "second"]) {
    const open = openSwitches.map((saved) => ({ ...saved, id }));
    rig.emit({ event: "agent.list", agents: [switchedLane], open_switches: open });
    // With the host restarted there is no kept row: only the saved switch holds the lane.
    rig.restart();
    rig.emit({ event: "agent.list", agents: [], open_switches: open });
    assert.equal(rig.readFields("req-switch").phase, "live", id);
    rig.emit({ event: "agent.list", agents: [switchedLane], open_switches: [] });
    assert.deepEqual([rig.readFields("req-switch").phase, rig.readFields("req-switch").endedAt], ["live", undefined], id);
  }
});

void test("a return in the list that closes the switch records no close while it is published", async (context) => {
  const rig = await openCloseRig(context, "2026-12-27T13:00:00.000Z");
  rig.startLane("req-switch", "/work/project");
  rig.emit({ event: "agent.list", agents: [switchedLane], open_switches: openSwitches });
  rig.emit({ event: "agent.list", agents: [], open_switches: openSwitches });
  const atGone: unknown[] = [];
  // The successor is published after the departure is recorded and before the lane store reads the list.
  rig.consumer.subscribe(({ message }) => { if (message.type === "agent.state") atGone.push(rig.readFields("req-switch").endedAt); });
  atGone.length = 0;
  rig.emit({ event: "agent.list", agents: [switchedLane], open_switches: [] });
  assert.deepEqual(atGone, [undefined]);
});

void test("a lane held by a switch is not offered as a stuck start after the host forgot its row", async (context) => {
  const rig = await openCloseRig(context, "2026-12-27T13:00:00.000Z");
  rig.startLane("req-switch", "/work/project");
  rig.emit({ event: "agent.list", agents: [switchedLane], open_switches: openSwitches });
  rig.restart();
  rig.emit({ event: "agent.list", agents: [], open_switches: openSwitches });
  assert.deepEqual(rig.pool.listStuckStarts(nodeId), []);
});

for (const [moved, to] of [["terminal", { terminal_id: "terminal-moved" }], ["pane", { pane_id: "pane-moved" }]] as const) {
  for (const closed of [false, true]) {
    void test(`a switch that moves to a new ${moved} takes its lane along, ${closed ? "also a closed one" : "an open one"}`, async (context) => {
      const rig = await openCloseRig(context, "2026-12-27T13:00:00.000Z");
      rig.startLane("req-switch", "/work/project");
      rig.emit({ event: "agent.list", agents: [switchedLane], open_switches: openSwitches });
      if (closed) rig.emit({ event: "pane.closed", data: { pane_id: binding.paneId, workspace_id: binding.workspaceId } });
      const there = { ...switchedLane, ...to };
      const open = openSwitches.map((saved) => ({ ...saved, terminal_id: there.terminal_id, pane_id: there.pane_id }));
      // With the host restarted no kept row stands in: only the switch can say where the lane is.
      rig.restart();
      rig.emit({ event: "agent.list", agents: [], open_switches: open });
      // Followed by its ID: the lane is not ended while its agent is away at the new place.
      if (!closed) assert.deepEqual([rig.readFields("req-switch").phase, rig.readFields("req-switch").endedAt], ["live", undefined]);
      rig.emit({ event: "agent.list", agents: [there], open_switches: open });
      // The row has the switch's pane and terminal, so its agent counts for it there.
      assert.equal(rig.pool.credits(nodeId).size, 1);
      rig.emit({ event: "agent.list", agents: [there], open_switches: [] });
      assert.deepEqual([rig.readFields("req-switch").phase, rig.readFields("req-switch").endedAt], ["live", undefined]);
    });
  }
}

void test("a switch left without a home pane ends the lane until its conversation is listed again", async (context) => {
  const rig = await openCloseRig(context, "2026-12-27T13:00:00.000Z");
  rig.startLane("req-switch", "/work/project");
  rig.emit({ event: "agent.list", agents: [switchedLane], open_switches: openSwitches });
  const homeless = openSwitches.map((saved) => ({ ...saved, state: "stopped" as const, reason: "no-home-pane" as const }));
  rig.emit({ event: "agent.list", agents: [], open_switches: homeless });
  assert.deepEqual([rig.readFields("req-switch").phase, rig.readFields("req-switch").endedAt], ["done", "2026-12-27T13:00:00.000Z"]);
  rig.emit({ event: "agent.list", agents: [{ ...switchedLane, terminal_id: "terminal-moved", pane_id: "pane-moved" }], open_switches: [] });
  assert.deepEqual([rig.readFields("req-switch").phase, rig.readFields("req-switch").endedAt], ["live", undefined]);
});

void test("a list from a machine that cannot tell leaves the lane held", async (context) => {
  const rig = await openCloseRig(context, "2026-12-27T13:00:00.000Z");
  rig.startLane("req-switch", "/work/project");
  rig.emit({ event: "agent.list", agents: [switchedLane], open_switches: openSwitches });
  // As after a host restart: a list from a machine that has never said which switches are open.
  rig.pool.observe(nodeId, { position: { sessionId: "feed-later", sequence: 1 }, agents: [], panes: new Set(), deferred: undefined });
  assert.equal(rig.readFields("req-switch").phase, "live");
});

void test("an attempt counts as earlier work only once it went live before the start, never the start's own", () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(undefined, 0));
  try {
    const claimed = pool.claim(request, { ...caller, ticket: "CAI-1" });
    assert.ok(claimed !== undefined && "reserve" in claimed);
    const hold = claimed.reserve();
    hold.beforeCreate();
    hold.bind(binding);
    hold.beforeStart({ cairnAgentId: agent.cairnAgentId });
    const ask = (attemptId: string | undefined, beforeMs = Number.MAX_SAFE_INTEGER, keys = ["CAI-1"]) => pool.workedOn({ startId: "s", attemptId, keys, beforeMs });
    assert.equal(ask(undefined), "no");
    hold.finish();
    assert.equal(ask(undefined), "unread");
    observe(pool, 1, true);
    assert.deepEqual([ask(undefined), ask(hold.id), ask(undefined, 0), ask(undefined, undefined, ["CAI-2"])], ["yes", "no", "no", "no"]);
  } finally { pool.close(); }
});

void test("a replied attempt that never read as live can't say when it came up", () => {
  const pool = LaneReservations.open(":memory:", policy, () => reading(undefined, 0));
  try {
    const claimed = pool.claim(request, { ...caller, ticket: "CAI-1" });
    assert.ok(claimed !== undefined && "reserve" in claimed);
    const hold = claimed.reserve();
    hold.beforeCreate();
    hold.bind(binding);
    hold.beforeStart({ cairnAgentId: agent.cairnAgentId });
    hold.finish({ type: "agent.spawned", requestId: request.requestId, nodeId, name: "lane", agentId: binding.terminalId,
      paneId: binding.paneId, sessionId: "session", occurrenceId: "occurrence", parentAgentId: null });
    assert.equal(pool.workedOn({ startId: "s", attemptId: undefined, keys: ["CAI-1"], beforeMs: Number.MAX_SAFE_INTEGER }), "unread");
  } finally { pool.close(); }
});

async function startJudgeRig(context: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-judge-real-"));
  const attemptsPath = join(directory, "attempts.sqlite");
  const startsPath = join(directory, "starts.sqlite");
  const opened = new Set<{ close(): void }>();
  context.after(async () => { for (const store of opened) store.close(); await rm(directory, { recursive: true, force: true }); });
  context.mock.timers.reset();
  context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const openPool = () => {
    const pool = LaneReservations.open(attemptsPath, { ceilings: { [nodeId]: 10 }, loadAllowsStart: () => true }, () => reading(pool, 0));
    opened.add(pool);
    return pool;
  };
  const closeStore = (store: { close(): void }) => {
    if (opened.delete(store)) store.close();
  };
  const openStarts = (pool: LaneReservations) => {
    const store = new ReadinessStartStore({ path: startsPath,
      lookup: resumeTicketLookup({ forSession: () => ({ kind: "read", rows: [] }) }, pool), schedule: () => undefined });
    opened.add(store);
    return store;
  };
  const reserveOn = (pool: LaneReservations, requestId: string, ticket: string, resumeSessionId?: string) => {
    const claimed = pool.claim({ ...request, requestId }, { ...caller, ticket });
    assert.ok(claimed !== undefined && "reserve" in claimed);
    const hold = claimed.reserve();
    hold.beforeCreate();
    hold.bind({ paneId: `pane-${requestId}`, terminalId: `term-${requestId}`, workspaceId: "workspace" });
    hold.beforeStart(resumeSessionId === undefined ? { cairnAgentId: `id-${requestId}` } : { resumeSessionId });
    return hold;
  };
  let sequence = 0;
  const observeLive = (pool: LaneReservations, requestId: string, sessionId: string) => {
    const paneId = `pane-${requestId}`;
    const terminalId = `term-${requestId}`;
    const occurrenceId = `occ-${requestId}`;
    const live: AgentStateMessage = { ...agent, paneId, agentId: terminalId, occurrenceId, cairnAgentId: `id-${requestId}`, sessionId };
    pool.observe(nodeId, { position: { sessionId: "feed", sequence: ++sequence }, agents: [live], panes: new Set([paneId]), deferred: undefined });
  };
  const finishAndObserve = (pool: LaneReservations, hold: LaneReservation, requestId: string, sessionId: string) => {
    const paneId = `pane-${requestId}`;
    const terminalId = `term-${requestId}`;
    const occurrenceId = `occ-${requestId}`;
    hold.finish({ type: "agent.spawned", requestId, nodeId, name: "lane", agentId: terminalId,
      paneId, sessionId, occurrenceId, parentAgentId: null });
    observeLive(pool, requestId, sessionId);
  };
  const judgeWith = (pool: LaneReservations, starts: ReadinessStartStore, status: WorkflowCategory,
    onSaved: (startId: string, judgment: Judgment) => void) => {
    starts.judgeWith(createStartJudge({
      reasons: () => (ticket) => Promise.resolve({
        issue: { connectionId: "work", issueId: `uuid-${ticket}` }, keys: [ticket], status, factsAt: Date.now(), unread: [],
        reasons: [{ kind: "blocker", connectionId: "work", issueId: "uuid-CAI-9", ticket: "CAI-9", holds: true }],
      }),
      earlier: {
        attempts: pool,
        sessions: { forTickets: () => ({ kind: "read", rows: [] }), forSession: () => ({ kind: "read", rows: [] }) },
        starts,
        pulls: () => Promise.resolve("no"),
      },
      save: (judgedStart, judgment) => { onSaved(judgedStart.startId, judgment); },
      schedule: () => () => undefined,
      diagnostics: () => undefined,
    }));
  };
  const baseFacts = {
    requestId: "req", via: "command" as const, requesterNode: "source", requesterName: "orch",
    nodeId, agentName: "lane", agentKind: "codex",
  };
  return { openPool, openStarts, closeStore, reserveOn, observeLive, finishAndObserve, judgeWith, baseFacts, setTime: (ms: number) => context.mock.timers.setTime(ms) };
}

void test("a resumed start on a held ticket in Todo does not count its own already-live attempt as earlier work", async (context) => {
  const rig = await startJudgeRig(context);
  const pool = rig.openPool();
  const starts = rig.openStarts(pool);
  const other = rig.reserveOn(pool, "other", "CAI-2");
  rig.finishAndObserve(pool, other, "other", "conv-1");
  rig.setTime(1_000_100);
  const own = rig.reserveOn(pool, "own", "CAI-1", "conv-1");
  rig.setTime(1_000_150);
  rig.finishAndObserve(pool, own, "own", "conv-1");
  rig.setTime(1_000_200);
  const judged = Promise.withResolvers<Judgment>();
  rig.judgeWith(pool, starts, "unstarted", (_id, judgment) => judged.resolve(judgment));
  starts.accepted({ ...rig.baseFacts, startId: "own", attemptId: own.id, ticket: "CAI-1", resumeSessionId: "conv-1" });
  starts.drain();
  const result = await judged.promise;
  assert.deepEqual([result.answer, result.wouldRefuse], ["waits", true]);
});

void test("a conversation that worked on A then B counts as earlier work when resumed on A without session history, and not on C", async (context) => {
  const rig = await startJudgeRig(context);
  const pool = rig.openPool();
  const starts = rig.openStarts(pool);
  const onA = rig.reserveOn(pool, "work-a", "CAI-1");
  rig.finishAndObserve(pool, onA, "work-a", "conv-1");
  rig.setTime(1_000_100);
  const onB = rig.reserveOn(pool, "work-b", "CAI-2");
  rig.finishAndObserve(pool, onB, "work-b", "conv-1");
  rig.setTime(1_000_200);
  const results = new Map<string, Judgment>();
  const done = Promise.withResolvers<void>();
  rig.judgeWith(pool, starts, "unstarted", (startId, judgment) => {
    results.set(startId, judgment);
    if (results.size === 2) done.resolve();
  });
  starts.accepted({ ...rig.baseFacts, startId: "back-to-a", attemptId: "att-a", ticket: "CAI-1", resumeSessionId: "conv-1" });
  starts.accepted({ ...rig.baseFacts, startId: "onto-c", attemptId: "att-c", ticket: "CAI-3", resumeSessionId: "conv-1" });
  starts.drain();
  await done.promise;
  assert.deepEqual([results.get("back-to-a")!.answer, results.get("back-to-a")!.wouldRefuse], ["waits", false]);
  assert.deepEqual([results.get("onto-c")!.answer, results.get("onto-c")!.wouldRefuse], ["waits", true]);
});

void test("two starts at once on a held ticket in progress are both refused while the first attempt is still in phase start", async (context) => {
  const rig = await startJudgeRig(context);
  const pool = rig.openPool();
  const starts = rig.openStarts(pool);
  const firstHold = rig.reserveOn(pool, "first", "CAI-1");
  starts.accepted({ ...rig.baseFacts, startId: "first", attemptId: firstHold.id, ticket: "CAI-1", resumeSessionId: undefined });
  rig.setTime(1_000_050);
  const secondHold = rig.reserveOn(pool, "second", "CAI-1");
  starts.accepted({ ...rig.baseFacts, startId: "second", attemptId: secondHold.id, ticket: "CAI-1", resumeSessionId: undefined });
  const results = new Map<string, Judgment>();
  const done = Promise.withResolvers<void>();
  rig.judgeWith(pool, starts, "started", (startId, judgment) => {
    results.set(startId, judgment);
    if (results.size === 2) done.resolve();
  });
  starts.drain();
  await done.promise;
  assert.deepEqual([results.get("first")!.answer, results.get("first")!.wouldRefuse], ["waits", true]);
  assert.deepEqual([results.get("second")!.answer, results.get("second")!.wouldRefuse], ["waits", true]);
});

void test("a concurrent start that comes up after the second was accepted still refuses the second, unless it was live before", async (context) => {
  const rig = await startJudgeRig(context);
  const pool = rig.openPool();
  const starts = rig.openStarts(pool);
  const firstHold = rig.reserveOn(pool, "first", "CAI-1");
  const firstRec = starts.accepted({ ...rig.baseFacts, startId: "first", attemptId: firstHold.id, ticket: "CAI-1", resumeSessionId: undefined });
  rig.setTime(1_000_050);
  const secondHold = rig.reserveOn(pool, "second", "CAI-1");
  starts.accepted({ ...rig.baseFacts, startId: "second", attemptId: secondHold.id, ticket: "CAI-1", resumeSessionId: undefined });
  rig.setTime(1_000_100);
  rig.finishAndObserve(pool, firstHold, "first", "sess-1");
  firstRec.ended("started");

  rig.setTime(1_000_200);
  const thirdHold = rig.reserveOn(pool, "third", "CAI-2");
  const thirdRec = starts.accepted({ ...rig.baseFacts, startId: "third", attemptId: thirdHold.id, ticket: "CAI-2", resumeSessionId: undefined });
  rig.setTime(1_000_220);
  rig.finishAndObserve(pool, thirdHold, "third", "sess-2");
  rig.setTime(1_000_250);
  const fourthHold = rig.reserveOn(pool, "fourth", "CAI-2");
  starts.accepted({ ...rig.baseFacts, startId: "fourth", attemptId: fourthHold.id, ticket: "CAI-2", resumeSessionId: undefined });
  rig.setTime(1_000_300);
  thirdRec.ended("started");

  const results = new Map<string, Judgment>();
  const done = Promise.withResolvers<void>();
  rig.judgeWith(pool, starts, "started", (startId, judgment) => {
    results.set(startId, judgment);
    if (results.size === 4) done.resolve();
  });
  starts.drain();
  await done.promise;
  assert.deepEqual([results.get("second")!.answer, results.get("second")!.wouldRefuse], ["waits", true]);
  assert.deepEqual([results.get("fourth")!.answer, results.get("fourth")!.wouldRefuse], ["waits", false]);
});

void test("each attempt state gives one answer for workedOn and sessionWorkedOn", async (context) => {
  const beforeMs = 1_000_200;
  const managedRoute = { label: "Own login", revision: "a".repeat(64) };
  const paneOf = (requestId: string) => ({ paneId: `pane-${requestId}`, terminalId: `term-${requestId}`, workspaceId: "workspace" });
  const replyOf = (requestId: string): AgentSpawnedMessage => ({
    type: "agent.spawned", requestId, nodeId, name: "lane", agentId: `term-${requestId}`,
    paneId: `pane-${requestId}`, sessionId: "conv-1", occurrenceId: `occ-${requestId}`, parentAgentId: null,
  });
  type Setup = (rig: Awaited<ReturnType<typeof startJudgeRig>>, pool: LaneReservations) => Promise<LaneReservations | void> | LaneReservations | void;
  const cases: readonly (readonly [string, Setup, "yes" | "no" | "unread", "yes" | "no" | "unread" | undefined])[] = [
    ["seen before acceptance, its answer still out", (rig, pool) => {
      rig.reserveOn(pool, "req", "CAI-1", "conv-1");
      rig.setTime(1_000_050);
      rig.observeLive(pool, "req", "conv-1");
    }, "yes", "yes"],
    ["seen and answered before acceptance", (rig, pool) => {
      const hold = rig.reserveOn(pool, "req", "CAI-1", "conv-1");
      rig.setTime(1_000_050);
      rig.finishAndObserve(pool, hold, "req", "conv-1");
    }, "yes", "yes"],
    ["seen after acceptance, answered", (rig, pool) => {
      const hold = rig.reserveOn(pool, "req", "CAI-1", "conv-1");
      rig.setTime(1_000_250);
      rig.finishAndObserve(pool, hold, "req", "conv-1");
    }, "no", "no"],
    ["closed while its pane was being created", (_rig, pool) => {
      const claimed = pool.claim({ ...request, requestId: "req" }, { ...caller, ticket: "CAI-1" });
      assert.ok(claimed !== undefined && "reserve" in claimed);
      const hold = claimed.reserve();
      hold.beforeCreate();
      hold.closed();
      hold.finish(undefined, "pane create closed");
    }, "no", undefined],
    ["its pane was never made", (_rig, pool) => {
      const claimed = pool.claim({ ...request, requestId: "req" }, { ...caller, ticket: "CAI-1" });
      assert.ok(claimed !== undefined && "reserve" in claimed);
      const hold = claimed.reserve();
      hold.beforeCreate();
      hold.finish(undefined, "pane create closed");
    }, "no", undefined],
    ["sent, then proved exited, not managed", (rig, pool) => {
      const hold = rig.reserveOn(pool, "req", "CAI-1", "conv-1");
      rig.setTime(1_000_050);
      hold.closed({ outcome: { kind: "bound", pane: paneOf("req"), start: "consumed",
        settlement: { kind: "ready", attemptId: hold.id, process: "exited" } }, isCurrent: () => true });
      hold.finish();
    }, "yes", "yes"],
    ["sent, then proved exited, managed", (rig, pool) => {
      const claimed = pool.claim({ ...request, requestId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261" }, { ...caller, ticket: "CAI-1" }, true);
      assert.ok(claimed !== undefined && "reserve" in claimed);
      const hold = claimed.reserve(nodeId, managedRoute);
      hold.beforeCreate({ name: request.name, parentAgentId: null });
      hold.bind(paneOf("req"));
      hold.beforeStart({ resumeSessionId: "conv-1" });
      rig.setTime(1_000_050);
      hold.closed({ outcome: { kind: "bound", pane: paneOf("req"), start: "consumed",
        settlement: { kind: "ready", attemptId: hold.id, process: "exited" } }, isCurrent: () => true });
      hold.finish();
    }, "yes", "yes"],
    ["proved exited after acceptance, made before it", (rig, pool) => {
      const hold = rig.reserveOn(pool, "req", "CAI-1", "conv-1");
      rig.setTime(1_000_250);
      hold.closed({ outcome: { kind: "bound", pane: paneOf("req"), start: "consumed",
        settlement: { kind: "ready", attemptId: hold.id, process: "exited" } }, isCurrent: () => true });
      hold.finish();
    }, "unread", "unread"],
    ["its pane gone before the start was confirmed", async (rig, pool) => {
      const hold = rig.reserveOn(pool, "req", "CAI-1", "conv-1");
      hold.finish();
      await pool.recover(() => Promise.resolve({ outcome: { kind: "bound", pane: paneOf("req"), start: "consumed" },
        paneGone: true, isCurrent: () => true }));
    }, "unread", "unread"],
    ["sent, then proved never launched", (rig, pool) => {
      const hold = rig.reserveOn(pool, "req", "CAI-1", "conv-1");
      hold.closed({ outcome: { kind: "bound", pane: paneOf("req"), start: "revoked",
        settlement: { kind: "no-write", attemptId: hold.id } }, isCurrent: () => true });
      hold.finish();
    }, "no", undefined],
    ["being started by this host", (rig, pool) => {
      rig.reserveOn(pool, "req", "CAI-1", "conv-1");
    }, "no", undefined],
    ["made after acceptance and left without an answer", (rig, pool) => {
      rig.setTime(1_000_250);
      rig.reserveOn(pool, "req", "CAI-1", "conv-1").finish();
    }, "no", undefined],
    ["released by the operator after it was sent", (rig, pool) => {
      const hold = rig.reserveOn(pool, "req", "CAI-1", "conv-1");
      hold.finish();
      assert.equal(pool.releaseStart(nodeId, hold.id, "operator"), true);
    }, "unread", "unread"],
    ["fenced", async (rig, pool) => {
      const hold = rig.reserveOn(pool, "req", "CAI-1", "conv-1");
      hold.finish();
      await pool.recover(() => Promise.resolve({ outcome: { kind: "bound", pane: paneOf("req"), start: "consumed",
        settlement: { kind: "fenced", attemptId: hold.id } }, isCurrent: () => true }));
    }, "unread", "unread"],
    ["answered, never seen", (rig, pool) => {
      rig.reserveOn(pool, "req", "CAI-1", "conv-1").finish(replyOf("req"));
    }, "unread", "unread"],
    ["left in phase start by an earlier run", (rig, pool) => {
      rig.reserveOn(pool, "req", "CAI-1", "conv-1");
      rig.closeStore(pool);
      return rig.openPool();
    }, "unread", "unread"],
  ];
  for (const [name, setup, expectedWorked, expectedSession] of cases) {
    const rig = await startJudgeRig(context);
    const pool = rig.openPool();
    const target = (await setup(rig, pool)) ?? pool;
    const ask = { startId: "other", attemptId: "other-att", keys: ["CAI-1"], beforeMs };
    assert.deepEqual([target.workedOn(ask), target.sessionWorkedOn("conv-1", ask)], [expectedWorked, expectedSession], name);
    rig.closeStore(target);
  }
});

void test("a resumed agent seen before its earlier start was answered is not refused on its own held ticket in Todo", async (context) => {
  const rig = await startJudgeRig(context);
  const pool = rig.openPool();
  const starts = rig.openStarts(pool);
  rig.reserveOn(pool, "earlier", "CAI-1", "conv-1");
  rig.setTime(1_000_050);
  rig.observeLive(pool, "earlier", "conv-1");
  rig.setTime(1_000_200);
  const judged = Promise.withResolvers<Judgment>();
  rig.judgeWith(pool, starts, "unstarted", (_id, judgment) => judged.resolve(judgment));
  starts.accepted({ ...rig.baseFacts, startId: "next", attemptId: "next-att", ticket: "CAI-1", resumeSessionId: "conv-1" });
  starts.drain();
  const result = await judged.promise;
  assert.deepEqual([result.answer, result.wouldRefuse], ["waits", false]);
});

void test("sessionWorkedOn returns undefined when only an answered resume without a ticket knows the conversation", async (context) => {
  const rig = await startJudgeRig(context);
  const pool = rig.openPool();
  const claimed = pool.claim({ ...request, requestId: "bare-resume" }, caller);
  assert.ok(claimed !== undefined && "reserve" in claimed);
  const hold = claimed.reserve();
  hold.beforeCreate();
  hold.bind({ paneId: "pane-bare", terminalId: "term-bare", workspaceId: "workspace" });
  hold.beforeStart({ resumeSessionId: "conv-1" });
  hold.finish({ type: "agent.spawned", requestId: "bare-resume", nodeId, name: "lane", agentId: "term-bare",
    paneId: "pane-bare", sessionId: "conv-1", occurrenceId: "occ-bare", parentAgentId: null });
  assert.equal(pool.sessionWorkedOn("conv-1", { startId: "other", attemptId: "other-att", keys: ["CAI-1"], beforeMs: 1_000_200 }), undefined);
});

void test("startup only removes saved holds after the host opens", async context => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-held-start-"));
  const path = join(dir, "attempts.sqlite"), read = () => reading(undefined, 0);
  const original = LaneReservations.open(path, policy, read);
  claim(original).reserve();
  original.close();
  let cleanup = () => assert.fail("Cleanup was not scheduled");
  const pool = LaneReservations.open(path, policy, read, start => { cleanup = start; });
  const db = new DatabaseSync(path);
  context.after(async () => { db.close(); pool.close(); await rm(dir, { recursive: true, force: true }); });
  const row = () => db.prepare("SELECT state FROM lane_attempts").get();
  assert.ok(row());
  cleanup();
  assert.equal(row(), undefined);
});
