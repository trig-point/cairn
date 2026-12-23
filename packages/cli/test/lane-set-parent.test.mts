import assert from "node:assert/strict";
import test from "node:test";
import type { AgentFeedStatusMessage, AgentStateMessage, ClientMessage, ServerMessage } from "@cairn/contract";
import { connectLanePlane, runLaneSetParentCommand, type LaneSetParentRuntime } from "../src/lane-set-parent.ts";
import type { PlaneConnection, PlaneEndpoint } from "@cairn/host-service/plane-client";

const THIS_MACHINE = "machine-a";
const AGENT_MACHINE = "machine-b";

function agent(name: string, nodeId: string, role: AgentStateMessage["role"], sessionId: string | null = `${name}-session`): AgentStateMessage {
  return { type: "agent.state", nodeId, agentId: `${name}-agent`, name, sessionId, paneId: `${name}-pane`,
    parentAgentId: null, questionId: null, occurrenceId: `${name}-occurrence`, state: "waiting", role, agentKind: "claude" };
}

const ROSTER = [agent("build-1", THIS_MACHINE, "lane"), agent("deploy-orch", THIS_MACHINE, "orchestrator"),
  agent("cairn-director", AGENT_MACHINE, "director"), agent("fresh-lane", THIS_MACHINE, "lane", null), agent("remote-lane", AGENT_MACHINE, "lane")];
const feed = (nodeId: string, status: AgentFeedStatusMessage["status"]): AgentFeedStatusMessage => ({ type: "agent.feed.status", nodeId, status });
const UP = [feed(THIS_MACHINE, "feed-available"), feed(AGENT_MACHINE, "feed-available")];

type ParentSetMessage = Extract<ClientMessage, { type: "agent.parent.set" }>;
type Reply = ServerMessage | "none" | "throw";
type Script = Readonly<{ roster?: readonly AgentStateMessage[]; feed?: readonly ServerMessage[]; claim?: Reply; parentSet?: (message: ParentSetMessage) => Reply; onParentSet?: () => void }>;
type Fake = { plane: PlaneConnection; sent: ClientMessage[]; closed: boolean };

/** A plane that answers each request synchronously from the script, so tests wait on replies, not time. */
function fakePlane(script: Script): Fake {
  const history: ServerMessage[] = [];
  const waiters = new Set<(message: ServerMessage) => void>();
  const fake: Fake = { sent: [], closed: false, plane: undefined as unknown as PlaneConnection };
  const push = (message: ServerMessage): void => { history.push(message); for (const waiter of [...waiters]) waiter(message); };
  const reply = (requestId: string, scripted: Reply): void => {
    if (scripted === "throw") throw new Error("socket send failed");
    if (scripted !== "none") push({ ...scripted, requestId } as ServerMessage);
  };
  fake.plane = {
    send: (message) => {
      fake.sent.push(message);
      if (message.type === "agent.feed.subscribe") for (const state of script.feed ?? [...UP, ...(script.roster ?? ROSTER)]) push(state);
      else if (message.type === "lease.claim") {
        reply(message.requestId, script.claim ?? { type: "lease.granted", requestId: "", ownerId: "lane-owner", epoch: 7,
          expiresAt: "2026-12-12T00:00:00.000Z", nodeId: message.nodeId, ...("sessionId" in message ? { sessionId: message.sessionId } : { occurrenceId: message.occurrenceId }) });
      } else if (message.type === "lease.release") {
        push({ type: "lease.released", requestId: message.requestId, epoch: message.epoch, reason: "released", nodeId: message.nodeId,
          ...("sessionId" in message ? { sessionId: message.sessionId } : { occurrenceId: message.occurrenceId }) });
      } else if (message.type === "agent.parent.set") {
        script.onParentSet?.();
        reply(message.requestId, script.parentSet?.(message) ?? { type: "agent.parent.set.result", requestId: "", nodeId: message.nodeId,
          agentId: message.agentId, occurrenceId: message.occurrenceId, outcome: "updated", feedDueMs: 1 });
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
      const waiter = (message: ServerMessage): void => { if (offer(message)) { waiters.delete(waiter); signal.removeEventListener("abort", onAbort); } };
      const onAbort = (): void => { waiters.delete(waiter); reject(new Error("aborted")); };
      signal.addEventListener("abort", onAbort, { once: true });
      waiters.add(waiter);
    }),
    closedError: () => undefined,
    close: () => { fake.closed = true; },
  };
  return fake;
}

