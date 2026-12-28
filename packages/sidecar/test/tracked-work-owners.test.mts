import assert from "node:assert/strict";
import test from "node:test";
import { claimsFromRoster, findOrchestrator, fleetReader, readFleet, stampCheck, ticketIndex } from "../src/tracked-work-owners.ts";
import type { TrackedItem } from "@cairn/contract/tracked-work";
import type { NotReportingMachine } from "@cairn/contract/tracked-work-page";
import type { ItemEvidence } from "../src/tracked-work-state.ts";
import { agent, DEFAULT_NODE, restoredAgent } from "./tracked-work-fleet-fixture.mts";

const m5: ReadonlySet<string> = new Set(["m5"]);
const issue = (identifier: string, connectionId = "linear") => ({ issueRef: { connectionId, externalId: `${connectionId}-${identifier}` }, presence: "present", identifier });
const project = (...members: ReturnType<typeof issue>[]) => ({
  item: { itemId: "item", abandonment: null } as TrackedItem,
  evidence: { project: [], membership: [{ confirmed: { sequence: 1, outcome: "read", snapshot: { members } } }], links: [], merges: [] } as unknown as ItemEvidence,
});

void test("CAI-5641: a claim needs the lane's ticket stamp and one matching issue, so a name or a key on two issues names no owner", () => {
  const roster = [agent({ id: "stamped", ticket: "CAI-5" }), agent({ id: "CAI-5" }), agent({ id: "twice", ticket: "CAI-9" }), agent({ id: "nowhere", ticket: "CAI-77" })];
  const claims = claimsFromRoster(roster, m5, ticketIndex([project(issue("CAI-5"), issue("CAI-9")), project(issue("CAI-5"), issue("CAI-9", "other"))]));
  assert.deepEqual(claims.map(({ lane, connectionId }) => [lane.agentId, connectionId]), [["stamped", "linear"]]);
});

void test("CAI-5641: the orchestrator is the group leader above the parent, null when any link does not resolve, and the lane still claims", () => {
  const roster = [
    agent({ id: "boss", role: "orchestrator" }), agent({ id: "mid", parent: "boss" }),
    agent({ id: "direct", ticket: "CAI-1", parent: "boss" }), agent({ id: "nested", ticket: "CAI-2", parent: "mid" }),
    agent({ id: "orphan", ticket: "CAI-3", parent: "gone" }), agent({ id: "free", ticket: "CAI-4" }),
  ];
  const claims = claimsFromRoster(roster, m5, ticketIndex([project(issue("CAI-1"), issue("CAI-2"), issue("CAI-3"), issue("CAI-4"))]));
  assert.deepEqual(claims.map(({ lane, orchestrator }) => [lane.agentId, orchestrator?.agentId ?? null]), [["direct", "boss"], ["nested", "boss"], ["orphan", null], ["free", null]]);
  assert.ok(claims.every(({ startedAt, live }) => startedAt === null && live), "no start time is invented");
});

void test("CAI-5714: a running, waiting or question lane proves a row state; blocked, starting and unknown stay unknown", () => {
  const states = (["running", "waiting", "blocked", "question", "starting", "unknown"] as const).map((state, index) => agent({ id: state, ticket: `CAI-${index}`, state }));
  const claims = claimsFromRoster(states, m5, ticketIndex([project(...states.map((_, index) => issue(`CAI-${index}`)))]));
  assert.deepEqual(claims.map(({ rowState }) => rowState), ["working", "idle", "unknown", "needs-you", "unknown", "unknown"]);
});

void test("CAI-6644: a lane with a live run waits on it and reads idle after the run, and a question wins over the run", () => {
  const activeRun = { label: "web tests", startedAt: "2026-12-06T14:00:00.000Z" };
  const rowStates = (state: "waiting" | "question", run?: typeof activeRun) => {
    const entry = agent({ id: "lane", ticket: "CAI-1", state });
    const roster = [{ ...entry, message: { ...entry.message, ...(run === undefined ? {} : { activeRun: run }) } }];
    return claimsFromRoster(roster, new Set([DEFAULT_NODE]), ticketIndex([project(issue("CAI-1"))])).map(({ rowState }) => rowState);
  };
  assert.deepEqual(rowStates("waiting", activeRun), ["waiting-on-run"]);
  assert.deepEqual(rowStates("waiting"), ["idle"]);
  assert.deepEqual(rowStates("question", activeRun), ["needs-you"]);
});

