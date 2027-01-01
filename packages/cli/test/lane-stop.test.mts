import assert from "node:assert/strict";
import test from "node:test";
import type { AgentKillAckMessage, AgentKillReportMessage, ClientMessage, ServerMessage } from "@cairn/contract";
import { CAIRN_COMMANDS } from "@cairn/contract/command-help";
import { LANE_STOP_USAGE, runLaneStopCommand, type LaneStopRuntime } from "../src/lane-stop.ts";
import { agent, fakePlane, feed, HERE, ROSTER, THERE, under, UP, type Fake, type Script as LaneScript } from "./fake-lane-plane.mts";

type KillMessage = Extract<ClientMessage, { type: "agent.kill" }>;
type KillReport = AgentKillReportMessage;

function report(kill: KillMessage, overrides: Partial<KillReport> = {}): KillReport {
  return { type: "agent.kill.report", requestId: kill.requestId, nodeId: kill.nodeId, agentId: kill.agentId, occurrenceId: kill.occurrenceId,
    sessionId: kill.sessionId, paneId: kill.paneId, revision: 1, departure: "pane-closed-seen", verdict: "none-running", fullyRemoved: true,
    agentProcess: "gone", agentIdentified: true, coverage: "complete", unobservedCount: 0, survivors: [], zombies: [], ...overrides };
}

type Script = LaneScript & Readonly<{
  /** The plane's answers to one agent.kill, in order: "gone" adds the roster's agent.gone, and "close" drops the socket. */
  kill?: (message: KillMessage) => ReadonlyArray<ServerMessage | "gone" | "close">;
}>;

function ack(kill: KillMessage, extra: Partial<AgentKillAckMessage> = {}): ServerMessage {
  return { type: "agent.kill.ack", requestId: kill.requestId, nodeId: kill.nodeId, agentId: kill.agentId, occurrenceId: kill.occurrenceId,
    sessionId: kill.sessionId, paneId: kill.paneId, daemonResult: "accepted", reportDueMs: 1_000, ...extra };
}
const CLOSED = (kill: KillMessage) => [ack(kill), report(kill), "gone" as const];

type Run = Readonly<{ code: number; printed: string[]; warned: string[]; fake: Fake; connects: number }>;
async function run(args: readonly string[], script: Script = {}, environment: NodeJS.ProcessEnv = {}, checkPane?: LaneStopRuntime["checkPane"]): Promise<Run> {
  const fake = fakePlane(script, message => message.type !== "agent.kill" ? [] : (script.kill ?? CLOSED)(message).map(answer => answer === "gone"
    ? { type: "agent.gone", nodeId: message.nodeId, agentId: message.agentId, sessionId: message.sessionId,
      paneId: message.paneId, occurrenceId: message.occurrenceId, reason: "pane-closed" } : answer));
  const printed: string[] = [];
  const warned: string[] = [];
  let connects = 0;
  const runtime: LaneStopRuntime = { print: line => printed.push(line), warn: line => warned.push(line), environment, checkPane,
    // The report wait ends as soon as the timer turns, so a missing report never holds a test.
    reportMarginMilliseconds: 0,
    connect: () => { connects += 1; return Promise.resolve({ plane: fake.plane, nodeId: HERE }); } };
  const code = await runLaneStopCommand(args, runtime);
  return { code, printed, warned, fake, connects };
}
const kills = (fake: Fake) => fake.sent.filter((message): message is KillMessage => message.type === "agent.kill");
const inPane = (name: string) => ({ HERDR_PANE_ID: `${name}-pane` });

void test("the command reference excludes lanes that the stop command refuses", async () => {
  const result = await run(["build-1"], {}, { CAIRN_AGENT_KIND: "lane" });
  assert.equal(result.code, 1);
  assert.match(result.warned.join("\n"), /lanes do not stop lanes/u);
  assert.deepEqual(CAIRN_COMMANDS.get("lane stop")?.[2], ["operator", "director", "orchestrator"]);
});

void test("usage errors exit 2 before connecting, and the help lists every exit code", async () => {
  for (const args of [[], ["build-1", "extra"], ["bad name"], ["build-1", "--machine", ""], ["build-1", "--force"]]) {
    const result = await run(args);
    assert.deepEqual([result.code, result.connects], [2, 0], JSON.stringify(args));
    assert.match(result.warned.join("\n"), /invalid lane stop command[\s\S]*cairn lane stop <agent>/u);
  }
  for (const code of ["0 closed", "3 processes survived", "4 not confirmed", "5 machine offline", "1 refused", "2 usage"]) assert.ok(LANE_STOP_USAGE.includes(code), code);
});

