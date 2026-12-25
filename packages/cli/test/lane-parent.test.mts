import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentParentLinks, DispatchRosterReader, stampAgentReadings } from "@cairn/connector";
import type { AgentFeedStatusMessage, AgentStateMessage } from "@cairn/contract";
import { fleetParentRefFromWire, fleetParentRefToWire, type AgentParentLink, type FleetParentRef, type RawAgentSnapshot } from "@cairn/contract/fleet";
import type { PlaneConnection } from "@cairn/host-service/plane-client";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";
import type { AdmissionClock } from "../src/admission-probe.ts";
import { runLaneParentCommand, type LaneParentRuntime } from "../src/lane-parent.ts";
import { fakePlane, feed, HERE as NODE, THERE as OTHER } from "./fake-lane-plane.mts";
import { launchCairnBin, REFUSE_SHARED_MODULES } from "./support/installation-home-guard.mts";

const ids = { lane: "11111111-1111-4111-8111-111111111111", first: "22222222-2222-4222-8222-222222222222", second: "33333333-3333-4333-8333-333333333333" };

function snapshot(name: string, cairnAgentId: string, sessionId = `${name}-session`): RawAgentSnapshot {
  return { terminal_id: `${name}-terminal`, pane_id: `${name}-pane`, name, agent: "claude", agent_status: "idle",
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: sessionId }, cairn_agent_id: cairnAgentId, cairn_agent_id_status: "bound" } as RawAgentSnapshot;
}
const lane = snapshot("build-1", ids.lane);
const firstParent = snapshot("first-orch", ids.first);
const secondParent = snapshot("second-orch", ids.second);
const link = (value: string, label: string): AgentParentLink => ({ ref: { kind: "cairn", node: NODE, value }, label });

/** The sidecar's row, built by hand because the source-import fence keeps its mapping out of this package. */
function wireRow(agent: RawAgentSnapshot, listed: readonly RawAgentSnapshot[]): AgentStateMessage {
  const parentAgentId = agent.parent_agent_id ?? null;
  const named = (node: string, name: string): FleetParentRef => ({ kind: "name", node, name });
  const local = (id: string): FleetParentRef => {
    if (id.startsWith("name:")) return named(NODE, id.slice("name:".length));
    const live = listed.find(other => other.terminal_id === id)?.name;
    return live ? named(NODE, live) : { kind: "id", node: NODE, id };
  };
  const reference = agent.parent_link !== undefined
    ? agent.parent_link === null ? undefined : fleetParentRefFromWire(agent.parent_link.ref)
    : agent.parent_node && agent.parent_name ? named(agent.parent_node, agent.parent_name)
    : parentAgentId === null ? undefined : local(parentAgentId);
  return { type: "agent.state", nodeId: NODE, state: "starting", sessionId: agent.agent_session?.value ?? null, agentKind: "claude", questionId: null,
    agentId: agent.terminal_id, occurrenceId: `${agent.terminal_id}-occurrence`, paneId: agent.pane_id, parentAgentId,
    name: agent.name || `unnamed agent (${agent.pane_id})`,
    ...(agent.name ? { agentName: agent.name } : agent.restored_name ? { restoredName: agent.restored_name } : {}),
    ...(reference === undefined ? {} : { parentRef: fleetParentRefToWire(reference) }),
    ...(agent.cairn_agent_id_status === undefined ? {} : { cairnAgentId: agent.cairn_agent_id ?? null, cairnAgentIdStatus: agent.cairn_agent_id_status }) };
}

/** A roster and parent-links file on disk, stamped by the connector's own code. */
async function machine(context: TestContext, roster: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "lane-parent-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const rosterPath = join(directory, "dispatch-roster.json");
  await writeFile(rosterPath, JSON.stringify({ version: 2, agents: roster }));
  const parentLinks = new AgentParentLinks({ path: join(directory, "agent-parent-links.json"), nodeId: NODE, onDiagnostic: () => undefined });
  const dispatchRoster = new DispatchRosterReader({ path: rosterPath, nodeId: NODE });
  const rows = (agents: RawAgentSnapshot[]): AgentStateMessage[] => {
    const stamped = stampAgentReadings({ event: "agent.list", agents }, { unroutedGemini: undefined, identities: undefined, laneTickets: undefined, paidPanes: undefined,
      dispatchRoster, parentLinks, launchReadback: undefined, claudeSessionStatus: undefined, livePermissionMode: undefined, slashCommands: undefined, activeRuns: undefined });
    assert.equal(stamped.event, "agent.list");
    return stamped.agents.map(agent => wireRow(agent, stamped.agents));
  };
  const assign = (parent: AgentParentLink | null, child: RawAgentSnapshot = lane) => parentLinks.set(child, parent, () => undefined);
  return { rosterPath, rows, assign };
}

