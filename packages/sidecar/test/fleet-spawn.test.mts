import { AGENT_SWITCH_REFUSALS, EXPECTED_REPOSITORY_REFUSALS, GEMINI_GATEWAY_REFUSALS, type StartRefusalCause } from "@cairn/contract/fleet";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, type TestContext } from "node:test";
import { LaneAutoClose } from "../src/router/lane-auto-close.ts";
import { readLaneAttemptPage } from "@cairn/connector";
import { Deadline } from "@cairn/herdr-client";
import { CHECK_AGENT_MODELS, PROTOCOL_VERSION_MAX, parseServerMessage, type AgentSpawnMessage, type AgentSpawnedMessage, type AgentStateMessage, type PaneRecentMessage, type ServerMessage } from "@cairn/contract";
import { ANY_TEAM_LANE_TICKET_PROTOCOL_VERSION, CONNECTOR_PROTOCOL_VERSION, CONNECTOR_PROTOCOL_VERSION_MIN,
  type RawAgentSnapshot } from "@cairn/contract/fleet";
import { FeedConsumer, type FeedSourceLifecycle } from "../src/feed/index.ts";
import { readFleetOccupancy } from "../src/feed/lane-counts.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { FEED_LOST_BEFORE_KILL_WRITE } from "../src/kill/index.ts";
import { FeedLeaseRouterController, type RouterHandlerContext } from "../src/router/index.ts";
import { GATEWAY_UNREACHABLE_FAILURE, GEMINI_MODEL_MISMATCH_FAILURE, GEMINI_REFUSED_FAILURE, GEMINI_UNCONFIRMED_FAILURE } from "../src/spawn/start-refusal-codes.ts";
import {
  SpawnAdapterFailure,
  SpawnHandler,
  type SpawnDirectoryResolver,
  type SpawnRequester,
} from "../src/spawn/index.ts";
import { LaneReservations, ReservationRefused, rowMatchesReadySettlement, type LaneReservation, type OnboardingClaim } from "../src/spawn/reservations.ts";
import { checkWaitingLaunchPane, RemoteSpawnPort } from "../src/spawn/remote-port.ts";
import { createSpawnProfileReader, type ReadSpawnProfile } from "../src/connector-uplink/agent-profile.ts";
import { makeOwnCopy } from "../src/spawn/own-copy.ts";
import { READY_SETTLEMENT_RETRY_MS } from "../src/spawn/remote-port.ts";
import {
  acknowledgeFence, SPAWN_NODE_ID,
  SPAWN_REQUESTER,
  realFleetSpawnHarness,
  spawnHarness, steppedTimers,
  type SpawnHarness,
} from "./fleet-spawn-harness.mts";
import { pinnedWorkspace } from "./pinned-workspace.mts";
import { TEST_OPERATOR_ACCESS, TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";

const workspace = await pinnedWorkspace();
after(() => workspace.dispose());
const WORKING_DIRECTORY = workspace.workingDirectory;

void test("a start-only pane releases ownership when close dispatch throws", async () => {
  const { port, capabilities } = spawnHarness();
  const requester: SpawnRequester = { ...SPAWN_REQUESTER, startOnly: { diagnose: () => Promise.resolve("startup-unrecognized") } };
  const pane = await port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
  capabilities.delete("pane.close");
  await assert.rejects(port.closePane(SPAWN_NODE_ID, pane, requester), /missing pane.close/u);
  capabilities.add("pane.close");
  await assert.rejects(port.closePane(SPAWN_NODE_ID, pane, requester), /ownership cannot be proven/u);
});
const PASS_THROUGH_DIRECTORY_RESOLVER: SpawnDirectoryResolver = {
  resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }),
};

void test("a waiting harness start shares one management slot and recovers a lost reply without starting twice", async () => {
  const source = { nodeId: SPAWN_NODE_ID, paneId: "old-pane", terminalId: "old-terminal",
    cairnAgentId: "11111111-1111-4111-8111-111111111111", occurrenceId: "old-occurrence" };
  const replacementId = "22222222-2222-4222-8222-222222222222";
  const newCairnId = "33333333-3333-4333-8333-333333333333";
  const session = "44444444-4444-4444-8444-444444444444";
  const rule = "─".repeat(80);
  const empty = [rule, " \u001b[1m›\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m", rule].join("\n");
  const gemini = (screen: "empty" | "twoline") =>
    readFile(new URL(`../../connector/test/fixtures/claude-input/agy-1.6.4-${screen}-ansi.txt`, import.meta.url), "utf8");
  const geminiEmpty = await gemini("empty");
  const cases = [
    { kind: "waiting", screen: empty },
    { kind: "trust", screen: "Trust this folder?" },
    { kind: "sign-in", screen: "OpenAI Codex: Sign in with ChatGPT" },
    { kind: "wait", screen: [rule, " › a draft", rule].join("\n") },
    { kind: "wait", screen: empty, recorded: false },
    { kind: "wait", screen: empty, folder: "/somewhere-else" },
    { kind: "waiting", screen: empty, sessionless: true, working: true },
    { kind: "wait", screen: [rule, " › a draft", rule].join("\n"), sessionless: true, working: true },
    { kind: "wait", screen: empty, working: true },
    { kind: "waiting", screen: empty, acknowledged: true },
    { kind: "refused", screen: "", sameIdentity: true },
    { kind: "refused", screen: "", changed: true },
    { kind: "refused", screen: "", changedBeforeCreate: true },
    { kind: "refused", screen: "", permissionUnknown: true },
    { kind: "refused", screen: "", codexSource: true },
    { kind: "refused", screen: "", noRepository: true },
    { kind: "refused", screen: "", gone: true },
    { kind: "hooks-review", screen: "Hooks need review" },
    { kind: "wait", screen: "Please trust this repository as a matter of policy." },
    { kind: "wait", screen: "Trust this folder?", wrongIdentity: true },
    { kind: "wait", screen: "", concurrent: true },
    { kind: "waiting", screen: geminiEmpty, gemini: true },
    { kind: "wait", screen: await gemini("twoline"), gemini: true },
    { kind: "wait", screen: geminiEmpty, gemini: true, recorded: false },
    { kind: "refused", screen: "", gemini: true, oldConnector: true },
  ] as const;
  const checkEarlyAnswer = async (row: (typeof cases)[number], harness: SpawnHarness, handler: SpawnHandler) => {
    if ("concurrent" in row) {
      assert.equal((await handler.startWaiting(replacementId, source, "codex")).kind, "wait");
      assert.deepEqual(harness.dispatcher.actions, []);
      return true;
    }
    if ("changed" in row || "changedBeforeCreate" in row || "permissionUnknown" in row || "noRepository" in row || "codexSource" in row || "sameIdentity" in row) {
      const answer = await handler.startWaiting(replacementId, source, "codexSource" in row ? "claude" : "codex");
      assert.equal(answer.kind, "refused", JSON.stringify(answer));
      if ("codexSource" in row || "permissionUnknown" in row) {
        assert.deepEqual(answer, { kind: "refused", reason: "permissionUnknown" in row
          ? AGENT_SWITCH_REFUSALS.modeUnread : "Source permission mode cannot be carried over" });
      }
      assert.deepEqual(harness.dispatcher.actions.filter(action => action === "agent.start"), []);
      if ("changedBeforeCreate" in row) assert.deepEqual(harness.dispatcher.actions, []);
      return true;
    }
    return false;
  };
  const checkAcknowledgedStart = async (harness: SpawnHarness, handler: SpawnHandler) => {
    harness.dispatcher.onDispatch = action => {
      if (action !== "agent.start") return;
      const { name } = harness.dispatcher.payloads.at(-1) as { name: string };
      harness.records.emit(harness.observation({ name, cwd: WORKING_DIRECTORY, cairn_agent_id: newCairnId,
        cairn_agent_id_status: "bound", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: session } }));
    };
    for (const repeat of [false, true]) {
      harness.dispatcher.queue("pane.read", { outcome: "ok", result: { text: empty, truncated: false } });
      assert.equal((await handler.startWaiting(replacementId, source, "codex")).kind, "waiting", repeat ? "repeat" : "first");
    }
    assert.equal(harness.dispatcher.actions.filter(action => action === "agent.start").length, 1);
  };
  const run = async (row: (typeof cases)[number]) => {
    const pool = LaneReservations.open(":memory:", undefined, () => readFleetOccupancy([], [], 0, 0, 0));
    try {
      const target = { nodeId: SPAWN_NODE_ID, generation: 1, management: true };
      const oldLaunch = pool.beginLaunch(target, { agentName: "old-agent", harness: "claude" });
      assert.ok(oldLaunch);
      assert.ok(pool.launches.bind(oldLaunch, source.paneId, source.terminalId));
      assert.ok(pool.launches.arm(oldLaunch, source.paneId, source.cairnAgentId));
      pool.launches.live(oldLaunch, source.paneId, source.terminalId, source.cairnAgentId);
      const destination = "gemini" in row ? "gemini" : "codex";
      const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => "oldConnector" in row ? 63 : CONNECTOR_PROTOCOL_VERSION,
        launchTracking: { reservations: pool, target: () => target } });
      harness.capabilities.add("pane.read");
      const sourceHarness = "codexSource" in row ? "codex" : "claude";
      const listedSource = harness.observation({ pane_id: source.paneId, terminal_id: source.terminalId,
        name: "old-agent", agent: sourceHarness, agent_status: "working", cwd: WORKING_DIRECTORY,
        agent_session: { agent: sourceHarness,
          source: "codexSource" in row ? "herdr:codex" : "herdr:claude", kind: "id", value: session },
        cairn_agent_id: source.cairnAgentId, cairn_agent_id_status: "bound",
        ...("permissionUnknown" in row ? {} : { live_permission_mode: "default" }),
        ...("noRepository" in row ? {} : { github_repo: "example/worktree" }) }, source.occurrenceId);
      harness.records.retain(listedSource);
      const directoryResolver: SpawnDirectoryResolver = { resolve: (_node, absolutePath) => {
        if ("concurrent" in row) pool.beginLaunch(target, { agentName: "other-attempt", harness: "codex" }, { id: replacementId, source });
        if ("changedBeforeCreate" in row) harness.records.emit({ ...listedSource, record: { ...listedSource.record, cwd: "/changed-folder" } });
        return Promise.resolve({ absolutePath });
      } };
      const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true },
        port: harness.port, reservations: pool, directoryResolver,
        recordLaunch: (nodeId, paneId, launch) => pool.describeLaunch(nodeId, paneId, launch),
        startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000, mintCairnAgentId: () => "sameIdentity" in row ? source.cairnAgentId : newCairnId });
      if ("changed" in row) harness.dispatcher.onDispatch = action => {
        if (action === "workspace.create") harness.records.emit({ ...listedSource, record: { ...listedSource.record, live_permission_mode: "plan" } });
      };
      if (await checkEarlyAnswer(row, harness, handler)) return;
      if ("oldConnector" in row) {
        const refused = await handler.startWaiting(replacementId, source, destination);
        assert.deepEqual(refused, { kind: "refused", reason: `Upgrade ${PRODUCT_NAME} to start a waiting Gemini agent` });
        assert.deepEqual(harness.dispatcher.actions, []);
        return;
      }
      if ("acknowledged" in row) {
        await checkAcknowledgedStart(harness, handler);
        return;
      }
      harness.dispatcher.queue("agent.start", { outcome: "unknown", cause: "deadline" });
      harness.dispatcher.queue("pane.occupancy", { outcome: "ok", result: { status: "occupied" } });
      assert.equal((await handler.startWaiting(replacementId, source, destination)).kind, "wait");
      const start = harness.dispatcher.payloads[harness.dispatcher.actions.indexOf("agent.start")] as { name: string };
      assert.partialDeepStrictEqual(start, { kind: destination, waitingStart: { terminalId: "terminal-1" }, workingDirectory: WORKING_DIRECTORY,
        cairnAgentId: newCairnId, permissionMode: "default", agentRole: null, parentAgentId: null, args: [] });
      assert.ok(start.name.startsWith("switch-"));
      assert.throws(() => pool.beginLaunch(target, { agentName: "third-agent", harness: "codex" }), /already has a launch/u);
      assert.throws(() => pool.beginLaunch(target, { agentName: "other-switch", harness: "muse" },
        { id: "other-attempt", source }), /already has a launch/u);
      assert.equal(pool.launches.read(oldLaunch.id)?.phase, "live");
      if ("gone" in row) {
        assert.ok(pool.launches.recoverable(SPAWN_NODE_ID).some(launch => launch.id === replacementId));
        harness.dispatcher.queue("terminal.list", { outcome: "ok", result: { terminals: [], panes: [{ paneId: "pane-1", state: "gone" }] } });
        assert.equal((await handler.startWaiting(replacementId, source, "codex")).kind, "refused");
        assert.equal(pool.launches.read(replacementId)?.held, 0);
        assert.equal((await handler.startWaiting(replacementId, source, "codex")).kind, "refused");
        return;
      }
      const daemonKind = "gemini" in row ? "agy" : "codex";
      const daemonSource = "gemini" in row ? "herdr:antigravity_cli" : "herdr:codex";
      const live = harness.observation({ name: start.name, cwd: "folder" in row ? row.folder : WORKING_DIRECTORY, agent: daemonKind,
        agent_session: "sessionless" in row ? null : { agent: daemonKind, source: daemonSource, kind: "id", value: session },
        agent_status: "working" in row ? "working" : "idle",
        ...("recorded" in row ? {} : { cairn_agent_id: "wrongIdentity" in row ? session : newCairnId, cairn_agent_id_status: "bound" }) });
      harness.records.emit(live);
      harness.dispatcher.queue("pane.read", { outcome: "ok", result: { text: row.screen, truncated: false } });
      const answer = await handler.startWaiting(replacementId, source, destination);
      assert.equal(answer.kind, row.kind, JSON.stringify(answer));
      if ("wrongIdentity" in row) assert.equal(harness.dispatcher.actions.filter(action => action === "pane.read").length, 0);
      if (answer.kind === "waiting") assert.equal(answer.agent.cairnAgentId, newCairnId);
      assert.equal(harness.dispatcher.actions.filter(action => action === "workspace.create").length, 1);
      assert.equal(harness.dispatcher.actions.filter(action => action === "agent.start").length, 1);
      assert.ok(harness.dispatcher.actions.every(action => action !== "pane.close" && action !== "agent.prompt"));
    } finally {
      pool.close();
    }
  };
  for (const row of cases) await run(row);
});

void test("waiting start recovery keeps one start per source and remembers how it ended", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const root = await mkdtemp(join(tmpdir(), "waiting-recovery-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const source = { nodeId: SPAWN_NODE_ID, paneId: "source-pane", terminalId: "source-terminal",
    cairnAgentId: "11111111-1111-4111-8111-111111111111", occurrenceId: "source-occurrence" };
  const replacementId = "22222222-2222-4222-8222-222222222222";
  const newCairnId = "33333333-3333-4333-8333-333333333333";
  const target = { nodeId: SPAWN_NODE_ID, generation: 1, management: false };
  const rows = [
    { name: "second ID", duplicate: true },
    { name: "empty shell", state: "live" },
    { name: "replaced terminal", state: "replaced" },
    { name: "terminal replaced during read", state: "live", after: "replaced" },
    { name: "terminal gone", state: "gone" },
    { name: "folder refusal", refusal: AGENT_SWITCH_REFUSALS.folderUnavailable },
    { name: "Codex folder mismatch", refusal: AGENT_SWITCH_REFUSALS.codexHomeMismatch },
    { name: "unreadable Codex folder", refusal: AGENT_SWITCH_REFUSALS.codexHomeUnread },
    { name: "repository refusal", refusal: EXPECTED_REPOSITORY_REFUSALS.otherRepository },
  ] as const;
  await Promise.allSettled(rows.map(async row => {
    const path = join(root, row.name + ".sqlite");
    const openPool = () => LaneReservations.open(path, undefined, () => readFleetOccupancy([], [], 0, 0, 0));
    let pool = openPool();
    const makeHost = () => {
      const time = steppedTimers();
      const harness = spawnHarness(SPAWN_NODE_ID, { clock: time.clock, timer: time.timer, protocolFor: () => CONNECTOR_PROTOCOL_VERSION,
        launchTracking: { reservations: pool, target: () => target } });
      harness.capabilities.add("pane.read");
      harness.records.retain(harness.observation({ name: "source", pane_id: source.paneId, terminal_id: source.terminalId,
        agent: "claude", agent_status: "working", cairn_agent_id: source.cairnAgentId, cairn_agent_id_status: "bound", cwd: WORKING_DIRECTORY,
        agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: "source-session" },
        live_permission_mode: "bypass", github_repo: "example/worktree" }, source.occurrenceId));
      const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true },
        port: harness.port, reservations: pool, directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
        clock: time.clock, timer: time.timer, bypassFor: () => "allowed",
        startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000, mintCairnAgentId: () => newCairnId });
      return { harness, handler, time };
    };
    try {
      const first = makeHost();
      const { dispatcher } = first.harness;
      if ("refusal" in row) dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "launch-precondition-failed", cause: row.refusal } });
      else {
        dispatcher.queue("agent.start", { outcome: "unknown", cause: "deadline" });
        dispatcher.queue("pane.occupancy", { outcome: "ok", result: { status: "occupied" } });
      }
      const answer = await first.handler.startWaiting(replacementId, source, "codex");
      assert.equal(answer.kind, "refusal" in row ? "refused" : "wait", row.name);
      assert.partialDeepStrictEqual(dispatcher.payloads[dispatcher.actions.indexOf("agent.start")], {
        expectedRepository: "example/worktree", permissionMode: "bypass" });
      pool.close();
      pool = openPool();
      const { harness, handler, time } = makeHost();
      if ("duplicate" in row) {
        const secondId = "55555555-5555-4555-8555-555555555555";
        harness.dispatcher.queue("agent.start", { outcome: "unknown", cause: "deadline" });
        assert.equal((await handler.startWaiting(secondId, source, "codex")).kind, "refused", "second ID");
        assert.deepEqual(harness.dispatcher.actions, []);
        return;
      }
      if ("state" in row) {
        assert.ok(pool.launches.recoverable(SPAWN_NODE_ID).some(launch => launch.id === replacementId), row.name);
        const list = { outcome: "ok", result: { terminals: [], panes: [{ paneId: "pane-1", state: row.state }] } } as const;
        harness.dispatcher.queue("terminal.list", list);
        if ("after" in row) {
          const wait = harness.authority.waitForCurrentFenceAcknowledgement.bind(harness.authority);
          harness.authority.waitForCurrentFenceAcknowledgement = nodeId => {
            const pending = wait(nodeId);
            acknowledgeFence(harness);
            return pending;
          };
          harness.dispatcher.queue("terminal.list", { outcome: "ok", result: { terminals: [], panes: [{ paneId: "pane-1", state: row.after }] } });
          harness.dispatcher.queue("pane.occupancy", { outcome: "ok", result: { status: "empty", agentRecord: "absent" } });
          assert.equal(await checkWaitingLaunchPane(harness.authority, SPAWN_NODE_ID,
            { sessionKey: { nodeId: SPAWN_NODE_ID, sessionId: "recovery" }, ownerId: "recovery", epoch: 0 },
            { paneId: "pane-1", terminalId: "terminal-1" }, Deadline.after(5_000, time.clock), time.timer, "release"), "missing");
          return;
        }
        if (row.state === "live") {
          assert.deepEqual(await handler.startWaiting(replacementId, source, "codex"), { kind: "wait", reason: "Waiting agent unconfirmed" }, row.name);
          assert.partialDeepStrictEqual(pool.launches.read(replacementId), { phase: "uncertain", held: 0 });
          assert.equal(harness.dispatcher.actions.includes("agent.start"), false);
          return;
        }
      }
      const expected = { kind: "refused", reason: "refusal" in row ? row.refusal : "Replacement launch ended" };
      assert.deepEqual(await handler.startWaiting(replacementId, source, "codex"), expected, row.name);
      assert.partialDeepStrictEqual(pool.launches.read(replacementId), { phase: "ended", held: 0 });
      assert.deepEqual(await handler.startWaiting(replacementId, source, "codex"), expected, row.name);
      assert.equal(harness.dispatcher.actions.includes("agent.start"), false);
    } finally {
      pool.close();
    }
  })).then(results => {
    const failures = results.flatMap(result => result.status === "rejected" ? [String(result.reason)] : []);
    assert.deepEqual(failures, []);
  });
});

// Built per start: a deadline taken at file load runs out under the later cases.
const startOptions = () => ({
  name: "agent-one",
  kind: "codex",
  args: ["--model", "test-model"],
  deadlineMs: performance.now() + TEST_HANG_CEILING_MILLISECONDS,
}) as const;

void test("create and start wait for an unacknowledged authority fence before checking capabilities", async () => {
  let timerCalls = 0;
  const harness = spawnHarness(SPAWN_NODE_ID, {
    clock: () => 0,
    timer: () => {
      timerCalls += 1;
      return () => undefined;
    },
  });
  const leases = new LeaseRegistry({ ttlMs: 5_000, schedule: () => () => undefined });
  const removeLeaseObserver = harness.authority.observeLeases(leases);
  const claim = leases.claim(
    { nodeId: SPAWN_NODE_ID, sessionId: "spawn-fence-session" },
    "spawn-fence-owner",
    "spawn-fence-claim",
  );
  assert.equal(claim.type, "lease.granted");
  harness.authority.credentialGenerationChanged([SPAWN_NODE_ID]);
  harness.capabilities.clear();
  let createOutcome: "pending" | "fulfilled" | "rejected" = "pending";
  const createResult = harness.port.createPane(
    SPAWN_NODE_ID,
    WORKING_DIRECTORY,
    SPAWN_REQUESTER,
  ).then((createdPane) => {
    createOutcome = "fulfilled";
    return { kind: "fulfilled" as const, createdPane };
  }, (error: unknown) => {
    createOutcome = "rejected";
    return { kind: "rejected" as const, error };
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  try {
    assert.equal(timerCalls, 1);
    assert.equal(createOutcome, "pending");
    assert.deepEqual(
      harness.dispatcher.actions,
      [],
      "workspace.create must not dispatch before fence acknowledgement",
    );
    harness.capabilities.add("workspace.create");
    harness.capabilities.add("agent.start");
    harness.capabilities.add("pane.readiness");
    harness.capabilities.add("pane.occupancy");
    harness.capabilities.add("pane.close");
    const acknowledgedFence = harness.authority.announcedFence(SPAWN_NODE_ID);
    harness.authority.fenceAcknowledged(SPAWN_NODE_ID, harness.currentLeg(), {
      type: "connector.fence.ack",
      fence: acknowledgedFence,
      legId: "spawn-leg",
      daemonGeneration: 1,
    });
    const outcome = await createResult;
    assert.equal(outcome.kind, "fulfilled");
    if (outcome.kind !== "fulfilled") {
      throw outcome.error;
    }
    const createdPane = outcome.createdPane;
    assert.equal(createdPane.paneId, "pane-1");
    assert.deepEqual(harness.dispatcher.actions, ["workspace.create"]);

    const secondLeaseKey = { nodeId: SPAWN_NODE_ID, sessionId: "spawn-start-session" };
    const secondClaim = leases.claim(
      secondLeaseKey,
      "spawn-start-owner",
      "spawn-start-claim",
    );
    assert.equal(secondClaim.type, "lease.granted");
    harness.authority.credentialGenerationChanged([SPAWN_NODE_ID]);
    harness.capabilities.clear();
    harness.dispatcher.onDispatch = (action) => {
      if (action === "agent.start") {
        harness.records.emit(harness.observation({}, "fence-started"));
      }
    };
    const startResult = harness.port.startAgent(
      SPAWN_NODE_ID,
      createdPane,
      startOptions(),
      SPAWN_REQUESTER,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(timerCalls, 2);
    assert.deepEqual(harness.dispatcher.actions, ["workspace.create"]);
    harness.capabilities.add("workspace.create");
    harness.capabilities.add("agent.start");
    harness.capabilities.add("pane.readiness");
    harness.capabilities.add("pane.occupancy");
    harness.capabilities.add("pane.close");
    const nextFence = harness.authority.announcedFence(SPAWN_NODE_ID);
    harness.authority.fenceAcknowledged(SPAWN_NODE_ID, harness.currentLeg(), {
      type: "connector.fence.ack",
      fence: nextFence,
      legId: "spawn-leg",
      daemonGeneration: 1,
    });
    const startedAgent = await startResult;
    assert.equal(startedAgent.occurrenceId, "fence-started");
    assert.deepEqual(harness.dispatcher.actions, ["workspace.create", "agent.start"]);
  } finally {
    removeLeaseObserver();
  }
});

void test("a legacy connector refuses managed workspace admission without dispatching", async () => {
  const harness = spawnHarness();
  const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: "a".repeat(64) };
  await assert.rejects(harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY,
    { ...SPAWN_REQUESTER, profile: { harness: "codex", identity } }), /profile-unsupported/u);
  assert.deepEqual(harness.dispatcher.actions, []);
  await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, SPAWN_REQUESTER);
  assert.deepEqual(harness.dispatcher.payloads, [{ workingDirectory: WORKING_DIRECTORY, label: "cairn-spawn test-marker" }]);
});

