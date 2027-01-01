import assert from "node:assert/strict";
import test from "node:test";
import type { AgentParentSetMessage } from "@cairn/contract";
import { LeaseRegistry } from "../src/lease/index.ts";
import { AgentParentHandler, type ParentAgentRecord } from "../src/parent/index.ts";
import type { HarnessSuccessor } from "../src/harness-successors.ts";
import { spawnHarness, type SpawnHarness } from "./fleet-spawn-harness.mts";

const child: ParentAgentRecord = { nodeId: "child-node", agentId: "term-1", name: "child", role: "lane", agentKind: "codex", sessionId: "child-session" };
const parent: ParentAgentRecord = { nodeId: "parent-node", agentId: "term-1", name: "parent-orch", role: "orchestrator", agentKind: "claude", sessionId: "parent-session" };
const message = { type: "agent.parent.set", requestId: "set-1", nodeId: "child-node", agentId: "term-1", occurrenceId: "run-1", epoch: 1, parentAgentId: "term-1", parentNodeId: "parent-node" } as const;



function world(roster: readonly ParentAgentRecord[] = [child, parent], ownLease = true, reply: Parameters<SpawnHarness["dispatcher"]["queue"]>[1] = { outcome: "ok", result: {} }, successor?: HarnessSuccessor) {
  const state = { roster, occurrenceId: "run-1", childSessionId: "child-session" };
  const harness = spawnHarness("child-node");
  const leases = new LeaseRegistry({ ttlMs: 20000, onListenerError: () => undefined, schedule: () => () => undefined });
  harness.authority.observeLeases(leases);
  if (ownLease) leases.claim({ nodeId: "child-node", sessionId: "child-session" }, "owner", "claim");
  harness.replaceLeg();
  harness.dispatcher.queue("agent.parent.set", reply);
  const handler = new AgentParentHandler({ authority: harness.authority, leases, roster: () => state.roster,
    ...(successor === undefined ? {} : { successor }),
    feed: { lookupKillTarget: (nodeId) => ({ occurrenceId: state.occurrenceId, paneId: "pane-1", sessionId: nodeId === "child-node" ? state.childSessionId : "parent-session", terminalId: "term-1", generation: 1, announced: true, agentStatus: "idle" }) },
    capabilitiesFor: () => ["agent.parent.set"], isConnectedFor: () => true, callDeadlineMs: 5000, feedDueMs: 30000 });
  return { handler, harness, leases, state };
}

void test("parent assignment routes to the child machine with a qualified stable parent and supports reset", async () => {
  for (const reset of [false, true]) {
    const target = world([child, { ...parent, role: "director" }]);
    const response = await target.handler.handle(reset ? { ...message, parentAgentId: null, parentNodeId: null } : message, "owner");
    assert.equal(response.type === "agent.parent.set.result" ? response.outcome : response.type, "updated");
    assert.deepEqual(target.harness.dispatcher.actions, ["agent.parent.set"]);
    assert.deepEqual(target.harness.dispatcher.payloads, [{ paneId: "pane-1", occupant: { terminalId: "term-1", sessionId: "child-session" }, parent: reset ? null : { ref: { kind: "session", node: "parent-node", value: '["claude","parent-session"]' }, label: "parent-orch" } }]);
    assert.deepEqual(target.harness.dispatcher.dispatchOptions, [{ mutation: true }]);
    target.leases.release({ nodeId: "child-node", sessionId: "child-session" }, "owner", message.epoch, "release");
    assert.deepEqual(target.harness.authority.availableCapabilities("child-node", ["agent.parent.set"]), ["agent.parent.set"]);
  }
});

void test("parent assignment preserves connector refusals instead of reporting a write failure", async () => {
  for (const [code, expected] of [["not-found", "target-not-found"], ["not-authorized", "no-lease"], ["not-connected", "machine-not-connected"], ["stale-fence", "stale-fence"], ["stale-leg", "stale-leg"], ["stale-daemon-generation", "stale-daemon-generation"], ["budget-expired", "budget-expired"], ["budget-too-large", "budget-too-large"], ["cancelled", "cancelled"], ["parent-write-failed", "write-failed"], ["internal", "internal"]]) {
    const target = world(undefined, true, { outcome: "refused", reason: { code } });
    const response = await target.handler.handle(message, "owner");
    assert.equal(response.type === "error" ? response.code : response.type === "agent.parent.set.result" ? response.outcome : response.type, expected, code);
  }
});

void test("opposing parent assignments cannot both succeed before the feed confirms the first", async () => {
  const target = world([{ ...child, role: "orchestrator" }, parent]);
  target.leases.claim({ nodeId: "parent-node", sessionId: "parent-session" }, "owner", "parent-claim");
  target.harness.admitNode("parent-node");
  target.harness.dispatcher.queue("agent.parent.set", { outcome: "ok", result: {} });
  target.harness.dispatcher.pause("agent.parent.set");
  let started!: () => void;
  const dispatched = new Promise<void>((resolve) => { started = resolve; });
  target.harness.dispatcher.onDispatch = () => started();
  const first = target.handler.handle(message, "owner");
  await dispatched;
  const second = target.handler.handle({ ...message, requestId: "opposing", nodeId: "parent-node", parentNodeId: "child-node" }, "owner");
  target.harness.dispatcher.resume("agent.parent.set");
  const accepted = await first;
  const refused = await second;
  assert.ok(accepted.type === "agent.parent.set.result" && accepted.outcome === "updated");
  assert.ok(refused.type === "agent.parent.set.result" && refused.outcome === "cycle", JSON.stringify(refused));
  assert.equal(target.harness.dispatcher.actions.length, 1);
  const previous = target.state.roster;
  target.state.roster = [];
  await target.handler.handle({ ...message, nodeId: "parent-node", parentNodeId: "child-node" }, "owner");
  target.state.roster = previous;
  const restored = await target.handler.handle({ ...message, nodeId: "parent-node", parentNodeId: "child-node" }, "owner");
  assert.ok(restored.type === "agent.parent.set.result" && restored.outcome === "cycle", JSON.stringify(restored));
  assert.equal(target.harness.dispatcher.actions.length, 1);
});