function plane(roster: readonly AgentStateMessage[], feeds: readonly AgentFeedStatusMessage[], overrides: Partial<PlaneConnection> = {}): PlaneConnection {
  return { ...fakePlane({ roster, feeds }, () => []).plane, ...overrides };
}

async function ask(rows: readonly AgentStateMessage[], rosterPath: string, overrides: Partial<LaneParentRuntime> = {},
  feeds: readonly AgentFeedStatusMessage[] = [feed(NODE, "feed-available")]) {
  const printed: string[] = [];
  const code = await runLaneParentCommand([], { print: line => printed.push(line), warn: () => undefined,
    environment: { HERDR_PANE_ID: lane.pane_id }, readRosterPath: () => Promise.resolve(rosterPath),
    connect: () => Promise.resolve({ nodeId: NODE, plane: plane(rows, feeds) }), ...overrides });
  return [code, ...printed.map(line => JSON.parse(line) as unknown)];
}

const under = (name: string, node = NODE) => [0, { status: "parent", name, machine: node }];
const unreadable = (reason: string) => [3, { status: "unreadable", reason }];
const rostered = { "build-1": { parentName: "first-orch", parentAgentId: ids.first } };

void test("lane parent answers the new parent after set-parent moves a rostered lane", async context => {
  const { rows, assign, rosterPath } = await machine(context, rostered);
  const agents = [lane, firstParent, secondParent];
  assert.deepEqual(await ask(rows(agents), rosterPath), under("first-orch"));
  await assign(link(ids.second, "second-orch"));
  assert.deepEqual(await ask(rows(agents), rosterPath), under("second-orch"));
});

void test("lane parent answers none after the parent is cleared", async context => {
  const { rows, assign, rosterPath } = await machine(context, rostered);
  await assign(null);
  assert.deepEqual(await ask(rows([lane, firstParent]), rosterPath), [0, { status: "none" }]);
});

void test("lane parent answers a parent assigned to a lane that had none", async context => {
  const { rows, assign, rosterPath } = await machine(context);
  assert.deepEqual(await ask(rows([lane, firstParent]), rosterPath), [0, { status: "none" }]);
  await assign(link(ids.first, "first-orch"));
  assert.deepEqual(await ask(rows([lane, firstParent]), rosterPath), under("first-orch"));
});

void test("lane parent keeps the assigned parent after a clear starts a new session", async context => {
  const { rows, assign, rosterPath } = await machine(context, rostered);
  await assign(link(ids.second, "second-orch"));
  assert.deepEqual(await ask(rows([snapshot("build-1", ids.lane, "after-clear"), firstParent, secondParent]), rosterPath), under("second-orch"));
});

void test("lane parent answers the parent's current name after a rename", async context => {
  const { rows, assign, rosterPath } = await machine(context);
  await assign(link(ids.first, "first-orch"));
  assert.deepEqual(await ask(rows([lane, { ...firstParent, name: "renamed-orch" }]), rosterPath), under("renamed-orch"));
});

void test("lane parent answers none for a lane that is not in the roster", async context => {
  const { rows, rosterPath } = await machine(context, { "other-lane": { parentName: "first-orch" } });
  assert.deepEqual(await ask(rows([lane, firstParent]), rosterPath), [0, { status: "none" }]);
});

void test("lane parent answers unreadable and never none when the connector is stopped", async context => {
  const { rows, rosterPath } = await machine(context);
  for (const feeds of [[feed(NODE, "feed-unavailable")], []] as const) {
    assert.deepEqual(await ask(rows([lane]), rosterPath, {}, [...feeds]), unreadable("feed-unavailable"));
  }
});

