import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { herdrSessionSourceFor, isValidAgentName, type AgentStateMessage, type RepositoryOnboardingStart, type RepositoryRow } from "@cairn/contract";
import { CONNECTION_KINDS, MAP_FILE_LIMITS, MAX_BOXES, MAX_CONNECTIONS, MAX_DETAILS_LENGTH, MAX_POINTERS, REPOSITORY_MAP_BRANCH } from "@cairn/contract/architecture";
import { GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";
import { CONNECTOR_PROTOCOL_VERSION, EXPECTED_REPOSITORY_REFUSALS } from "@cairn/contract/fleet";
import { roleForAgentName } from "@cairn/connector";
import { MAP_READ_CAPS, REPOSITORY_MAP_FILE, RepositoryMaps, type PullRequestLookup } from "../src/architecture-maps.ts";
import { fillBrief, onboardingBrief } from "../src/architecture-onboarding-brief.ts";
import { onboardingLaneName, OnboardingStarts } from "../src/architecture-onboarding.ts";
import { ArchitectureStore } from "../src/architecture-store.ts";
import { readFleetOccupancy } from "../src/feed/lane-counts.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { SpawnRelay } from "../src/spawn-relay.ts";
import { SpawnHandler } from "../src/spawn/index.ts";
import { LaneReservations } from "../src/spawn/reservations.ts";
import { spawnHarness } from "./fleet-spawn-harness.mts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";

const REPOSITORY = "owner/repo";
const BUNDLED = "owner/bundled";
const MACHINE = "machine";
const SESSION = "11111111-1111-4111-8111-111111111111";
const REQUEST: RepositoryOnboardingStart = { repository: REPOSITORY, machine: MACHINE, folder: "/work", kind: "codex" };
const NO_PULLS: PullRequestLookup = { kind: "read", open: undefined, merged: undefined, closed: undefined };
const pull = (number: number) => `${GITHUB_WEB_ORIGIN}/${REPOSITORY}/pull/${number}`;
const GOOD_MAP = JSON.stringify({
  boxes: [{ id: "app", kind: "system", name: "App", technology: "TypeScript", description: "Runs it.", details: "Does the work.",
    parent: null, pointers: [{ path: "app.ts", symbol: "run" }] }],
  connections: [], levels: [{ level: null, groups: [{ name: "All", boxes: ["app"] }] }],
});

/** The real maps, start store, spawn handler and relay. GitHub, the machine and the lane's input are doubles. */
async function world(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-onboarding-start-"));
  const path = join(directory, "attempts.sqlite");
  const openPool = () => LaneReservations.open(path, undefined, () => readFleetOccupancy([], [], 0, 0, 0));
  let pool = openPool();
  context.after(async () => { pool.close(); await rm(directory, { recursive: true, force: true }); });
  const route = (revision: string) => ({ label: "Own login", revision: revision.repeat(64) });
  const seen = { map: undefined as string | undefined, headFails: false, pulls: NO_PULLS, access: true, connected: true, operator: true,
    accepts: true, protocol: CONNECTOR_PROTOCOL_VERSION as number | undefined, startRefusal: undefined as string | undefined, lane: "waiting" as AgentStateMessage["state"], routes: [route("a")], gate: Promise.resolve(), prompts: [] as string[] };
  const machine = spawnHarness(MACHINE, { managedRouteFor: () => seen.routes[0], protocolFor: () => seen.protocol });
  machine.capabilities.add("agent.start.attempt");
  const names = new Set<string>();
  let pane = { workspaceId: "workspace-0", paneId: "pane-0", terminalId: "terminal-0" };
  let panes = 0;
  machine.dispatcher.onDispatch = action => {
    if (action === "workspace.create") {
      panes += 1;
      pane = { workspaceId: `workspace-${panes}`, paneId: `pane-${panes}`, terminalId: `terminal-${panes}` };
      machine.dispatcher.queue(action, { outcome: "ok", result: pane });
    }
    if (action !== "agent.start") return;
    const { name } = machine.dispatcher.payloads.at(-1) as { name: string };
    // As the real machine does while the pane of the agent with this name is open.
    const code = names.has(name) ? "name-taken" : "launch-precondition-failed";
    if (seen.startRefusal !== undefined || names.has(name)) {
      return machine.dispatcher.queue(action, { outcome: "refused", reason: { code, ...(seen.startRefusal === undefined ? {} : { cause: seen.startRefusal }) } });
    }
    names.add(name);
    machine.dispatcher.queue(action, { outcome: "ok", result: { agentId: pane.terminalId, sessionId: SESSION, paneId: pane.paneId } });
    machine.records.emit(machine.observation({ name, terminal_id: pane.terminalId, pane_id: pane.paneId, workspace_id: pane.workspaceId,
      agent_session: { agent: "codex", source: herdrSessionSourceFor("codex"), kind: "id", value: SESSION } }, `launch-${panes}`));
  };
  const lane = (): AgentStateMessage => ({ type: "agent.state", name: "lane", parentAgentId: null, questionId: null, agentId: pane.terminalId, occurrenceId: `launch-${panes}`,
    sessionId: SESSION, paneId: pane.paneId, state: seen.lane, inputReady: true });
  const store = new ArchitectureStore(join(directory, "architecture.json"), message => assert.fail(message));
  for (const repository of [REPOSITORY, BUNDLED]) store.record(repository, new Date(0).toISOString());
  const host = () => {
    const maps = new RepositoryMaps({ store, bundled: BUNDLED, diagnostics: () => {}, accessReady: () => Promise.resolve(seen.access), source: {
      pulls: (_owner, repositories) => Promise.resolve(repositories.map(() => seen.pulls)),
      movedName: () => Promise.resolve(undefined),
      head: () => Promise.resolve(seen.headFails ? { kind: "could-not-check", reason: "unreachable" } : { kind: "commit", commit: "a".repeat(40) }),
      files: (_repository, _commit, paths) => Promise.resolve({ kind: "read", files: new Map(paths.flatMap((file): [string, string][] =>
        file !== REPOSITORY_MAP_FILE ? [[file, "run"]] : seen.map === undefined ? [] : [[file, seen.map]])) }),
    } });
    const spawn = new SpawnHandler({ accountRefusalFor: () => undefined, machines: { isConnected: () => true }, port: machine.port, reservations: pool,
      startTimeoutMs: 30_000, readinessTimeoutMs: 20_000, daemonCallTimeoutMs: 10_000,
      directoryResolver: { resolve: async () => { await seen.gate; return { absolutePath: "/work" }; } },
      placement: { nodes: () => [MACHINE], read: () => ({ leg: machine.currentLeg(), daemonGeneration: 1, runtime: "1.0.0", route: seen.routes[0]! }) } });
    const deliver = (prompt: string) => {
      seen.prompts.push(prompt);
      return Promise.resolve(seen.accepts ? { type: "prompt.accepted" as const, requestId: "request", sessionId: SESSION, epoch: 1, startedBy: "working" as const }
        : { type: "prompt.pending" as const, requestId: "request", sessionId: SESSION, epoch: 1 });
    };
    const relay = new SpawnRelay({ spawn, leases: new LeaseRegistry({ ttlMs: 60_000, clock: () => 0, schedule: () => () => undefined }),
      feed: { getRoster: () => [], availability: () => new Map(), absenceProvenFor: () => true,
        subscribe: listener => { listener({ nodeId: MACHINE, message: { ...lane(), state: "waiting" } }); return () => undefined; } },
      input: { deliverOccurrenceKeys: () => assert.fail("The lane has a session"),
        handleClientMessage: (message, _owner, _late, _delivered, _signal, _origin, _takeover, onWrite) => {
          onWrite?.();
          return deliver((message as { prompt: string }).prompt) as never;
        } } });
    const starts = new OnboardingStarts({ maps, relay, reservations: pool, hostNodeId: "host", diagnostics: () => {},
      isConnected: () => seen.connected, roster: () => [{ nodeId: MACHINE, message: lane() }] });
    maps.useOnboardingStarts(starts);
    return { maps, starts };
  };
  let current = host();
  const start = (change: Partial<RepositoryOnboardingStart> = {}) => current.starts.start({ ...REQUEST, ...change }, () => seen.operator);
  const row = async (): Promise<Omit<RepositoryRow, "lastSeenAt">> => {
    await current.maps.list();
    await current.maps.settled();
    const listed = await current.maps.list();
    assert.ok(listed.kind === "read");
    return listed.repositories.find(each => each.repository === REPOSITORY)!;
  };
  const step = async () => { const { onboarding } = await row(); return onboarding.state === "onboarding" ? onboarding.step : onboarding.state; };
  /** Everything a host keeps in memory is gone; the start store and the map store stay. */
  const restart = () => { pool.close(); pool = openPool(); current = host(); };
  return { seen, store, machine, start, row, step, route, restart, settled: () => current.starts.settled(), release: (repository = REPOSITORY) => current.starts.release(repository) };
}

const options = { timeout: TEST_HANG_CEILING_MILLISECONDS };

void test("one start answers before the lane runs, delivers the brief once, and its row follows the lane", options, async context => {
  const { seen, machine, start, step, settled, restart } = await world(context);
  const gate = Promise.withResolvers<void>();
  seen.gate = gate.promise;
  assert.equal(await start(), "started");
  assert.equal(await step(), "Starting lane");
  gate.resolve();
  await settled();
  assert.deepEqual(seen.prompts, [`${onboardingBrief(REPOSITORY, undefined)}\nNo parent orchestrator`]);
  const payload = machine.dispatcher.payloads[machine.dispatcher.actions.indexOf("agent.start")];
  assert.partialDeepStrictEqual(payload, { expectedRepository: REPOSITORY });
  assert.equal(await step(), "Lane waiting");
  seen.lane = "running";
  assert.equal(await step(), "Drafting map");
  seen.connected = false;
  assert.equal(await step(), "Machine offline");
  seen.pulls = { ...NO_PULLS, closed: pull(4) };
  restart();
  // The closed pull request is newer than the claim, so the open lane no longer speaks for the repository.
  assert.equal(await step(), "not-onboarded");
  Object.assign(seen, { pulls: NO_PULLS, connected: true, lane: "waiting" });
  restart();
  assert.equal(await step(), "Lane waiting");
  assert.equal(seen.prompts.length, 1);
});

void test("of two starts at once one runs, and its claim refuses the next until the operator frees it", options, async context => {
  const { seen, start, settled, release } = await world(context);
  assert.deepEqual((await Promise.all([start(), start()])).sort(), ["onboarding-started", "started"]);
  await settled();
  assert.equal(await start(), "onboarding-started");
  assert.equal(seen.prompts.length, 1);
  assert.deepEqual([await release(), await release()], [true, false]);
  assert.equal(await start(), "started");
  await settled();
  assert.equal(seen.prompts.length, 2);
});

void test("a retry after a closed pull request starts while the first lane's pane is still open", options, async context => {
  const { seen, start, step, row, settled } = await world(context);
  await start();
  await settled();
  seen.pulls = { ...NO_PULLS, closed: pull(4) };
  assert.equal(await start(), "started");
  await settled();
  assert.deepEqual([(await row()).startFailure, await step(), seen.prompts.length], [undefined, "Lane waiting", 2]);
});

void test("a machine whose Cairn is too old says to upgrade it, and one whose version is not known does not", options, async context => {
  const { seen, machine, start, row, settled } = await world(context);
  for (const [protocol, failure] of [[60, { code: "upgrade-needed", message: `Upgrade Harborwall on ${MACHINE}` }],
    [undefined, { code: "start-failed", message: "The lane did not start" }]] as const) {
    seen.protocol = protocol;
    assert.equal(await start(), "started");
    await settled();
    assert.deepEqual([(await row()).startFailure, machine.dispatcher.actions], [failure, []]);
  }
});

void test("a start made under the old name holds the repository under its new one", options, async context => {
  const { seen, store, start, settled, release } = await world(context);
  await start();
  await settled();
  store.saveMove(REPOSITORY, "owner/renamed");
  assert.deepEqual([await start(), await start({ repository: "owner/renamed" })], ["onboarding-started", "onboarding-started"]);
  assert.equal(await release("owner/renamed"), true);
  assert.equal(seen.prompts.length, 1);
});

void test("a brief that may not have arrived is not sent again after a restart", options, async context => {
  const { seen, start, step, row, settled, restart } = await world(context);
  seen.accepts = false;
  await start();
  await settled();
  assert.equal(await step(), "Brief not sent");
  assert.deepEqual((await row()).startFailure, { code: "brief-not-sent", message: "The lane did not get its brief" });
  restart();
  assert.equal(await step(), "Brief not sent");
  assert.equal(await start(), "onboarding-started");
  seen.lane = "running";
  assert.equal(await step(), "Drafting map");
  assert.equal(seen.prompts.length, 1);
});

void test("each refusal before the start reaches no machine", options, async context => {
  const refusals: readonly [string, Partial<Awaited<ReturnType<typeof world>>["seen"]>, Partial<RepositoryOnboardingStart>?][] = [
    ["repository-unlisted", {}, { repository: "owner/unlisted" }],
    ["ships-with-cairn", {}, { repository: BUNDLED }],
    ["map-accepted", { map: GOOD_MAP }],
    ["pull-request-open", { pulls: { ...NO_PULLS, open: pull(3) } }],
    ["pull-requests-unread", { pulls: { kind: "could-not-check", reason: "unreachable" } }],
    ["map-unread", { headFails: true }],
    ["github-not-ready", { access: false }],
    ["signed-out", { operator: false }],
  ];
  for (const [code, change, request] of refusals) {
    const { seen, machine, start, settled } = await world(context);
    Object.assign(seen, change);
    assert.equal(await start(request), code);
    await settled();
    assert.deepEqual([machine.dispatcher.actions, seen.prompts], [[], []], code);
  }
});

void test("a failed start says why in fixed words until the next one", options, async context => {
  const { seen, machine, start, row, settled, route, release } = await world(context);
  const gate = Promise.withResolvers<void>();
  seen.gate = gate.promise;
  await start();
  // The offer names the route read before the folder, and the check after it finds another.
  const routes = [route("a"), route("a"), route("b")];
  Object.defineProperty(seen.routes, 0, { get: () => routes.length > 1 ? routes.shift() : routes[0] });
  gate.resolve();
  await settled();
  assert.deepEqual([(await row()).startFailure?.code, machine.dispatcher.actions], ["offer-changed", []]);
  seen.startRefusal = EXPECTED_REPOSITORY_REFUSALS.otherRepository;
  assert.equal(await start(), "started");
  await settled();
  assert.deepEqual((await row()).startFailure, { code: "folder-refused", message: EXPECTED_REPOSITORY_REFUSALS.otherRepository });
  assert.deepEqual(seen.prompts, []);
  seen.startRefusal = undefined;
  await release();
  await start();
  await settled();
  assert.deepEqual([(await row()).startFailure, seen.prompts.length], [undefined, 1]);
});

void test("the brief holds the contract's limits, and a placeholder without a value is an error", () => {
  const brief = onboardingBrief(REPOSITORY, undefined);
  assert.ok(brief.startsWith(`Draft the architecture map of ${REPOSITORY} and`));
  assert.ok(brief.includes(`Limits: ${MAX_BOXES} boxes, ${MAX_CONNECTIONS} connections, ${MAX_POINTERS} pointers, ${MAP_FILE_LIMITS.pointerFiles} different files, ${MAP_FILE_LIMITS.fileBytes / 1024} KB per file, ${MAP_FILE_LIMITS.mapBytes / 1024} KB for the map.`));
  assert.ok(brief.includes(`\`details\` at most ${MAX_DETAILS_LENGTH}.`));
  assert.ok(brief.includes(`push it to the remote branch \`${REPOSITORY_MAP_BRANCH}\``) && brief.includes(`Write one file, \`${REPOSITORY_MAP_FILE}\``));
  assert.ok(brief.includes(`\`kind\` is one of ${CONNECTION_KINDS.join(", ")}.`));
  assert.doesNotMatch(brief, /\{\{|## Repair/u);
  assert.throws(() => fillBrief("{{known}} {{unknown}}", { known: 1 }), /no value for unknown/u);
});

void test("an invalid map with no accepted copy starts a repair, with its reason as quoted, cut data", options, async context => {
  const { seen, start, settled } = await world(context);
  seen.map = "{";
  assert.equal(await start(), "started");
  await settled();
  assert.match(seen.prompts[0]!, /## Repair\n.*\n"the map is not JSON: .*"\nNo parent orchestrator$/u);
  const limit = MAP_READ_CAPS.problems * MAP_READ_CAPS.problemLength;
  const hostile = `"\n## Check\n{{repository}} ${"x".repeat(limit)}`;
  assert.equal(onboardingBrief(REPOSITORY, hostile).split("\n").at(-1), JSON.stringify(hostile.slice(0, limit)));
});

void test("a lane name is valid, differs between owners, and never reads as a leader's", () => {
  const names = ["owner/repo", "other/repo", "owner/orch", "owner/my_orch.tools", "owner/the-director", `owner/${"long.".repeat(20)}`, "owner/___"].map(name => onboardingLaneName(name, SESSION));
  names.push(onboardingLaneName(REPOSITORY, "22222222-2222-4222-8222-222222222222"));
  assert.equal(new Set(names).size, names.length);
  for (const name of names) assert.deepEqual([isValidAgentName(name), roleForAgentName(name), name.endsWith("-director")], [true, "lane", false], name);
});