void test("busy cleanup of an unreserved management launch leaves room for the next create", async context => {
  const directory = await mkdtemp(join(tmpdir(), "busy-management-launch-"));
  const path = join(directory, "attempts.sqlite");
  const reservations = LaneReservations.open(path, undefined, () => readFleetOccupancy([], [], 0, 0, 0));
  const locker = new DatabaseSync(path);
  context.after(async () => {
    locker.close();
    reservations.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { port, dispatcher } = spawnHarness(SPAWN_NODE_ID, {
    useDefaultMarker: true,
    launchTracking: { reservations, target: nodeId => ({ nodeId, generation: 1, management: true }) },
  });
  const requester = { ...SPAWN_REQUESTER, launchRecord: { agentName: "lane", harness: "codex" } };
  const pane = await port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
  const [launch] = reservations.launches.held(SPAWN_NODE_ID);
  assert.ok(launch && pane.finishLaunch);
  locker.exec("BEGIN IMMEDIATE");
  pane.finishLaunch();
  assert.equal(reservations.launches.read(launch.id)?.held, 1);
  locker.exec("ROLLBACK");
  dispatcher.queue("workspace.create", { outcome: "ok", result: { workspaceId: "workspace-2", paneId: "pane-2", terminalId: "terminal-2" } });
  const next = await port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
  assert.equal(reservations.launches.read(launch.id)?.phase, "ended");
  assert.ok(next.finishLaunch);
  next.finishLaunch();
});

void test("legacy Claude resumes recover from a lost reply while pinned resumes require verification", async context => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const keptId = "22222222-2222-4222-8222-222222222222";
  const claudeResume = { sessionId, permissionMode: "default" as const };
  const launchRecord = { agentName: startOptions().name, harness: "claude", model: "opus" };
  const requester = { ...SPAWN_REQUESTER, profile: null, claudeResume, launchRecord };
  const directory = await mkdtemp(join(tmpdir(), "replyless-resume-"));
  const path = join(directory, "attempts.sqlite");
  const open = () => LaneReservations.open(path, undefined, () => readFleetOccupancy([], [], 0, 0, 0));
  let reservations = open();
  context.after(async () => {
    try { reservations.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  for (const pinned of [false, true]) {
    const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN,
      launchTracking: { reservations, target: nodeId => ({ nodeId, generation: 1, management: false }) } });
    if (pinned) harness.dispatcher.queue("workspace.create", { outcome: "ok", result: {
      workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1", claudeProfilePinned: true,
    } });
    const created = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
    const payload = harness.dispatcher.payloads[0] as { claudeResume?: unknown };
    assert.deepEqual(payload.claudeResume, claudeResume);
    harness.dispatcher.queue("agent.start", { outcome: "unknown" });
    harness.dispatcher.onDispatch = () => harness.records.emit(harness.observation({
      agent: "claude", agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: sessionId },
      cairn_agent_id: keptId, cairn_agent_id_status: "bound",
    }));
    const start = harness.port.startAgent(SPAWN_NODE_ID, created, {
      ...startOptions(), kind: "claude", args: [], resumeSessionId: sessionId, cairnAgentId: sessionId,
    }, requester);
    if (pinned) await assert.rejects(start);
    else assert.equal((await start).sessionId, sessionId);
  }
  reservations.close();
  reservations = open();
  assert.deepEqual(reservations.withLaunchStore(true, launches =>
    launches.lookup(SPAWN_NODE_ID, 1, "terminal-1", keptId)), launchRecord);
});

void test("verified Claude resumes keep a blocked feed status", async () => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN });
  const requester = { ...SPAWN_REQUESTER, profile: null, claudeResume: { sessionId, permissionMode: "default" as const } };
  harness.dispatcher.queue("workspace.create", { outcome: "ok", result: {
    workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1", claudeProfilePinned: true,
  } });
  const created = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
  harness.dispatcher.queue("agent.start", { outcome: "ok", result: {
    paneId: created.paneId, agentId: created.terminalId, sessionId, verifiedClaudeResume: true,
  } });
  harness.dispatcher.onDispatch = () => harness.records.emit(harness.observation({
    agent: "claude", agent_status: "blocked",
    agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: sessionId },
  }));
  const result = await harness.port.startAgent(SPAWN_NODE_ID, created, {
    ...startOptions(), kind: "claude", args: [], resumeSessionId: sessionId,
  }, requester);
  assert.equal(result.startedState, "blocked");
});

void test("cutover keeps a dispatched create and refuses a queued unprofiled create", async () => {
  const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: "a".repeat(64) };
  let published = false;
  const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN,
    readSpawnProfile: () => Promise.resolve(published ? identity : null) });
  const dispatched = Promise.withResolvers<void>();
  harness.dispatcher.pause("workspace.create");
  harness.dispatcher.onDispatch = () => dispatched.resolve();
  const oldRequester = { ...SPAWN_REQUESTER, profile: null };
  const inFlight = harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, oldRequester);
  await dispatched.promise;
  const queued = harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, oldRequester);
  const refusal = assert.rejects(queued, /profile-missing/u);
  published = true;
  harness.dispatcher.resume("workspace.create");
  assert.equal((await inFlight).paneId, "pane-1");
  await refusal;
  assert.deepEqual(harness.dispatcher.actions, ["workspace.create"]);
});

void test("cutover dispatches a queued unmanaged create with a null profile", async () => {
  const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: "a".repeat(64) };
  let published = false;
  const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN,
    readSpawnProfile: () => Promise.resolve(published ? identity : null) });
  harness.dispatcher.queue("workspace.create", { outcome: "ok", result: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" } });
  harness.dispatcher.queue("workspace.create", { outcome: "ok", result: { workspaceId: "workspace-2", paneId: "pane-2", terminalId: "terminal-2" } });
  const dispatched = Promise.withResolvers<void>();
  harness.dispatcher.pause("workspace.create");
  harness.dispatcher.onDispatch = () => dispatched.resolve();
  const inFlight = harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, { ...SPAWN_REQUESTER, profile: null });
  await dispatched.promise;
  const queued = harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, { ...SPAWN_REQUESTER, profile: null, profileException: "unmanaged" });
  published = true;
  harness.dispatcher.resume("workspace.create");
  assert.deepEqual([(await inFlight).paneId, (await queued).paneId], ["pane-1", "pane-2"]);
  assert.deepEqual(harness.dispatcher.actions, ["workspace.create", "workspace.create"]);
  assert.equal((harness.dispatcher.payloads[1] as { profile?: unknown }).profile, null);
});

void test("the port skips the published profile only for an unmanaged start with a null profile", async () => {
  const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: "a".repeat(64) };
  const protocolFor = () => CONNECTOR_PROTOCOL_VERSION_MIN;
  let reads = 0;
  const checked = spawnHarness(SPAWN_NODE_ID, { protocolFor, readSpawnProfile: () => { reads += 1; return Promise.resolve(identity); } });
  const mismatched = { harness: "codex", identity: { ...identity, revision: "b".repeat(64) } };
  await assert.rejects(checked.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, { ...SPAWN_REQUESTER, profile: mismatched, profileException: "unmanaged" }),
    /profile-unverified/u);
  assert.deepEqual([reads, checked.dispatcher.actions], [1, []]);

  let unmanagedReads = 0;
  const quiet = spawnHarness(SPAWN_NODE_ID, { protocolFor, readSpawnProfile: () => {
    unmanagedReads += 1;
    return assert.fail("An unmanaged start read the published profile");
  } });
  assert.equal((await quiet.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, { ...SPAWN_REQUESTER, profile: null, profileException: "unmanaged" })).paneId, "pane-1");
  assert.deepEqual([unmanagedReads, (quiet.dispatcher.payloads[0] as { profile?: unknown }).profile], [0, null]);

  const unavailable = spawnHarness(SPAWN_NODE_ID, { protocolFor, readSpawnProfile: () => Promise.resolve("unavailable") });
  await assert.rejects(unavailable.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, { ...SPAWN_REQUESTER, profile: { harness: "codex", identity } }),
    /profile-unverified/u);
  assert.deepEqual(unavailable.dispatcher.actions, []);
});

void test("Codex resume dispatches its session and receipt only through a supporting control leg", async () => {
  const peer: { version?: number } = {};
  const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => peer.version });
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const requester = { ...SPAWN_REQUESTER, profile: null, codexResumeSessionId: sessionId };
  await assert.rejects(harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester), /profile-unsupported/u);
  assert.equal(harness.dispatcher.actions.length, 0);
  peer.version = CONNECTOR_PROTOCOL_VERSION_MIN;
  harness.dispatcher.queue("workspace.create", { outcome: "ok", result: { paneId: "pane-1", terminalId: "terminal-1", workspaceId: "workspace-1", profileReceipt: sessionId } });
  const pane = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
  harness.dispatcher.onDispatch = () => harness.records.emit(harness.observation({}, "resumed"));
  await harness.port.startAgent(SPAWN_NODE_ID, pane, { ...startOptions(), resumeSessionId: sessionId }, requester);
  const [create, start] = harness.dispatcher.payloads as Array<Record<string, unknown>>;
  assert.equal(create?.resumeSessionId, sessionId);
  assert.deepEqual(start?.profileHandoff, { marker: "cairn-spawn test-marker", receipt: sessionId });
});

void test("a remote agent.start carries the start's role and parent as a value or null, and leaves an unknown one off", async () => {
  const parentAgentId = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";
  for (const placement of [{ agentRole: "director", parentAgentId }, { agentRole: null, parentAgentId: null }, {}] as const) {
    const harness = spawnHarness(SPAWN_NODE_ID);
    const pane = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, SPAWN_REQUESTER);
    harness.dispatcher.onDispatch = () => harness.records.emit(harness.observation({}, "placed"));
    await harness.port.startAgent(SPAWN_NODE_ID, pane, { ...startOptions(), ...placement }, SPAWN_REQUESTER);
    const start = harness.dispatcher.payloads.at(-1) as Record<string, unknown>;
    assert.deepEqual({ ...("agentRole" in start ? { agentRole: start.agentRole } : {}),
      ...("parentAgentId" in start ? { parentAgentId: start.parentAgentId } : {}) }, placement);
  }
});

void test("a ticket from another team reaches agent.start only at protocol 59, and an older member refuses it before creating a pane", async () => {
  const sent: unknown[] = [];
  for (const [version, ticket] of [[ANY_TEAM_LANE_TICKET_PROTOCOL_VERSION - 1, "CAI-5425"], [ANY_TEAM_LANE_TICKET_PROTOCOL_VERSION, "WAR-205"]] as const) {
    const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => version });
    const requester = { ...SPAWN_REQUESTER, ticket };
    const pane = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
    harness.dispatcher.onDispatch = () => harness.records.emit(harness.observation({}, `occurrence-${String(version)}`));
    await harness.port.startAgent(SPAWN_NODE_ID, pane, startOptions(), requester);
    sent.push((harness.dispatcher.payloads.at(-1) as Record<string, unknown>).ticket);
  }
  assert.deepEqual(sent, ["CAI-5425", "WAR-205"]);
  for (const version of [CONNECTOR_PROTOCOL_VERSION_MIN]) {
    const stale = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => version });
    await assert.rejects(stale.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, { ...SPAWN_REQUESTER, ticket: "WAR-205" }),
      { name: "SpawnAdapterFailure", message: `Upgrade Harborwall on ${SPAWN_NODE_ID} to start a lane for WAR-205 (not dispatched)` });
    assert.deepEqual(stale.dispatcher.actions, []);
  }
});

void test("an expected repository reaches agent.start at protocol 61, and an older member refuses it before creating a pane", async () => {
  const repository = "trig-point/cairn";
  const requester = { ...SPAWN_REQUESTER, expectedRepository: repository };
  const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => CONNECTOR_PROTOCOL_VERSION });
  const pane = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
  harness.dispatcher.onDispatch = () => harness.records.emit(harness.observation({}, "named"));
  await harness.port.startAgent(SPAWN_NODE_ID, pane, startOptions(), requester);
  assert.equal((harness.dispatcher.payloads.at(-1) as Record<string, unknown>).expectedRepository, repository);
  const stale = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => 60 });
  await assert.rejects(stale.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester),
    { name: "SpawnAdapterFailure", message: `Upgrade Harborwall on ${SPAWN_NODE_ID} to start a lane for ${repository} (not dispatched)` });
  assert.deepEqual(stale.dispatcher.actions, []);
});

void test("subscribe happens before start and both reply-feed orders use observation identity; red: subscribe after dispatch", async () => {
  const feedFirst = spawnHarness();
  const firstPane = await feedFirst.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, SPAWN_REQUESTER);
  feedFirst.dispatcher.onDispatch = (action) => {
    if (action === "agent.start") {
      feedFirst.records.emit(feedFirst.observation({}, "occurrence-feed-first"));
    }
  };
  const feedFirstStarted = await feedFirst.port.startAgent(
    SPAWN_NODE_ID,
    firstPane,
    startOptions(),
    SPAWN_REQUESTER,
  );
  assert.equal(feedFirstStarted.occurrenceId, "occurrence-feed-first");
  assert.deepEqual(feedFirst.dispatcher.payloads[1], {
    paneId: "pane-1",
    name: "agent-one",
    kind: "codex",
    args: ["--model", "test-model"],
  });

  const replyFirst = spawnHarness();
  const secondPane = await replyFirst.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, SPAWN_REQUESTER);
  const startPromise = replyFirst.port.startAgent(
    SPAWN_NODE_ID,
    secondPane,
    startOptions(),
    SPAWN_REQUESTER,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  replyFirst.records.emit(replyFirst.observation({}, "occurrence-reply-first"));
  assert.equal((await startPromise).occurrenceId, "occurrence-reply-first");
});

void test("lost create reply returns no pane, never retries or closes, and retains its marker; red: retry unknown", async () => {
  const harness = spawnHarness();
  harness.dispatcher.queue("workspace.create", { outcome: "unknown" });
  await assert.rejects(
    harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, SPAWN_REQUESTER),
    /marker cairn-spawn test-marker.*no pane id is proven/u,
  );
  assert.deepEqual(harness.dispatcher.actions, ["workspace.create"]);
  assert.equal(harness.diagnostics.length, 1);
  const [diagnostic] = harness.diagnostics;
  assert.equal(diagnostic?.kind === "retained-orphan" ? diagnostic.marker : undefined, "cairn-spawn test-marker");
});

void test("remote ownership is isolated by node before pane resolution; red: pane id and token cross nodes", async () => {
  const harness = spawnHarness();
  const first = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, SPAWN_REQUESTER);
  const otherNodeId = "node-other";
  harness.admitNode(otherNodeId);
  await assert.rejects(
    harness.port.isPaneReady(otherNodeId, first, SPAWN_REQUESTER),
    /ownership cannot be proven/u,
  );
  const second = await harness.port.createPane(otherNodeId, WORKING_DIRECTORY, SPAWN_REQUESTER);
  assert.equal(second.paneId, first.paneId);
  assert.notEqual(second.ownership, first.ownership);
  assert.deepEqual(harness.dispatcher.actions, ["workspace.create", "workspace.create"]);
});

void test("a daemon generation change invalidates the old token before pane id reuse; red: pane-id-only resolution", async () => {
  const harness = spawnHarness();
  const oldPane = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, SPAWN_REQUESTER);
  harness.feedGeneration.value = 2;
  harness.authority.fenceAcknowledged(SPAWN_NODE_ID, {}, {
    type: "connector.fence.ack",
    fence: harness.authority.inspect(SPAWN_NODE_ID).fence,
    legId: "wrong-leg",
    daemonGeneration: 2,
  });
  harness.replaceLeg(2);
  const replacement = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, SPAWN_REQUESTER);
  await assert.rejects(
    harness.port.isPaneReady(SPAWN_NODE_ID, oldPane, SPAWN_REQUESTER),
    /ownership cannot be proven/u,
  );
  assert.deepEqual(await harness.port.isPaneReady(SPAWN_NODE_ID, replacement, SPAWN_REQUESTER), { kind: "ready" });
});

void test("a retained predecessor occurrence is forbidden after subscription; red: accepting the fresh retained identity", async () => {
  const harness = spawnHarness();
  harness.records.retain(harness.observation({}, "occurrence-predecessor"));
  harness.replaceLeg();
  const created = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, SPAWN_REQUESTER);
  harness.dispatcher.onDispatch = (action) => {
    if (action === "agent.start") {
      harness.records.emit(harness.observation({}, "occurrence-predecessor"));
    }
  };
  await assert.rejects(
    harness.port.startAgent(SPAWN_NODE_ID, created, startOptions(), SPAWN_REQUESTER),
    /predecessor identity retained occurrenceId=occurrence-predecessor/u,
  );
});

void test("start skips every wrong feed identity before accepting the matching occurrence; red: one candidate predicate is omitted", async () => {
  const harness = spawnHarness();
  const created = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, SPAWN_REQUESTER);
  harness.dispatcher.onDispatch = (action) => {
    if (action !== "agent.start") {
      return;
    }
    harness.records.emit({ ...harness.observation({}, "wrong-generation"), generation: 2 });
    harness.records.emit(harness.observation({ terminal_id: "terminal-other" }, "wrong-terminal"));
    harness.records.emit(harness.observation({ pane_id: "pane-other" }, "wrong-pane"));
    harness.records.emit(harness.observation({ name: "agent-other" }, "wrong-name"));
    harness.records.emit(harness.observation({}, "matching-occurrence"));
  };
  const started = await harness.port.startAgent(
    SPAWN_NODE_ID,
    created,
    startOptions(),
    SPAWN_REQUESTER,
  );
  assert.equal(started.occurrenceId, "matching-occurrence");
});

void test("feed state maps interactive, working, and blocked exactly", async () => {
  const cases = [
    { record: { interactive_ready: true, agent_status: "idle" as const }, expected: "interactive_ready" },
    {
      record: {
        interactive_ready: undefined,
        agent_status: "working" as const,
        agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: "session-working" },
      },
      expected: "working",
    },
    {
      record: {
        interactive_ready: undefined,
        agent_status: "blocked" as const,
        agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: "session-blocked" },
      },
      expected: "blocked",
    },
  ] as const;
  for (const stateCase of cases) {
    const harness = spawnHarness();
    const created = await harness.port.createPane(
      SPAWN_NODE_ID,
      WORKING_DIRECTORY,
      SPAWN_REQUESTER,
    );
    harness.dispatcher.onDispatch = (action) => {
      if (action === "agent.start") {
        harness.records.emit(harness.observation(stateCase.record));
      }
    };
    const started = await harness.port.startAgent(
      SPAWN_NODE_ID,
      created,
      startOptions(),
      SPAWN_REQUESTER,
    );
    assert.equal(started.startedState, stateCase.expected);
  }
});

for (const recordCase of [
  { agentRecord: "absent", closed: true },
  { agentRecord: "present", closed: false },
] as const) {
  void test(`a remote readiness timeout ${recordCase.closed ? "closes" : "keeps"} a startup-occupied pane when the agent record is ${recordCase.agentRecord}; red: an occupied pane was always kept`, async () => {
    let nowMs = 1_000;
    const harness = spawnHarness(SPAWN_NODE_ID, {
      clock: () => nowMs,
      timer: () => () => undefined,
    });
    for (let sample = 0; sample < 5; sample += 1) {
      harness.dispatcher.queue("pane.readiness", { outcome: "ok", result: { ready: false } });
    }
    harness.dispatcher.queue("pane.occupancy", {
      outcome: "ok",
      result: { status: "occupied", agentRecord: recordCase.agentRecord },
    });
    const diagnostics: string[] = [];
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
      machines: { isConnected: () => true },
      port: harness.port,
      directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
      parentRoster: () => [{
        nodeId: SPAWN_NODE_ID,
        agentId: "parent-agent",
        name: "parent-orch",
        parentAgentId: null,
        role: "orchestrator",
      }],
      startTimeoutMs: 40,
      readinessTimeoutMs: 20,
      daemonCallTimeoutMs: 10,
      busyRetryBackoffMs: 10,
      clock: () => nowMs,
      delay: (delayMs) => {
        nowMs += delayMs;
        return Promise.resolve();
      },
      timer: () => () => undefined,
      onDiagnostic: (diagnostic) => {
        diagnostics.push(diagnostic);
      },
    });

    const response = await handler.handleClientMessage(spawnMessage(), SPAWN_REQUESTER);

    assert.equal(response.type, "error");
    assert.equal(response.type === "error" ? response.message : "", `The shell on ${SPAWN_NODE_ID} took too long to start. (request=spawn-request-3)`);
    assert.equal(harness.dispatcher.actions.includes("agent.start"), false);
    assert.equal(harness.dispatcher.actions.includes("pane.close"), recordCase.closed);
    assert.match(
      diagnostics.join("\n"),
      recordCase.closed ? /the pane was closed\./u : /the pane was left open\./u,
    );
  });
}

void test("pre-start refusals close the empty pane and return their own error", async () => {
  for (const [code, message, permissionMode] of [
    ["invalid-payload", /agent\.start refused.*was closed/u, undefined],
    ["bypass-not-allowed", /was closed/u, "bypass"],
    ["bypass-unrecorded", /was closed/u, "bypass"],
    ["gateway-unreachable", "Model gateway unreachable", undefined],
    ["codex-path-not-set", "Codex path not set on this machine", undefined],
    ["muse-cli-missing", "Muse is not installed on this machine", undefined],
    ["claude-cli-missing", "Claude Code is not installed on this machine", undefined],
    ["codex-cli-missing", "Codex is not installed on this machine", undefined],
    ["agent-cli-resolved-to-script", "Agent CLI resolved to a script", undefined],
    ["agent-presence-unavailable", "Agent CLI presence is unavailable", undefined],
    ["codex-signed-out", `Codex is not signed in on ${SPAWN_NODE_ID}; run codex login`, undefined],
    ["claude-never-opened", `Claude Code was never opened on ${SPAWN_NODE_ID}; run claude once`, undefined],
    ["gemini-never-opened", `agy was never opened on ${SPAWN_NODE_ID}; run agy once`, undefined],
    ["claude-signed-out", `Claude Code is not signed in on ${SPAWN_NODE_ID}; run claude auth login`, undefined],
    ["gemini-signed-out", `Gemini is not signed in on ${SPAWN_NODE_ID}; run agy and sign in`, undefined],
    ["claude-home-folder", "Claude lanes can't start in the home folder. Use a project folder.", undefined],
    ["codex-version-mismatch", "Codex 0.175.0 or newer required, found 0.174.0.", undefined],
  ] as const) {
    const harness = spawnHarness();
    harness.dispatcher.queue("agent.start", { outcome: "refused",
      reason: { code, ...code === "codex-version-mismatch" ? { requiredVersion: "0.175.0", found: "0.174.0" } : {} } });
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
      machines: { isConnected: () => true },
      port: harness.port,
      directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
      parentRoster: () => [{
        nodeId: SPAWN_NODE_ID,
        agentId: "parent-agent",
        name: "parent-orch",
        parentAgentId: null,
        role: "orchestrator",
      }],
      startTimeoutMs: 5_000,
      readinessTimeoutMs: 1_000,
      daemonCallTimeoutMs: 1_000,
      bypassFor: () => "allowed",
    });

    const response = await handler.handleClientMessage({ ...spawnMessage(), permissionMode }, SPAWN_REQUESTER);

    const startIndex = harness.dispatcher.actions.indexOf("agent.start");
    const sent = harness.dispatcher.payloads[startIndex] as Readonly<Record<string, unknown>> | undefined;
    if (permissionMode === "bypass") assert.equal(sent?.permissionMode, permissionMode, code);
    assert.equal(response.type, "error", code);
    const actualMessage = response.type === "error" ? response.message : "";
    if (typeof message === "string") assert.equal(actualMessage, `${message} (request=spawn-request-3)`, code);
    else assert.match(actualMessage, message, code);
    assert.equal(harness.dispatcher.actions.at(-1), "pane.close", code);
    assert.equal(harness.dispatcher.actions.includes("pane.occupancy"), false, code);
    const expectedDaemonCode = code === "gateway-unreachable"
      ? GATEWAY_UNREACHABLE_FAILURE
      : ["invalid-payload", "bypass-not-allowed", "bypass-unrecorded"].includes(code) ? undefined : code;
    assert.equal(response.type === "error" ? response.daemonCode : undefined, expectedDaemonCode, code);
  }
});

void test("a start refused by an open switch says that a switch is already open", async () => {
  const harness = spawnHarness();
  harness.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "source-held", cause: "A switch is already open" } });
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, parentRoster: () => [{ nodeId: SPAWN_NODE_ID, agentId: "parent-agent",
      name: "parent-orch", parentAgentId: null, role: "orchestrator" }],
    startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
  const response = await handler.handleClientMessage(spawnMessage(), SPAWN_REQUESTER);
  assert.equal(response.type, "error");
  assert.match(response.message, /: A switch is already open \(/u);
});