void test("the operator stops a lane by name with a taken-over lease, and the closed report exits 0", async () => {
  const result = await run(["build-1"]);
  assert.deepEqual([result.code, result.warned], [0, []]);
  assert.deepEqual(kills(result.fake).map(kill => ({ ...kill, requestId: "" })), [{ type: "agent.kill", requestId: "", nodeId: HERE, sessionId: "build-1-session",
    agentId: "build-1-agent", occurrenceId: "build-1-occurrence", paneId: "build-1-pane", epoch: 1, takeover: true }]);
  assert.deepEqual(result.printed, ["build-1 on machine-a: pane closed (pane-closed-seen); nothing left running; gone from the roster"]);
  assert.equal(result.fake.closed, true);
});

void test("a lane Herdr lists without its name is still stopped by the name Cairn knows", async () => {
  const roster = [...ROSTER.filter(row => row.name !== "build-1"),
    agent("build-1", HERE, undefined, { name: "unnamed agent (build-1-pane)", restoredName: "build-1", ...under("crew-orch", HERE) })];
  const result = await run(["build-1"], { roster });
  assert.deepEqual([result.code, result.warned, kills(result.fake).map(kill => kill.paneId)], [0, [], ["build-1-pane"]]);
});

void test("an orchestrator or director found by its restored name is refused and nothing is closed", async () => {
  for (const [name, reason] of [["crew-orch", "This session has no Herdr pane ID; start or resume it through Cairn."], ["cairn-director", "cannot stop a director"]] as const) {
    const roster = [...ROSTER.filter(row => row.name !== name),
      agent(name, HERE, name === "crew-orch" ? "orchestrator" : undefined, { name: `unnamed agent (${name}-pane)`, restoredName: name })];
    const result = await run([name], { roster });
    assert.deepEqual([result.code, result.warned, kills(result.fake)], [1, [`cairn: stop refused: ${reason}`], []]);
  }
});

void test("a director stored with the role lane is refused and nothing is closed", async () => {
  const roster = [...ROSTER.filter(row => row.name !== "cairn-director"), agent("cairn-director", HERE, "lane")];
  const result = await run(["cairn-director"], { roster });
  assert.deepEqual([result.code, result.warned, kills(result.fake)], [1, ["cairn: stop refused: cannot stop a director"], []]);
});

void test("--machine picks the lane when its name is on two machines, and an unknown or ambiguous name is refused", async () => {
  const roster = [...ROSTER, agent("build-1", THERE, "lane", under("crew-orch", HERE))];
  const picked = await run(["build-1", "--machine", THERE], { roster });
  assert.deepEqual([picked.code, kills(picked.fake).map(kill => kill.nodeId)], [0, [THERE]]);
  for (const [args, line] of [[["build-1"], "cairn: build-1 is on several machines; add --machine"], [["ghost"], "cairn: unknown agent ghost"],
    [["build-1", "--machine", "machine-c"], "cairn: unknown agent build-1 on machine-c"]] as const) {
    const refused = await run(args, { roster, feeds: [...UP, feed("machine-c", "feed-available")] });
    assert.deepEqual([refused.code, refused.warned, kills(refused.fake)], [1, [line], []], line);
  }
  const twice = await run(["build-1"], { roster: [...ROSTER, agent("build-1", HERE, "lane", { occurrenceId: "second" })] });
  assert.deepEqual([twice.code, twice.warned], [1, ["cairn: build-1 is ambiguous on machine-a"]]);
});