type Run = Readonly<{ code: number; printed: string[]; warned: string[]; fake: Fake; connects: number }>;
async function run(args: readonly string[], script: Script = {}, signal?: AbortSignal): Promise<Run> {
  const fake = fakePlane(script);
  const printed: string[] = [];
  const warned: string[] = [];
  let connects = 0;
  const runtime: LaneSetParentRuntime = { print: line => printed.push(line), warn: line => warned.push(line), signal,
    connect: () => { connects += 1; return Promise.resolve({ plane: fake.plane, nodeId: THIS_MACHINE }); } };
  const code = await runLaneSetParentCommand(args, runtime);
  return { code, printed, warned, fake, connects };
}

const ofType = <Type extends ClientMessage["type"]>(fake: Fake, type: Type) =>
  fake.sent.filter((message): message is Extract<ClientMessage, { type: Type }> => message.type === type);

void test("set-parent refuses malformed arguments as usage errors before any connection opens", async () => {
  for (const args of [[], ["build-1"], ["build-1", "--clear", "--parent", "deploy-orch"], ["build-1", "extra", "--clear"],
    ["--clear"], ["build-1", "--parent"], ["build-1", "--parent", ""], ["build-1", "--parent", "bad name"], ["bad name", "--clear"],
    ["build-1", "--clear", "--machine", ""], ["build-1", "--clear", "--takeover"], ["build-1", "--clear=yes"]]) {
    const result = await run(args);
    assert.equal(result.code, 2, JSON.stringify(args));
    assert.equal(result.connects, 0, JSON.stringify(args));
    assert.match(result.warned.join("\n"), /invalid lane set-parent command[\s\S]*cairn lane set-parent <agent>/u, JSON.stringify(args));
  }
});

void test("set-parent moves an agent under an orchestrator under its own lease, then releases it", async () => {
  const result = await run(["build-1", "--parent", "deploy-orch"]);
  assert.deepEqual([result.code, result.printed, result.warned], [0, ["build-1 now under deploy-orch"], []]);
  const [claim] = ofType(result.fake, "lease.claim");
  assert.deepEqual(claim && { ...claim, requestId: "" }, { type: "lease.claim", requestId: "", nodeId: THIS_MACHINE, sessionId: "build-1-session" });
  assert.equal(claim !== undefined && "takeover" in claim, false, "a claim never takes a lease over");
  assert.partialDeepStrictEqual(ofType(result.fake, "agent.parent.set"), [{ nodeId: THIS_MACHINE, agentId: "build-1-agent",
    occurrenceId: "build-1-occurrence", epoch: 7, parentNodeId: THIS_MACHINE, parentAgentId: "deploy-orch-agent" }]);
  assert.partialDeepStrictEqual(ofType(result.fake, "lease.release").filter(message => message.epoch === 7),
    [{ nodeId: THIS_MACHINE, sessionId: "build-1-session", epoch: 7 }]);
  assert.equal(result.fake.closed, true);
});

void test("set-parent names the director on the agent's machine as a parent", async () => {
  const result = await run(["remote-lane", "--parent", "cairn-director"]);
  assert.deepEqual([result.code, result.printed], [0, ["remote-lane now under cairn-director"]]);
  assert.partialDeepStrictEqual(ofType(result.fake, "agent.parent.set"), [{ parentNodeId: AGENT_MACHINE, parentAgentId: "cairn-director-agent" }]);
});