void test("a refused start whose pane did not close carries no refusal code", async () => {
  const harness = spawnHarness();
  harness.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "claude-signed-out" } });
  harness.dispatcher.queue("pane.close", { outcome: "refused", reason: { code: "daemon-refused" } });
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, parentRoster: () => [{ nodeId: SPAWN_NODE_ID, agentId: "parent-agent",
      name: "parent-orch", parentAgentId: null, role: "orchestrator" }],
    startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
  const response = await handler.handleClientMessage(spawnMessage(), SPAWN_REQUESTER);
  assert.equal(response.type, "error");
  assert.match(response.message, /not signed in.*left open|not signed in.*pane/u);
  assert.equal(response.daemonCode, undefined);
});

void test("a launch precondition refusal closes the reserved pane", async () => {
  const time = manualSpawnTime();
  const harness = spawnHarness(SPAWN_NODE_ID, time);
  for (const capabilities of [harness.capabilities, harness.offered]) capabilities.add("agent.start.attempt");
  harness.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "launch-precondition-failed" } });
  const reservation: LaneReservation = { id: "attempt-1", dispatched: () => true, beforeCreate: () => undefined,
    createNotSent: () => undefined, bind: () => undefined, beforeStart: () => undefined, delivered: () => undefined,
    canClose: () => false, closed: () => undefined, finish: () => undefined, failure: () => undefined };
  harness.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: {
    kind: "bound", pane: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" }, start: "revoked",
  } });
  const response = await remoteStartHandler(harness, time).handleClientMessage(spawnMessage(), { ...SPAWN_REQUESTER, reservation });
  assert.equal(response.type, "error");
  assert.match(response.message, /launch-precondition-failed.*was closed/u);
  assert.deepEqual(harness.dispatcher.actions.slice(-4), ["agent.start", "agent.start.attempt", "pane.occupancy", "pane.close"]);
  assert.deepEqual(harness.dispatcher.payloads.at(-1), { paneId: "pane-1", requireEmpty: true });
});

void test("actionable start refusals keep typed codes while other refusals remain generic", async () => {
  const refusalCases = [
    { wireCode: "name-taken", daemonCode: "agent_name_taken", outcome: "refused" },
    { wireCode: "invalid-name", daemonCode: "invalid_agent_name", outcome: "refused" },
    { wireCode: "daemon-refused", daemonCode: undefined, outcome: "refused" },
    { wireCode: "unsupported-action", daemonCode: undefined, outcome: "unsupported" },
  ] as const;
  for (const refusalCase of refusalCases) {
    const harness = spawnHarness();
    const created = await harness.port.createPane(
      SPAWN_NODE_ID,
      WORKING_DIRECTORY,
      SPAWN_REQUESTER,
    );
    harness.dispatcher.queue("agent.start", {
      outcome: refusalCase.outcome,
      reason: { code: refusalCase.wireCode },
    });
    await assert.rejects(
      harness.port.startAgent(SPAWN_NODE_ID, created, startOptions(), SPAWN_REQUESTER),
      (error: unknown) => error instanceof SpawnAdapterFailure
        && error.code === refusalCase.daemonCode,
      refusalCase.wireCode,
    );
    assert.deepEqual(harness.dispatcher.actions, ["workspace.create", "agent.start"]);
  }
});

void test("two concurrent SpawnHandler calls keep their requester on every port call; red: shared caller field", async () => {
  const harness = spawnHarness();
  queueUniqueWorkspace(harness, 1);
  queueUniqueWorkspace(harness, 2);
  harness.dispatcher.onDispatch = (action) => {
    if (action !== "agent.start") return;
    const payload = harness.dispatcher.payloads.at(-1) as { paneId: string; name: string };
    const terminalId = payload.paneId.replace("pane-", "terminal-");
    harness.dispatcher.queue("agent.start", {
      outcome: "ok",
      result: { agentId: terminalId, paneId: payload.paneId, sessionId: null },
    });
    harness.records.emit(harness.observation({
      terminal_id: terminalId,
      pane_id: payload.paneId,
      name: payload.name,
    }, `occurrence-${payload.name}`));
  };
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    port: harness.port,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
    parentRoster: () => [{
      nodeId: SPAWN_NODE_ID,
      agentId: "parent-agent",
      name: "parent-orch",
      parentAgentId: null,
      role: "orchestrator",
    }],
    startTimeoutMs: 5_000,
    readinessTimeoutMs: 1_000,
    daemonCallTimeoutMs: 1_000,
  });
  const [first, second] = await Promise.all([
    handler.handleClientMessage({ ...spawnMessage(), requestId: "first", name: "agent-first" }, { ownerId: "first" }),
    handler.handleClientMessage({ ...spawnMessage(), requestId: "second", name: "agent-second" }, { ownerId: "second" }),
  ]);
  assert.equal(first.type, "agent.spawned", JSON.stringify(first));
  assert.equal(second.type, "agent.spawned", JSON.stringify(second));
  assert.equal(first.type === "agent.spawned" && first.occurrenceId, "occurrence-agent-first");
  assert.equal(second.type === "agent.spawned" && second.occurrenceId, "occurrence-agent-second");
});

void test("SpawnHandler maps a missing remote capability to validation-failed", async () => {
  const harness = spawnHarness();
  harness.capabilities.delete("agent.start");
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    port: harness.port,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
    parentRoster: () => [{
      nodeId: SPAWN_NODE_ID,
      agentId: "parent-agent",
      name: "parent-orch",
      parentAgentId: null,
      role: "orchestrator",
    }],
    startTimeoutMs: 5_000,
    readinessTimeoutMs: 1_000,
    daemonCallTimeoutMs: 1_000,
  });
  const response = await handler.handleClientMessage(spawnMessage(), SPAWN_REQUESTER);
  assert.equal(response.type, "error");
  assert.equal(response.type === "error" ? response.code : undefined, "validation-failed");
});

function spawnMessage(): AgentSpawnMessage {
  return {
    type: "agent.spawn",
    requestId: "spawn-request",
    nodeId: SPAWN_NODE_ID,
    name: "agent-one",
    kind: "codex",
    workingDirectory: WORKING_DIRECTORY,
    parentAgentId: "parent-agent",
  };
}

function queueUniqueWorkspace(harness: SpawnHarness, spawnNumber: number): void {
  harness.dispatcher.queue("workspace.create", {
    outcome: "ok",
    result: {
      workspaceId: `workspace-${String(spawnNumber)}`,
      paneId: `pane-${String(spawnNumber)}`,
      terminalId: `terminal-${String(spawnNumber)}`,
    },
  });
}


const REMOTE_START_TIMEOUT_MS = 60_000;
const REMOTE_READINESS_TIMEOUT_MS = 30_000;
const REMOTE_DAEMON_CALL_TIMEOUT_MS = 10_000;

type ManualSpawnTime = Readonly<{
  clock: () => number;
  timer: (callback: () => void, delayMs: number) => () => void;
  advanceTo(nowMs: number): void;
}>;

function manualSpawnTime(): ManualSpawnTime {
  let nowMs = 0;
  const pending = new Set<Readonly<{ dueMs: number; callback: () => void }>>();
  return {
    clock: () => nowMs,
    timer: (callback, delayMs) => {
      const entry = { dueMs: nowMs + delayMs, callback };
      pending.add(entry);
      return () => pending.delete(entry);
    },
    advanceTo: (targetMs) => {
      nowMs = targetMs;
      for (const entry of [...pending]) {
        if (entry.dueMs <= nowMs) {
          pending.delete(entry);
          entry.callback();
        }
      }
    },
  };
}

void test("a full profile reader reports busy and cancellation ends a wait", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const reading = Promise.withResolvers<Awaited<ReturnType<import("@cairn/corpus-core/agent-profile").AgentProfileStore["approved"]>>>();
  const diagnostics: string[] = [];
  const read = createSpawnProfileReader({ approved: () => reading.promise }, error => diagnostics.push(String(error)));
  const cancel = new AbortController();
  const pending = Array.from({ length: 4 }, () => read(cancel.signal));
  assert.equal(await read(), "busy");
  assert.deepEqual(diagnostics, []);
  cancel.abort();
  assert.equal(await read(cancel.signal), "busy");
  assert.deepEqual(await Promise.all(pending), ["busy", "busy", "busy", "busy"]);
  assert.deepEqual(diagnostics, []);
  assert.equal(await read(), "busy");
  assert.deepEqual(diagnostics, []);
  reading.resolve({ head: { hostId: "host", epoch: null, revision: null }, revision: null });
});

void test("a second profile read waits for the readiness deadline and releases its slot", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const time = manualSpawnTime();
  const started = Promise.withResolvers<void>();
  const empty = { head: { hostId: "host", epoch: null, revision: null }, revision: null };
  const diagnostics: string[] = [];
  let calls = 0;
  const read = createSpawnProfileReader({ approved: () => {
    calls += 1;
    if (calls > 1) return Promise.resolve(empty);
    started.resolve();
    return new Promise(() => undefined);
  } }, () => undefined);
  const harness = spawnHarness(SPAWN_NODE_ID, { ...time, readSpawnProfile: read });
  const request = { ...SPAWN_REQUESTER, profile: null };
  const pending = remoteStartHandler(harness, time, undefined, message => diagnostics.push(message)).handleClientMessage(spawnMessage(), request);
  await started.promise;
  time.advanceTo(REMOTE_DAEMON_CALL_TIMEOUT_MS);
  assert.partialDeepStrictEqual(await pending, { type: "error", message: "profile-busy", dispatch: "not dispatched" });
  assert.deepEqual(diagnostics, [`Start on ${SPAWN_NODE_ID} refused: profile read busy`]);
  assert.deepEqual(harness.dispatcher.actions, []);
  assert.equal((await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, request)).paneId, "pane-1");
});

void test("an expired readiness deadline keeps the fence timeout reason", async () => {
  const time = manualSpawnTime();
  let reads = 0;
  const harness = spawnHarness(SPAWN_NODE_ID, { ...time, readSpawnProfile: () => { reads += 1; return Promise.resolve(null); } });
  harness.authority.credentialGenerationChanged([SPAWN_NODE_ID]);
  const wait = harness.authority.waitForCurrentFenceAcknowledgement.bind(harness.authority);
  let fenceWaits = 0;
  harness.authority.waitForCurrentFenceAcknowledgement = nodeId => {
    fenceWaits += 1;
    const pending = wait(nodeId);
    acknowledgeFence(harness);
    return pending;
  };
  await assert.rejects(harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, { ...SPAWN_REQUESTER, profile: null,
    isCurrent: () => { time.advanceTo(5_000); return true; } }), /timed out waiting for fence readiness/u);
  assert.equal(fenceWaits, 1);
  assert.equal(reads, 0);
  assert.deepEqual(harness.dispatcher.actions, []);
});

void test("a ticketed start reserves time to remove its copy after a stalled second profile read", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const time = manualSpawnTime();
  const entered = Promise.withResolvers<void>();
  const harness = spawnHarness(SPAWN_NODE_ID, { ...time, callDeadlineMs: REMOTE_DAEMON_CALL_TIMEOUT_MS,
    readSpawnProfile: () => { entered.resolve(); return new Promise(() => undefined); } });
  harness.capabilities.add("lane.copy");
  harness.offered.add("lane.copy");
  harness.dispatcher.queue("lane.copy", { outcome: "ok", result: { kind: "copy", root: "/copies/a", startFolder: "/copies/a", mainCheckout: "/main", branch: "agent/a", others: [] } });
  harness.dispatcher.queue("lane.copy", { outcome: "ok", result: { kind: "removed" } });
  const pending = remoteStartHandler(harness, time).handleClientMessage(spawnMessage(),
    { ...SPAWN_REQUESTER, ticket: "TEST-1", profile: null, copyTimeLeft: () => 15_000 - time.clock() });
  await entered.promise;
  let finished = false;
  void pending.then(() => { finished = true; });
  time.advanceTo(8_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(finished, true, "the profile wait must leave time for removal");
  assert.partialDeepStrictEqual(await pending, { type: "error", message: "profile-busy", dispatch: "not dispatched" });
  assert.deepEqual(harness.dispatcher.actions, ["lane.copy", "lane.copy"]);
  assert.equal((harness.dispatcher.payloads[1] as { op: string }).op, "remove");
});

for (const stage of ["first", "second"] as const) {
  for (const outcome of ["slow", "unreadable", "cancelled"] as const) {
    void test(`${stage} profile read ${outcome}`, { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
      const time = manualSpawnTime();
      if (outcome === "slow") context.mock.method(AbortSignal, "timeout", (delayMs: number) => {
        const controller = new AbortController();
        time.timer(() => controller.abort(), delayMs);
        return controller.signal;
      });
      const entered = Promise.withResolvers<void>();
      const reading = Promise.withResolvers<Awaited<ReturnType<import("@cairn/corpus-core/agent-profile").AgentProfileStore["approved"]>>>();
      const diagnostics: string[] = [];
      const startDiagnostics: string[] = [];
      const read = createSpawnProfileReader({ approved: () => { entered.resolve(); return reading.promise; } }, error => diagnostics.push(String(error)));
      const harness = spawnHarness(SPAWN_NODE_ID, { ...time, ...(stage === "second" ? { readSpawnProfile: read } : {}) });
      harness.dispatcher.onDispatch = action => { if (action === "agent.start") harness.records.emit(harness.observation()); };
      const cancel = new AbortController();
      const requester = { ...SPAWN_REQUESTER, profile: null, signal: cancel.signal,
        ...(stage === "first" ? { readApprovedProfile: read } : {}) };
      const pending = remoteStartHandler(harness, time, undefined, message => startDiagnostics.push(message)).handleClientMessage(spawnMessage(), requester);
      await entered.promise;
      time.advanceTo(2_500);
      if (outcome === "slow") reading.resolve({ head: { hostId: "host", epoch: null, revision: null }, revision: null });
      else if (outcome === "unreadable") reading.reject(new Error("read failed"));
      else cancel.abort();
      const result = await pending;
      assert.deepEqual(diagnostics, outcome === "unreadable" ? ["Error: read failed"] : []);
      assert.deepEqual(startDiagnostics, []);
      if (outcome === "slow") {
        assert.equal(result.type, "agent.spawned");
        assert.ok(harness.dispatcher.actions.includes("agent.start"));
      } else {
        assert.partialDeepStrictEqual(result, { type: "error", message: outcome === "unreadable" ? "profile-unverified" : "profile-busy", dispatch: "not dispatched" });
        assert.deepEqual(harness.dispatcher.actions, []);
      }
    });
  }
}

void test("a first profile read that reaches its deadline creates nothing", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const time = manualSpawnTime();
  const entered = Promise.withResolvers<void>();
  const diagnostics: string[] = [];
  const harness = spawnHarness(SPAWN_NODE_ID, time);
  const read = createSpawnProfileReader({ approved: () => { entered.resolve(); return new Promise(() => undefined); } }, () => undefined);
  const pending = remoteStartHandler(harness, time, undefined, message => diagnostics.push(message)).handleClientMessage(spawnMessage(), { ...SPAWN_REQUESTER, readApprovedProfile: read });
  await entered.promise;
  time.advanceTo(REMOTE_START_TIMEOUT_MS);
  assert.partialDeepStrictEqual(await pending, { type: "error", message: "profile-busy", dispatch: "not dispatched" });
  assert.deepEqual(diagnostics, [`Start on ${SPAWN_NODE_ID} refused: profile read busy`]);
  assert.deepEqual(harness.dispatcher.actions, []);
});

function remoteStartHandler(
  harness: SpawnHarness,
  time: ManualSpawnTime,
  delay?: (delayMs: number) => Promise<void>,
  onDiagnostic?: (message: string) => void,
): SpawnHandler {
  return new SpawnHandler({ accountRefusalFor: () => undefined, resumeFor: () => true,
    machines: { isConnected: () => true },
    port: harness.port,
    readStartAttempt: (nodeId, id, revoke) => harness.port.recoverAttempt(nodeId, id, revoke),
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
    parentRoster: () => [{
      nodeId: SPAWN_NODE_ID,
      agentId: "parent-agent",
      name: "parent-orch",
      parentAgentId: null,
      role: "orchestrator",
    }],
    startTimeoutMs: REMOTE_START_TIMEOUT_MS,
    readinessTimeoutMs: REMOTE_READINESS_TIMEOUT_MS,
    daemonCallTimeoutMs: REMOTE_DAEMON_CALL_TIMEOUT_MS,
    clock: time.clock,
    timer: time.timer,
    ...(onDiagnostic === undefined ? {} : { onDiagnostic }),
    ...(delay ? { delay } : {}),
  });
}

async function untilDispatched(harness: SpawnHarness, action: "agent.start"): Promise<void> {
  while (!harness.dispatcher.actions.includes(action)) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

void test("spawn retries an unknown remote readiness reply and starts", async () => {
  const time = manualSpawnTime();
  const harness = spawnHarness(SPAWN_NODE_ID, time);
  harness.dispatcher.queue("pane.readiness", { outcome: "unknown" });
  harness.dispatcher.queue("pane.readiness", { outcome: "ok", result: { ready: true } });
  harness.dispatcher.onDispatch = (action) => {
    if (action === "agent.start") harness.records.emit(harness.observation({ role: "director" }));
  };

  const response = await remoteStartHandler(harness, time, (delayMs) => {
    time.advanceTo(time.clock() + delayMs);
    return Promise.resolve();
  }).handleClientMessage(spawnMessage(), SPAWN_REQUESTER);

  assert.equal(response.type, "agent.spawned", JSON.stringify(response));
  assert.equal(response.role, "director");
  assert.equal(harness.dispatcher.actions.filter((action) => action === "pane.readiness").length, 2);
});

void test("readiness retries a stale fence using offered capabilities", async () => {
  const harness = spawnHarness();
  const pane = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, SPAWN_REQUESTER);
  harness.capabilities.clear();
  harness.dispatcher.queue("pane.readiness", { outcome: "refused", reason: { code: "stale-fence" } });
  assert.deepEqual(await harness.port.isPaneReady(SPAWN_NODE_ID, pane, SPAWN_REQUESTER), { kind: "ready" });
  assert.deepEqual(harness.dispatcher.actions, ["workspace.create", "pane.readiness", "pane.readiness"]);
});

void test("spawn error frames identify sent failures and both local refusal paths", async () => {
  for (const [action, caseName, expected] of [
    ["workspace.create", "connector refused", "request=spawn-request-1"],
    ["pane.readiness", "connector refused", "request=spawn-request-2"],
    ["agent.start", "sent timeout", "request=spawn-request-3"],
    ["workspace.create", "local dispatcher refusal", "not dispatched"],
    ["workspace.create", "local authority refusal", "not dispatched"],
  ] as const) {
    const time = manualSpawnTime();
    const harness = spawnHarness(SPAWN_NODE_ID, { ...time,
      ...(caseName === "local authority refusal" ? { managedStartRefusal: () => "source-held" as const } : {}) });
    if (caseName === "sent timeout") harness.dispatcher.pause(action);
    else harness.dispatcher.queue(action, { outcome: "refused", reason: { code: "daemon-refused" },
      ...(caseName === "local dispatcher refusal" ? { cause: "send-failed" } : {}) });
    const response = remoteStartHandler(harness, time).handleClientMessage(spawnMessage(), SPAWN_REQUESTER);
    if (caseName === "sent timeout") {
      await untilDispatched(harness, "agent.start");
      time.advanceTo(REMOTE_START_TIMEOUT_MS);
    }
    const error = await response;
    assert.equal(error.type, "error", caseName);
    assert.ok(error.message.includes(`(${expected})`), error.message);
    if (expected === "not dispatched") assert.doesNotMatch(error.message, /request=spawn-request-/u);
    harness.dispatcher.resume(action);
  }
});

void test("a local readiness refusal drops the earlier probe request ID", async () => {
  const time = manualSpawnTime();
  const harness = spawnHarness(SPAWN_NODE_ID, time);
  harness.dispatcher.queue("pane.readiness", { outcome: "ok", result: { ready: false } });
  harness.dispatcher.queue("pane.readiness", { outcome: "refused", reason: "send-failed", cause: "send-failed" });
  const response = await remoteStartHandler(harness, time, () => Promise.resolve())
    .handleClientMessage(spawnMessage(), SPAWN_REQUESTER);

  assert.equal(response.type, "error");
  assert.equal(response.dispatch, "not dispatched");
  assert.doesNotMatch(response.message, /request=spawn-request-2/u);
  assert.deepEqual(harness.dispatcher.actions,
    ["workspace.create", "pane.readiness", "pane.readiness", "pane.occupancy", "pane.close"]);
});

void test("acknowledged create and start keep their request IDs when reservation writes fail", async () => {
  const saveFailed = () => { throw new ReservationRefused("Lane reservation storage unavailable"); };
  const dispatches: Array<string | undefined> = [];
  for (const operation of ["bind", "delivered"] as const) {
    const harness = spawnHarness();
    harness.capabilities.add("agent.start.attempt");
    const reservation: LaneReservation = {
      id: "attempt-1", dispatched: () => true, beforeCreate: () => undefined, createNotSent: () => undefined,
      bind: () => undefined, beforeStart: () => undefined, delivered: () => undefined, canClose: () => false,
      closed: () => undefined, failure: () => undefined, finish: () => undefined, [operation]: saveFailed,
    };
    const requester = { ...SPAWN_REQUESTER, reservation };
    const result = operation === "bind" ? harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester)
      : harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester).then(pane =>
        harness.port.startAgent(SPAWN_NODE_ID, pane, startOptions(), requester));
    await assert.rejects(result, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Lane reservation storage unavailable/u);
      dispatches.push(error instanceof SpawnAdapterFailure ? error.dispatch : undefined);
      return true;
    });
    assert.deepEqual(harness.dispatcher.actions, operation === "bind" ? ["workspace.create"] : ["workspace.create", "agent.start"]);
  }
  assert.deepEqual(dispatches, ["request=spawn-request-1", "request=spawn-request-2"]);
});

void test("cleanup cannot send a close after its caller reports it unsent", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const time = manualSpawnTime();
  const closeWaiting = Promise.withResolvers<void>();
  const harness = spawnHarness(SPAWN_NODE_ID, { ...time, callDeadlineMs: REMOTE_START_TIMEOUT_MS,
    timer: (callback, delayMs) => {
      if (harness.dispatcher.actions.at(-1) === "agent.start") closeWaiting.resolve();
      return time.timer(callback, delayMs);
    },
  });
  harness.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "gateway-unreachable" } });
  harness.dispatcher.onDispatch = action => {
    if (action === "agent.start") harness.authority.credentialGenerationChanged([SPAWN_NODE_ID]);
  };
  const pending = remoteStartHandler(harness, time).handleClientMessage(spawnMessage(), SPAWN_REQUESTER);
  await closeWaiting.promise;
  time.advanceTo(REMOTE_DAEMON_CALL_TIMEOUT_MS);
  assert.partialDeepStrictEqual(await pending, { type: "error", dispatch: "agent.start request=spawn-request-3, pane.close not dispatched" });

  const ack = harness.authority.fenceAcknowledged(SPAWN_NODE_ID, harness.currentLeg(), {
    type: "connector.fence.ack", fence: harness.authority.announcedFence(SPAWN_NODE_ID),
    legId: "spawn-leg", daemonGeneration: 1,
  });
  assert.equal(ack.accepted, true);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(harness.dispatcher.actions, ["workspace.create", "pane.readiness", "agent.start"]);
});

void test("a readiness probe without enough budget closes the empty pane and keeps the last sent ID", async () => {
  const time = manualSpawnTime();
  const harness = spawnHarness(SPAWN_NODE_ID, { ...time, createdEntryLifetimeMs: REMOTE_START_TIMEOUT_MS });
  harness.dispatcher.queue("pane.readiness", { outcome: "ok", result: { ready: false } });
  harness.dispatcher.queue("pane.readiness", { outcome: "refused", reason: "budget-exhausted", cause: "budget-exhausted" });

  let lastProbeBudget: number | undefined;
  harness.dispatcher.onDispatch = (action) => {
    if (action === "pane.readiness") lastProbeBudget = harness.dispatcher.deadlines.at(-1)?.remainingMs();
  };
  const response = await remoteStartHandler(harness, time, () => {
    time.advanceTo(time.clock() === 0 ? REMOTE_READINESS_TIMEOUT_MS - 1 : REMOTE_READINESS_TIMEOUT_MS);
    return Promise.resolve();
  }).handleClientMessage(spawnMessage(), SPAWN_REQUESTER);

  assert.deepEqual(harness.dispatcher.actions,
    ["workspace.create", "pane.readiness", "pane.readiness", "pane.occupancy", "pane.close"]);
  assert.equal(lastProbeBudget, 1);
  assert.partialDeepStrictEqual(response, {
    type: "error",
    message: `The shell on ${SPAWN_NODE_ID} took too long to start. (request=spawn-request-2)`,
  });
});

