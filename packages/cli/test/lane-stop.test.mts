import assert from "node:assert/strict";
import test from "node:test";
import type { AgentFeedStatusMessage, AgentKillAckMessage, AgentKillReportMessage, AgentStateMessage, ClientMessage, ServerMessage } from "@cairn/contract";
import { LANE_STOP_USAGE, runLaneStopCommand, type LaneStopRuntime } from "../src/lane-stop.ts";
import type { PlaneConnection } from "@cairn/host-service/plane-client";

const HERE = "machine-a";
const THERE = "machine-b";
type KillMessage = Extract<ClientMessage, { type: "agent.kill" }>;
type KillReport = AgentKillReportMessage;

function agent(name: string, nodeId: string, role: AgentStateMessage["role"], extra: Partial<AgentStateMessage> = {}): AgentStateMessage {
  return { type: "agent.state", nodeId, agentId: `${name}-agent`, name, sessionId: `${name}-session`, paneId: `${name}-pane`,
    parentAgentId: null, questionId: null, occurrenceId: `${name}-occurrence`, state: "waiting", role, agentKind: "claude", ...extra };
}
const under = (parent: string, node: string) => ({ parentRef: { kind: "name" as const, node, value: parent } });

const ROSTER = [
  agent("crew-orch", HERE, "orchestrator"),
  agent("other-orch", HERE, "orchestrator"),
  agent("cairn-director", THERE, "director"),
  agent("build-1", HERE, "lane", under("crew-orch", HERE)),
  agent("review-1", THERE, "lane", under("crew-orch", HERE)),
  agent("fresh-lane", HERE, "lane", { ...under("crew-orch", HERE), sessionId: null }),
  agent("legacy-lane", HERE, "lane", { parentAgentId: "crew-orch-agent" }),
  agent("drifting-lane", HERE, "lane", { ...under("crew-orch", HERE), parentLinksUnavailable: true }),
];
const feed = (nodeId: string, status: AgentFeedStatusMessage["status"]): AgentFeedStatusMessage => ({ type: "agent.feed.status", nodeId, status });
const UP = [feed(HERE, "feed-available"), feed(THERE, "feed-available")];

function report(kill: KillMessage, overrides: Partial<KillReport> = {}): KillReport {
  return { type: "agent.kill.report", requestId: kill.requestId, nodeId: kill.nodeId, agentId: kill.agentId, occurrenceId: kill.occurrenceId,
    sessionId: kill.sessionId, paneId: kill.paneId, revision: 1, departure: "pane-closed-seen", verdict: "none-running", fullyRemoved: true,
    agentProcess: "gone", agentIdentified: true, coverage: "complete", unobservedCount: 0, survivors: [], zombies: [], ...overrides };
}

type Script = Readonly<{
  roster?: readonly AgentStateMessage[];
  feeds?: readonly AgentFeedStatusMessage[];
  /** The plane's answers to one agent.kill, in order: "gone" adds the roster's agent.gone, and "close" drops the socket. */
  kill?: (message: KillMessage) => ReadonlyArray<ServerMessage | "gone" | "close">;
}>;
type Fake = { plane: PlaneConnection; sent: ClientMessage[]; closed: boolean };

function ack(kill: KillMessage, extra: Partial<AgentKillAckMessage> = {}): ServerMessage {
  return { type: "agent.kill.ack", requestId: kill.requestId, nodeId: kill.nodeId, agentId: kill.agentId, occurrenceId: kill.occurrenceId,
    sessionId: kill.sessionId, paneId: kill.paneId, daemonResult: "accepted", reportDueMs: 1_000, ...extra };
}
const CLOSED = (kill: KillMessage) => [ack(kill), report(kill), "gone" as const];

/** A plane that answers each request synchronously from the script, so tests wait on replies, not time. */
function fakePlane(script: Script): Fake {
  const history: ServerMessage[] = [];
  const waiters = new Set<(message: ServerMessage) => void>();
  const onClose = new Set<() => void>();
  let dropped = false;
  const fake: Fake = { sent: [], closed: false, plane: undefined as unknown as PlaneConnection };
  const push = (message: ServerMessage): void => { history.push(message); for (const waiter of [...waiters]) waiter(message); };
  fake.plane = {
    send: (message) => {
      fake.sent.push(message);
      if (message.type === "agent.feed.subscribe") for (const state of [...(script.feeds ?? UP), ...(script.roster ?? ROSTER)]) push(state);
      else if (message.type === "lease.release") {
        push({ type: "lease.released", requestId: message.requestId, epoch: message.epoch, reason: "released", nodeId: message.nodeId, sessionId: "fence" });
      } else if (message.type === "agent.kill") {
        for (const answer of (script.kill ?? CLOSED)(message)) {
          if (answer === "close") { dropped = true; for (const listener of [...onClose]) listener(); continue; }
          push(answer === "gone" ? { type: "agent.gone", nodeId: message.nodeId, agentId: message.agentId, sessionId: message.sessionId,
            paneId: message.paneId, occurrenceId: message.occurrenceId, reason: "pane-closed" } : answer);
        }
      }
    },
    history: () => [...history],
    waitFor: (match, signal, fromIndex = 0) => new Promise((resolve, reject) => {
      const offer = (message: ServerMessage): boolean => {
        try { const value = match(message); if (value === undefined) return false; resolve(value); } catch (error) { reject(error instanceof Error ? error : new Error(String(error))); }
        return true;
      };
      for (const message of history.slice(fromIndex)) if (offer(message)) return;
      if (signal.aborted) { reject(new Error("aborted")); return; }
      if (dropped) { reject(new Error("plane connection closed")); return; }
      const closed = (): void => { waiters.delete(waiter); reject(new Error("plane connection closed")); };
      const waiter = (message: ServerMessage): void => { if (offer(message)) { waiters.delete(waiter); onClose.delete(closed); signal.removeEventListener("abort", onAbort); } };
      const onAbort = (): void => { waiters.delete(waiter); onClose.delete(closed); reject(new Error("aborted")); };
      onClose.add(closed);
      signal.addEventListener("abort", onAbort, { once: true });
      waiters.add(waiter);
    }),
    closedError: () => undefined,
    close: () => { fake.closed = true; },
  };
  return fake;
}