void test("only the lane's parent, the director or the operator may stop it", async () => {
  for (const [name, environment] of [["parent", inPane("crew-orch")],
    ["operator in a shell pane", { HERDR_PANE_ID: "w9:p9" }], ["operator outside herdr", {}]] as const) {
    const allowed = await run(["review-1"], {}, environment);
    assert.equal(allowed.code, 0, name);
  }
  assert.equal((await run(["legacy-lane"], {}, inPane("crew-orch"))).code, 0, "a legacy same-machine parentAgentId");
  const parentWithLaneRole = await run(["sub-lane"], { roster: [...ROSTER, agent("sub-lane", HERE, "lane", under("fresh-lane", HERE))] }, inPane("fresh-lane"));
  assert.deepEqual([parentWithLaneRole.code, parentWithLaneRole.warned, kills(parentWithLaneRole.fake)], [1, ["cairn: stop refused: lanes do not stop lanes"], []]);
  const promoted = await run(["build-1"], { roster: [...ROSTER.filter(row => row.name !== "crew-orch"), agent("crew-orch", HERE, "orchestrator")] },
    { ...inPane("crew-orch"), CAIRN_AGENT_KIND: "lane" });
  assert.deepEqual([promoted.code, promoted.warned, kills(promoted.fake).map(kill => kill.agentId)], [0, [], ["build-1-agent"]]);
  const demoted = await run(["sub-lane"], { roster: [...ROSTER, agent("sub-lane", HERE, "lane", under("fresh-lane", HERE))] },
    { ...inPane("fresh-lane"), CAIRN_AGENT_KIND: "orchestrator" });
  assert.deepEqual([demoted.code, demoted.warned, kills(demoted.fake)], [1, ["cairn: stop refused: lanes do not stop lanes"], []]);
  const unlistedPaneLane = await run(["build-1"], {}, { HERDR_PANE_ID: "w9:p9", CAIRN_AGENT_KIND: "lane" });
  assert.deepEqual([unlistedPaneLane.code, unlistedPaneLane.warned, kills(unlistedPaneLane.fake)], [1, ["cairn: stop refused: lanes do not stop lanes"], []]);
  const directorNamedLane = await run(["build-1"], { roster: [...ROSTER, agent("fix-director", HERE, "lane", under("other-orch", HERE))] }, inPane("fix-director"));
  assert.deepEqual([directorNamedLane.code, directorNamedLane.warned, kills(directorNamedLane.fake)],
    [1, ["cairn: stop refused: fix-director is not build-1's parent (crew-orch), the director, or the operator"], []]);
  for (const [args, environment, line] of [
    [["build-1"], inPane("other-orch"), "cairn: stop refused: other-orch is not build-1's parent (crew-orch), the director, or the operator"],
    [["build-1"], inPane("fresh-lane"), "cairn: stop refused: fresh-lane is not build-1's parent (crew-orch), the director, or the operator"],
    [["drifting-lane"], inPane("crew-orch"), "cairn: drifting-lane's parent links are unavailable; retry"],
    [["other-orch"], {}, "cairn: stop refused: This session has no Herdr pane ID; start or resume it through Cairn."],
    [["cairn-director"], {}, "cairn: stop refused: cannot stop a director"],
  ] as const) {
    const refused = await run(args, {}, environment);
    assert.deepEqual([refused.code, refused.warned, kills(refused.fake)], [1, [line], []], line);
  }
  const lane = await run(["build-1"], {}, { CAIRN_AGENT_KIND: "lane" });
  assert.deepEqual([lane.code, lane.connects, lane.warned], [1, 0, ["cairn: stop refused: lanes do not stop lanes"]]);
  const blind = await run(["build-1"], { feeds: [feed(THERE, "feed-available")] }, inPane("crew-orch"));
  assert.deepEqual([blind.code, blind.warned, kills(blind.fake)], [1, ["cairn: this machine's feed is unavailable; retry"], []]);
});

void test("a director stopping a lane proves its pane and sends crew scope to the host", async () => {
  const localDirector = ROSTER.map(entry => entry.name === "cairn-director" ? { ...entry, nodeId: HERE } : entry);
  const nameOnlyDirector = localDirector.map(entry => entry.name === "cairn-director" ? { ...entry, role: undefined } : entry);
  const staleRole = localDirector.map(entry => entry.name === "cairn-director" ? { ...entry, role: "lane" as const } : entry);
  for (const [roster, environment] of [[localDirector, inPane("cairn-director")],
    [nameOnlyDirector, inPane("cairn-director")],
    [ROSTER, { ...inPane("cairn-director"), CAIRN_AGENT_ROLE: " director " }],
    [ROSTER, { ...inPane("cairn-director"), CAIRN_AGENT_KIND: "director" }]] as const) {
    const checked: string[] = [];
    const result = await run(["review-1"], { roster, kill: kill =>
      [{ type: "error", requestId: kill.requestId, code: "unauthorized", message: "you do not direct this agent" }] },
    environment, pane => { checked.push(pane); return Promise.resolve(undefined); });
    assert.deepEqual(checked, ["cairn-director-pane"]);
    assert.deepEqual(kills(result.fake).map(kill => [kill.callerPaneId, kill.callerScope]), [["cairn-director-pane", "crew"]]);
    assert.deepEqual([result.code, result.warned], [1, ["cairn: stop refused (unauthorized): you do not direct this agent"]]);
  }
  for (const stale of [{ CAIRN_AGENT_ROLE: " director " }, { CAIRN_AGENT_KIND: "director" }]) {
    const checked: string[] = [];
    const result = await run(["review-1"], { roster: staleRole }, { ...inPane("cairn-director"), ...stale },
      pane => { checked.push(pane); return Promise.resolve(undefined); });
    assert.deepEqual([result.code, checked, kills(result.fake), result.warned],
      [1, [], [], ["cairn: stop refused: cairn-director is not review-1's parent (crew-orch), the director, or the operator"]]);
  }
});