for (const exit of ["connector budget", "local capped budget", "probe deadline", "overall deadline"] as const) {
  void test(`readiness handles ${exit} within the overall budget and closes an empty pane at exhaustion`, { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
    const time = manualSpawnTime();
    const port = spawnHarness(SPAWN_NODE_ID, { ...time, createdEntryLifetimeMs: REMOTE_START_TIMEOUT_MS });
    const probeEntered = Promise.withResolvers<void>();
    let probeCount = 0;
    const closed: string[] = [];
    port.dispatcher.onDispatch = (action) => {
      if (action === "pane.readiness" && ++probeCount === 1) probeEntered.resolve();
    };
    if (exit === "connector budget") {
      port.dispatcher.queue("pane.readiness", { outcome: "refused", reason: { code: "budget-expired" } });
    } else if (exit === "local capped budget") {
      port.dispatcher.queue("pane.readiness", { outcome: "refused", reason: "budget-exhausted", cause: "budget-exhausted" });
    } else {
      port.dispatcher.pause("pane.readiness");
      if (exit === "probe deadline") port.dispatcher.queue("pane.readiness", { outcome: "unknown", cause: "deadline" });
    }
    if (exit !== "overall deadline") port.dispatcher.queue("pane.readiness", { outcome: "ok", result: { ready: false } });
    const result = remoteStartHandler(port, time, () => {
      if (exit === "probe deadline") port.dispatcher.resume("pane.readiness");
      time.advanceTo(Math.max(time.clock(), probeCount === 1 ? REMOTE_READINESS_TIMEOUT_MS - 1 : REMOTE_READINESS_TIMEOUT_MS));
      return Promise.resolve();
    }).handleClientMessage(spawnMessage(), { ...SPAWN_REQUESTER, onPaneClosed: pane => closed.push(pane.paneId) });
    await probeEntered.promise;
    if (exit === "probe deadline") {
      time.advanceTo(5_000);
      await new Promise<void>(resolve => setImmediate(resolve));
      if (probeCount === 1) time.advanceTo(REMOTE_READINESS_TIMEOUT_MS);
    }
    if (exit === "overall deadline") time.advanceTo(REMOTE_READINESS_TIMEOUT_MS);
    const response = await result;
    port.dispatcher.resume("pane.readiness");
    assert.equal(probeCount, exit === "overall deadline" ? 1 : 2);
    assert.deepEqual(port.dispatcher.actions.slice(-2), ["pane.occupancy", "pane.close"]);
    assert.deepEqual(closed, ["pane-1"]);
    assert.partialDeepStrictEqual(response, { type: "error", message: `The shell on ${SPAWN_NODE_ID} took too long to start. (request=spawn-request-${probeCount + 1})` });
  });
}

for (const stage of ["readiness", "resume"] as const) {
  void test(`${stage} failure keeps the failed close request ID`, { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
    const time = manualSpawnTime();
    const port = spawnHarness(SPAWN_NODE_ID, { ...time, createdEntryLifetimeMs: REMOTE_START_TIMEOUT_MS });
    if (stage === "readiness") port.dispatcher.queue("pane.readiness", { outcome: "ok", result: { ready: false } });
    else port.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "session-not-found" } });
    port.dispatcher.queue("pane.close", { outcome: "refused", reason: { code: "daemon-refused" } });
    const response = await remoteStartHandler(port, time, () => {
      time.advanceTo(REMOTE_READINESS_TIMEOUT_MS);
      return Promise.resolve();
    }).handleClientMessage(spawnMessage(), SPAWN_REQUESTER);
    assert.equal(response.type, "error");
    assert.match(response.message, /pane\.close refused: .*\(request=spawn-request-4\)/u);
    assert.equal(response.dispatch, `${stage === "resume" ? "agent.start request=spawn-request-3" : "pane.readiness request=spawn-request-2"}, pane.close request=spawn-request-4`);
  });
}

function managedProfileSpawn(context: TestContext, approved: boolean, saved: Readonly<{ path?: string; oneShot?: true; onboarding?: OnboardingClaim; startId?: string; pool?: LaneReservations; read?: ReadSpawnProfile }> = {}) {
  const route = { label: "Own login", revision: "a".repeat(64) };
  const profile = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: route.revision };
  const time = manualSpawnTime();
  const pool = saved.pool ?? LaneReservations.open(saved.path ?? ":memory:", undefined, () => assert.fail("No capacity reading is needed"));
  if (saved.pool === undefined) context.after(() => pool.close());
  const harness = spawnHarness(SPAWN_NODE_ID, { ...time, managedRouteFor: () => route,
    protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN, readSpawnProfile: saved.read ?? (() => Promise.resolve(approved ? profile : "unavailable")) });
  harness.capabilities.add("agent.start.attempt");
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port, reservations: pool,
    startTimeoutMs: REMOTE_START_TIMEOUT_MS, readinessTimeoutMs: REMOTE_READINESS_TIMEOUT_MS, daemonCallTimeoutMs: REMOTE_DAEMON_CALL_TIMEOUT_MS,
    directoryResolver: { resolve: () => Promise.resolve({ absolutePath: WORKING_DIRECTORY }) }, placement: { nodes: () => [SPAWN_NODE_ID],
      read: () => ({ leg: harness.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) }, clock: time.clock, timer: time.timer });
  const { type, nodeId, ...message } = spawnMessage();
  void type;
  const startId = saved.startId ?? "14a3b319-dded-49aa-b61e-47eca196ffcc";
  const confirmation = { nodeId, startId, kind: message.kind, route };
  const placement = { version: "1", mode: "explicit", nodeId, startId } as const;
  const request = { ...message, type: "agent.spawn.managed", parentAgentId: null, workingDirectory: ".",
    placement: { ...placement, confirmation },
  } as const;
  const requester = { ...SPAWN_REQUESTER, admissionOwner: "browser:operator", profile: { harness: message.kind, identity: profile },
    ...(saved.oneShot === undefined ? {} : { oneShot: saved.oneShot }),
    ...(saved.onboarding === undefined ? {} : { onboarding: saved.onboarding }) };
  return { harness, pool, launch: (offer = true) => handler.handleManagedMessage(
    offer ? request : { ...request, placement }, requester, undefined, undefined, true) };
}

void test("a Gemini start from a machine's form names no route, new or resumed, on either route", async () => {
  const rows = (["none", "gateway"] as const).flatMap(route => ([undefined, "22222222-2222-4222-8222-222222222222"] as const).map(resumed => [route, resumed] as const));
  for (const [route, resumeSessionId] of rows) {
    const name = `${route} ${resumeSessionId ?? "new"}`;
    const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN,
      managedRouteFor: () => route === "none" ? undefined : { label: "Gemini gateway", revision: "a".repeat(64) },
      geminiRouteFor: () => route === "none" ? { route: "none" } : { route: "configured", label: "Gemini gateway" } });
    // The refusal ends the start at once; what was sent is all this reads.
    harness.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "source-held", cause: "enough" } });
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port,
      resumeFor: () => true, directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, parentRoster: () => [{ nodeId: SPAWN_NODE_ID, agentId: "parent-agent",
        name: "parent-orch", parentAgentId: null, role: "orchestrator" }],
      startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
    await handler.handleClientMessage({ ...spawnMessage(), kind: "gemini", args: [],
      ...(resumeSessionId === undefined ? {} : { resumeSessionId }) }, { ...SPAWN_REQUESTER, profile: null, profileException: "gemini" });
    const sent = harness.dispatcher.payloads[harness.dispatcher.actions.indexOf("agent.start")] as Readonly<{ expectedRoute?: unknown }> | undefined;
    assert.ok(sent !== undefined, `${name}: the start was sent`);
    assert.equal(sent.expectedRoute, undefined, name);
  }
});

void test("a browser profile refusal keeps the reservation outcome when the create lacked a receipt", async context => {
  const { harness, launch } = managedProfileSpawn(context, true);
  const result = await launch();
  assert.deepEqual(harness.dispatcher.actions, ["workspace.create"]);
  assert.partialDeepStrictEqual(harness.diagnostics, [{ kind: "retained-orphan", paneId: "pane-1" }]);
  assert.partialDeepStrictEqual(result, { type: "agent.spawn.placement", status: "consumed", nodeId: SPAWN_NODE_ID });
});

void test("a second managed onboarding start is refused as reusable and starts nothing", async context => {
  const onboarding = { repository: "owner/name", newestPullRequest: null };
  const first = managedProfileSpawn(context, true, { onboarding });
  await first.launch();
  const second = managedProfileSpawn(context, true, { onboarding, pool: first.pool, startId: "24a3b319-dded-49aa-b61e-47eca196ffcc" });
  assert.partialDeepStrictEqual(await second.launch(),
    { type: "agent.spawn.placement", status: "reusable", nodeId: SPAWN_NODE_ID, message: "Onboarding already started" });
  assert.deepEqual(second.harness.dispatcher.actions, []);
});

void test("a spawn requester's oneShot reaches the saved row through the real handler and create, and is absent when unset", async context => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-one-shot-spawn-"));
  try {
    for (const oneShot of [true, undefined] as const) {
      const databasePath = join(folder, `${String(oneShot)}.sqlite`);
      const { harness, launch } = managedProfileSpawn(context, true, { path: databasePath, ...(oneShot === undefined ? {} : { oneShot }) });
      await launch();
      assert.deepEqual(harness.dispatcher.actions, ["workspace.create"]);
      const database = new DatabaseSync(databasePath, { readOnly: true });
      try {
        const states = database.prepare("SELECT state FROM lane_attempts").all().map(row => JSON.parse(String(row.state)) as Record<string, unknown>);
        assert.equal(states.length, 1);
        assert.equal(states[0]?.oneShot, oneShot);
        assert.equal("oneShot" in states[0]!, oneShot !== undefined);
      } finally {
        database.close();
      }
    }
  } finally {
    // Windows can remove the folder only after the fixtures close their reservation pools.
    context.after(async () => { await rm(folder, { recursive: true, force: true }); });
  }
});

void test("an unmanaged unticketed start persists oneShot without a capacity policy", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-unmanaged-one-shot-"));
  const databasePath = join(folder, "lanes.sqlite");
  const reservations = LaneReservations.open(databasePath, undefined, () => assert.fail("Capacity policy is disabled"));
  context.after(async () => {
    reservations.close();
    await rm(folder, { recursive: true, force: true });
  });
  const harness = spawnHarness();
  harness.capabilities.add("agent.start.attempt");
  harness.dispatcher.onDispatch = (action) => {
    if (action === "agent.start") harness.records.emit(harness.observation());
  };
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    port: harness.port,
    reservations,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
    startTimeoutMs: REMOTE_START_TIMEOUT_MS,
    readinessTimeoutMs: REMOTE_READINESS_TIMEOUT_MS,
    daemonCallTimeoutMs: REMOTE_DAEMON_CALL_TIMEOUT_MS,
  });
  const request = { ...spawnMessage(), parentAgentId: null };
  const started = await spawn.handleClientMessage(request, {
    ...SPAWN_REQUESTER,
    admissionOwner: "node:operator",
    oneShot: true,
  });
  assert.equal(started.type, "agent.spawned", JSON.stringify(started));
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = database.prepare("SELECT state FROM lane_attempts WHERE request_id = ?").get(request.requestId);
    assert.ok(row, "a successful one-shot start must have a persisted attempt");
    const savedAttempt: unknown = JSON.parse(String(row.state));
    assert.partialDeepStrictEqual(savedAttempt, { oneShot: true });
  } finally {
    database.close();
  }
});

void test("a local profile refusal leaves the browser start ID retryable", async context => {
  const { harness, launch } = managedProfileSpawn(context, false);
  assert.partialDeepStrictEqual(await launch(), { type: "agent.spawn.placement", status: "reusable", nodeId: SPAWN_NODE_ID });
  assert.partialDeepStrictEqual(await launch(false), { type: "agent.spawn.placement", status: "confirm" });
  assert.deepEqual(harness.dispatcher.actions, []);
});

void test("a busy second profile read releases the managed reservation", async context => {
  const { harness, launch } = managedProfileSpawn(context, false, { read: () => Promise.resolve("busy") });
  assert.partialDeepStrictEqual(await launch(), { type: "agent.spawn.placement", status: "reusable", message: "profile-busy (not dispatched)" });
  assert.partialDeepStrictEqual(await launch(false), { type: "agent.spawn.placement", status: "confirm" });
  assert.deepEqual(harness.dispatcher.actions, []);
});

void test("profile refusal frames keep the bare code and report dispatch separately", async () => {
  for (const dispatched of [true, false]) {
    const time = manualSpawnTime();
    const harness = spawnHarness(SPAWN_NODE_ID, {
      ...time,
      ...(dispatched ? {} : { readSpawnProfile: () => Promise.resolve("unavailable" as const) }),
    });
    if (dispatched) harness.dispatcher.queue("workspace.create", { outcome: "refused", reason: { code: "profile-unverified" } });
    const response = await remoteStartHandler(harness, time).handleClientMessage(spawnMessage(), { ...SPAWN_REQUESTER, profile: null });

    assert.partialDeepStrictEqual(parseServerMessage(response), {
      type: "error", fieldPath: "profile", message: "profile-unverified",
      dispatch: dispatched ? "request=spawn-request-1" : "not dispatched",
    });
    assert.deepEqual(harness.dispatcher.actions, dispatched ? ["workspace.create"] : []);
  }
});

void test("gateway refusal and failed close each name their action request", async () => {
  for (const closeFailure of ["refused", "timed out"] as const) {
    const time = manualSpawnTime();
    const harness = spawnHarness(SPAWN_NODE_ID, time);
    harness.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "gateway-unreachable" } });
    const closeDispatched = Promise.withResolvers<void>();
    if (closeFailure === "refused") {
      harness.dispatcher.queue("pane.close", { outcome: "refused", reason: { code: "daemon-refused" } });
    } else {
      harness.dispatcher.pause("pane.close");
      harness.dispatcher.onDispatch = (action) => {
        if (action === "pane.close") closeDispatched.resolve();
      };
    }

    const pending = remoteStartHandler(harness, time).handleClientMessage(spawnMessage(), SPAWN_REQUESTER);
    if (closeFailure === "timed out") {
      await closeDispatched.promise;
      time.advanceTo(REMOTE_DAEMON_CALL_TIMEOUT_MS);
    }
    const response = await pending;
    harness.dispatcher.resume("pane.close");

    assert.equal(response.type, "error", closeFailure);
    assert.equal(response.daemonCode, undefined, closeFailure);
    assert.match(response.message, /Model gateway unreachable \(agent\.start request=spawn-request-3\)/u, closeFailure);
    const closeDiagnostic = closeFailure === "refused"
      ? /pane\.close refused: .*\(request=spawn-request-4\)/u
      : /pane\.close timed out after .*\(request=spawn-request-4\)/u;
    assert.match(response.message, closeDiagnostic, closeFailure);
  }
});

void test("spawn refusals before connector send identify the unsent action", async () => {
  for (const stage of ["create workspace recheck", "create placement", "readiness ownership", "start workspace recheck", "start placement"] as const) {
    const time = manualSpawnTime();
    const harness = spawnHarness(SPAWN_NODE_ID, time);
    let workspaceChecks = 0;
    let placementChecks = 0;
    const response = await remoteStartHandler(harness, time).handleClientMessage(spawnMessage(), {
      ...SPAWN_REQUESTER,
      recheckWorkspace: () => {
        workspaceChecks += 1;
        if (stage === "create workspace recheck" || (stage === "start workspace recheck" && workspaceChecks === 2)) {
          throw new Error("Workspace unavailable");
        }
        return Promise.resolve();
      },
      checkPlacement: () => {
        placementChecks += 1;
        if (stage === "create placement" || (stage === "start placement" && placementChecks === 2)) {
          throw new ReservationRefused("Placement changed");
        }
      },
      onPaneCreated: () => {
        if (stage === "readiness ownership") harness.replaceLeg();
      },
    });

    assert.equal(response.type, "error", stage);
    assert.match(response.message, /\(not dispatched\)/u, stage);
    assert.doesNotMatch(response.message, /request=spawn-request-/u, stage);
    assert.equal(harness.dispatcher.actions.includes("agent.start"), false, stage);
  }
});

void test("a closed leg ends spawn without retrying readiness", async () => {
  const time = manualSpawnTime();
  const harness = spawnHarness(SPAWN_NODE_ID, time);
  harness.dispatcher.queue("pane.readiness", { outcome: "unknown", cause: "leg-closed" });

  const response = await remoteStartHandler(harness, time, () => {
    assert.fail("a closed leg must not wait for a retry");
  }).handleClientMessage(spawnMessage(), SPAWN_REQUESTER);

  assert.equal(response.type, "error");
  assert.match(response.message, /pane\.readiness unknown: leg-closed/u);
  assert.equal(harness.dispatcher.actions.filter((action) => action === "pane.readiness").length, 1);
});

void test("a remote agent.start that settles after the daemon call timeout but before the start timeout succeeds; red: budget-expired", async () => {
  const time = manualSpawnTime();
  const harness = spawnHarness(SPAWN_NODE_ID, {
    callDeadlineMs: REMOTE_DAEMON_CALL_TIMEOUT_MS,
    createdEntryLifetimeMs: REMOTE_START_TIMEOUT_MS,
    clock: time.clock,
    timer: time.timer,
  });
  harness.dispatcher.pause("agent.start");
  harness.dispatcher.enforceBudget("agent.start");
  const response = remoteStartHandler(harness, time).handleClientMessage(spawnMessage(), SPAWN_REQUESTER);
  await untilDispatched(harness, "agent.start");

  time.advanceTo(REMOTE_DAEMON_CALL_TIMEOUT_MS + 20_000);
  harness.records.emit(harness.observation());
  harness.dispatcher.resume("agent.start");

  const settled = await response;
  assert.equal(settled.type, "agent.spawned", JSON.stringify(settled));
});

void test("a remote agent.start still settles once as expired when the start timeout passes", async () => {
  const time = manualSpawnTime();
  const harness = spawnHarness(SPAWN_NODE_ID, {
    callDeadlineMs: REMOTE_DAEMON_CALL_TIMEOUT_MS,
    createdEntryLifetimeMs: REMOTE_START_TIMEOUT_MS,
    clock: time.clock,
    timer: time.timer,
  });
  harness.dispatcher.pause("agent.start");
  harness.dispatcher.enforceBudget("agent.start");
  const response = remoteStartHandler(harness, time).handleClientMessage(spawnMessage(), SPAWN_REQUESTER);
  await untilDispatched(harness, "agent.start");
  const startDeadline = harness.dispatcher.deadlines[harness.dispatcher.actions.indexOf("agent.start")];

  time.advanceTo(REMOTE_START_TIMEOUT_MS);
  const settled = await response;
  harness.dispatcher.resume("agent.start");

  assert.equal(startDeadline?.expired(), true);
  assert.equal(settled.type, "error");
  assert.match(
    settled.type === "error" ? settled.message : "",
    /timed out within the 60000ms spawn budget; start still pending, so pane pane-1 was left open/u,
  );
  assert.equal(harness.dispatcher.actions.filter((action) => action === "agent.start").length, 1);
  assert.equal(harness.dispatcher.actions.includes("pane.close"), false);
});

void test("a start timeout above the connector budget ceiling still spawns, and agent.start crosses the wire within the ceiling; red: budget-too-large", async () => {
  const harness = await realFleetSpawnHarness({ maxActionBudgetMilliseconds: 60_000 });
  try {
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
      machines: { isConnected: () => true },
      port: harness.port,
      directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
      startTimeoutMs: 120_000,
      readinessTimeoutMs: 60_000,
      daemonCallTimeoutMs: 10_000,
      parentRoster: () => [{
        nodeId: SPAWN_NODE_ID,
        agentId: "parent-agent",
        name: "parent-orch",
        parentAgentId: null,
        role: "orchestrator",
      }],
    });
    harness.daemon.onStart = () => harness.feed.emitStarted();
    const started = await handler.handleClientMessage(spawnMessage(), SPAWN_REQUESTER);
    assert.equal(started.type, "agent.spawned", JSON.stringify(started));
    const startBudgetMs = harness.daemon.startBudgetMs;
    assert.ok(
      startBudgetMs !== undefined && startBudgetMs > 0 && startBudgetMs <= 60_000,
      `agent.start budget ${String(startBudgetMs)} ms`,
    );
  } finally {
    await harness.stop();
  }
});

void test("a bound Node version refusal reaches the spawn caller without an orphan", async () => {
  const harness = spawnHarness();
  harness.dispatcher.queue("workspace.create", {
    outcome: "refused", reason: { code: "node-version-unavailable", requiredNodeVersion: "22.23.4" },
  });
  await assert.rejects(harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, SPAWN_REQUESTER),
    (error: unknown) => error instanceof SpawnAdapterFailure && /Node 22\.23\.4 is not installed/u.test(error.message));
  assert.deepEqual(harness.dispatcher.actions, ["workspace.create"]);
  assert.deepEqual(harness.diagnostics, []);
  assert.equal(harness.port.trackedCount(), 0);
  assert.deepEqual(harness.authority.inspect(SPAWN_NODE_ID).provenPaneIds, []);
});

void test("start refusals with either product name show Harborwall", async () => {
  for (const [former, current] of [
    ["Cairn can't read this agent's permission mode", "Harborwall can't read this agent's permission mode"],
    ["Could not read connector.githubForAgentsWithoutRepository from the Cairn config.", "Could not read connector.githubForAgentsWithoutRepository from the Harborwall config."],
    ["Cairn could not write agy's gateway settings.", "Harborwall could not write agy's gateway settings."],
    ["Update Cairn to use this agy version.", "Update Harborwall to use this agy version."],
    ["Resume it in Cairn Web", "Resume it in Harborwall Web"],
    ["Launch it in Cairn Web", "Launch it in Harborwall Web"],
    ["Paid conversation: resume it in Cairn Web", "Paid conversation: resume it in Harborwall Web"],
    ["Grok conversation: resume it in Cairn Web", "Grok conversation: resume it in Harborwall Web"],
    ["Cairn could not open the paid key's port.", "Harborwall could not open the paid key's port."],
    ["Cairn could not open the Grok account's port.", "Harborwall could not open the Grok account's port."],
  ] as const) {
    for (const cause of [former, current]) {
      const harness = spawnHarness();
      harness.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "launch-precondition-failed", cause } });
      const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port,
        directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
      const response = await handler.handleClientMessage({ ...spawnMessage(), parentAgentId: null }, SPAWN_REQUESTER);
      assert.equal(response.type, "error", cause);
      assert.ok(response.message.includes(current), response.message);
      assert.equal(harness.dispatcher.actions.at(-1), "pane.close", cause);
    }
  }
});

void test("every Gemini gateway refusal reaches the spawn caller as its sentence alone", async () => {
  for (const [reason, sentence] of Object.entries(GEMINI_GATEWAY_REFUSALS)) {
    const harness = spawnHarness();
    const neverOpened = reason === "agy-never-opened";
    harness.dispatcher.queue("agent.start", { outcome: "refused",
      reason: { code: neverOpened ? "gemini-never-opened" : "gateway-unreachable", cause: sentence as StartRefusalCause } });
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port,
      directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
    const response = await handler.handleClientMessage({ ...spawnMessage(), kind: "gemini", parentAgentId: null },
      { ...SPAWN_REQUESTER, profile: null, profileException: "gemini" });
    assert.equal(response.type === "error" ? response.message : response.type,
      neverOpened ? `agy was never opened on ${SPAWN_NODE_ID}; run agy once (request=spawn-request-3)`
        : reason === "agy-settings-unwritten" ? "Harborwall could not write agy's gateway settings."
          : reason === "agy-option-unsupported" ? "Update Harborwall to use this agy version." : sentence, reason);
    assert.equal(response.type === "error" ? response.daemonCode : undefined,
      neverOpened ? "gemini-never-opened" : GEMINI_REFUSED_FAILURE, reason);
    assert.equal(harness.dispatcher.actions.at(-1), "pane.close", reason);
  }
  const harness = spawnHarness();
  harness.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "gateway-unreachable", cause: "Update Harborwall to use this agy version." } });
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
  const response = await handler.handleClientMessage({ ...spawnMessage(), kind: "gemini", parentAgentId: null },
    { ...SPAWN_REQUESTER, profile: null, profileException: "gemini" });
  assert.equal(response.type === "error" ? response.message : response.type, "Update Harborwall to use this agy version.");
  assert.equal(response.type === "error" ? response.daemonCode : undefined, GEMINI_REFUSED_FAILURE);
});

void test("Gemini gateway refusal whose pane fails to close omits daemonCode", async () => {
  const harness = spawnHarness();
  harness.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "gateway-unreachable", cause: GEMINI_GATEWAY_REFUSALS["route-missing"] } });
  harness.dispatcher.queue("pane.close", { outcome: "refused", reason: { code: "not-found" } });
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
  const response = await handler.handleClientMessage({ ...spawnMessage(), kind: "gemini", parentAgentId: null },
    { ...SPAWN_REQUESTER, profile: null, profileException: "gemini" });
  assert.equal(response.type, "error");
  if (response.type === "error") {
    assert.equal(response.code, "spawn-failed");
    assert.equal(response.daemonCode, undefined);
    assert.match(response.message, /pane pane-1 is possibly live/u);
  }
});