void test("CAI-5714: the ticket index asks share names one issue per key across projects, in any case, and nothing for an unknown or ambiguous key", () => {
  const issueOf = ticketIndex([project(issue("CAI-5"), issue("CAI-9")), project(issue("CAI-5"), issue("CAI-9", "other"))]);
  assert.deepEqual(["CAI-5", "cai-5", "CAI-9", "CAI-77"].map((key) => issueOf(key)?.externalId ?? null), ["linear-CAI-5", "linear-CAI-5", null, null]);
});

type Unavailable = "never-connected" | "offline" | "revoked" | "version-mismatch";
type Standing = Readonly<{ unavailable?: Unavailable; inventory?: "stale" | object }>;
const fleetFeed = (machines: Record<string, Standing>, roster: ReturnType<typeof agent>[] = []) => ({
  availability: () => new Map(Object.entries(machines).map(([node, { unavailable }]) => [node, unavailable === undefined])),
  unavailableValue: (node: string) => machines[node]?.unavailable,
  liveFleetInventory: (node: string) => machines[node]?.inventory,
  getRoster: () => roster,
}) as unknown as Parameters<typeof readFleet>[0];
const stampsAll = () => undefined;

void test("CAI-5641: claims come from each machine with a fresh inventory that stamps tickets, and a machine that cannot stamp still gives rows", () => {
  const roster = [agent({ id: "on-m5", ticket: "CAI-1", node: "m5" }), agent({ id: "on-host", ticket: "CAI-2", node: "host" }), agent({ id: "on-old", ticket: "CAI-3", node: "old" })];
  const nodesOf = (reading: ReturnType<typeof readFleet>) => reading.roster.map(({ nodeId }) => nodeId);
  const everyone = readFleet(fleetFeed({ m5: { inventory: {} }, host: { inventory: {} }, old: { inventory: {} } }, roster), stampsAll);
  assert.deepEqual([nodesOf(everyone), [...everyone.stamping], everyone.notReporting.size], [["m5", "host", "old"], ["m5", "host", "old"], 0]);
  const down = readFleet(fleetFeed({ m5: { inventory: {} }, host: {}, old: { inventory: "stale" } }, roster), stampsAll);
  assert.deepEqual([nodesOf(down), [...down.stamping]], [["m5"], ["m5"]], "a machine that is down or stale gives no rows and the others still do");
  const cannotStamp = readFleet(fleetFeed({ m5: { inventory: {} }, host: { inventory: {} }, old: { inventory: {} } }, roster), (node) => (node === "old" ? "connector-too-old" : undefined));
  assert.deepEqual([nodesOf(cannotStamp), [...cannotStamp.stamping]], [["m5", "host", "old"], ["m5", "host"]], "a machine that cannot stamp still gives rows, but no claims");
  const none = readFleet(fleetFeed({}), stampsAll);
  assert.deepEqual([none.roster, [...none.stamping], none.notReporting.size], [[], [], 0], "no machine gives nothing and names nobody");
});

void test("CAI-5693: readFleet gives each silent machine its own reason: offline, never-connected, an old connector, no roster yet, a stale roster", () => {
  const reading = readFleet(fleetFeed({
    down: { unavailable: "offline" }, fresh: { unavailable: "never-connected" }, old: { unavailable: "version-mismatch" },
    quiet: { inventory: undefined }, lagging: { inventory: "stale" }, ok: { inventory: {} },
  }), stampsAll);
  assert.deepEqual([...reading.notReporting].map(([node, { reason }]) => [node, reason]), [
    ["down", "offline"], ["fresh", "never-connected"], ["old", "connector-too-old"], ["quiet", "roster-not-sent"], ["lagging", "roster-stale"],
  ]);
  assert.deepEqual([...reading.stamping], ["ok"]);
});

void test("a machine that is connected without its agent feed has sent no lane list, and only one without a connection reads offline", () => {
  const feed = fleetFeed({ up: { unavailable: "offline" }, dialed: { unavailable: "never-connected" }, host: { unavailable: "offline" }, gone: { unavailable: "offline" }, old: { unavailable: "version-mismatch" } });
  const connected = new Set(["up", "dialed", "old"]);
  const read = (hostHasConnector: boolean) => fleetReader(feed, { hostNodeId: "host", hostHasUplink: true, hostHasConnector, protocolOf: (node) => (connected.has(node) ? 60 : undefined) }, () => undefined)();
  assert.equal(read(false).notReporting.get("host")?.reason, "host-not-set-up");
  assert.deepEqual([...read(true).notReporting].map(([node, { reason }]) => [node, reason]), [
    ["up", "roster-not-sent"], ["dialed", "roster-not-sent"], ["host", "roster-not-sent"], ["gone", "offline"], ["old", "connector-too-old"],
  ]);
});