void test("set-parent --clear removes the parent, and a sessionless agent is leased by occurrence", async () => {
  const result = await run(["fresh-lane", "--clear"]);
  assert.deepEqual([result.code, result.printed], [0, ["fresh-lane now has no parent"]]);
  assert.partialDeepStrictEqual(ofType(result.fake, "lease.claim"), [{ nodeId: THIS_MACHINE, occurrenceId: "fresh-lane-occurrence" }]);
  assert.partialDeepStrictEqual(ofType(result.fake, "agent.parent.set"), [{ parentNodeId: null, parentAgentId: null }]);
  assert.partialDeepStrictEqual(ofType(result.fake, "lease.release").filter(message => message.epoch === 7), [{ occurrenceId: "fresh-lane-occurrence" }]);
});

void test("set-parent refuses an unknown agent or parent without claiming a lease", async () => {
  for (const [args, line] of [[["ghost", "--clear"], "cairn: unknown agent ghost"],
    [["build-1", "--parent", "ghost-orch"], "cairn: unknown parent ghost-orch"],
    [["build-1", "--parent", "cairn-director"], "cairn: unknown parent cairn-director"],
    [["build-1", "--clear", "--machine", AGENT_MACHINE], "cairn: unknown agent build-1"]] as const) {
    const result = await run(args);
    assert.deepEqual([result.code, result.warned, result.printed], [1, [line], []], line);
    assert.deepEqual(ofType(result.fake, "lease.claim"), [], line);
    assert.equal(result.fake.closed, true, line);
  }
  const empty = await run(["build-1", "--clear"], { roster: [] });
  assert.deepEqual([empty.code, empty.warned], [1, ["cairn: unknown agent build-1"]]);
});

void test("set-parent refuses a namesake while an earlier machine's agent list is pending", async () => {
  const namesake = agent("deploy-orch", AGENT_MACHINE, "orchestrator");
  const pending = [{ ...feed(THIS_MACHINE, "feed-available"), rosterComplete: false }, feed(AGENT_MACHINE, "feed-available")];
  const roster = ROSTER.filter(row => row.name !== "deploy-orch");
  const result = await run(["remote-lane", "--parent", "deploy-orch"], { feed: [...pending, ...roster, namesake] });
  assert.deepEqual([result.code, result.warned, result.printed], [1, ["cairn: machine-a feed unavailable; retry"], []]);
  assert.deepEqual(ofType(result.fake, "lease.claim"), []);
});

void test("set-parent asks for --machine when the agent's name is on two machines", async () => {
  const roster = [...ROSTER, agent("build-1", AGENT_MACHINE, "lane")];
  const ambiguous = await run(["build-1", "--clear"], { roster });
  assert.deepEqual([ambiguous.code, ambiguous.warned], [1, ["cairn: build-1 is on several machines; add --machine"]]);
  assert.deepEqual(ofType(ambiguous.fake, "lease.claim"), []);
  const twins = await run(["build-1", "--clear"], { roster: [...ROSTER, { ...agent("build-1", THIS_MACHINE, "lane"), agentId: "build-1-twin", occurrenceId: "build-1-twin-occurrence" }] });
  assert.deepEqual([twins.code, twins.warned], [1, ["cairn: build-1 is ambiguous on machine-a"]]);
  assert.deepEqual(ofType(twins.fake, "lease.claim"), []);
  const chosen = await run(["build-1", "--clear", "--machine", AGENT_MACHINE], { roster });
  assert.equal(chosen.code, 0);
  assert.partialDeepStrictEqual(ofType(chosen.fake, "agent.parent.set"), [{ nodeId: AGENT_MACHINE }]);
});