void test("lane parent answers unreadable for a broken roster and none for an absent one", async context => {
  const { rows, rosterPath } = await machine(context);
  const listed = rows([lane]);
  for (const contents of ["{", JSON.stringify({ version: 2, agents: { "build-1": { parentName: "" } } })]) {
    await writeFile(rosterPath, contents);
    assert.deepEqual(await ask(listed, rosterPath), unreadable("roster-unreadable"), contents);
  }
  await rm(rosterPath);
  assert.deepEqual(await ask(listed, rosterPath), [0, { status: "none" }]);
});

void test("lane parent answers unreadable for a parent it cannot route to by name", async context => {
  const { rows, assign, rosterPath } = await machine(context);
  await assign(link(ids.first, "first-orch"));
  assert.deepEqual(await ask(rows([lane]), rosterPath), unreadable("parent-unresolved"));
  assert.deepEqual(await ask(rows([lane, firstParent, { ...secondParent, name: "first-orch" }]), rosterPath), unreadable("parent-name-ambiguous"));
  const listed = rows([lane, firstParent]);
  const remote = listed.map(row => row.name === "build-1" ? { ...row, parentRef: { kind: "cairn" as const, node: OTHER, value: ids.first } } : row);
  assert.deepEqual(await ask(remote, rosterPath), unreadable("feed-unavailable"));
  const far = listed.map(row => row.name === "first-orch" ? { ...row, nodeId: OTHER } : row.name === "build-1" ? remote[0] as AgentStateMessage : row);
  assert.deepEqual(await ask(far, rosterPath, {}, [feed(NODE, "feed-available"),
    feed(OTHER, "feed-available")]), under("first-orch", OTHER));
});

void test("lane parent answers unreadable for each missing source", async context => {
  const { rows, rosterPath } = await machine(context);
  assert.deepEqual(await ask(rows([lane]), rosterPath, { environment: {} }), unreadable("no-pane"));
  assert.deepEqual(await ask(rows([firstParent]), rosterPath), unreadable("pane-not-listed"));
  assert.deepEqual(await ask(rows([lane]).map(row => ({ ...row, parentLinksUnavailable: true })), rosterPath), unreadable("parent-links-unavailable"));
  assert.deepEqual(await ask([], rosterPath, { connect: () => Promise.reject(new Error("refused")) }), unreadable("plane-unavailable"));
});

void test("lane parent answers timeout by itself when the plane never opens", async () => {
  const limits: number[] = [];
  let expire = (): void => undefined;
  let connectSignal: AbortSignal | undefined;
  const clock: AdmissionClock = { now: () => 0, wait: () => Promise.resolve(),
    schedule: (callback, milliseconds) => { limits.push(milliseconds); expire = callback; return () => undefined; } };
  const answer = ask([], "unused", { clock, connect: signal => { connectSignal = signal; queueMicrotask(() => expire()); return new Promise(() => undefined); } });
  assert.deepEqual(await answer, unreadable("timeout"));
  assert.deepEqual([limits, connectSignal?.aborted], [[3_000], true]);
});

void test("lane parent answers unreadable and never none for a lane whose name is lost", async context => {
  const { rows, assign, rosterPath } = await machine(context, { "build-1": { parentName: "first-orch", pane: lane.pane_id, cairnAgentId: ids.lane } });
  const nameless = { ...lane, name: null };
  assert.deepEqual(await ask(rows([nameless, firstParent]), rosterPath), unreadable("agent-name-lost"));
  await assign(link(ids.first, "first-orch"));
  assert.deepEqual(await ask(rows([nameless, firstParent]), rosterPath), under("first-orch"));
});

void test("lane parent drops the connection at once after an answer and after a timeout", async context => {
  const { rows, rosterPath } = await machine(context);
  const closes: unknown[] = [];
  const answered = plane(rows([lane]), [feed(NODE, "feed-available")], { close: mode => { closes.push(mode); } });
  await ask([], rosterPath, { connect: () => Promise.resolve({ nodeId: NODE, plane: answered }) });
  assert.deepEqual(closes, ["terminate"]);

  let expire = (): void => undefined;
  const clock: AdmissionClock = { now: () => 0, wait: () => Promise.resolve(), schedule: callback => { expire = callback; return () => undefined; } };
  let dropped: (mode: unknown) => void = () => undefined;
  const closed = new Promise<unknown>(resolve => { dropped = resolve; });
  const stalled = plane([], [], { close: mode => { dropped(mode); }, waitFor: (_match, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    queueMicrotask(() => expire());
  }) });
  assert.deepEqual(await ask([], rosterPath, { clock, connect: () => Promise.resolve({ nodeId: NODE, plane: stalled }) }), unreadable("timeout"));
  assert.equal(await closed, "terminate");
});