void test("parent assignment refuses unknown starting self cyclic and unauthorized targets without dispatch", async () => {
  const replacement = { kind: "session", node: "parent-node", value: '["codex","next-session"]' } as const;
  const cases: ReadonlyArray<readonly [readonly ParentAgentRecord[], Partial<AgentParentSetMessage>, string, boolean, string?, HarnessSuccessor?]> = [
    [[child], {}, "parent-not-found", true],
    [[child, { ...parent, parentRef: { kind: "name", node: "ancestor-node", name: "offline-orch" } }], {}, "parent-not-found", true, "unresolved ancestor above group leader"],
    [[{ ...child, sessionId: null }, parent], {}, "agent-starting", true],
    [[{ ...child, role: "orchestrator" }, parent], { parentNodeId: "child-node" }, "self-parent", true],
    [[child, { ...parent, parentRef: { kind: "session", node: "child-node", id: '["codex","child-session"]' } }], {}, "cycle", true],
    [[child, parent], { occurrenceId: "stale" }, "target-not-found", true],
    [[child, parent], {}, "no-lease", false],
    [[child, { ...parent, name: "" }], {}, "parent-not-found", true, "blank-parent"],
    [[child, parent], {}, "parent-not-found", true, "replaced-parent", () => ({ ref: replacement, sessionRef: replacement, name: "next", agentId: "next-terminal" })],
  ];
  for (const [roster, changes, expected, ownLease, name, successor] of cases) {
    const target = world(roster, ownLease, undefined, successor);
    const response = await target.handler.handle({ ...message, ...changes }, "owner");
    assert.equal(response.type === "agent.parent.set.result" ? response.outcome : response.type === "error" ? response.code : response.type, expected, name);
    assert.deepEqual(target.harness.dispatcher.actions, [], name);
  }
});

void test("a projected successor confirms a pending parent assignment before the next choice", async () => {
  const ref = { kind: "cairn", node: parent.nodeId, value: "successor" } as const;
  const sessionRef = { kind: "session", node: parent.nodeId, value: '["codex","next-session"]' } as const;
  const leader = { ...child, role: "orchestrator" as const };
  let handedOver = false;
  const target = world([leader, parent], true, { outcome: "unknown", cause: "reply lost" },
    candidate => handedOver && candidate.value === '["claude","parent-session"]' ? { ref, sessionRef, name: "successor", agentId: parent.agentId } : undefined);
  const first = await target.handler.handle(message, "owner");
  assert.partialDeepStrictEqual(first, { type: "error", code: "delivery-unconfirmed" });
  handedOver = true;
  target.state.roster = [{ ...leader, parentRef: { kind: "cairn", node: ref.node, id: ref.value } },
    { ...parent, cairnAgentId: ref.value, cairnAgentIdStatus: "bound" }];
  target.leases.claim({ nodeId: parent.nodeId, sessionId: "parent-session" }, "owner", "parent-claim");
  target.harness.admitNode(parent.nodeId);
  const next = await target.handler.handle({ ...message, nodeId: parent.nodeId, parentNodeId: child.nodeId }, "owner");
  assert.partialDeepStrictEqual(next, { type: "agent.parent.set.result", outcome: "cycle" });
  const second = { ...child, agentId: "second-child", sessionId: "second-session" };
  target.state.roster = [...target.state.roster, second];
  target.harness.dispatcher.queue("agent.parent.set", { outcome: "ok", result: {} });
  const assigned = await target.handler.handle({ ...message, requestId: "set-second", agentId: second.agentId }, "owner");
  assert.partialDeepStrictEqual(assigned, { type: "agent.parent.set.result", outcome: "updated" });
  assert.equal(target.harness.dispatcher.actions.length, 2);
});

void test("a parent choice takes over an agent another browser holds and is dispatched once", async () => {
  const target = world(undefined, false);
  target.leases.claim({ nodeId: "child-node", sessionId: "child-session" }, "other-browser", "claim-other");
  const response = await target.handler.handle(message, "owner", undefined, { isLive: () => true, claim: (key) => {
    const grant = target.leases.claim(key, "owner", message.requestId, { takeover: true });
    assert.ok(grant.type === "lease.granted");
    return { epoch: grant.epoch };
  } });
  assert.equal(response.type === "agent.parent.set.result" ? response.outcome : response.type, "updated");
  assert.deepEqual(target.harness.dispatcher.actions, ["agent.parent.set"]);
});

void test("a parent choice whose page closed, or whose take-over is refused, dispatches nothing", async () => {
  const refusal = { type: "error", requestId: message.requestId, code: "unauthorized", message: "refused" } as const;
  for (const [live, expected, claimed] of [[false, "no-lease", 0], [true, "unauthorized", 1]] as const) {
    const target = world();
    let claims = 0;
    const response = await target.handler.handle(message, "owner", undefined,
      { isLive: () => live, claim: () => { claims += 1; return refusal; } });
    assert.deepEqual([response.type === "error" ? response.code : response.type, claims], [expected, claimed]);
    assert.deepEqual(target.harness.dispatcher.actions, []);
  }
});