void test("set-parent never takes over a lease another owner holds", async () => {
  const result = await run(["build-1", "--parent", "deploy-orch"], { claim: { type: "lease.rejected", requestId: "", reason: "already-owned",
    ownerId: "browser-owner", epoch: 3, nodeId: THIS_MACHINE, sessionId: "build-1-session" } });
  assert.deepEqual([result.code, result.warned, result.printed], [1, ["cairn: refused (already-owned)"], []]);
  assert.equal(ofType(result.fake, "lease.claim").length, 1);
  assert.equal(ofType(result.fake, "lease.claim").some(message => "takeover" in message), false);
  assert.deepEqual(ofType(result.fake, "agent.parent.set"), []);
  assert.deepEqual(ofType(result.fake, "lease.release").filter(message => message.epoch === 3), [], "the other holder's lease is never released");
});

void test("set-parent prints a rejected claim's own reason, such as no-lease when the agent has left", async () => {
  for (const reason of ["no-lease", "stale-owner"] as const) {
    const result = await run(["build-1", "--clear"], { claim: { type: "lease.rejected", requestId: "", reason, nodeId: THIS_MACHINE, sessionId: "build-1-session" } });
    assert.deepEqual([result.code, result.warned], [1, [`cairn: refused (${reason})`]], reason);
    assert.deepEqual(ofType(result.fake, "agent.parent.set"), [], reason);
  }
});

void test("set-parent refuses a parent name that is ambiguous on the first machine holding it, and never falls through", async () => {
  const twin = { ...agent("deploy-orch", THIS_MACHINE, "orchestrator"), agentId: "deploy-orch-twin", occurrenceId: "deploy-orch-twin-occurrence" };
  const elsewhere = agent("deploy-orch", AGENT_MACHINE, "orchestrator");
  for (const roster of [[...ROSTER, twin, elsewhere], [...ROSTER, twin]]) {
    const result = await run(["build-1", "--parent", "deploy-orch"], { roster });
    assert.deepEqual([result.code, result.warned, result.printed], [1, ["cairn: deploy-orch is ambiguous on machine-a"], []]);
    assert.deepEqual(ofType(result.fake, "lease.claim"), [], "an ambiguous parent claims nothing");
  }
  const agentMachine = await run(["remote-lane", "--parent", "cairn-director"], { roster: [...ROSTER, { ...agent("cairn-director", AGENT_MACHINE, "director"), agentId: "director-twin", occurrenceId: "director-twin-occurrence" }] });
  assert.deepEqual([agentMachine.code, agentMachine.warned], [1, ["cairn: cairn-director is ambiguous on machine-b"]], "the agent's machine, second in the search");
  assert.deepEqual(ofType(agentMachine.fake, "lease.claim"), []);
});

void test("set-parent refuses with feed unavailable when a machine in the search is down, never picking a namesake past it", async () => {
  // This machine's feed drops after its rows, which hides them, as the connector does when its daemon feed closes.
  const hidden = await run(["remote-lane", "--parent", "deploy-orch"], { feed: [...UP, ...ROSTER, agent("deploy-orch", AGENT_MACHINE, "orchestrator"), feed(THIS_MACHINE, "feed-unavailable")] });
  assert.deepEqual([hidden.code, hidden.warned, hidden.printed], [1, ["cairn: machine-a feed unavailable; retry"], []]);
  assert.deepEqual(ofType(hidden.fake, "lease.claim"), []);
  const silent = await run(["remote-lane", "--parent", "ghost-orch"], { feed: [feed(AGENT_MACHINE, "feed-available"), ...ROSTER] });
  assert.deepEqual([silent.code, silent.warned], [1, ["cairn: machine-a feed unavailable; retry"]], "a machine with no feed status counts as down");
  const allUp = await run(["remote-lane", "--parent", "ghost-orch"]);
  assert.deepEqual(allUp.warned, ["cairn: unknown parent ghost-orch"]);
});