type Run = Readonly<{ code: number; printed: string[]; warned: string[]; fake: Fake; connects: number }>;
async function run(args: readonly string[], script: Script = {}, environment: NodeJS.ProcessEnv = {}): Promise<Run> {
  const fake = fakePlane(script);
  const printed: string[] = [];
  const warned: string[] = [];
  let connects = 0;
  const runtime: LaneStopRuntime = { print: line => printed.push(line), warn: line => warned.push(line), environment,
    // The report wait ends as soon as the timer turns, so a missing report never holds a test.
    reportMarginMilliseconds: 0,
    connect: () => { connects += 1; return Promise.resolve({ plane: fake.plane, nodeId: HERE }); } };
  const code = await runLaneStopCommand(args, runtime);
  return { code, printed, warned, fake, connects };
}
const kills = (fake: Fake) => fake.sent.filter((message): message is KillMessage => message.type === "agent.kill");
const inPane = (name: string) => ({ HERDR_PANE_ID: `${name}-pane` });

void test("usage errors exit 2 before connecting, and the help lists every exit code", async () => {
  for (const args of [[], ["build-1", "extra"], ["bad name"], ["build-1", "--machine", ""], ["build-1", "--force"]]) {
    const result = await run(args);
    assert.deepEqual([result.code, result.connects], [2, 0], JSON.stringify(args));
    assert.match(result.warned.join("\n"), /invalid lane stop command[\s\S]*cairn lane stop <lane>/u);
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
  for (const [name, environment] of [["parent", inPane("crew-orch")], ["director", { HERDR_PANE_ID: "cairn-director-pane" }],
    ["operator in a shell pane", { HERDR_PANE_ID: "w9:p9" }], ["operator outside herdr", {}]] as const) {
    const roster = name === "director" ? ROSTER.map(entry => entry.name === "cairn-director" ? { ...entry, nodeId: HERE } : entry) : ROSTER;
    const allowed = await run(["review-1"], { roster }, environment);
    assert.equal(allowed.code, 0, name);
  }
  assert.equal((await run(["legacy-lane"], {}, inPane("crew-orch"))).code, 0, "a legacy same-machine parentAgentId");
  const parentWithLaneRole = await run(["sub-lane"], { roster: [...ROSTER, agent("sub-lane", HERE, "lane", under("fresh-lane", HERE))] }, inPane("fresh-lane"));
  assert.deepEqual([parentWithLaneRole.code, parentWithLaneRole.warned, kills(parentWithLaneRole.fake).map(kill => kill.agentId)], [0, [], ["sub-lane-agent"]]);
  for (const [args, environment, line] of [
    [["build-1"], inPane("other-orch"), "cairn: stop refused: other-orch is not build-1's parent (crew-orch), the director, or the operator"],
    [["build-1"], inPane("fresh-lane"), "cairn: stop refused: fresh-lane is not build-1's parent (crew-orch), the director, or the operator"],
    [["drifting-lane"], inPane("crew-orch"), "cairn: drifting-lane's parent links are unavailable; retry"],
    [["other-orch"], {}, "cairn: stop refused: other-orch is an orchestrator, not a lane"],
    [["cairn-director"], {}, "cairn: stop refused: cairn-director is a director, not a lane"],
  ] as const) {
    const refused = await run(args, {}, environment);
    assert.deepEqual([refused.code, refused.warned, kills(refused.fake)], [1, [line], []], line);
  }
  const lane = await run(["build-1"], {}, { CAIRN_AGENT_KIND: "lane" });
  assert.deepEqual([lane.code, lane.connects, lane.warned], [1, 0, ["cairn: stop refused: lanes do not stop lanes"]]);
  const blind = await run(["build-1"], { feeds: [feed(THERE, "feed-available")] }, inPane("crew-orch"));
  assert.deepEqual([blind.code, blind.warned, kills(blind.fake)], [1, ["cairn: this machine's feed is unavailable; retry"], []]);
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
  assert.deepEqual([joined.code, joined.warned], [4, ["cairn: build-1 on machine-a: the pane closed but is still listed in the roster"]]);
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