void test("with lanes left reaches host authorization for name-only leaders and still refuses plain lanes", async () => {
  const roster = [...ROSTER.filter(row => row.name !== "cairn-director"), agent("cairn-director", HERE, "director"),
    agent("old-orch", HERE, undefined), agent("crew-lead", HERE, undefined), agent("demoted-orch", HERE, "lane"),
    agent("crew-child", HERE, "lane", under("crew-lead", HERE))];
  for (const [name, needsCrewRole] of [["old-orch", true], ["crew-lead", true], ["build-1", false], ["demoted-orch", false]] as const) {
    const checked: string[] = [];
    const reason = `run cairn director role set ${name} first`;
    const result = await run([name, "--with-lanes-left"], { roster, kill: kill =>
      [{ type: "error", requestId: kill.requestId, code: "unauthorized", message: reason }] },
    inPane("cairn-director"), pane => { checked.push(pane); return Promise.resolve(undefined); });
    assert.equal(result.code, 1);
    if (!needsCrewRole) {
      assert.deepEqual([checked, kills(result.fake), result.warned],
        [[], [], ["cairn: stop refused: --with-lanes-left requires an orchestrator"]]);
    } else {
      assert.deepEqual(checked, ["cairn-director-pane"]);
      assert.deepEqual(kills(result.fake).map(kill => [kill.callerPaneId, kill.callerScope, kill.withLanesLeft]),
        [["cairn-director-pane", "crew", true]]);
      assert.deepEqual(result.warned, [`cairn: stop refused (unauthorized): ${reason}`]);
    }
  }
});

void test("a director proves its pane before the host decides whether a name-only crew leader can be stopped", async () => {
  const roster = [...ROSTER.filter(row => row.name !== "cairn-director"), agent("cairn-director", HERE, undefined),
    agent("old-orch", HERE, undefined)];
  const checked: string[] = [];
  const result = await run(["old-orch"], { roster, kill: kill =>
    [{ type: "error", requestId: kill.requestId, code: "unauthorized", message: "you do not direct this agent" }] },
  inPane("cairn-director"), pane => { checked.push(pane); return Promise.resolve(undefined); });
  assert.deepEqual(checked, ["cairn-director-pane"]);
  assert.deepEqual(kills(result.fake).map(kill => [kill.callerPaneId, kill.callerScope]), [["cairn-director-pane", "crew"]]);
  assert.deepEqual(result.warned, ["cairn: stop refused (unauthorized): you do not direct this agent"]);
});