void test("set-parent still succeeds when this machine resolves the parent while the agent's machine feed is down", async () => {
  const result = await run(["remote-lane", "--parent", "deploy-orch"], { feed: [feed(THIS_MACHINE, "feed-available"), feed(AGENT_MACHINE, "feed-unavailable"), ...ROSTER] });
  assert.deepEqual([result.code, result.printed, result.warned], [0, ["remote-lane now under deploy-orch"], []]);
  assert.partialDeepStrictEqual(ofType(result.fake, "agent.parent.set"), [{ nodeId: AGENT_MACHINE, parentNodeId: THIS_MACHINE, parentAgentId: "deploy-orch-agent" }]);
});

void test("set-parent names each coded refusal in one line and still releases its lease", async () => {
  const cases: Array<[Reply, string]> = [
    [{ type: "agent.parent.set.result", requestId: "", nodeId: THIS_MACHINE, agentId: "build-1-agent", occurrenceId: "build-1-occurrence", outcome: "not-orchestrator", feedDueMs: 1 }, "cairn: refused (not-orchestrator)"],
    [{ type: "error", requestId: "", code: "unauthorized", message: "Parent assignment unavailable" }, "cairn: refused (unauthorized)"],
    [{ type: "error", requestId: "", code: "target-not-found", message: "Parent assignment unavailable" }, "cairn: refused (target-not-found)"],
    [{ type: "error", requestId: "", code: "no-lease", message: "Parent assignment unavailable" }, "cairn: refused (no-lease)"],
    [{ type: "lease.released", requestId: "", epoch: 7, reason: "released", nodeId: THIS_MACHINE, sessionId: "build-1-session" }, "cairn: set-parent failed: unexpected lease.released"],
    ["throw", "cairn: set-parent failed: socket send failed"],
  ];
  for (const [reply, line] of cases) {
    const result = await run(["build-1", "--parent", "build-1"], { parentSet: () => reply });
    assert.deepEqual([result.code, result.warned, result.printed], [1, [line], []], line);
    assert.equal(ofType(result.fake, "lease.release").filter(message => message.epoch === 7).length, 1, `${line} releases its lease`);
  }
});

void test("set-parent releases its lease when interrupted while waiting for the answer", async () => {
  const interrupt = new AbortController();
  const result = await run(["build-1", "--clear"], { parentSet: () => "none", onParentSet: () => queueMicrotask(() => interrupt.abort()) }, interrupt.signal);
  assert.equal(result.code, 1);
  assert.match(result.warned.join("\n"), /^cairn: set-parent failed: /u);
  assert.equal(ofType(result.fake, "lease.release").filter(message => message.epoch === 7).length, 1);
  assert.equal(result.fake.closed, true);
});

void test("set-parent shows the plane connect wait lines from its own connect", async () => {
  const warned: string[] = [];
  const fake = fakePlane({});
  const endpoint: PlaneEndpoint = { url: "ws://127.0.0.1:1/lane", origin: "ws://127.0.0.1:1", protocols: [], headers: {}, credentialFiles: [] };
  const code = await runLaneSetParentCommand(["build-1", "--clear"], { print: () => undefined, warn: line => warned.push(line),
    connect: (signal, report) => connectLanePlane({}, signal, report, { readNodeId: () => Promise.resolve(THIS_MACHINE), loadEndpoint: () => Promise.resolve(endpoint),
      open: (opened, _signal, options) => {
        assert.equal(opened, endpoint);
        options?.report?.("cairn: waiting for the plane: ECONNREFUSED (3s)");
        return Promise.resolve(fake.plane);
      } }) });
  assert.deepEqual([code, warned], [0, ["cairn: waiting for the plane: ECONNREFUSED (3s)"]]);
});

void test("set-parent reports an unreachable plane as one coded line", async () => {
  const warned: string[] = [];
  const code = await runLaneSetParentCommand(["build-1", "--clear"], { print: () => assert.fail("nothing to print"), warn: line => warned.push(line),
    connect: () => Promise.reject(new Error("Connector uplink is missing")) });
  assert.deepEqual([code, warned], [1, ["cairn: plane unavailable: Connector uplink is missing"]]);
});