void test("a gateway Gemini start with a lost answer is read back and never resent", async () => {
  const pane = { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" };
  for (const [name, settlement, start, line] of [
    ["revoked before typing", undefined, "revoked", "Gemini start was not sent\\."],
    ["no write", { kind: "no-write", attemptId: "attempt-agy" }, "consumed", "Gemini start was not sent\\."],
    ["typed", undefined, "consumed", "Gemini start is unconfirmed"],
    ["no attempt to read", undefined, "unread", "Gemini start is unconfirmed"],
    ["no route named", undefined, "machine", "Gemini start was not sent\\."],
    ["link replaced after the send", undefined, "relinked", "Gemini start was not sent\\."],
    ["start time spent", undefined, "late", "Gemini start was not sent\\."],
    ["resume on a machine whose new starts use their own sign-in", undefined, "resumed", "Gemini start was not sent\\."],
  ] as const) {
    const time = steppedTimers();
    const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN, clock: time.clock,
      managedRouteFor: () => ({ label: "Gemini gateway", revision: "fixture" }),
      geminiRouteFor: () => start === "resumed" ? { route: "none" } : { route: "configured", label: "Gemini gateway" } });
    for (const capabilities of [harness.capabilities, harness.offered]) capabilities.add("agent.start.attempt");
    const reservation: LaneReservation = {
      id: "attempt-agy", dispatched: () => true, beforeCreate: () => undefined, createNotSent: () => undefined,
      bind: () => undefined, beforeStart: () => undefined, delivered: () => undefined,
      canClose: () => false, closed: () => undefined, finish: () => undefined, failure: () => undefined,
    };
    const route = { label: "Gemini gateway", revision: "fixture" } as const;
    const requester: SpawnRequester = { ...SPAWN_REQUESTER, profile: null, profileException: "gemini",
      ...(start === "unread" ? {} : { reservation }), ...(start === "machine" || start === "resumed" ? {} : { expectedRoute: { kind: "gemini" as const, route } }) };
    const created = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
    harness.dispatcher.queue("agent.start", { outcome: "unknown", cause: "reply" } as never);
    harness.dispatcher.onDispatch = (action) => {
      if (action !== "agent.start") return;
      if (start === "relinked") harness.replaceLeg();
      if (start === "late") time.stepTo(TEST_HANG_CEILING_MILLISECONDS * 2);
    };
    harness.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: {
      kind: "bound", pane, start: start === "machine" || start === "relinked" || start === "late" || start === "resumed" ? "revoked" : start, ...(settlement === undefined ? {} : { settlement, refusal: "daemon-refused" }),
    } });
    harness.dispatcher.queue("pane.occupancy", { outcome: "ok", result: { status: "empty", agentRecord: "absent" } });
    await assert.rejects(harness.port.startAgent(SPAWN_NODE_ID, created, { ...startOptions(), kind: "gemini", args: [],
      deadlineMs: TEST_HANG_CEILING_MILLISECONDS,
      ...(start === "resumed" ? { resumeSessionId: "22222222-2222-4222-8222-222222222222" } : {}) },
      requester), { message: new RegExp(`^${line} `, "u") }, name);
    assert.equal(harness.dispatcher.actions.filter(action => action === "agent.start").length, 1, name);
    const readAt = harness.dispatcher.actions.indexOf("agent.start.attempt");
    assert.deepEqual(harness.dispatcher.payloads[readAt], start === "unread" ? undefined : { attemptId: "attempt-agy", revoke: true }, name);
  }
});

void test("a Muse start with a lost answer is read back and never resent", async () => {
  const pane = { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" };
  for (const [start, line] of [["revoked", "Muse start was not sent\\."], ["consumed", "Muse start is unconfirmed"]] as const) {
    const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN,
      managedRouteFor: () => ({ label: "Muse gateway", revision: "fixture" }) });
    for (const capabilities of [harness.capabilities, harness.offered]) capabilities.add("agent.start.attempt");
    const reservation: LaneReservation = {
      id: "attempt-muse", dispatched: () => true, beforeCreate: () => undefined, createNotSent: () => undefined,
      bind: () => undefined, beforeStart: () => undefined, delivered: () => undefined,
      canClose: () => false, closed: () => undefined, finish: () => undefined, failure: () => undefined,
    };
    const requester: SpawnRequester = { ...SPAWN_REQUESTER, profile: null, profileException: "muse", reservation };
    const created = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
    harness.dispatcher.queue("agent.start", { outcome: "unknown", cause: "reply" } as never);
    harness.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: { kind: "bound", pane, start } });
    harness.dispatcher.queue("pane.occupancy", { outcome: "ok", result: { status: "empty", agentRecord: "absent" } });
    await assert.rejects(harness.port.startAgent(SPAWN_NODE_ID, created, { ...startOptions(), kind: "muse", args: [],
      deadlineMs: TEST_HANG_CEILING_MILLISECONDS }, requester), { message: new RegExp(`^${line} `, "u") }, start);
    assert.equal(harness.dispatcher.actions.filter(action => action === "agent.start").length, 1, start);
    assert.deepEqual(harness.dispatcher.payloads[harness.dispatcher.actions.indexOf("agent.start.attempt")], { attemptId: "attempt-muse", revoke: true }, start);
  }
});

void test("a lost Gemini start wrapped by SpawnHandler carries the unconfirmed code", async () => {
  const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN,
    managedRouteFor: () => ({ label: "Gemini gateway", revision: "fixture" }),
    geminiRouteFor: () => ({ route: "configured", label: "Gemini gateway" }) });
  for (const capabilities of [harness.capabilities, harness.offered]) capabilities.add("agent.start.attempt");
  const pane = { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" };
  harness.dispatcher.queue("agent.start", { outcome: "unknown", cause: "reply" } as never);
  harness.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: { kind: "bound", pane, start: "consumed" } });
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
  const response = await handler.handleClientMessage({ ...spawnMessage(), kind: "gemini", parentAgentId: null },
    { ...SPAWN_REQUESTER, profile: null, profileException: "gemini",
      expectedRoute: { kind: "gemini", route: { label: "Gemini gateway", revision: "fixture" } } });
  assert.equal(response.type, "error");
  if (response.type === "error") {
    assert.equal(response.code, "spawn-failed");
    assert.equal(response.daemonCode, GEMINI_UNCONFIRMED_FAILURE, response.message);
    assert.match(response.message, /^Could not start agent .* in pane pane-1: Gemini start is unconfirmed/u);
  }
});

void test("empty pane recovery distinguishes revoked and consumed starts", async () => {
  const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN });
  for (const capabilities of [harness.capabilities, harness.offered]) capabilities.add("agent.start.attempt");
  const pane = { workspaceId: "workspace", paneId: "pane", terminalId: "terminal" };
  const outcome = { kind: "bound", pane, start: "revoked" };
  harness.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: outcome });
  harness.dispatcher.queue("pane.occupancy", { outcome: "ok", result: { status: "empty", agentRecord: "absent" } });
  const revoked = await harness.port.recoverAttempt(SPAWN_NODE_ID, "attempt");
  assert.deepEqual(revoked, { outcome, startRevokedAndPaneEmpty: true, isCurrent: revoked?.isCurrent });
  assert.equal(revoked?.isCurrent?.(), true);
  const consumed = { ...outcome, start: "consumed" };
  harness.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: consumed });
  harness.dispatcher.queue("pane.occupancy", { outcome: "refused", reason: { code: "not-found" } });
  const consumedResult = await harness.port.recoverAttempt(SPAWN_NODE_ID, "other-attempt");
  assert.deepEqual(consumedResult, { outcome: consumed, isCurrent: consumedResult?.isCurrent });
  assert.equal(consumedResult?.isCurrent?.(), true);
  const fenced = { ...consumed, settlement: { kind: "fenced", attemptId: "fenced" },
    receipt: { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null } } };
  harness.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: fenced });
  assert.deepEqual((await harness.port.recoverAttempt(SPAWN_NODE_ID, "fenced"))?.outcome, fenced);
  assert.deepEqual(harness.dispatcher.actions, ["agent.start.attempt", "pane.occupancy",
    "agent.start.attempt", "agent.start.attempt"]);
});

void test("remote recovery keeps launch proof only for the requested non-revoking read", async () => {
  const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN });
  harness.capabilities.add("agent.start.attempt");
  const ordinary = { kind: "bound", pane: { workspaceId: "workspace", paneId: "pane", terminalId: "terminal" },
    start: "consumed", foreground: { kind: "claude", name: null, sequence: 9 } };
  const result = { ...ordinary, launchProof: { ...ordinary.pane, ...ordinary.foreground, attemptId: "attempt", format: 1 } };
  harness.offered.add("agent.start.attempt");
  harness.authority.credentialGenerationChanged([SPAWN_NODE_ID]);
  for (const [id, revoke, expected] of [["attempt", false, result], ["other", false, ordinary], ["attempt", true, ordinary]] as const) {
    if (revoke) {
      harness.capabilities.add("agent.start.attempt");
      harness.authority.fenceAcknowledged(SPAWN_NODE_ID, harness.currentLeg(), { type: "connector.fence.ack",
        fence: harness.authority.announcedFence(SPAWN_NODE_ID), legId: "spawn-leg", daemonGeneration: 1 });
    }
    else harness.capabilities.delete("agent.start.attempt");
    harness.dispatcher.queue("agent.start.attempt", { outcome: "ok", result });
    assert.deepEqual((await harness.port.recoverAttempt(SPAWN_NODE_ID, id, revoke))?.outcome, expected);
  }
});


const READY_SESSION = "11111111-2222-4333-8444-555555555555";
const READY_PANE = { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" };
const idleClaude = (overrides: Partial<RawAgentSnapshot> = {}): Partial<RawAgentSnapshot> => ({ agent: "claude", agent_status: "idle", interactive_ready: false,
  state_change_seq: 7, agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: READY_SESSION }, ...overrides });
const answer = (settlement?: Record<string, unknown>, outcome: Record<string, unknown> = {}) => ({ outcome: "ok" as const,
  result: { kind: "bound", pane: READY_PANE, start: "consumed", ...outcome, ...(settlement === undefined ? {} : { settlement }) } });
const ready = (settlement: Record<string, unknown> = {}, outcome: Record<string, unknown> = {}) =>
  answer({ attemptId: "attempt-1", kind: "ready", process: "running", sequence: 7, name: "agent-one", ...settlement }, outcome);
const turns = async (count: number, done = () => false) => { for (let index = 0; index < count && !done(); index += 1) await new Promise<void>(resolve => setImmediate(resolve)); };
type ManagedRow = Readonly<{ answers?: unknown[]; first?: Partial<RawAgentSnapshot>; unreserved?: true; before?: (harness: SpawnHarness) => void;
  atStart?: (harness: SpawnHarness) => void; duringRead?: (harness: SpawnHarness, moveTo: (ms: number) => void) => void; atRetry?: (harness: SpawnHarness) => void }>;

/** A managed Claude start on a stepped clock: the first read is held for `duringRead`, then the retry comes due and "occurrence-ready" arrives. */
async function runManaged(row: ManagedRow) {
  let now = 0;
  const due = new Set<{ at: number; callback: () => void }>();
  const moveTo = (ms: number, fire = true) => { now = ms; for (const entry of [...due]) if (fire && entry.at <= now) { due.delete(entry); entry.callback(); } };
  const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN, clock: () => now,
    timer: (callback, delayMs) => { const entry = { at: now + delayMs, callback }; due.add(entry); return () => due.delete(entry); } });
  for (const capabilities of [harness.capabilities, harness.offered]) capabilities.add("agent.start.attempt");
  const reservation: LaneReservation = { id: "attempt-1", dispatched: () => true, beforeCreate: () => undefined, createNotSent: () => undefined,
    bind: () => undefined, beforeStart: () => undefined, delivered: () => undefined, canClose: () => false, closed: () => undefined, finish: () => undefined, failure: () => undefined };
  const requester: SpawnRequester = row.unreserved ? SPAWN_REQUESTER : { ...SPAWN_REQUESTER, reservation };
  for (const queued of row.answers ?? [ready()]) harness.dispatcher.queue("agent.start.attempt", queued as ReturnType<typeof ready>);
  harness.dispatcher.pause("agent.start.attempt");
  harness.dispatcher.onDispatch = action => { if (action === "agent.start") { row.atStart?.(harness); harness.records.emit(harness.observation(row.first ?? idleClaude())); } };
  row.before?.(harness);
  const reads = () => harness.dispatcher.actions.filter(action => action === "agent.start.attempt").length;
  const created = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
  harness.dispatcher.queue("agent.start", { outcome: "ok", result: { paneId: created.paneId, agentId: created.terminalId, sessionId: READY_SESSION } });
  const started = harness.port.startAgent(SPAWN_NODE_ID, created, { ...startOptions(), kind: "claude", args: [], deadlineMs: 2_000 }, requester)
    .then(result => result.occurrenceId, (error: unknown) => error);
  await turns(20, () => reads() > 0);
  row.duringRead?.(harness, ms => moveTo(ms, false));
  harness.dispatcher.resume("agent.start.attempt");
  await turns(3);
  moveTo(now + READY_SETTLEMENT_RETRY_MS);
  row.atRetry?.(harness);
  await turns(3);
  harness.records.emit(harness.observation({ ...idleClaude(), interactive_ready: true }, "occurrence-ready"));
  return { harness, reads: reads(), settled: await started };
}

void test("a managed Claude start the feed shows idle without interactive_ready settles on the connector's exact ready settlement", async () => {
  const { harness, reads, settled } = await runManaged({});
  assert.deepEqual([settled, reads, harness.dispatcher.payloads.at(-1), harness.diagnostics], ["occurrence-new", 1, { attemptId: "attempt-1", revoke: false },
    [{ kind: "start-ready-settlement", nodeId: SPAWN_NODE_ID, paneId: "pane-1", occurrenceId: "occurrence-new", sequence: 7 }]]);
  // A pinned Claude start never reads a settlement (it must be a verified resume), so the shared rule refuses it directly.
  const row = { kind: "claude", name: "agent-one", sequence: 7, terminalId: "terminal-1", workspaceId: "workspace-1" };
  const proof = { sequence: 7, name: "agent-one" }, request = { kind: "claude", name: "agent-one" };
  assert.deepEqual([rowMatchesReadySettlement(row, READY_PANE, proof, request, true),
    rowMatchesReadySettlement(row, { ...READY_PANE, claudeProfilePinned: true }, proof, request, true)], [true, false], "a pinned Claude profile");
});

void test("a managed start confirms only the exact current row through the settlement, reads only when it can, and keeps feed order and its deadline", async () => {
  const refused = { outcome: "refused", reason: { code: "unsupported-action" } };
  const rows: Array<[string, ManagedRow, string | RegExp, number]> = [
    ...([["no settlement", answer()], ["sequence one before", ready({ sequence: 6 })], ["sequence one after", ready({ sequence: 8 })],
      ["no name", ready({ name: null })], ["another name", ready({ name: "agent-two" })], ["another attempt", ready({ attemptId: "attempt-2" })],
      ["another terminal", ready({}, { pane: { ...READY_PANE, terminalId: "terminal-2" } })], ["not consumed", ready({}, { start: "revoked" })]] as const)
      .map(([label, reply]): [string, ManagedRow, string, number] => [`miss: ${label}`, { answers: [reply] }, "occurrence-ready", 2]),
    ["occurrence replaced during the read", { duringRead: harness => harness.records.emit(harness.observation(idleClaude(), "occurrence-replacement")) }, "occurrence-ready", 2],
    ["refused, then ready on the retry", { answers: [refused, ready()] }, "occurrence-new", 2],
    ["stop: fenced", { answers: [answer({ attemptId: "attempt-1", kind: "fenced" })] }, "occurrence-ready", 1],
    ["stop: no-write on a revoked start", { answers: [answer({ attemptId: "attempt-1", kind: "no-write" }, { start: "revoked" })] }, "occurrence-ready", 1],
    ["stop: exited", { answers: [answer({ attemptId: "attempt-1", kind: "ready", process: "exited" })] }, "occurrence-ready", 1],
    ["stop: held row left the feed", { duringRead: harness => harness.records.emit(harness.observation({ terminal_id: "terminal-9", pane_id: "pane-9" }, "elsewhere")) }, "occurrence-ready", 1],
    ["status unknown", { first: idleClaude({ agent_status: "unknown" }) }, "occurrence-ready", 0],
    ["agent.start.attempt not offered", { atStart: harness => harness.offered.delete("agent.start.attempt") }, "occurrence-ready", 0],
    ["no reservation", { unreserved: true }, "occurrence-ready", 0],
    ["interactive_ready already", { first: { ...idleClaude(), interactive_ready: true } }, "occurrence-new", 0],
    ["capability hidden by a fence raise for the first due read", { atStart: harness => harness.capabilities.delete("agent.start.attempt"),
      duringRead: harness => harness.capabilities.add("agent.start.attempt") }, "occurrence-new", 1],
    ["feed record during the held read", { duringRead: harness => harness.records.emit(harness.observation({ ...idleClaude(), interactive_ready: true }, "occurrence-ready")) }, "occurrence-ready", 1],
    ["predecessor update and ready record as the retry fires", { answers: [refused], before: harness => harness.records.retain(harness.observation(idleClaude(), "occurrence-old")),
      atRetry: harness => { harness.records.emit(harness.observation(idleClaude(), "occurrence-old")); harness.records.emit(harness.observation({ ...idleClaude(), interactive_ready: true }, "occurrence-ready")); } },
    /predecessor identity retained/u, 2],
    ["ready reply after the deadline", { duringRead: (_harness, moveTo) => moveTo(2_000) }, /^SpawnStartUnobserved:/u, 1],
    ["control leg replaced during the read", { duringRead: harness => harness.replaceLeg(2) }, /authority pair changed/u, 1],
  ];
  for (const [label, row, expected, expectedReads] of rows) {
    const { reads, settled } = await runManaged(row);
    const outcome = settled instanceof Error ? `${settled.name}: ${settled.message}` : String(settled);
    assert.deepEqual([typeof expected === "string" ? outcome === expected : expected.test(outcome), reads], [true, expectedReads], `${label}: ${outcome}`);
  }
});

void test("a reserved Gemini resume proves start from Herdr's agy row and antigravity_cli session source", async () => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const harness = spawnHarness();
  for (const capabilities of [harness.capabilities, harness.offered]) capabilities.add("agent.start.attempt");
  const reservation: LaneReservation = {
    id: "attempt-agy", dispatched: () => true, beforeCreate: () => undefined, createNotSent: () => undefined,
    bind: () => undefined, beforeStart: () => undefined, delivered: () => undefined,
    canClose: () => false, closed: () => undefined, finish: () => undefined, failure: () => undefined,
  };
  const requester: SpawnRequester = { ...SPAWN_REQUESTER, profile: null, profileException: "gemini", reservation };
  const created = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
  harness.dispatcher.queue("agent.start", { outcome: "ok", result: {
    paneId: created.paneId, agentId: created.terminalId, sessionId,
  } });
  harness.dispatcher.onDispatch = (action) => {
    if (action !== "agent.start") return;
    harness.records.emit(harness.observation({
      agent: "gemini", interactive_ready: true,
      agent_session: { agent: "gemini", source: "herdr:gemini", kind: "id", value: sessionId },
    }, "occurrence-wrong-source"));
    harness.records.emit(harness.observation({
      agent: "agy", interactive_ready: true,
      agent_session: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: sessionId },
    }, "occurrence-agy"));
  };
  const started = await harness.port.startAgent(SPAWN_NODE_ID, created, {
    ...startOptions(), kind: "gemini", args: [], resumeSessionId: sessionId,
  }, requester);
  assert.deepEqual([started.occurrenceId, started.agentKind, started.sessionId], ["occurrence-agy", "gemini", sessionId]);
});

const DIRECT_RESUME = "22222222-2222-4222-8222-222222222222";

for (const [kind, herdrKind, resumeSessionId] of [["gemini", "agy", undefined], ["muse", "muse", undefined], ["muse", "muse", DIRECT_RESUME]] as const) {
  const start = resumeSessionId === undefined ? "fresh" : "resumed";
  void test(`browser router takes a ${start} direct ${kind} spawn to the machine without reading a managed profile`, async (context) => {
    const harness = spawnHarness();
    const session = resumeSessionId === undefined ? {} : { agent_session: { agent: herdrKind, source: kind === "muse" ? "herdr:muse" : "herdr:antigravity_cli", kind: "id" as const, value: resumeSessionId } };
    harness.dispatcher.onDispatch = (action) => { if (action === "agent.start") harness.records.emit(harness.observation({ agent: herdrKind, name: "neon-web", interactive_ready: true, ...session }, "occurrence-web-direct")); };
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port, directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, resumeFor: () => true, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
    const consumer = new FeedConsumer([], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
    const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }), assert.ifError, { spawnHandler: handler, readSpawnProfile: () => Promise.reject(new Error("a direct spawn must not read a managed profile")) });
    context.after(() => { controller.close(); consumer.close(); });
    const replies: ServerMessage[] = [];
    const browser: RouterHandlerContext = { ownerId: "browser-op", inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS, nodeIdDefault: SPAWN_NODE_ID, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], send: reply => replies.push(reply), sendWithCompletion: () => Promise.reject(new Error("unexpected")), terminate: assert.fail };
    controller.openConnection(browser);
    const spawn = controller.createDispositionTable()["agent.spawn"];
    assert.equal(spawn.kind, "handler");
    await spawn.handle({ type: "agent.spawn", requestId: "web-direct", nodeId: SPAWN_NODE_ID, name: "neon-web", kind, workingDirectory: WORKING_DIRECTORY, parentAgentId: null,
      ...(resumeSessionId === undefined ? {} : { resumeSessionId }) }, browser);
    assert.equal(replies.at(-1)?.type, "agent.spawned", JSON.stringify(replies));
  });
}

void test("setup router accepts only the check model and effort for each kind", async context => {
  for (const [kind, herdrKind, model] of [["claude", "claude", "claude-haiku-5-5"], ["codex", "codex", "gpt-6-luna"], ["gemini", "agy", "gemini-3.8-flash"]] as const) {
    for (const [scenario, settings, accepted] of [
      ["selected", { model, effort: "low" as const }, true],
      ["wrong model", { model: "another-model", effort: "low" as const }, false],
      ["wrong effort", { model, effort: "high" as const }, false],
      ["model only", { model }, false],
      ["effort only", { effort: "low" as const }, false],
      ["neither", {}, false],
    ] as const) await context.test(`${kind} ${scenario}`, async child => {
      const harness = spawnHarness();
      const name = "setup-check-0123456789abcdef0123";
      harness.dispatcher.onDispatch = action => {
        if (action === "agent.start") harness.records.emit(harness.observation({ agent: herdrKind, name, interactive_ready: true }, "occurrence-check"));
      };
      const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port,
        directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
      const consumer = new FeedConsumer([], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
      const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }), assert.ifError, { spawnHandler: handler });
      child.after(() => { controller.close(); consumer.close(); });
      const replies: ServerMessage[] = [];
      const setup: RouterHandlerContext = { ownerId: "setup-host", inputOrigin: "operator", setupHostCurrent: () => true,
        nodeIdDefault: SPAWN_NODE_ID, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], send: reply => replies.push(reply),
        sendWithCompletion: () => Promise.reject(new Error("unexpected")), terminate: assert.fail };
      controller.openConnection(setup);
      const spawn = controller.createDispositionTable()["agent.spawn"];
      assert.equal(spawn.kind, "handler");
      await spawn.handle({ type: "agent.spawn", requestId: "setup", nodeId: SPAWN_NODE_ID, name, kind,
        workingDirectory: ".cairn/setup-check", parentAgentId: null, setupCheck: true, ...settings }, setup);
      const reply = replies.at(-1);
      if (accepted) assert.equal(reply?.type, "agent.spawned", JSON.stringify(reply));
      else assert.partialDeepStrictEqual(reply, { type: "error", code: "unauthorized" });
    });
  }
});

void test("setup router accepts agent.spawn for gemini without reading a managed profile", async (context) => {
  const harness = spawnHarness();
  const setupName = "setup-check-0123456789abcdef0123";
  harness.dispatcher.onDispatch = (action) => { if (action === "agent.start") harness.records.emit(harness.observation({ agent: "agy", name: setupName, interactive_ready: true }, "occurrence-setup-agy")); };
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port, directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }), assert.ifError, { spawnHandler: handler, readSpawnProfile: () => Promise.reject(new Error("setup gemini must not read managed profile")) });
  context.after(() => { controller.close(); consumer.close(); });
  const replies: ServerMessage[] = [];
  const setupClient: RouterHandlerContext = { ownerId: "setup-host", inputOrigin: "operator", setupHostCurrent: () => true, nodeIdDefault: SPAWN_NODE_ID, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], send: reply => replies.push(reply), sendWithCompletion: () => Promise.reject(new Error("unexpected")), terminate: assert.fail };
  controller.openConnection(setupClient);
  const spawn = controller.createDispositionTable()["agent.spawn"];
  assert.equal(spawn.kind, "handler");
  await spawn.handle({ type: "agent.spawn", requestId: "setup-gemini", nodeId: SPAWN_NODE_ID, name: setupName, kind: "gemini", workingDirectory: ".cairn/setup-check", parentAgentId: null, setupCheck: true, ...CHECK_AGENT_MODELS.gemini }, setupClient);
  assert.equal(replies.at(-1)?.type, "agent.spawned", JSON.stringify(replies));
});