void test("survivors exit 3 and are listed; a report that cannot confirm the close exits 4", async () => {
  const survivors = await run(["build-1"], { kill: kill => [ack(kill), report(kill, { verdict: "survivors", fullyRemoved: false, agentProcess: "running",
    survivors: [{ pid: 4242, basename: "node", label: "started-by-agent" }], zombies: [{ pid: 77, basename: "claude", label: "agent" }] })] });
  assert.equal(survivors.code, 3);
  assert.deepEqual(survivors.printed, ["build-1 on machine-a: pane closed (pane-closed-seen); 1 process survived",
    "  pid 4242 node (started-by-agent)", "  zombie pid 77 claude (agent)"]);
  for (const [overrides, line] of [
    [{ verdict: "not-fully-observed", coverage: "partial", unobservedCount: 2 }, "build-1 on machine-a: pane closed (pane-closed-seen); not fully observed; 2 processes unobserved"],
    [{ departure: "not-confirmed", departureReason: "deadline", verdict: "not-observed" }, "build-1 on machine-a: pane close not confirmed (deadline); not observed"],
  ] as const) {
    const unconfirmed = await run(["build-1"], { kill: kill => [ack(kill), report(kill, overrides)] });
    assert.deepEqual([unconfirmed.code, unconfirmed.printed, unconfirmed.warned], [4, [line], []], line);
  }
  const unknown = await run(["build-1"], { kill: kill => [ack(kill, { daemonResult: "unknown", reportDueMs: undefined })] });
  assert.deepEqual([unknown.code, unknown.warned], [4, ["cairn: build-1 on machine-a: the machine did not confirm the close"]]);
  const silent = await run(["build-1"], { kill: kill => [ack(kill, { reportDueMs: 0 })] });
  assert.deepEqual([silent.code, silent.warned], [4, ["cairn: build-1 on machine-a: no process report arrived; the close is not confirmed"]]);
  const dropped = await run(["build-1"], { kill: kill => [ack(kill), "close"] });
  assert.deepEqual([dropped.code, dropped.warned], [4, ["cairn: build-1 on machine-a: the close is not confirmed (plane connection closed)"]]);
  const joined = await run(["build-1"], { kill: kill => [ack(kill, { reportDueMs: undefined })] });
  assert.deepEqual([joined.code, joined.warned], [4, ["cairn: build-1 on machine-a: close accepted, no process report; still listed in the roster"]]);
  const joinedGone = await run(["build-1"], { kill: kill => [ack(kill, { reportDueMs: undefined }), "gone"] });
  assert.deepEqual([joinedGone.code, joinedGone.printed], [0, ["build-1 on machine-a: close accepted, no process report; gone from the roster"]]);
  const listed = await run(["build-1"], { kill: kill => [ack(kill), report(kill)] });
  assert.deepEqual([listed.code, listed.warned], [4, ["cairn: build-1 on machine-a: the pane closed but is still listed in the roster"]]);
});

void test("a stalled departure is shown before the report", async () => {
  const result = await run(["build-1"], { kill: kill => [ack(kill), { type: "agent.kill.stalled", requestId: kill.requestId, nodeId: kill.nodeId,
    agentId: kill.agentId, occurrenceId: kill.occurrenceId, sessionId: kill.sessionId, paneId: kill.paneId, waitedMs: 5_000, evidence: "departure-timeout" },
  report(kill, { departure: "snapshot-absent" }), "gone"] });
  assert.deepEqual([result.code, result.printed], [0, ["build-1 on machine-a: pane departure not seen after 5000 ms (departure-timeout)",
    "build-1 on machine-a: pane closed (snapshot-absent); nothing left running; gone from the roster"]]);
});

void test("an offline machine exits 5 and is named, from its feed or from the plane's refusal", async () => {
  const down = await run(["review-1", "--machine", THERE], { feeds: [feed(HERE, "feed-available"), feed(THERE, "feed-unavailable")], roster: [] });
  assert.deepEqual([down.code, down.warned, kills(down.fake)], [5, ["cairn: machine-b is offline"], []]);
  const roster = [...ROSTER, agent("build-1", THERE, "lane", under("crew-orch", HERE))].filter(entry => entry.nodeId !== THERE);
  const unnamed = await run(["build-1"], { feeds: [feed(HERE, "feed-available"), feed(THERE, "feed-unavailable")], roster });
  assert.deepEqual([unnamed.code, unnamed.warned, kills(unnamed.fake)], [5, ["cairn: machine-b is offline; add --machine to stop a lane elsewhere"], []]);
  assert.equal((await run(["build-1", "--machine", HERE], { feeds: [feed(HERE, "feed-available"), feed(THERE, "feed-unavailable")], roster })).code, 0);
  const pending = { ...feed(THERE, "feed-available"), rosterComplete: false };
  const listless = "cairn: machine-b's agent list has not arrived; retry";
  for (const [args, feeds, line] of [[["review-1", "--machine", THERE], [feed(HERE, "feed-available"), pending], listless],
    [["build-1"], [feed(HERE, "feed-available"), pending], listless],
    [["build-1"], [{ ...feed(HERE, "feed-available"), rosterComplete: false }, feed(THERE, "feed-unavailable")],
      "cairn: machine-b is offline; add --machine to stop a lane elsewhere"]] as const) {
    const waiting = await run(args, { feeds, roster });
    assert.deepEqual([waiting.code, waiting.warned, kills(waiting.fake)], [5, [line], []], line);
  }
  for (const code of ["machine-not-connected", "feed-unavailable"] as const) {
    const refused = await run(["review-1"], { kill: kill => [{ type: "error", requestId: kill.requestId, code, message: "Node machine-b is gone" }] });
    assert.deepEqual([refused.code, refused.warned], [5, [`cairn: machine-b is offline (${code})`]], code);
  }
  const held = await run(["build-1"], { kill: kill => [{ type: "error", requestId: kill.requestId, code: "no-lease", message: "Session held by an operator" }] });
  assert.deepEqual([held.code, held.warned], [1, ["cairn: stop refused (no-lease): Session held by an operator"]]);
  const internal = await run(["build-1"], { kill: kill => [{ type: "error", requestId: kill.requestId, code: "internal", message: "reply lost" }] });
  assert.deepEqual([internal.code, internal.warned], [4, ["cairn: build-1 on machine-a: the close is not confirmed (internal: reply lost)"]]);
});