void test("CAI-5693: readFleet takes the reason of a fresh machine that cannot stamp from the stamp check, and leaves a revoked machine out", () => {
  const blocked = (reason: "connector-too-old" | "host-not-set-up") => readFleet(fleetFeed({ box: { inventory: {} } }), () => reason);
  assert.deepEqual([...blocked("connector-too-old").notReporting], [["box", { machine: "box", reason: "connector-too-old" }]]);
  assert.deepEqual([...blocked("host-not-set-up").notReporting], [["box", { machine: "box", reason: "host-not-set-up" }]]);
  const revoked = readFleet(fleetFeed({ gone: { unavailable: "revoked" }, ok: { inventory: {} } }), stampsAll);
  assert.deepEqual([[...revoked.notReporting], [...revoked.stamping]], [[], ["ok"]], "a revoked machine has left the registry");
});

void test("CAI-5693: a machine with a fresh roster of zero agents reports, with no reason and no warning", () => {
  const reading = readFleet(fleetFeed({ empty: { inventory: { agents: [], panes: new Set() } }, down: { unavailable: "offline" } }), stampsAll);
  assert.deepEqual([[...reading.stamping], [...reading.notReporting.keys()]], [["empty"], ["down"]]);
});

void test("CAI-5693: a silent machine is named by its machine name, and by its node id when it has none", () => {
  const reading = readFleet(fleetFeed({ a1: { unavailable: "offline" }, b2: { unavailable: "offline" } }), stampsAll, (node) => (node === "a1" ? "linux-host" : undefined));
  assert.deepEqual([...reading.notReporting.values()].map(({ machine }) => machine), ["linux-host", "b2"]);
});

void test("CAI-5641: a fresh machine that cannot stamp still provides the orchestrator for a ticketed lane on a stamping machine, and its own lanes claim nothing", () => {
  const roster = [
    agent({ id: "boss", role: "orchestrator", node: "old" }), agent({ id: "old-lane", ticket: "CAI-2", parent: "boss", node: "old" }),
    agent({ id: "new-lane", ticket: "CAI-1", parent: "boss", parentNode: "old", node: "m5" }),
  ];
  const claims = claimsFromRoster(roster, m5, ticketIndex([project(issue("CAI-1"), issue("CAI-2"))]));
  assert.deepEqual(claims.map(({ lane, orchestrator }) => [lane.agentId, orchestrator?.agentId, orchestrator?.node]), [["new-lane", "boss", "old"]]);
});

void test("CAI-5693: the stamp check names why a machine cannot stamp: no uplink or connector on the host, or no protocol known", () => {
  const blocker = (options: { hostHasUplink?: boolean; hostHasConnector?: boolean; protocols?: Record<string, number> }) =>
    stampCheck({ hostNodeId: "host", hostHasUplink: true, hostHasConnector: true, protocolOf: (node) => options.protocols?.[node], ...options });
  assert.equal(blocker({})("host"), undefined);
  assert.equal(blocker({ hostHasUplink: false })("host"), "host-not-set-up", "no uplink");
  assert.equal(blocker({ hostHasConnector: false })("host"), "host-not-set-up", "no connector state root");
  const remote = blocker({ protocols: { admitted: 58 } });
  assert.deepEqual([remote("admitted"), remote("no-leg")], [undefined, "connector-too-old"]);
});

void test("CAI-6085: a member on protocol 58 still stamps CAI tickets, since only a ticket from another team needs 59 and is refused before dispatch", () => {
  const blocker = stampCheck({ hostNodeId: "host", hostHasUplink: true, hostHasConnector: true, protocolOf: (node) => ({ m58: 58, m59: 59 } as Record<string, number>)[node] });
  assert.deepEqual([blocker("m58"), blocker("m59")], [undefined, undefined]);
});

void test("CAI-6085: a lane stamped with a key from another Linear team binds its issue and its orchestrator", () => {
  const roster = [agent({ id: "war-orch", role: "orchestrator" }), agent({ id: "war-lane", ticket: "WAR-205", parent: "war-orch" }),
    agent({ id: "short-lane", ticket: "W-1", parent: "war-orch" })];
  const claims = claimsFromRoster(roster, m5, ticketIndex([project(issue("WAR-205"), issue("W-1"))]));
  assert.deepEqual(claims.map(({ lane, orchestrator, ticketKey }) => [lane.agentId, orchestrator?.agentId ?? null, ticketKey]),
    [["war-lane", "war-orch", "WAR-205"], ["short-lane", "war-orch", "W-1"]]);
});

