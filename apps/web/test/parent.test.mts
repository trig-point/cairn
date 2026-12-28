import assert from "node:assert/strict";
import test from "node:test";

import { ParentStateStore, listOrchestrators, parentReference, watchParentLease } from "../src/features/parent/state.ts";
import { LeaseStateStore } from "../src/features/lease/index.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import type { AgentRow } from "../src/shared/fleet/model.ts";

const target = { nodeId: "jet", agentId: "child", occurrenceId: "launch" };
const parent = { parentNodeId: "mac", parentAgentId: "orch" };
const reference = { kind: "session", node: "mac", id: '["codex","session-orch"]' } as const;
const row = (id: string, machine: string, overrides: Partial<AgentRow> = {}): AgentRow => ({
  id, name: id, machine, parentId: null, sessionId: `session-${id}`, agentKind: "codex", occurrenceId: id === "child" ? "launch" : `launch-${id}`,
  paneId: id, questionId: null, liveness: "live", assignment: "waiting", quietSeconds: 0, asOf: null, feed: "live", ...overrides,
});
function bridgeWith(store: ParentStateStore, accepts = true) {
  const sent: Array<Record<string, unknown>> = [];
  const bridge = createLiveFleetSocketBridge(new LiveFleetSource(), {
    sendRef: { current: (payload: string) => { sent.push(JSON.parse(payload) as Record<string, unknown>); return accepts; } },
    closeForReconnectRef: { current: () => undefined },
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
  undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, store);
  return { bridge, sent };
}
const result = { type: "agent.parent.set.result", ...target, requestId: "request", feedDueMs: 100, outcome: "updated" } as const;

void test("assignment options include cross-machine orchestrators and exclude lanes, stubs and offline rows", () => {
  const rows = [row("orch", "mac", { role: "orchestrator" }), row("director", "jet", { role: "director" }),
    row("lane", "jet", { role: "lane" }), row("stub", "mac", { role: "orchestrator", isParentStub: true }),
    row("offline", "mac", { role: "orchestrator", feed: "dropped" })];
  assert.deepEqual(listOrchestrators(rows).map((agent) => [agent.name, agent.machine]), [["director", "jet"], ["orch", "mac"]]);
  assert.deepEqual(listOrchestrators([]), []);
  // The picker opens on an orchestrator too; it lists every other orchestrator, a namesake on another machine included.
  const namesake = row("orch", "jet", { role: "orchestrator" });
  assert.deepEqual(listOrchestrators([...rows, namesake], rows[0]).map((agent) => [agent.name, agent.machine]), [["director", "jet"], ["orch", "jet"]]);
  assert.deepEqual(parentReference(rows[0]!), reference);
  assert.equal(parentReference(row("starting", "jet", { sessionId: null })), undefined);
  assert.deepEqual(parentReference(row("bound", "jet", { sessionId: null, cairnAgentId: "cairn-id", cairnAgentIdStatus: "bound" })), { kind: "cairn", node: "jet", id: "cairn-id" });
});

void test("the bridge sends assignment and clear with the occurrence and lease epoch", () => {
  const store = new ParentStateStore();
  const { bridge, sent } = bridgeWith(store);
  for (const choice of [parent, { parentNodeId: null, parentAgentId: null }]) {
    store.clear(target.occurrenceId);
    assert.equal(store.begin(target, choice, choice.parentAgentId === null ? null : reference), true);
    assert.equal(bridge.sendParent(target, 4, choice), true);
    const message = sent.at(-1)!;
    assert.equal(typeof message.requestId, "string");
    assert.deepEqual({ ...message, requestId: "fixed" }, { type: "agent.parent.set", requestId: "fixed", ...target, epoch: 4, ...choice });
    assert.equal(store.get("launch")?.status, "sending");
    assert.equal(store.begin(target, choice, reference), false);
  }
});

void test("the parent bridge settles result frames, feed confirmation and connection loss", () => {
  for (const boundary of ["result", "feed", "disconnect"] as const) {
    const store = new ParentStateStore(() => () => undefined);
    const { bridge, sent } = bridgeWith(store);
    store.begin(target, parent, reference);
    bridge.sendParent(target, 1, parent);
    const accepted = { ...result, requestId: String(sent[0]!.requestId) };
    if (boundary === "result") bridge.callbacks.onMessage({ data: JSON.stringify(accepted) } as MessageEvent);
    if (boundary === "feed") {
      store.receive(accepted);
      bridge.callbacks.onMessage({ data: JSON.stringify({ type: "agent.state", ...target, name: "child", paneId: "child", sessionId: "session-child", agentKind: "codex", state: "waiting", parentAgentId: null, questionId: null, parentRef: { kind: "session", node: "mac", value: reference.id } }) } as MessageEvent);
    }
    if (boundary === "disconnect") bridge.callbacks.onClose({} as CloseEvent);
    assert.equal(store.get("launch")?.status, boundary === "result" ? "confirming" : boundary === "feed" ? "updated" : "failed", boundary);
    if (boundary === "disconnect") assert.equal(store.get("launch")?.notice, "Connection lost");
    store.clear("launch");
  }
});

void test("accepted assignments wait for the exact feed parent and late confirmation survives the feed deadline", () => {
  let fire = (): void => { throw new Error("timer was not armed"); };
  let delay = 0;
  let cancelled = false;
  const store = new ParentStateStore((callback, milliseconds) => { fire = callback; delay = milliseconds; return () => { cancelled = true; }; });
  store.begin(target, parent, reference);
  store.markSending("launch", "request");
  store.receive(result);
  store.confirmFromFeed(row("child", "jet"));
  assert.equal(store.get("launch")?.status, "confirming");
  assert.equal(delay, 100);
  fire();
  assert.equal(store.get("launch")?.notice, "Assignment not confirmed");
  store.confirmFromFeed(row("child", "jet", { parentRef: reference }));
  assert.equal(store.get("launch")?.status, "updated");
  assert.equal(cancelled, true);
  store.clear("launch");
  store.begin(target, { parentAgentId: null, parentNodeId: null }, null);
  store.markSending("launch", "request");
  store.receive(result);
  store.confirmFromFeed(row("child", "jet", { parentRef: reference }));
  assert.equal(store.get("launch")?.status, "confirming");
  store.confirmFromFeed(row("child", "jet"));
  assert.equal(store.get("launch")?.status, "updated");
});

void test("failed sends, correlated errors and disconnects report failure and reset permits retry", () => {
  for (const failure of ["send", "error", "disconnect"] as const) {
    const store = new ParentStateStore();
    const { bridge, sent } = bridgeWith(store, failure !== "send");
    store.begin(target, parent, reference);
    bridge.sendParent(target, 1, parent);
    if (failure === "error") store.receive({ type: "error", requestId: String(sent[0]!.requestId), code: "target-not-found", message: "gone" });
    if (failure === "disconnect") store.markConnectionLost();
    assert.equal(store.get("launch")?.status, "failed");
    assert.equal(store.get("launch")?.notice, failure === "error" ? "Agent not found" : failure === "disconnect" ? "Connection lost" : "Assignment failed");
    store.clear("launch");
    assert.equal(store.get("launch"), undefined);
    assert.equal(store.begin(target, parent, reference), true);
  }
});

void test("a synchronous lease grant advances the picker from claiming to sending", () => {
  const store = new ParentStateStore();
  const leaseStore = new LeaseStateStore();
  leaseStore.setConnectionIdentity("operator");
  const { bridge, sent } = bridgeWith(store);
  store.begin(target, parent, reference);
  const record = store.get("launch");
  assert.ok(record);
  let claims = 0;
  const stop = watchParentLease(store, record, {
    store: leaseStore, releaseLease: () => false,
    claimLease: (key) => {
      claims += 1;
      leaseStore.beginClaim(key, "claim");
      leaseStore.receive({ type: "lease.granted", requestId: "claim", nodeId: key.nodeId, sessionId: key.sessionId,
        ownerId: "operator", epoch: 7, expiresAt: "2099-01-01T00:00:00.000Z", expiresInMilliseconds: 60_000 });
      return true;
    },
  }, { nodeId: "jet", sessionId: "session-child" }, bridge.sendParent);
  assert.equal(claims, 1);
  assert.equal(store.get("launch")?.status, "sending");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.epoch, 7);
  stop();
});