void test("lane parent answers unresolved for a parent whose name is lost", async context => {
  const { rows, assign, rosterPath } = await machine(context);
  await assign(link(ids.first, "first-orch"));
  assert.deepEqual(await ask(rows([lane, { ...firstParent, name: null }]), rosterPath), unreadable("parent-unresolved"));
});

const unproven = { ...lane, cairn_agent_id: null, cairn_agent_id_status: "unproven" as const };

void test("lane parent trusts neither the roster nor an empty lookup for an unproven lane", async context => {
  const listed = await machine(context, rostered);
  assert.deepEqual(await ask(listed.rows([unproven, firstParent]), listed.rosterPath), unreadable("parent-links-unavailable"));
  const absent = await machine(context);
  assert.deepEqual(await ask(absent.rows([unproven]), absent.rosterPath), unreadable("parent-links-unavailable"));
});

void test("lane parent answers a saved link found for an unproven lane", async context => {
  const { rows, assign, rosterPath } = await machine(context, rostered);
  await assign(link(ids.second, "second-orch"));
  assert.deepEqual(await ask(rows([unproven, firstParent, secondParent]), rosterPath), under("second-orch"));
});

void test("lane parent answers unreadable when the identity store cannot be read", async context => {
  const { rows, rosterPath } = await machine(context, rostered);
  const blind = { ...unproven, cairn_agent_id_status: "store-unreadable" as const };
  assert.deepEqual(await ask(rows([blind, firstParent]), rosterPath), unreadable("parent-links-unavailable"));
});

void test("lane parent answers unlisted for a pane that holds two agents", async context => {
  const { rows, rosterPath } = await machine(context);
  const earlier = { ...snapshot("earlier-lane", ids.second), pane_id: lane.pane_id };
  assert.deepEqual(await ask(rows([earlier, lane]), rosterPath), unreadable("pane-not-listed"));
});

void test("lane parent answers none or a roster parent only when a saved link could be looked up", async context => {
  const unbound = { ...lane, cairn_agent_id: null, cairn_agent_id_status: "none" as const };
  const sessionless = { ...unbound, agent_session: null };
  const listed = await machine(context, rostered);
  const absent = await machine(context);
  const linked = await machine(context);
  const orch = { ...firstParent, cairn_agent_id: null, cairn_agent_id_status: "none" as const };
  const sessioned = { ...unbound, cairn_agent_id_status: "unproven" as const };
  await linked.assign({ ref: { kind: "session", node: NODE, value: JSON.stringify(["claude", "first-orch-session"]) }, label: "first-orch" }, sessioned);
  assert.deepEqual([
    await ask(listed.rows([sessionless, firstParent]), listed.rosterPath),
    await ask(absent.rows([sessionless]), absent.rosterPath),
    await ask(linked.rows([sessioned, orch]), linked.rosterPath),
  ], [unreadable("parent-links-unavailable"), unreadable("parent-links-unavailable"), under("first-orch")]);
});

void test("cairn lane parent starts without the shared CLI modules and keeps its help", async context => {
  const home = await mkdtemp(join(tmpdir(), "lane-parent-start-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const environment = { ...windowsChildVariables(process.env), HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), HERDR_PANE_ID: "w1:p1" };
  const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
  const start = async (...args: string[]) => {
    const { child, exited } = launchCairnBin(process.execPath, args, environment);
    context.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    return { code: (await exited).code, stdout, stderr };
  };
  const asked = await start(...REFUSE_SHARED_MODULES, bin, "lane", "parent");
  assert.deepEqual([asked.code, asked.stdout], [3, `${JSON.stringify({ status: "unreadable", reason: "plane-unavailable" })}\n`], asked.stderr);
  assert.match(asked.stderr, /^cairn: lane parent: /mu);
  const help = await start(bin, "lane", "parent", "--help");
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /cairn lane parent \[--pane <id>\]/u);
});