void test("setup router allows occurrence.keys for its own target and refuses another connection or another target", async (context) => {
  const harness = spawnHarness();
  const setupName = "setup-check-1123456789abcdef0123";
  let pushFeed: ((event: { event: "agent.list"; agents: RawAgentSnapshot[] }) => void) | undefined;
  let feedLifecycle: FeedSourceLifecycle | undefined;
  const consumer = new FeedConsumer([{ nodeId: SPAWN_NODE_ID,
    subscribe: (listener, lifecycle) => { feedLifecycle = lifecycle; lifecycle.open(1); pushFeed = listener; return () => { pushFeed = undefined; }; },
  }], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  const time = steppedTimers();
  const port = new RemoteSpawnPort({ authority: harness.authority, records: consumer,
    capabilitiesFor: () => [...harness.capabilities], offeredCapabilitiesFor: () => [...harness.offered],
    protocolFor: () => CONNECTOR_PROTOCOL_VERSION, feedGenerationFor: () => 1,
    clock: time.clock, timer: time.timer,
    callDeadlineMs: 5_000, createdEntryLifetimeMs: 5_000 });
  const startedRow = harness.observation({ agent: "agy", name: setupName, interactive_ready: true }).record;
  const baseRow = { ...startedRow, agent_session: { agent: "agy", source: "herdr:antigravity_cli", kind: "id" as const, value: READY_SESSION } };
  const otherRow = { ...baseRow, terminal_id: "terminal-other", pane_id: "pane-other", name: "other-agent",
    agent_session: { agent: "agy", source: "herdr:antigravity_cli", kind: "id" as const, value: "other-session" } };
  harness.dispatcher.onDispatch = (action) => {
    if (action === "agent.start") pushFeed?.({ event: "agent.list", agents: [otherRow, startedRow] });
  };
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port, directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
  const delivered: string[] = [];
  const inputStub = { deliverOccurrenceKeys: (message: { requestId: string; nodeId: string; occurrenceId: string; agentId: string }) => {
    delivered.push(message.occurrenceId);
    return Promise.resolve({ type: "keys.accepted", requestId: message.requestId, nodeId: message.nodeId, occurrenceId: message.occurrenceId } as const);
  } };
  let setupCurrent = true;
  let revokeDuringKill = false;
  const paneReply = Promise.withResolvers<PaneRecentMessage>();
  const killStub = { close: () => undefined, ackSent: () => undefined, ackNotSent: () => undefined,
    handleClientMessage: (message: { requestId: string }, _owner: string, _stalled: unknown,
      reports: { onUnconfirmed?: (cause: string) => void }) => {
      reports.onUnconfirmed?.(FEED_LOST_BEFORE_KILL_WRITE);
      if (revokeDuringKill) setupCurrent = false;
      return Promise.resolve({ type: "error", requestId: message.requestId, code: "no-lease", message: "Close was not sent." } as const);
    } };
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }), assert.ifError,
    { spawnHandler: handler, readSpawnProfile: () => Promise.reject(new Error("setup gemini must not read managed profile")), inputHandler: inputStub as never,
      transcriptReader: { read: () => Promise.reject(new Error("offline read reached the reader")) },
      paneRecentReader: { read: () => paneReply.promise },
      killHandler: killStub as never });
  context.after(() => { controller.close(); consumer.close(); });
  const repliesA: ServerMessage[] = [];
  const repliesB: ServerMessage[] = [];
  const setupA: RouterHandlerContext = { ownerId: "setup-host-a", inputOrigin: "automation", setupHostCurrent: () => setupCurrent, nodeIdDefault: SPAWN_NODE_ID, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], send: reply => repliesA.push(reply), sendWithCompletion: () => Promise.reject(new Error("unexpected")), terminate: assert.fail };
  const setupB: RouterHandlerContext = { ownerId: "setup-host-b", inputOrigin: "automation", setupHostCurrent: () => true, nodeIdDefault: SPAWN_NODE_ID, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], send: reply => repliesB.push(reply), sendWithCompletion: () => Promise.reject(new Error("unexpected")), terminate: assert.fail };
  controller.openConnection(setupA);
  controller.openConnection(setupB);
  const table = controller.createDispositionTable();
  assert.equal(table["agent.spawn"].kind, "handler");
  assert.equal(table["occurrence.keys"].kind, "handler");
  await table["agent.spawn"].handle({ type: "agent.spawn", requestId: "setup-gemini", nodeId: SPAWN_NODE_ID, name: setupName, kind: "gemini", workingDirectory: ".cairn/setup-check", parentAgentId: null, setupCheck: true, ...CHECK_AGENT_MODELS.gemini }, setupA);
  const spawned = repliesA.at(-1);
  assert.equal(spawned?.type, "agent.spawned", JSON.stringify(repliesA));
  const otherOccurrenceId = consumer.locateSession(SPAWN_NODE_ID, "terminal-other")?.occurrenceId
    ?? consumer.lookupKillTarget(SPAWN_NODE_ID, "terminal-other")?.occurrenceId;
  assert.ok(otherOccurrenceId && otherOccurrenceId !== spawned.occurrenceId);

  await table["occurrence.keys"].handle({ type: "occurrence.keys", requestId: "keys-own", nodeId: SPAWN_NODE_ID, agentId: spawned.agentId, occurrenceId: spawned.occurrenceId, epoch: 1, data: "Reply with READY\r" }, setupA);
  assert.equal(repliesA.at(-1)?.type, "keys.accepted", JSON.stringify(repliesA));
  assert.deepEqual(delivered, [spawned.occurrenceId]);

  await table["occurrence.keys"].handle({ type: "occurrence.keys", requestId: "keys-other-target", nodeId: SPAWN_NODE_ID, agentId: "terminal-other", occurrenceId: otherOccurrenceId, epoch: 1, data: "Reply with READY\r" }, setupA);
  assert.partialDeepStrictEqual(repliesA.at(-1), { type: "error", requestId: "keys-other-target", code: "unauthorized" });

  await table["occurrence.keys"].handle({ type: "occurrence.keys", requestId: "keys-other-conn", nodeId: SPAWN_NODE_ID, agentId: spawned.agentId, occurrenceId: spawned.occurrenceId, epoch: 1, data: "Reply with READY\r" }, setupB);
  assert.partialDeepStrictEqual(repliesB.at(-1), { type: "error", requestId: "keys-other-conn", code: "unauthorized" });
  assert.deepEqual(delivered, [spawned.occurrenceId]);

  await context.test("setup remembers a session reported after the agent starts", async () => {
    assert.equal(spawned.sessionId, null);
    pushFeed?.({ event: "agent.list", agents: [otherRow, baseRow] });
    assert.ok(feedLifecycle);
    feedLifecycle.closed("connection lost");
    assert.equal(table["lease.claim"].kind, "handler");
    await table["lease.claim"].handle({ type: "lease.claim", requestId: "claim-late-session", nodeId: SPAWN_NODE_ID, sessionId: READY_SESSION }, setupA);
    assert.partialDeepStrictEqual(repliesA.at(-1), { type: "error", requestId: "claim-late-session", code: "feed-unavailable" });
  });
  await context.test("setup target reports a lost feed without authorizing another target", async () => {
    assert.ok(feedLifecycle);
    feedLifecycle.closed("connection lost");
    assert.equal(table["lease.claim"].kind, "handler");
    await table["lease.claim"].handle({ type: "lease.claim", requestId: "claim-offline", nodeId: SPAWN_NODE_ID, occurrenceId: spawned.occurrenceId }, setupA);
    assert.partialDeepStrictEqual(repliesA.at(-1), { type: "error", requestId: "claim-offline", code: "feed-unavailable" });
    await table["lease.claim"].handle({ type: "lease.claim", requestId: "claim-offline-other", nodeId: SPAWN_NODE_ID, occurrenceId: otherOccurrenceId }, setupA);
    assert.partialDeepStrictEqual(repliesA.at(-1), { type: "error", requestId: "claim-offline-other", code: "unauthorized" });
  });
  await context.test("setup transcript reports a lost feed without authorizing another session", async () => {
    assert.equal(table["transcript.read"].kind, "handler");
    const read = { type: "transcript.read", requestId: "read-offline", nodeId: SPAWN_NODE_ID, sessionId: READY_SESSION,
      vendor: "gemini", direction: "before", limit: 20 } as const;
    await table["transcript.read"].handle(read, setupA);
    assert.partialDeepStrictEqual(repliesA.at(-1), { type: "error", requestId: "read-offline", code: "feed-unavailable" });
    await table["transcript.read"].handle({ ...read, requestId: "read-offline-other", sessionId: "another-session" }, setupA);
    assert.partialDeepStrictEqual(repliesA.at(-1), { type: "error", requestId: "read-offline-other", code: "unauthorized" });
  });
  await context.test("setup kill reports a lost feed without authorizing another agent", async () => {
    assert.equal(table["agent.kill"].kind, "handler");
    const kill = { type: "agent.kill", requestId: "kill-offline", nodeId: SPAWN_NODE_ID, agentId: spawned.agentId,
      occurrenceId: spawned.occurrenceId, paneId: spawned.paneId, sessionId: READY_SESSION, epoch: 1 } as const;
    await table["agent.kill"].handle(kill, setupA);
    assert.partialDeepStrictEqual(repliesA.at(-1), { type: "error", requestId: "kill-offline", code: "feed-unavailable" });
    await table["agent.kill"].handle({ ...kill, requestId: "kill-offline-other", agentId: "terminal-other" }, setupA);
    assert.partialDeepStrictEqual(repliesA.at(-1), { type: "error", requestId: "kill-offline-other", code: "unauthorized" });
  });
  await context.test("setup lease follows the mapped occurrence after a feed reconnect", async () => {
    assert.ok(feedLifecycle);
    feedLifecycle.open(2);
    assert.equal(table["lease.claim"].kind, "handler");
    await table["lease.claim"].handle({ type: "lease.claim", requestId: "claim-before-roster", nodeId: SPAWN_NODE_ID, sessionId: READY_SESSION }, setupA);
    assert.partialDeepStrictEqual(repliesA.at(-1), { type: "error", code: "feed-unavailable", message: "Machine is not connected." });
    pushFeed?.({ event: "agent.list", agents: [otherRow, baseRow] });
    const resumed = consumer.occurrenceAfterReconnect(SPAWN_NODE_ID, spawned.occurrenceId);
    assert.ok(resumed);
    assert.notEqual(resumed, spawned.occurrenceId);
    assert.deepEqual([spawned.sessionId, consumer.locateOccurrence(SPAWN_NODE_ID, resumed)?.sessionId], [null, READY_SESSION]);
    assert.deepEqual([consumer.locateOccurrence(SPAWN_NODE_ID, resumed)?.agentId, consumer.locateOccurrence(SPAWN_NODE_ID, resumed)?.paneId], [spawned.agentId, spawned.paneId]);
    assert.equal(table["lease.claim"].kind, "handler");
    await table["lease.claim"].handle({ type: "lease.claim", requestId: "claim-resumed", nodeId: SPAWN_NODE_ID, sessionId: READY_SESSION }, setupA);
    assert.partialDeepStrictEqual(repliesA.at(-1), { type: "lease.granted", requestId: "claim-resumed", sessionId: READY_SESSION });
    const grant = repliesA.at(-1);
    assert.equal(grant?.type, "lease.granted");
    assert.equal(table["lease.release"].kind, "handler");
    await table["lease.release"].handle({ type: "lease.release", requestId: "release-resumed", nodeId: SPAWN_NODE_ID, sessionId: READY_SESSION, epoch: grant.epoch }, setupA);
  });
  await context.test("setup kill identifies a feed loss before the write only while its credential is current", async () => {
    const occurrenceId = consumer.occurrenceAfterReconnect(SPAWN_NODE_ID, spawned.occurrenceId);
    assert.ok(occurrenceId);
    assert.equal(table["agent.kill"].kind, "handler");
    for (const revoked of [false, true]) {
      setupCurrent = true;
      revokeDuringKill = revoked;
      await table["agent.kill"].handle({ type: "agent.kill", requestId: `kill-marker-${String(revoked)}`, nodeId: SPAWN_NODE_ID,
        agentId: spawned.agentId, occurrenceId, paneId: spawned.paneId, sessionId: READY_SESSION, epoch: 1 }, setupA);
      const reply = repliesA.at(-1);
      assert.equal(reply?.type, "error");
      assert.equal(reply.daemonCode, revoked ? undefined : FEED_LOST_BEFORE_KILL_WRITE);
    }
    setupCurrent = true;
  });
  await context.test("setup lease follows a second feed drop after a successful reconnect", async () => {
    assert.ok(feedLifecycle);
    feedLifecycle.closed("connection lost again");
    feedLifecycle.open(3);
    pushFeed?.({ event: "agent.list", agents: [otherRow, baseRow] });
    assert.equal(table["lease.claim"].kind, "handler");
    await table["lease.claim"].handle({ type: "lease.claim", requestId: "claim-second", nodeId: SPAWN_NODE_ID, sessionId: READY_SESSION }, setupA);
    const grant = repliesA.at(-1);
    assert.equal(grant?.type, "lease.granted");
    assert.equal(table["lease.release"].kind, "handler");
    await table["lease.release"].handle({ type: "lease.release", requestId: "release-second", nodeId: SPAWN_NODE_ID, sessionId: READY_SESSION, epoch: grant.epoch }, setupA);
  });
  await context.test("setup terminal read reports a feed lost during the read", async () => {
    assert.equal(table["pane.recent.read"].kind, "handler");
    const reading = table["pane.recent.read"].handle({ type: "pane.recent.read", requestId: "pane-offline",
      nodeId: SPAWN_NODE_ID, paneId: spawned.paneId }, setupA);
    assert.ok(feedLifecycle);
    feedLifecycle.closed("connection lost");
    paneReply.resolve({ type: "pane.recent", requestId: "pane-offline", nodeId: SPAWN_NODE_ID, paneId: spawned.paneId, text: "output", truncated: false });
    await reading;
    assert.partialDeepStrictEqual(repliesA.at(-1), { type: "error", requestId: "pane-offline", code: "feed-unavailable" });
    feedLifecycle.open(3);
    pushFeed?.({ event: "agent.list", agents: [otherRow, baseRow] });
  });
  await context.test("setup lease refuses a reconnected agent without an occurrence mapping", async () => {
    assert.ok(feedLifecycle);
    feedLifecycle.closed("connection lost again");
    feedLifecycle.open(3);
    pushFeed?.({ event: "agent.list", agents: [otherRow, { ...baseRow, agent_session: otherRow.agent_session }] });
    assert.equal(table["lease.claim"].kind, "handler");
    await table["lease.claim"].handle({ type: "lease.claim", requestId: "claim-unmapped", nodeId: SPAWN_NODE_ID, sessionId: READY_SESSION }, setupA);
    assert.partialDeepStrictEqual(repliesA.at(-1), { type: "error", requestId: "claim-unmapped", code: "not-found",
      message: "The check's agent could not be identified after the reconnect." });
  });
});

for (const scenario of ["session arrives", "second drop", "different session", "no original session", "different pane"] as const) {
  void test(`setup reconnect identifies its target: ${scenario}`, async context => {
    const harness = spawnHarness();
    const setupName = "setup-check-3123456789abcdef0123";
    let pushFeed: ((event: { event: "agent.list"; agents: RawAgentSnapshot[] }) => void) | undefined;
    let feedLifecycle: FeedSourceLifecycle | undefined;
    const consumer = new FeedConsumer([{ nodeId: SPAWN_NODE_ID,
      subscribe: (listener, lifecycle) => { feedLifecycle = lifecycle; lifecycle.open(1); pushFeed = listener; return () => { pushFeed = undefined; }; },
    }], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
    const time = steppedTimers();
    const port = new RemoteSpawnPort({ authority: harness.authority, records: consumer,
      capabilitiesFor: () => [...harness.capabilities], offeredCapabilitiesFor: () => [...harness.offered],
      protocolFor: () => CONNECTOR_PROTOCOL_VERSION, feedGenerationFor: () => 1,
      clock: time.clock, timer: time.timer, callDeadlineMs: 5_000, createdEntryLifetimeMs: 5_000 });
    const sessionless = harness.observation({ agent: "agy", name: setupName, interactive_ready: true }).record;
    const session = { agent: "agy", source: "herdr:antigravity_cli", kind: "id" as const, value: READY_SESSION };
    const identified = { ...sessionless, agent_session: session };
    harness.dispatcher.onDispatch = action => { if (action === "agent.start") pushFeed?.({ event: "agent.list", agents: [sessionless] }); };
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port,
      directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
    const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }), assert.ifError, { spawnHandler: handler });
    context.after(() => { controller.close(); consumer.close(); });
    const replies: ServerMessage[] = [];
    const setup: RouterHandlerContext = { ownerId: "setup-host", inputOrigin: "automation", setupHostCurrent: () => true,
      nodeIdDefault: SPAWN_NODE_ID, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], send: reply => replies.push(reply),
      sendWithCompletion: () => Promise.reject(new Error("unexpected")), terminate: assert.fail };
    controller.openConnection(setup);
    const table = controller.createDispositionTable();
    assert.equal(table["agent.spawn"].kind, "handler");
    await table["agent.spawn"].handle({ type: "agent.spawn", requestId: "setup", nodeId: SPAWN_NODE_ID, name: setupName,
      kind: "gemini", workingDirectory: ".cairn/setup-check", parentAgentId: null, setupCheck: true, ...CHECK_AGENT_MODELS.gemini }, setup);
    const spawned = replies.at(-1);
    assert.equal(spawned?.type, "agent.spawned");
    if (scenario !== "no original session") pushFeed?.({ event: "agent.list", agents: [identified] });
    assert.ok(feedLifecycle);
    feedLifecycle.closed("connection lost");
    feedLifecycle.open(2);
    const row = scenario === "different session" ? { ...identified, agent_session: { ...session, value: "another-session" } }
      : scenario === "different pane" ? { ...identified, pane_id: "other-pane" } : sessionless;
    pushFeed?.({ event: "agent.list", agents: [row] });
    assert.equal(table["lease.claim"].kind, "handler");
    const key = scenario === "no original session" ? { occurrenceId: spawned.occurrenceId } : { sessionId: READY_SESSION };
    await table["lease.claim"].handle({ type: "lease.claim", requestId: "first", nodeId: SPAWN_NODE_ID, ...key }, setup);
    const pending = scenario === "session arrives" || scenario === "second drop";
    assert.partialDeepStrictEqual(replies.at(-1), pending
      ? { type: "error", code: "feed-unavailable", message: "The check's agent could not be identified after the reconnect." }
      : { type: "error", code: "not-found", message: scenario === "different pane" ? "The check's agent was not found after the reconnect." : "The check's agent could not be identified after the reconnect." });
    if (!pending) return;
    if (scenario === "second drop") { feedLifecycle.closed("connection lost again"); feedLifecycle.open(3); }
    pushFeed?.({ event: "agent.list", agents: [identified] });
    await table["lease.claim"].handle({ type: "lease.claim", requestId: "resolved", nodeId: SPAWN_NODE_ID, sessionId: READY_SESSION }, setup);
    assert.partialDeepStrictEqual(replies.at(-1), { type: "lease.granted", requestId: "resolved" });
    const grant = replies.at(-1);
    assert.equal(grant?.type, "lease.granted");
    assert.equal(table["lease.release"].kind, "handler");
    await table["lease.release"].handle({ type: "lease.release", requestId: "release", nodeId: SPAWN_NODE_ID, sessionId: READY_SESSION, epoch: grant.epoch }, setup);
  });
}

void test("a sessionless setup agent missing after reconnect gets a final refusal", async context => {
  const harness = spawnHarness();
  const setupName = "setup-check-2123456789abcdef0123";
  let pushFeed: ((event: { event: "agent.list"; agents: RawAgentSnapshot[] }) => void) | undefined;
  let feedLifecycle: FeedSourceLifecycle | undefined;
  const consumer = new FeedConsumer([{ nodeId: SPAWN_NODE_ID,
    subscribe: (listener, lifecycle) => { feedLifecycle = lifecycle; lifecycle.open(1); pushFeed = listener; return () => { pushFeed = undefined; }; },
  }], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  const time = steppedTimers();
  const port = new RemoteSpawnPort({ authority: harness.authority, records: consumer,
    capabilitiesFor: () => [...harness.capabilities], offeredCapabilitiesFor: () => [...harness.offered],
    protocolFor: () => CONNECTOR_PROTOCOL_VERSION, feedGenerationFor: () => 1,
    clock: time.clock, timer: time.timer, callDeadlineMs: 5_000, createdEntryLifetimeMs: 5_000 });
  const row = harness.observation({ agent: "agy", name: setupName, interactive_ready: true }).record;
  harness.dispatcher.onDispatch = action => { if (action === "agent.start") pushFeed?.({ event: "agent.list", agents: [row] }); };
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000 });
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }), assert.ifError, { spawnHandler: handler });
  context.after(() => { controller.close(); consumer.close(); });
  const replies: ServerMessage[] = [];
  const setup: RouterHandlerContext = { ownerId: "setup-host", inputOrigin: "automation", setupHostCurrent: () => true,
    nodeIdDefault: SPAWN_NODE_ID, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], send: reply => replies.push(reply),
    sendWithCompletion: () => Promise.reject(new Error("unexpected")), terminate: assert.fail };
  controller.openConnection(setup);
  const table = controller.createDispositionTable();
  assert.equal(table["agent.spawn"].kind, "handler");
  await table["agent.spawn"].handle({ type: "agent.spawn", requestId: "setup", nodeId: SPAWN_NODE_ID, name: setupName,
    kind: "gemini", workingDirectory: ".cairn/setup-check", parentAgentId: null, setupCheck: true, ...CHECK_AGENT_MODELS.gemini }, setup);
  const spawned = replies.at(-1);
  assert.equal(spawned?.type, "agent.spawned");
  assert.equal(spawned.sessionId, null);
  assert.ok(feedLifecycle);
  feedLifecycle.closed("connection lost");
  feedLifecycle.open(2);
  pushFeed?.({ event: "agent.list", agents: [] });
  assert.equal(table["lease.claim"].kind, "handler");
  await table["lease.claim"].handle({ type: "lease.claim", requestId: "claim-missing", nodeId: SPAWN_NODE_ID,
    occurrenceId: spawned.occurrenceId }, setup);
  assert.partialDeepStrictEqual(replies.at(-1), { type: "error", code: "not-found", message: "The check's agent was not found after the reconnect." });
});

void test("a pane closes while another agent's lease is held, and not while its own agent's is", async () => {
  for (const [held, feedUp, closes, recorded] of [["another-session", true, true, true], ["own-session", true, false, true],
    ["another-session", false, false, true], ["another-session", true, true, false]] as const) {
    const harness = spawnHarness();
    const leases = new LeaseRegistry({ ttlMs: 60_000, schedule: () => () => undefined });
    harness.authority.observeLeases(leases);
    const pane = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, SPAWN_REQUESTER);
    if (recorded) harness.records.emit(harness.observation({ agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: "own-session" } }));
    leases.claim({ nodeId: SPAWN_NODE_ID, sessionId: held }, "operator", "claim");
    harness.authority.fenceAcknowledged(SPAWN_NODE_ID, harness.currentLeg(), { type: "connector.fence.ack",
      fence: harness.authority.inspect(SPAWN_NODE_ID).fence, legId: "spawn-leg", daemonGeneration: 1 });
    // A feed that is down has cleared its records, so finding none says nothing about the pane.
    if (!feedUp) harness.feedGeneration.value = undefined;
    const close = harness.port.closePane(SPAWN_NODE_ID, pane, SPAWN_REQUESTER);
    if (closes) await close;
    else await assert.rejects(close, /not-authorized/u, held);
  }
});

void test("a Gemini start on a host with no placement policy is reserved and confirmed by the settlement", async context => {
  const pool = LaneReservations.open(":memory:", undefined, () => assert.fail("Capacity policy is disabled"));
  context.after(() => pool.close());
  const harness = spawnHarness(SPAWN_NODE_ID, { protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN });
  for (const capabilities of [harness.capabilities, harness.offered]) capabilities.add("agent.start.attempt");
  const agy = idleClaude({ agent: "agy", agent_session: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: READY_SESSION } });
  harness.dispatcher.onDispatch = action => {
    if (action !== "agent.start") return;
    const { id } = (harness.dispatcher.payloads.at(-1) as { attempt?: { id: string } }).attempt ?? { id: "none" };
    harness.dispatcher.queue("agent.start.attempt", ready({ attemptId: id }));
    harness.records.emit(harness.observation(agy));
  };
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000, reservations: pool });
  const requester: SpawnRequester = { ...SPAWN_REQUESTER, admissionOwner: "browser:operator", profile: null, profileException: "gemini" };
  const message = { ...spawnMessage(), name: "agent-one", kind: "gemini" as const, parentAgentId: null };
  harness.dispatcher.queue("agent.start", { outcome: "ok", result: { paneId: READY_PANE.paneId, agentId: READY_PANE.terminalId, sessionId: READY_SESSION } });
  const reply = await handler.handleClientMessage(message, requester);
  assert.equal(reply.type, "agent.spawned", JSON.stringify(reply));
  const claim = { nodeId: SPAWN_NODE_ID, name: "other" };
  assert.equal(pool.claim({ ...claim, requestId: "claude", kind: "claude" }, requester), undefined);
  assert.equal(pool.claim({ ...claim, requestId: "nameless", kind: "gemini" }, SPAWN_REQUESTER), undefined, "a caller with no identity starts as before");
});