void test("a parent choice on an agent another browser holds is sent once without a claim", () => {
  const store = new ParentStateStore();
  const leaseStore = new LeaseStateStore();
  leaseStore.setConnectionIdentity("second-browser");
  const key = { nodeId: "jet", sessionId: "session-child" };
  const grant = { type: "lease.granted", ...key, expiresAt: "2099-01-01T00:00:00.000Z", expiresInMilliseconds: 60_000 } as const;
  leaseStore.receive({ ...grant, requestId: "first", ownerId: "first-browser", epoch: 3 });
  const { bridge, sent } = bridgeWith(store);
  store.begin(target, parent, reference);
  let claims = 0;
  const stop = watchParentLease(store, store.get("launch")!, {
    store: leaseStore, releaseLease: () => false, claimLease: () => { claims += 1; return true; }, takeoverAvailable: () => true,
  }, key, bridge.sendParent);
  leaseStore.receive({ ...grant, requestId: String(sent[0]?.requestId), ownerId: "second-browser", epoch: 4 });
  assert.deepEqual([claims, sent.length, sent[0]?.epoch], [0, 1, 3]);
  stop();
});

void test("a refused parent choice names an offline machine or a gone agent", () => {
  for (const [code, notice] of [["machine-not-connected", "Machine offline"], ["target-not-found", "Agent not found"], ["no-lease", "Assignment failed"]] as const) {
    const store = new ParentStateStore();
    store.begin(target, parent, reference);
    store.markSending("launch", "request");
    store.receive({ type: "error", requestId: "request", code, message: "refused" });
    assert.equal(store.get("launch")?.notice, notice, code);
  }
});