void test("a machine's latest feed status decides whether it is offline", async () => {
  const recovered = await run(["build-1"], { feeds: [feed(HERE, "feed-available"), feed(THERE, "feed-unavailable"), feed(THERE, "feed-available")] });
  assert.deepEqual([recovered.code, recovered.warned, kills(recovered.fake).map(kill => kill.nodeId)], [0, [], [HERE]]);
  const lapsed = await run(["build-1"], { feeds: [feed(HERE, "feed-available"), feed(THERE, "feed-available"), feed(THERE, "feed-unavailable")] });
  assert.deepEqual([lapsed.code, lapsed.warned, kills(lapsed.fake)], [5, ["cairn: machine-b is offline; add --machine to stop a lane elsewhere"], []]);
});

void test("a lane with no session is stopped under its occurrence lease key, spelled as the sidecar spells it", async () => {
  const result = await run(["fresh-lane"]);
  assert.deepEqual([result.code, kills(result.fake).map(kill => kill.sessionId)], [0, ["occurrence/fresh-lane-occurrence"]]);
});

void test("an orchestrator stop checks the caller pane and sends the lane override", async () => {
  const checked: string[] = [];
  const roster = [...ROSTER, agent("crew-leader", THERE, "orchestrator")];
  const result = await run(["crew-leader", "--machine", THERE, "--with-lanes-left"], { roster },
    inPane("cairn-director"), pane => { checked.push(pane); return Promise.resolve(undefined); });
  assert.deepEqual([result.code, checked], [0, ["cairn-director-pane"]]);
  assert.deepEqual(kills(result.fake).map(kill => ({ pane: kill.callerPaneId, forced: kill.withLanesLeft })), [
    { pane: "cairn-director-pane", forced: true },
  ]);
  const refused = await run(["crew-leader"], { roster }, inPane("cairn-director"),
    () => Promise.resolve({ refusal: "not-in-pane" }));
  assert.deepEqual([refused.code, refused.warned, kills(refused.fake)], [1, ["cairn: stop refused: Herdr does not show this session in the pane it names; resume it through Cairn."], []]);
  const plain = await run(["build-1", "--with-lanes-left"]);
  assert.deepEqual([plain.code, plain.warned, kills(plain.fake)], [1, ["cairn: stop refused: --with-lanes-left requires an orchestrator"], []]);
  const legacy = await run(["legacy-orch"], { roster: [...roster, agent("legacy-orch", HERE, undefined)] });
  assert.deepEqual([legacy.code, legacy.warned, kills(legacy.fake)], [1, ["cairn: stop refused: run cairn director role set legacy-orch first"], []]);
  const lane = await run(["crew-leader", "--machine", THERE], { roster }, inPane("build-1"),
    () => { assert.fail("a lane never reaches pane verification"); });
  assert.deepEqual([lane.code, lane.warned, kills(lane.fake)], [1, ["cairn: stop refused: only the named director can stop an orchestrator"], []]);
  const ownRoster = roster.map(row => row.name === "cairn-director" ? { ...row, nodeId: HERE } : row);
  const self = await run(["cairn-director"], { roster: ownRoster }, inPane("cairn-director"));
  assert.deepEqual([self.code, self.warned, kills(self.fake)], [1, ["cairn: stop refused: cannot stop yourself"], []]);
});