void test("a gateway machine's Gemini route refuses no caller that names none, and no resume", async () => {
  const gateway = { route: "configured", label: "Gemini gateway" } as const;
  const unusable = { route: "unusable", reason: "Gateway agent kinds are unreadable." } as const;
  const ownKey = { code: "validation-failed", daemonCode: undefined, message: "Gemini requires its own key" };
  const refused = { code: "validation-failed", daemonCode: "gemini_route_unusable",
    message: `The gemini launch route on machine ${SPAWN_NODE_ID} is unusable: Gateway agent kinds are unreadable.` };
  for (const [name, route, resume, refusal] of [
    ["gateway", gateway, false, undefined],
    ["operator key route", { route: "configured", label: "gemini key" } as const, false, ownKey],
    ["unusable", unusable, false, refused],
    ["unusable agy", { route: "unusable", reason: "agy-option-unsupported" } as const, false, {
      code: "validation-failed", daemonCode: "gemini_route_unusable",
      message: `The gemini launch route on machine ${SPAWN_NODE_ID} is unusable: Update Harborwall to use this agy version.`,
    }],
    ["unusable resume", unusable, true, undefined],
  ] as const) {
    const harness = spawnHarness();
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port,
      directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000,
      launchRouteFor: () => route, resumeFor: () => true });
    const reply = await handler.handleClientMessage({ ...spawnMessage(), kind: "gemini", parentAgentId: null,
      ...(resume ? { resumeSessionId: "22222222-2222-4222-8222-222222222222" } : {}) },
      { ...SPAWN_REQUESTER, profile: null, profileException: "gemini" });
    assert.equal(harness.dispatcher.actions.includes("agent.start"), refusal === undefined, name);
    if (refusal !== undefined) {
      assert.ok(reply?.type === "error", name);
      assert.deepEqual({ code: reply.code, daemonCode: reply.daemonCode, message: reply.message }, refusal, name);
    }
  }
});

void test("a gateway Gemini start whose route changed says so in the table's sentence and sends nothing", async () => {
  const route = { label: "Gemini gateway", revision: "fixture" } as const;
  let current: { label: string; revision: string } = route;
  const harness = spawnHarness(SPAWN_NODE_ID, { managedRouteFor: () => current });
  const requester: SpawnRequester = { ...SPAWN_REQUESTER, profile: null, profileException: "gemini",
    expectedRoute: { kind: "gemini", route } };
  const created = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
  current = { ...route, revision: "rotated" };
  await assert.rejects(harness.port.startAgent(SPAWN_NODE_ID, created, { ...startOptions(), kind: "gemini", args: [] }, requester),
    { message: /^Gemini gateway route changed /u });
  assert.equal(harness.dispatcher.actions.includes("agent.start"), false);
});

void test("a paid Codex start skips the machine's route comparison and sends its key and route, and without a route it makes no pane", async () => {
  const route = { label: "paid-work", revision: "a".repeat(64) };
  const harness = spawnHarness(SPAWN_NODE_ID, { managedRouteFor: () => ({ label: "Cairn gateway", revision: "b".repeat(64) }) });
  const unrouted: SpawnRequester = { ...SPAWN_REQUESTER, paidCodexKey: "work" };
  await assert.rejects(harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, unrouted), { message: /A paid Codex agent needs its launch route/u });
  await assert.rejects(harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, { ...unrouted, expectedRoute: { kind: "codex", route: { ...route, label: "paid-other" } } }),
    { message: /^Launch route changed/u });
  assert.deepEqual(harness.dispatcher.actions, []);
  const requester: SpawnRequester = { ...unrouted, expectedRoute: { kind: "codex", route } };
  const created = await harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, requester);
  // A start with an expected route is confirmed by its session.
  harness.dispatcher.queue("agent.start", { outcome: "ok", result: { agentId: "terminal-1", sessionId: "paid-session", paneId: "pane-1" } });
  harness.dispatcher.onDispatch = () => harness.records.emit(harness.observation(
    { agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: "paid-session" } }, "paid"));
  await harness.port.startAgent(SPAWN_NODE_ID, created, startOptions(), requester);
  assert.partialDeepStrictEqual(harness.dispatcher.payloads[1], { paidKey: "work", expectedRoute: route });
});

void test("Grok spawn refusals reject unknown models and levels and never mention a paid key", async () => {
  const route = { label: "Cairn gateway", revision: "b".repeat(64) };
  const harness = spawnHarness(SPAWN_NODE_ID, { managedRouteFor: () => route });
  await assert.rejects(harness.port.createPane(SPAWN_NODE_ID, WORKING_DIRECTORY, { ...SPAWN_REQUESTER, paidCodexKey: "grok" }),
    (error: Error) => { assert.match(error.message, /A Grok agent needs its launch route/u); assert.doesNotMatch(error.message, /paid key/iu); return true; });
  const pool = LaneReservations.open(":memory:", { ceilings: { [SPAWN_NODE_ID]: 2 }, loadAllowsStart: () => true },
    () => ({ nodes: { [SPAWN_NODE_ID]: { slotOccupancy: 0, launchCredits: [] } } }) as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  const handler = new SpawnHandler({
    accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port, reservations: pool,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000,
    placement: { nodes: () => [SPAWN_NODE_ID], read: () => ({ leg: route, daemonGeneration: 1, runtime: "1.0.0", route }) },
    readPaidModel: () => Promise.resolve({ answer: "not-served" }),
  });
  try {
    for (const [label, extra, requester] of [
      ["non-operator", { kind: "codex", model: "grok-4.7" }, { ...SPAWN_REQUESTER, operator: false }],
      ["non-codex", { kind: "claude", model: "grok-4.7" }, SPAWN_REQUESTER],
      ["unplaced", { kind: "codex", model: "grok-4.7" }, SPAWN_REQUESTER],
    ] as const) {
      const reply = await handler.handleClientMessage({ ...spawnMessage(), ...extra, paidKey: "grok", parentAgentId: null }, requester);
      assert.ok(reply?.type === "error", label);
      assert.doesNotMatch(reply.message, /paid key|paid codex/iu, `${label}: ${reply.message}`);
    }
    const placement = { mode: "explicit", nodeId: SPAWN_NODE_ID, version: "1", startId: "54a3b319-dded-49aa-b61e-47eca196ffcc" } as const;
    for (const [label, extra, expected] of [
      ["unknown model", { model: "gpt-5.5" }, /does not support that model/u],
      ["unknown effort", { model: "grok-4.7", effort: "max" as const }, /does not accept that reasoning effort/u],
      ["not served", { model: "grok-4.7", effort: "high" as const }, /does not serve that model/u],
    ] as const) {
      const reply = await handler.handleManagedMessage({
        type: "agent.spawn.managed", requestId: `grok-${label}`, name: "grok-lane", kind: "codex", paidKey: "grok",
        workingDirectory: WORKING_DIRECTORY, parentAgentId: null, placement, ...extra,
      }, { ...SPAWN_REQUESTER, admissionOwner: "operator", operator: true });
      assert.ok(reply.type === "agent.spawn.placement" && reply.status === "reusable", label);
      assert.match(reply.message ?? "", expected, label);
      assert.doesNotMatch(reply.message ?? "", /paid key|paid codex/iu, `${label}: ${reply.message ?? ""}`);
    }
  } finally { pool.close(); }
});

const CLOSING_SESSION = "0d64dda8-17ab-4b62-85d7-726fb7ad7261";

/** The real auto-close over the real store, told of one DONE; the feed, the pane close and the parent's prompt are the far side. */
async function closeAfterDone(pool: LaneReservations, spawned: AgentSpawnedMessage) {
  const { nodeId, agentId, paneId, name } = spawned;
  const sessionId = CLOSING_SESSION;
  const lane = { type: "agent.state", nodeId, agentId, paneId, name, agentName: name, agentKind: spawnMessage().kind, sessionId,
    occurrenceId: spawned.occurrenceId ?? "occurrence-new", role: "lane", state: "waiting", questionId: null,
    parentAgentId: "parent-agent", parentRef: { kind: "name", node: nodeId, value: "parent-orch" } } as unknown as AgentStateMessage;
  const parent = { nodeId, occurrenceId: "parent-occurrence", agentId: "parent-agent", sessionId: "parent-session", name: "parent-orch", role: "orchestrator" };
  pool.observe(nodeId, { position: { sessionId: "feed", sequence: 1 }, agents: [lane], panes: new Set([paneId]), deferred: undefined, sessionWorkspaces: new Map([[paneId, "workspace-1"]]) });
  const told = Promise.withResolvers<string>();
  let queued!: (report: unknown) => void;
  let written!: (id: string, occurrenceId: string) => void;
  let listed!: (list: unknown) => void;
  let departed!: (outcome: { kind: "confirmed" }) => void;
  let due!: () => void;
  const autoClose = new LaneAutoClose({
    feed: { getRoster: () => [lane, parent].map(message => ({ nodeId, message })), laneCountInventory: () => [], subscribe: () => () => undefined,
      locateOccurrence: () => ({ sessionId: parent.sessionId, agentStatus: "idle" }),
      lookupKillTarget: () => ({ announced: true, occurrenceId: lane.occurrenceId, agentStatus: "idle", paneId, generation: 1 }),
      onAuthoritativeList: (listener: typeof listed) => { listed = listener; return () => undefined; },
      registerPendingKill: (_node: string, _target: unknown, _owner: string, watch: { onSettled: typeof departed }) => {
        departed = watch.onSettled;
        return { markWriteAttempted: () => undefined, remove: () => undefined };
      } },
    reports: { onReportAttempts: (listeners: { queued: typeof queued; written: typeof written }) => { ({ queued, written } = listeners); return () => undefined; },
      submitNotice: (_target: unknown, text: string) => told.resolve(text) },
    reservations: pool, leases: new LeaseRegistry({ ttlMs: 20_000 }), diagnostics: (line: string) => { if (line.includes('"action":"skip"')) told.resolve(line); },
    input: { runInAgentOrder: (_node: string, _session: string, _occurrence: string, run: () => Promise<void>) => run() },
    port: { closePane: (options: { onWriteAttempted: () => void }) => {
      options.onWriteAttempted();
      queueMicrotask(() => departed({ kind: "confirmed" }));
      return Promise.resolve({ kind: "accepted" });
    } }, departureDeadlineMs: 1000, timer: (callback: () => void, delay: number) => { if (delay === 30_000) due = callback; return () => undefined; },
  } as unknown as ConstructorParameters<typeof LaneAutoClose>[0]);
  queued({ attemptId: "attempt", sendId: "00000001", completionHeadline: "done", sender: lane,
    target: { nodeId, sessionId: parent.sessionId, occurrenceId: parent.occurrenceId } });
  written("attempt", parent.occurrenceId);
  listed({ nodeId, complete: false, turns: [{ lane, status: "idle", completed: true, recovered: false }] });
  due?.();
  if (due === undefined) told.resolve("never armed");
  const notice = await told.promise;
  const command = pool.closedLaneCommand({ nodeId, sessionId, occurrenceId: lane.occurrenceId });
  autoClose.close();
  return { notice, command };
}

void test("a one-shot lane closes after its DONE and can be reopened, whichever message started it", async context => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-one-shot-close-"));
  context.after(async () => { await rm(folder, { recursive: true, force: true }); });
  for (const mode of ["unplaced", "explicit", "automatic"] as const) await context.test(mode, async () => {
    const path = join(folder, `${mode}.sqlite`);
    const route = { label: "Own login", revision: "a".repeat(64) };
    const harness = spawnHarness(SPAWN_NODE_ID, { managedRouteFor: () => route, protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN });
    harness.capabilities.add("agent.start.attempt");
    const agent = spawnMessage().kind;
    harness.dispatcher.queue("agent.start", { outcome: "ok", result: { agentId: "terminal-1", sessionId: CLOSING_SESSION, paneId: "pane-1" } });
    harness.dispatcher.onDispatch = action => {
      if (action === "agent.start") harness.records.emit(harness.observation({ agent,
        agent_session: { source: `herdr:${agent}`, agent, kind: "id", value: CLOSING_SESSION } }));
    };
    const pool: LaneReservations = LaneReservations.open(path, mode === "automatic" ? { ceilings: { [SPAWN_NODE_ID]: 2 }, loadAllowsStart: () => true } : undefined,
      () => ({ nodes: { [SPAWN_NODE_ID]: { slotOccupancy: 0, launchCredits: [] } } }) as unknown as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
    try {
      const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port, reservations: pool,
        startTimeoutMs: REMOTE_START_TIMEOUT_MS, readinessTimeoutMs: REMOTE_READINESS_TIMEOUT_MS, daemonCallTimeoutMs: REMOTE_DAEMON_CALL_TIMEOUT_MS,
        directoryResolver: { resolve: () => Promise.resolve({ absolutePath: WORKING_DIRECTORY }) },
        placement: { nodes: () => [SPAWN_NODE_ID], read: () => ({ leg: harness.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) },
        parentRoster: () => [{ nodeId: SPAWN_NODE_ID, agentId: "parent-agent", name: "parent-orch", parentAgentId: null, role: "orchestrator" }] });
      const { type, nodeId, ...fields } = spawnMessage();
      const requester = { ...SPAWN_REQUESTER, admissionOwner: "browser:operator", oneShot: true, profile: null };
      const start = async () => {
        if (mode === "unplaced") return await handler.handleClientMessage({ ...fields, type, nodeId }, requester);
        const placement = { version: "1", startId: "14a3b319-dded-49aa-b61e-47eca196ffcc", ...(mode === "explicit" ? { mode, nodeId } : { mode }) } as const;
        const request = { ...fields, type: "agent.spawn.managed", workingDirectory: ".", parentAgentId: "parent-agent", parentNodeId: nodeId, placement } as const;
        const preview = await handler.handleManagedMessage(request, requester, undefined, undefined, true);
        assert.ok(preview.type === "agent.spawn.placement" && preview.offer, JSON.stringify(preview));
        return await handler.handleManagedMessage({ ...request, placement: { ...placement, confirmation: preview.offer } }, requester, undefined, undefined, true);
      };
      const spawned = await start();
      assert.ok(spawned.type === "agent.spawned", JSON.stringify([spawned, harness.diagnostics, harness.dispatcher.actions]));
      const { notice, command } = await closeAfterDone(pool, spawned);
      const reopen = `cairn lane reopen agent-one --machine ${SPAWN_NODE_ID} --brief <file>`;
      assert.match(notice, /closed/u);
      assert.equal(command, reopen);
      const database = new DatabaseSync(path, { readOnly: true });
      try {
        assert.partialDeepStrictEqual(JSON.parse(String(database.prepare("SELECT state FROM lane_attempts").get()?.state)), { phase: "done", oneShot: true });
        assert.partialDeepStrictEqual(readLaneAttemptPage(database, 0), { kind: "rows", rows: [{ phase: "done", name: "agent-one", managed: false }] });
      } finally { database.close(); }
    } finally { pool.close(); }
  });
});

void test("a Muse resume whose check failed says so instead of naming the conversation open", async () => {
  const harness = spawnHarness();
  const cause = "Could not check whether that Muse conversation is running";
  harness.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "session-live", cause } });
  const handler = new SpawnHandler({ accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    port: harness.port,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
    parentRoster: () => [{ nodeId: SPAWN_NODE_ID, agentId: "parent-agent", name: "parent-orch", parentAgentId: null, role: "orchestrator" }],
    startTimeoutMs: 5_000,
    readinessTimeoutMs: 1_000,
    daemonCallTimeoutMs: 1_000,
    bypassFor: () => "allowed",
  });

  const response = await handler.handleClientMessage(spawnMessage(), SPAWN_REQUESTER);

  assert.equal(response.type, "error", JSON.stringify(response));
  const line = response.type === "error" ? response.message : "";
  assert.match(line, new RegExp(cause, "u"));
  assert.doesNotMatch(line, /Already open/u);
});

void test("a fresh ticket start runs in its own copy, and a resume, a refusal or a machine without copies opens nothing new", async () => {
  const copy = { kind: "copy", root: "/copies/a", startFolder: "/copies/a/sub", mainCheckout: "/main", branch: "agent/a", others: ["/copies/b"] };
  const start = async (answers: readonly unknown[], change: Partial<AgentSpawnMessage> = {}, offered = true, failStart = false, startTakes = 0) => {
    const time = manualSpawnTime();
    const harness = spawnHarness(SPAWN_NODE_ID, time);
    if (offered) { harness.capabilities.add("lane.copy"); harness.offered.add("lane.copy"); }
    for (const result of answers) harness.dispatcher.queue("lane.copy", { outcome: "ok", result });
    if (failStart) harness.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "daemon-unavailable" } });
    harness.dispatcher.onDispatch = action => {
      if (action !== "agent.start") return;
      if (startTakes > 0) time.advanceTo(startTakes);
      if (!failStart) harness.records.emit(harness.observation());
    };
    const response = await remoteStartHandler(harness, time).handleClientMessage({ ...spawnMessage(), ...change },
      { ...SPAWN_REQUESTER, ticket: "CAI-1" });
    const sent = harness.dispatcher.actions.map((action, at) => [action, harness.dispatcher.payloads[at] as Record<string, unknown>] as const);
    return { response, actions: harness.dispatcher.actions, sent };
  };
  const folderOf = (run: Awaited<ReturnType<typeof start>>) => run.sent.find(([action]) => action === "workspace.create")?.[1].workingDirectory;

  const own = await start([copy]);
  assert.equal(folderOf(own), "/copies/a/sub");
  assert.partialDeepStrictEqual(own.response, { type: "agent.spawned",
    ownCopy: { folder: "/copies/a/sub", branch: "agent/a", mainCheckout: "/main", others: ["/copies/b"] } });
  assert.partialDeepStrictEqual(own.sent[0], ["lane.copy", { op: "make", ticket: "CAI-1", workingDirectory: spawnMessage().workingDirectory }]);

  const asToday = await start([{ kind: "as-today", line: "No own copy: not a main checkout." }]);
  assert.equal(folderOf(asToday), spawnMessage().workingDirectory);
  assert.partialDeepStrictEqual(asToday.response, { type: "agent.spawned", ownCopyLine: "No own copy: not a main checkout." });

  const refused = await start([{ kind: "refused", line: "Could not fetch the main branch from GitHub." }, { kind: "removed" }]);
  assert.deepEqual(refused.actions, ["lane.copy", "lane.copy"]);
  assert.partialDeepStrictEqual(refused.response, { type: "error" });

  const failed = await start([copy, { kind: "kept", line: "It holds changes or files.", folder: "/copies/a" }], {}, true, true);
  assert.partialDeepStrictEqual(failed.sent.at(-1), ["lane.copy", { op: "remove" }]);
  assert.match((failed.response as { message: string }).message, /Own copy kept: It holds changes or files\. \/copies\/a$/u);

  const late = await start([copy], {}, true, true, 170_000);
  assert.equal(late.actions.filter(action => action === "lane.copy").length, 1);
  assert.match((late.response as { message: string }).message, /Own copy may remain: \/copies\/a\/sub$/u);

  for (const run of [await start([], {}, false), await start([copy], { kind: "claude", resumeSessionId: "0b4c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3" })]) {
    assert.equal(run.actions.includes("lane.copy"), false);
    assert.equal(folderOf(run), spawnMessage().workingDirectory);
  }
});

void test("a copy call asks for no more time than the machine allows, waits out a pending fence, and says why it failed", async () => {
  const make = { op: "make", attemptId: "attempt", lane: "a", ticket: "CAI-1", kind: "codex", workingDirectory: "/repo" } as const;
  const ask = async (outcomes: readonly Parameters<SpawnHarness["dispatcher"]["queue"]>[1][], offered = true) => {
    const time = manualSpawnTime();
    const harness = spawnHarness(SPAWN_NODE_ID, time);
    harness.dispatcher.budgetCeilingMs = 60_000;
    // A pending fence hides the action from the usable list and leaves it in the offered one.
    if (offered) harness.offered.add("lane.copy");
    for (const outcome of outcomes) harness.dispatcher.queue("lane.copy", outcome);
    return await harness.port.laneCopy(SPAWN_NODE_ID, make, SPAWN_REQUESTER, 165_000);
  };
  const removed = { outcome: "ok", result: { kind: "removed" } } as const;
  assert.deepEqual(await ask([removed]), { kind: "removed" });
  assert.equal(await ask([], false), "unoffered");
  for (const [outcome, line] of [
    [{ outcome: "refused", reason: { code: "stale-fence" } }, /did not finish/u],
    [{ outcome: "refused", reason: { code: "budget-expired" } }, /took too long/u],
    [{ outcome: "unknown", cause: "leg-closed" }, /^No answer from the machine/u],
  ] as const) {
    assert.match((await ask([outcome]) as { line: string }).line, line);
  }
});

void test("a make refused after the copy was added, as when its marker cannot be written, asks for the removal", async () => {
  const refused = { kind: "refused", line: "Could not make the lane's own copy." } as const;
  for (const [removal, line] of [[{ kind: "removed" }, refused.line],
    [{ kind: "kept", line: "It holds changes or files.", folder: "/copies/a" }, `${refused.line} Own copy kept: It holds changes or files. /copies/a`],
    [{ kind: "refused", line: "No answer from the machine. Repeat the start." }, `${refused.line} A copy may remain.`],
    [{ kind: "kept", line: "The copy is gone; its empty folder is still open in a program:", folder: "/copies/a" },
      `${refused.line} The copy is gone; its empty folder is still open in a program: /copies/a`]] as const) {
    const asked: string[] = [];
    const made = await makeOwnCopy(payload => { asked.push(payload.op); return Promise.resolve(payload.op === "make" ? refused : removal); },
      { attemptId: "attempt", lane: "a", ticket: "CAI-1", kind: "codex", workingDirectory: "/repo" }, 1_000, () => 10_000);
    assert.deepEqual([asked, made], [["make", "remove"], { kind: "refused", line }]);
  }
});

void test("a start refused on the machine and repeated runs under a new launch ID, in the same copy", async context => {
  const reservations = LaneReservations.open(":memory:", undefined, () => assert.fail("Capacity policy is disabled"));
  context.after(() => reservations.close());
  const time = manualSpawnTime();
  const harness = spawnHarness(SPAWN_NODE_ID, time);
  harness.capabilities.add("agent.start.attempt");
  harness.capabilities.add("lane.copy");
  harness.offered.add("lane.copy");
  const copy = { kind: "copy", root: "/copies/a", startFolder: "/copies/a", mainCheckout: "/main", branch: "agent/a", others: [] };
  for (const result of [copy, { kind: "removed" }, copy]) harness.dispatcher.queue("lane.copy", { outcome: "ok", result });
  harness.dispatcher.queue("workspace.create", { outcome: "refused", reason: { code: "node-version-unavailable", requiredNodeVersion: "22" } });
  harness.dispatcher.onDispatch = action => { if (action === "agent.start") harness.records.emit(harness.observation()); };
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port, reservations,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: REMOTE_START_TIMEOUT_MS,
    readinessTimeoutMs: REMOTE_READINESS_TIMEOUT_MS, daemonCallTimeoutMs: REMOTE_DAEMON_CALL_TIMEOUT_MS, clock: time.clock, timer: time.timer });
  const start = () => spawn.handleClientMessage({ ...spawnMessage(), parentAgentId: null },
    { ...SPAWN_REQUESTER, admissionOwner: "node:operator", ticket: "CAI-1" });
  assert.equal((await start()).type, "error");
  const again = await start();
  assert.equal(again.type, "agent.spawned", JSON.stringify(again));
  const sent = (wanted: string) => harness.dispatcher.actions.flatMap((action, at) => action === wanted ? [harness.dispatcher.payloads[at] as Record<string, string>] : []);
  const [first, second] = sent("workspace.create");
  assert.notEqual(second!.attemptId, first!.attemptId);
  assert.equal(new Set(sent("lane.copy").map(payload => payload.attemptId)).size, 1);
  assert.deepEqual(sent("lane.copy").map(payload => payload.startId), [undefined, first!.attemptId, undefined]);
});

void test("a copy that took the answer's time leaves the start only what is left", async () => {
  const time = manualSpawnTime();
  const harness = spawnHarness(SPAWN_NODE_ID, time);
  harness.capabilities.add("lane.copy");
  harness.offered.add("lane.copy");
  harness.dispatcher.queue("lane.copy", { outcome: "ok",
    result: { kind: "copy", root: "/copies/a", startFolder: "/copies/a", mainCheckout: "/main", branch: "agent/a", others: [] } });
  harness.dispatcher.queue("lane.copy", { outcome: "ok", result: { kind: "removed" } });
  harness.dispatcher.onDispatch = action => {
    if (action === "lane.copy") time.advanceTo(Math.max(time.clock(), 166_000));
    if (action === "pane.readiness") time.advanceTo(166_002);
    if (action === "agent.start") harness.records.emit(harness.observation());
  };
  const response = await remoteStartHandler(harness, time).handleClientMessage(spawnMessage(), { ...SPAWN_REQUESTER, ticket: "CAI-1" });
  assert.equal(response.type, "error", JSON.stringify(response));
  assert.equal(harness.dispatcher.actions.includes("agent.start"), false);
});