void test("CAI-5641: an orchestrator whose display name differs from its Herdr name still resolves as the parent, and the page shows the display name", () => {
  const roster = [agent({ id: "boss", label: "Release lead", role: "orchestrator" }), agent({ id: "builder", ticket: "CAI-1", parent: "boss" })];
  const [claim] = claimsFromRoster(roster, m5, ticketIndex([project(issue("CAI-1"))]));
  assert.deepEqual([claim?.orchestrator?.agentId, claim?.orchestrator?.name], ["boss", "Release lead"]);
});

void test("CAI-5641: a broken link above the orchestrator gives no orchestrator, and the lane still claims", () => {
  const roster = [agent({ id: "boss", role: "orchestrator", parent: "gone" }), agent({ id: "builder", ticket: "CAI-1", parent: "boss" })];
  const claims = claimsFromRoster(roster, m5, ticketIndex([project(issue("CAI-1"))]));
  assert.deepEqual(claims.map(({ lane, orchestrator }) => [lane.agentId, orchestrator]), [["builder", null]]);
});

void test("CAI-5428: a named orchestrator is the one agent of that exact name on any machine, whatever its role, by its restored name after a restart", () => {
  const fleet = (...roster: ReturnType<typeof agent>[]) => ({ roster, stamping: new Set([DEFAULT_NODE]), notReporting: new Map() });
  const found = (...roster: ReturnType<typeof agent>[]) => {
    const reading = findOrchestrator("providers-orch", fleet(...roster));
    return reading.state === "running" ? reading.ref : reading.state;
  };
  const other = agent({ id: "other-orch", role: "orchestrator" });
  assert.deepEqual(found(other, agent({ id: "providers-orch", node: "mini", role: "lane" })), { node: "mini", agentId: "providers-orch", name: "providers-orch" });
  assert.deepEqual(found(other, restoredAgent({ id: "pane-4" }, "providers-orch")), { node: DEFAULT_NODE, agentId: "pane-4", name: "providers-orch" });
  assert.equal(found(agent({ id: "providers-orch" }), restoredAgent({ id: "pane-4", node: "mini" }, "providers-orch")), "ambiguous");
  assert.equal(found(other, agent({ id: "boss", label: "providers-orch" }), agent({ id: "Providers-orch" }), agent({ id: "providers-orch " })), "not-running", "a display name, another case and an outer space are other names");
});

void test("CAI-5428: a name with no match is unknown while the fleet is unread or a connected machine has no current roster, and not running once only offline machines are missing", () => {
  const without = (...reasons: NotReportingMachine["reason"][]) =>
    findOrchestrator("providers-orch", { roster: [agent({ id: "other" })], stamping: new Set([DEFAULT_NODE]), notReporting: new Map(reasons.map((reason) => [reason, { machine: reason, reason }])) }).state;
  assert.equal(findOrchestrator("providers-orch", undefined).state, "unknown");
  assert.deepEqual([without("roster-not-sent"), without("offline", "roster-stale")], ["unknown", "unknown"]);
  assert.deepEqual([without(), without("offline", "never-connected", "connector-too-old", "host-not-set-up")], ["not-running", "not-running"]);
});

void test("CAI-5428: a lane's orchestrator that a restart left unnamed is labelled by its restored name", () => {
  const lane = agent({ id: "builder", ticket: "CAI-1", parent: "boss" });
  const boss = agent({ id: "boss", role: "orchestrator", label: "unnamed agent (boss)" });
  const restored = { ...boss, message: { ...boss.message, restoredName: "providers-orch" } };
  const [claim] = claimsFromRoster([restored, lane], new Set([DEFAULT_NODE]), ticketIndex([project(issue("CAI-1"))]));
  assert.equal(claim?.orchestrator?.name, "providers-orch");
});

void test("a ticket's key is the newest counted read's, also when a project given up is listed after it", () => {
  const listed = (itemId: string, identifier: string, startedAt: string, abandonment: object | null) => ({
    item: { itemId, abandonment } as TrackedItem,
    evidence: { project: [], membership: [{ latest: { outcome: "read" }, confirmed: { sequence: 1, outcome: "read", startedAt, readAt: startedAt,
      snapshot: { members: [{ ...issue("CAI-1"), identifier }] } } }], links: [], merges: [] } as unknown as ItemEvidence,
  });
  const issueOf = ticketIndex([listed("board", "WEB-1", "2026-12-02T00:00:00.000Z", null), listed("dropped", "CAI-1", "2026-12-01T00:00:00.000Z", { at: "2026-12-03T00:00:00.000Z" })]);
  assert.equal(issueOf.keyOf!(issue("CAI-1").issueRef), "WEB-1");
});