void test("a make that was never sent is asked once, and its line stands alone", async () => {
  const time = manualSpawnTime();
  const harness = spawnHarness(SPAWN_NODE_ID, time);
  harness.offered.add("lane.copy");
  // A fence that was never acknowledged, so the wait for it runs out.
  harness.authority.credentialGenerationChanged([SPAWN_NODE_ID]);
  const asked: string[] = [];
  const made = makeOwnCopy((payload, budgetMs) => { asked.push(payload.op); return harness.port.laneCopy(SPAWN_NODE_ID, payload, SPAWN_REQUESTER, budgetMs); },
    { attemptId: "attempt", lane: "a", ticket: "CAI-1", kind: "codex", workingDirectory: "/repo" }, 1_000, () => 10_000);
  time.advanceTo(2_000);
  assert.deepEqual(await made, { kind: "refused", line: "The machine could not be asked for the lane's own copy." });
  assert.deepEqual([asked, harness.dispatcher.actions], [["make"], []]);
});

void test("a terminal that took the start's time gets no agent, and the person hears why", async () => {
  const time = manualSpawnTime();
  const harness = spawnHarness(SPAWN_NODE_ID, time);
  harness.capabilities.add("lane.copy");
  harness.offered.add("lane.copy");
  harness.dispatcher.queue("lane.copy", { outcome: "ok",
    result: { kind: "copy", root: "/copies/a", startFolder: "/copies/a", mainCheckout: "/main", branch: "agent/a", others: [] } });
  harness.dispatcher.queue("lane.copy", { outcome: "ok", result: { kind: "removed" } });
  harness.dispatcher.onDispatch = action => {
    if (action === "workspace.create") time.advanceTo(150_000);
    if (action === "agent.start") harness.records.emit(harness.observation());
  };
  const response = await remoteStartHandler(harness, time).handleClientMessage(spawnMessage(), { ...SPAWN_REQUESTER, ticket: "CAI-1" });
  assert.match((response as { message: string }).message, /No time was left to start an agent/u);
  assert.equal(harness.dispatcher.actions.includes("agent.start"), false);
});

void test("a browser start with a ticket keeps a row without a capacity policy, copies once however often it is sent, and a refused team starts nothing", async context => {
  const folder = await mkdtemp(join(tmpdir(), "cairn-web-ticket-"));
  const databasePath = join(folder, "lanes.sqlite");
  const reservations = LaneReservations.open(databasePath, undefined, () => assert.fail("Capacity policy is disabled"));
  context.after(async () => {
    reservations.close();
    await rm(folder, { recursive: true, force: true });
  });
  const harness = spawnHarness();
  for (const capability of ["lane.copy", "agent.start.attempt"] as const) harness.capabilities.add(capability);
  harness.offered.add("lane.copy");
  harness.dispatcher.queue("lane.copy", { outcome: "ok", result: { kind: "as-today", line: "No own copy: not a main checkout." } });
  harness.dispatcher.onDispatch = action => { if (action === "agent.start") harness.records.emit(harness.observation()); };
  const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port,
    reservations, directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER, startTimeoutMs: REMOTE_START_TIMEOUT_MS,
    readinessTimeoutMs: REMOTE_READINESS_TIMEOUT_MS, daemonCallTimeoutMs: REMOTE_DAEMON_CALL_TIMEOUT_MS });
  const request = { ...spawnMessage(), parentAgentId: null, ticket: "CAI-1" };
  const requester = { ...SPAWN_REQUESTER, admissionOwner: "browser:operator", ticket: "CAI-1" };

  const refused = await spawn.handleClientMessage({ ...request, requestId: "refused-team" },
    { ...requester, ticketRefusal: () => Promise.resolve("No connected Linear workspace has the team CAI") });
  assert.partialDeepStrictEqual(refused, { type: "error", code: "validation-failed", fieldPath: "ticket" });
  assert.deepEqual(harness.dispatcher.actions, []);

  const first = await spawn.handleClientMessage(request, requester);
  assert.partialDeepStrictEqual(first, { type: "agent.spawned", ownCopyLine: "No own copy: not a main checkout." });
  const actions = [...harness.dispatcher.actions];
  const repeated = await spawn.handleClientMessage(request, { ...requester, ticketRefusal: () => assert.fail("a held start is not asked again") });
  assert.equal(repeated.type, "agent.spawned", JSON.stringify(repeated));
  assert.deepEqual(harness.dispatcher.actions, actions);
  assert.equal(actions.filter(action => action === "lane.copy").length, 1);

  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = database.prepare("SELECT state FROM lane_attempts WHERE request_id = ?").get(request.requestId);
    assert.partialDeepStrictEqual(JSON.parse(String(row?.state)), { ticket: "CAI-1" });
  } finally {
    database.close();
  }
});

for (const [title, mode, refusedTeam] of [
  ["a managed ticket start on a chosen machine saves why there is no copy", "explicit", undefined],
  ["a managed ticket start the host places says a refused team at the field and starts nothing", "automatic", "No connected Linear workspace has the team CAI"],
  ["a repeated managed ticket start keeps one copy", "explicit", undefined],
] as const) {
  void test(title, async context => {
    const folder = await mkdtemp(join(tmpdir(), "cairn-managed-ticket-"));
    const path = join(folder, "lanes.sqlite");
    const route = { label: "Own login", revision: "a".repeat(64) };
    const harness = spawnHarness(SPAWN_NODE_ID, { managedRouteFor: () => route, protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN });
    for (const capability of ["agent.start.attempt", "lane.copy"] as const) harness.capabilities.add(capability);
    harness.offered.add("lane.copy");
    harness.dispatcher.queue("lane.copy", { outcome: "ok", result: { kind: "as-today", line: "No own copy: not a main checkout." } });
    const agent = spawnMessage().kind;
    harness.dispatcher.queue("agent.start", { outcome: "ok", result: { agentId: "terminal-1", sessionId: CLOSING_SESSION, paneId: "pane-1" } });
    harness.dispatcher.onDispatch = action => {
      if (action === "agent.start") harness.records.emit(harness.observation({ agent,
        agent_session: { source: `herdr:${agent}`, agent, kind: "id", value: CLOSING_SESSION } }));
    };
    const pool = LaneReservations.open(path, mode === "automatic" ? { ceilings: { [SPAWN_NODE_ID]: 2 }, loadAllowsStart: () => true } : undefined,
      () => ({ nodes: { [SPAWN_NODE_ID]: { slotOccupancy: 0, launchCredits: [] } } }) as unknown as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
    context.after(async () => { pool.close(); await rm(folder, { recursive: true, force: true }); });
    const handler = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: harness.port, reservations: pool,
      startTimeoutMs: REMOTE_START_TIMEOUT_MS, readinessTimeoutMs: REMOTE_READINESS_TIMEOUT_MS, daemonCallTimeoutMs: REMOTE_DAEMON_CALL_TIMEOUT_MS,
      directoryResolver: { resolve: () => Promise.resolve({ absolutePath: WORKING_DIRECTORY }) },
      placement: { nodes: () => [SPAWN_NODE_ID], read: () => ({ leg: harness.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) } });
    const { type, nodeId, ...fields } = spawnMessage();
    void type;
    const requester = { ...SPAWN_REQUESTER, admissionOwner: "browser:operator", profile: null, ticket: "CAI-1",
      ticketRefusal: () => Promise.resolve(refusedTeam) };
    const placement = { version: "1", startId: "14a3b319-dded-49aa-b61e-47eca196ffcc", ...(mode === "explicit" ? { mode, nodeId } : { mode }) } as const;
    const request = { ...fields, type: "agent.spawn.managed", workingDirectory: ".", parentAgentId: null, placement } as const;
    const preview = await handler.handleManagedMessage(request, requester, undefined, undefined, true);
    if (refusedTeam !== undefined) {
      assert.partialDeepStrictEqual(preview, { type: "error", code: "validation-failed", fieldPath: "ticket", message: refusedTeam });
      assert.deepEqual(harness.dispatcher.actions, []);
      return;
    }
    assert.ok(preview.type === "agent.spawn.placement" && preview.offer, JSON.stringify(preview));
    const confirmed = { ...request, placement: { ...placement, confirmation: preview.offer } };
    const started = await handler.handleManagedMessage(confirmed, requester, undefined, undefined, true);
    assert.partialDeepStrictEqual(started, { type: "agent.spawned", ownCopyLine: "No own copy: not a main checkout." });
    if (title.startsWith("a repeated")) await handler.handleManagedMessage(confirmed, requester, undefined, undefined, true);
    for (const action of ["lane.copy", "agent.start"]) assert.equal(harness.dispatcher.actions.filter(done => done === action).length, 1);
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      // The fields an answer is rebuilt from after "pending".
      assert.partialDeepStrictEqual(JSON.parse(String(database.prepare("SELECT state FROM lane_attempts").get()?.state)),
        { replyFields: { ownCopyLine: "No own copy: not a main checkout." } });
    } finally {
      database.close();
    }
  });
}

void test("a Gemini model mismatch refuses the start with both models, closes only when ended, and replays after a restart", async () => {
  const makeHarness = () => {
    const harness = spawnHarness(SPAWN_NODE_ID, {
      protocolFor: () => CONNECTOR_PROTOCOL_VERSION_MIN,
      managedRouteFor: () => ({ label: "Gemini gateway", revision: "fixture" }),
      geminiRouteFor: () => ({ route: "configured", label: "Gemini gateway" }),
    });
    for (const capabilities of [harness.capabilities, harness.offered]) capabilities.add("agent.start.attempt");
    return harness;
  };
  const makeHandler = (harness: ReturnType<typeof spawnHarness>) => new SpawnHandler({
    accountRefusalFor: () => undefined,
    machines: { isConnected: () => true },
    port: harness.port,
    directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
    parentRoster: () => [{
      nodeId: SPAWN_NODE_ID, agentId: "parent-agent", name: "parent-orch", parentAgentId: null, role: "orchestrator",
    }],
    startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000,
  });
  const geminiRequester = {
    ...SPAWN_REQUESTER,
    profile: null,
    profileException: "gemini" as const,
    expectedRoute: { kind: "gemini" as const, route: { label: "Gemini gateway", revision: "fixture" } },
  };

  for (const agentEnded of [true, false]) {
    const harness = makeHarness();
    harness.dispatcher.queue("agent.start", {
      outcome: "refused",
      reason: {
        code: "gemini-model-mismatch",
        requestedModel: "gemini-3.1-flash-lite-preview",
        actualModel: "Gemini 4 Neon (High)",
        agentEnded,
      },
    });
    const response = await makeHandler(harness).handleClientMessage(
      { ...spawnMessage(), kind: "gemini", parentAgentId: null, model: "gemini-3.1-flash-lite-preview" },
      geminiRequester,
    );
    assert.equal(response.type, "error", JSON.stringify(response));
    assert.equal(response.daemonCode, agentEnded ? GEMINI_MODEL_MISMATCH_FAILURE : undefined, JSON.stringify(response));
    assert.match(response.message, /Gemini 4 Neon \(High\)/u);
    assert.match(response.message, /gemini-3\.1-flash-lite-preview/u);
    assert.equal(harness.dispatcher.actions.includes("pane.close"), agentEnded);
    if (!agentEnded) {
      assert.equal(response.message, "agy ran Gemini 4 Neon (High) instead of gemini-3.1-flash-lite-preview. It still runs in pane pane-1; close that pane.");
    }
  }

  // Host reservation: model-mismatch with agentEnded false holds the slot even with no live list; agentEnded true releases and replays the mismatch reason.
  const heldPool = LaneReservations.open(":memory:", { ceilings: { [SPAWN_NODE_ID]: 1 }, loadAllowsStart: () => true },
    () => ({ nodes: { [SPAWN_NODE_ID]: { slotOccupancy: 0, launchCredits: [] } } }) as unknown as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  try {
    const route = { label: "Gemini gateway", revision: "fixture" };
    const heldHarness = makeHarness();
    let settledEnded = false;
    heldHarness.dispatcher.queue("agent.start", {
      outcome: "refused",
      reason: { code: "gemini-model-mismatch", requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: false },
    });
    const heldHandler = new SpawnHandler({
      accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: heldHarness.port, reservations: heldPool,
      readStartAttempt: (_node, id) => Promise.resolve({
        outcome: {
          kind: "bound", start: "consumed",
          pane: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" },
          receipt: { result: { paneId: "pane-1", agentId: "terminal-1", sessionId: null } },
          settlement: { kind: "model-mismatch", attemptId: id, requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: settledEnded },
        },
        isCurrent: () => true,
      }),
      directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
      placement: { nodes: () => [SPAWN_NODE_ID], read: () => ({ leg: heldHarness.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) },
      startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000,
    });
    const startId = "14a3b319-dded-49aa-b61e-47eca196ffcc";
    const baseManaged = {
      type: "agent.spawn.managed" as const, requestId: "req-hold-1", name: "worker-cai-7857", kind: "gemini" as const,
      workingDirectory: WORKING_DIRECTORY, parentAgentId: null, model: "gemini-3.1-flash-lite-preview",
      placement: { version: "1" as const, mode: "explicit" as const, nodeId: SPAWN_NODE_ID, startId },
    };
    const managedRequester = { ...geminiRequester, admissionOwner: "browser:operator" };
    const preview = await heldHandler.handleManagedMessage(baseManaged, managedRequester);
    assert.ok(preview.type === "agent.spawn.placement" && preview.offer, JSON.stringify(preview));
    const confirmed = { ...baseManaged, placement: { ...baseManaged.placement, confirmation: preview.offer } };
    const unproved = await heldHandler.handleManagedMessage(confirmed, managedRequester);
    assert.partialDeepStrictEqual(unproved, { type: "agent.spawn.placement", status: "consumed" });
    // Trigger recovery while agentEnded is false: slot must stay held even with no live list.
    await heldHandler.handleManagedMessage({ ...baseManaged, requestId: "req-hold-1b" }, managedRequester);
    const secondPreview = await heldHandler.handleManagedMessage({
      ...baseManaged, requestId: "req-hold-2", name: "worker-two-cai-7857",
      placement: { version: "1", mode: "explicit", nodeId: SPAWN_NODE_ID, startId: "24a3b319-dded-49aa-b61e-47eca196ffcc" },
    }, managedRequester);
    assert.partialDeepStrictEqual(secondPreview, { type: "agent.spawn.placement", status: "reusable", message: "Machine at lane capacity" });
    // Once the agent is proved gone (agentEnded true), replay returns the mismatch reason with ended: true and frees the slot.
    settledEnded = true;
    const replayed = await heldHandler.handleManagedMessage({ ...baseManaged, requestId: "req-hold-3" }, managedRequester);
    assert.partialDeepStrictEqual(replayed, {
      type: "agent.spawn.placement", status: "replay",
      message: "agy ran Gemini 4 Neon (High) instead of gemini-3.1-flash-lite-preview.",
      ended: true,
    });
    const freedPreview = await heldHandler.handleManagedMessage({
      ...baseManaged, requestId: "req-hold-4", name: "worker-two-cai-7857",
      placement: { version: "1", mode: "explicit", nodeId: SPAWN_NODE_ID, startId: "34a3b319-dded-49aa-b61e-47eca196ffcc" },
    }, managedRequester);
    assert.ok(freedPreview.type === "agent.spawn.placement" && freedPreview.status === "confirm", JSON.stringify(freedPreview));
  } finally {
    heldPool.close();
  }

  // Unended mismatch saves the mismatch line on the reservation so a repeat names both models and pane, and a closed pane frees the slot through checkPaneGone.
  const gonePool = LaneReservations.open(":memory:", { ceilings: { [SPAWN_NODE_ID]: 1 }, loadAllowsStart: () => true },
    () => ({ nodes: { [SPAWN_NODE_ID]: { slotOccupancy: 0, launchCredits: [] } } }) as unknown as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  try {
    const route = { label: "Gemini gateway", revision: "fixture" };
    const goneHarness = makeHarness();
    let paneClosed = false;
    goneHarness.dispatcher.queue("agent.start", { outcome: "unknown", cause: "connector restarted" });
    const goneHandler = new SpawnHandler({
      accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: goneHarness.port, reservations: gonePool,
      readStartAttempt: async (_node, id) => {
        const baseProof = {
          outcome: {
            kind: "bound" as const, start: "consumed" as const,
            pane: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" },
            receipt: { result: { paneId: "pane-1", agentId: "terminal-1", sessionId: null } },
            foreground: { kind: "gemini" as const, name: "worker-gone-cai-7857", sequence: 1 },
            settlement: { kind: "model-mismatch" as const, attemptId: id, requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: false },
          },
          isCurrent: () => true,
        };
        goneHarness.dispatcher.queue("terminal.list", {
          outcome: "ok",
          result: { panes: [{ paneId: "pane-1", state: paneClosed ? "gone" : "open" }] },
        });
        return await goneHarness.port.checkPaneGone({
          phase: "start",
          request: { nodeId: SPAWN_NODE_ID },
          binding: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" },
        }, baseProof);
      },
      directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
      placement: { nodes: () => [SPAWN_NODE_ID], read: () => ({ leg: goneHarness.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) },
      startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000,
    });
    const managedRequester = { ...geminiRequester, admissionOwner: "browser:operator" };
    const baseGone = {
      type: "agent.spawn.managed" as const, requestId: "req-gone-1", name: "worker-gone-cai-7857", kind: "gemini" as const,
      workingDirectory: WORKING_DIRECTORY, parentAgentId: null, model: "gemini-3.1-flash-lite-preview",
      placement: { version: "1" as const, mode: "explicit" as const, nodeId: SPAWN_NODE_ID, startId: "44a3b319-dded-49aa-b61e-47eca196ffcc" },
    };
    const preview = await goneHandler.handleManagedMessage(baseGone, managedRequester);
    assert.ok(preview.type === "agent.spawn.placement" && preview.offer);
    await goneHandler.handleManagedMessage({ ...baseGone, placement: { ...baseGone.placement, confirmation: preview.offer } }, managedRequester);
    // Repeat while still running: host sees the mismatch settlement, saves its line on the row, and names both models + pane instead of "unconfirmed".
    const repeatWhileHeld = await goneHandler.handleManagedMessage({ ...baseGone, requestId: "req-gone-2" }, managedRequester);
    assert.partialDeepStrictEqual(repeatWhileHeld, {
      type: "agent.spawn.placement",
      status: "replay",
      reason: "agy ran Gemini 4 Neon (High) instead of gemini-3.1-flash-lite-preview. It still runs in pane pane-1; close that pane.",
    });
    const heldReply = await goneHandler.handleManagedMessage({
      ...baseGone, requestId: "req-gone-3", name: "worker-next-cai-7857",
      placement: { version: "1", mode: "explicit", nodeId: SPAWN_NODE_ID, startId: "54a3b319-dded-49aa-b61e-47eca196ffcc" },
    }, managedRequester);
    assert.partialDeepStrictEqual(heldReply, { type: "agent.spawn.placement", status: "reusable", message: "Machine at lane capacity" });
    paneClosed = true;
    await goneHandler.handleManagedMessage({ ...baseGone, requestId: "req-gone-4" }, managedRequester);
    const freedReply = await goneHandler.handleManagedMessage({
      ...baseGone, requestId: "req-gone-5", name: "worker-next-cai-7857",
      placement: { version: "1", mode: "explicit", nodeId: SPAWN_NODE_ID, startId: "64a3b319-dded-49aa-b61e-47eca196ffcc" },
    }, managedRequester);
    assert.ok(freedReply.type === "agent.spawn.placement" && freedReply.status === "confirm", JSON.stringify(freedReply));
  } finally {
    gonePool.close();
  }

  // modelUnchecked in the saved start receipt survives recovery into AgentSpawnedMessage.
  const uncheckedPool = LaneReservations.open(":memory:", { ceilings: { [SPAWN_NODE_ID]: 2 }, loadAllowsStart: () => true },
    () => ({ nodes: { [SPAWN_NODE_ID]: { slotOccupancy: 0, launchCredits: [] } } }) as unknown as ReturnType<Parameters<typeof LaneReservations.open>[2]>);
  try {
    const route = { label: "Gemini gateway", revision: "fixture" };
    const uncheckedHarness = makeHarness();
    uncheckedHarness.dispatcher.queue("agent.start", { outcome: "unknown", cause: "connector restarted" });
    const liveAgent = {
      type: "agent.state" as const, nodeId: SPAWN_NODE_ID, agentId: "terminal-1", paneId: "pane-1",
      occurrenceId: "occ-unchecked-1", agentName: "worker-unchecked-cai-7857", agentKind: "gemini" as const,
      sessionId: "sess-unchecked-1", state: "idle" as const, inputReady: true, updatedAt: new Date().toISOString(),
      sequence: 2,
    };
    const uncheckedHandler = new SpawnHandler({
      accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: uncheckedHarness.port, reservations: uncheckedPool,
      readStartAttempt: (_node, id) => Promise.resolve({
        outcome: {
          kind: "bound", start: "consumed",
          pane: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" },
          receipt: { result: { paneId: "pane-1", agentId: "terminal-1", sessionId: "sess-unchecked-1", modelUnchecked: true } },
          settlement: { kind: "ready", attemptId: id, process: "running", sequence: 2, name: "worker-unchecked-cai-7857" },
        },
        isCurrent: () => true,
      }),
      directoryResolver: PASS_THROUGH_DIRECTORY_RESOLVER,
      placement: { nodes: () => [SPAWN_NODE_ID], read: () => ({ leg: uncheckedHarness.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route }) },
      startTimeoutMs: 5_000, readinessTimeoutMs: 1_000, daemonCallTimeoutMs: 1_000,
    });
    const managedRequester = { ...geminiRequester, admissionOwner: "browser:operator" };
    const baseUnchecked = {
      type: "agent.spawn.managed" as const, requestId: "req-unch-1", name: "worker-unchecked-cai-7857", kind: "gemini" as const,
      workingDirectory: WORKING_DIRECTORY, parentAgentId: null, model: "gemini-3.1-flash-lite-preview",
      placement: { version: "1" as const, mode: "explicit" as const, nodeId: SPAWN_NODE_ID, startId: "74a3b319-dded-49aa-b61e-47eca196ffcc" },
    };
    const preview = await uncheckedHandler.handleManagedMessage(baseUnchecked, managedRequester);
    assert.ok(preview.type === "agent.spawn.placement" && preview.offer);
    await uncheckedHandler.handleManagedMessage({ ...baseUnchecked, placement: { ...baseUnchecked.placement, confirmation: preview.offer } }, managedRequester);
    uncheckedPool.observe(SPAWN_NODE_ID, {
      position: { sessionId: "obs-1", sequence: 2 },
      agents: [liveAgent],
      sessionWorkspaces: new Map([["pane-1", "workspace-1"]]),
      readyRows: new Map([["pane-1", {
        kind: "gemini", name: "worker-unchecked-cai-7857", sequence: 2,
        terminalId: "terminal-1", workspaceId: "workspace-1", sessionId: "sess-unchecked-1",
      }]]),
    });
    const recoveredReply = await uncheckedHandler.handleManagedMessage({ ...baseUnchecked, requestId: "req-unch-2" }, managedRequester);
    assert.partialDeepStrictEqual(recoveredReply, {
      type: "agent.spawn.placement",
      status: "replay",
      result: { paneId: "pane-1", modelUnchecked: true },
    });
  } finally {
    uncheckedPool.close();
  }

  // Connector restart between agent.start and its reply recovers the recorded mismatch refusal, never "started".
  const restarted = makeHarness();
  restarted.dispatcher.queue("agent.start", { outcome: "unknown", cause: "connector restarted" });
  restarted.dispatcher.queue("agent.start.attempt", {
    outcome: "ok",
    result: {
      kind: "bound", start: "consumed",
      pane: { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" },
      receipt: { result: { paneId: "pane-1", agentId: "terminal-1", sessionId: null } },
      settlement: {
        kind: "model-mismatch", attemptId: "attempt-1",
        requestedModel: "gemini-3.1-flash-lite-preview", actualModel: "Gemini 4 Neon (High)", agentEnded: true,
      },
    },
  });
  const reservation: LaneReservation = {
    id: "attempt-1", dispatched: () => true, beforeCreate: () => undefined, createNotSent: () => undefined,
    bind: () => undefined, beforeStart: () => undefined, delivered: () => undefined,
    canClose: () => true, closed: () => undefined, finish: () => undefined, failure: () => undefined,
  };
  const recovered = await makeHandler(restarted).handleClientMessage(
    { ...spawnMessage(), kind: "gemini", parentAgentId: null, model: "gemini-3.1-flash-lite-preview" },
    { ...geminiRequester, reservation },
  );
  assert.equal(recovered.type, "error");
  assert.equal(recovered.daemonCode, GEMINI_MODEL_MISMATCH_FAILURE);
  assert.match(recovered.message, /Gemini 4 Neon \(High\)/u);
  assert.match(recovered.message, /gemini-3\.1-flash-lite-preview/u);
});
