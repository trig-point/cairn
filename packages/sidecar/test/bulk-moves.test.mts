import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import fc from "fast-check";
import { BulkMoves, BulkMoveStore, managedStartRefusal } from "../src/bulk-moves.ts";
import { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { LeaseRegistry } from "../src/lease/index.ts";

void test("bulk move replay agrees with keyed request and receipt records", () => {
  fc.assert(fc.property(fc.array(fc.record({
    requestId: fc.constantFrom("first", "second", "third"),
    source: fc.constantFrom("north", "south"),
    target: fc.constantFrom("west", "east"),
    attempt: fc.constantFrom("attempt-one", "attempt-two"),
    receipt: fc.constantFrom("receipt-one", "receipt-two"),
  }), { minLength: 1, maxLength: 32 }), (actions) => {
    const database = new DatabaseSync(":memory:");
    try {
      const store = new BulkMoveStore(database);
      const requests = new Map<string, { operationId: string; source: string; target: string }>();
      const sources = new Map<string, string>();
      const evidence = new Map<string, Map<string, string>>();
      for (const action of actions) {
        const result = store.begin({
          principal: "operator", requestId: action.requestId, sourceNodeId: action.source,
          destinations: [action.target], assignments: {},
        }, () => true);
        const prior = requests.get(action.requestId);
        if (prior !== undefined && (prior.source !== action.source || prior.target !== action.target)) {
          assert.equal(result.kind, "request-conflict");
          continue;
        }
        const active = sources.get(action.source);
        if (prior === undefined && active !== undefined) {
          assert.deepEqual(result, { kind: "source-busy", operationId: active, sourceNodeId: action.source });
          continue;
        }
        assert.equal(result.kind, "accepted");
        const { operationId } = result;
        if (prior !== undefined) assert.equal(operationId, prior.operationId);
        requests.set(action.requestId, { operationId, source: action.source, target: action.target });
        sources.set(action.source, operationId);
        const receipts = evidence.get(operationId) ?? new Map<string, string>();
        evidence.set(operationId, receipts);
        const record = () => store.recordReceipt(operationId, {
          participant: action.source, laneId: "", attemptId: action.attempt,
          action: "hold", receiptId: action.receipt, evidenceDigest: "digest",
        });
        const priorReceipt = receipts.get(action.attempt);
        if (priorReceipt !== undefined && priorReceipt !== action.receipt) {
          assert.throws(record, /Conflicting move evidence/u);
        } else {
          record();
          record();
          receipts.set(action.attempt, action.receipt);
        }
        assert.equal(store.evidence(operationId).length, receipts.size);
      }
      for (const [source, operationId] of sources) assert.equal(store.active(source), operationId);
    } finally {
      database.close();
    }
  }));
});

void test("restart recovery keeps unreadable and interrupted writes held until durable completion", () => {
  const database = new DatabaseSync(":memory:");
  try {
    const store = new BulkMoveStore(database);
    const target = { paneId: "workspace:p1", terminalId: "original", sessionId: "d87b3a9d-68f7-4c52-a8e8-9f895cbaff23" };
    const prior = { pid: 140, startedAtMs: 1_000 };
    const open = (nodeId: string) => store.restarts.start(nodeId, target, () => true)!;
    open("claim");
    const typed = open("typed");
    typed.prior(prior);
    typed.effect("exit-text");
    const stopped = open("stopped");
    stopped.prior(prior);
    stopped.effect("exit-text");
    stopped.effect("enter");
    stopped.stopped(prior);
    const complete = open("complete");
    complete.prior(prior);
    complete.effect("exit-text");
    complete.effect("enter");
    complete.stopped(prior);
    const relaunch = complete.effect("relaunch")!;
    assert.equal(managedStartRefusal("complete", store, null, "workspace.create", target.paneId, relaunch), "source-held");
    assert.equal(managedStartRefusal("complete", store, null, "agent.start", "other", relaunch), "source-held");
    assert.equal(managedStartRefusal("complete", store, null, "agent.start", target.paneId, relaunch), undefined);
    assert.equal(relaunch.admit(), true);
    assert.equal(relaunch.admit(), false);
    complete.complete(relaunch, { pid: 141, startedAtMs: 2_000 });
    database.exec(`INSERT INTO bulk_move_restarts (node_id, restart_id, record) SELECT 'invalid-session', 'invalid-session', json_set(record, '$.sessionId', 'bad')
      FROM bulk_move_restarts WHERE node_id = 'complete'`);
    open("unreadable");
    database.exec("UPDATE bulk_move_restarts SET record = '{' WHERE node_id = 'unreadable'");
    const replay = { principal: "operator", requestId: "replay", sourceNodeId: "legacy", destinations: [], assignments: {} };
    assert.equal(store.begin(replay, () => true).kind, "accepted");
    database.exec("INSERT INTO bulk_move_restarts (node_id, restart_id) VALUES ('legacy', 'old-record')");

    const reopened = new BulkMoveStore(database);
    for (const nodeId of ["typed", "stopped", "unreadable", "legacy", "invalid-session"]) {
      assert.equal(reopened.restartPending(nodeId), true, nodeId);
      assert.deepEqual(reopened.begin({ principal: "operator", requestId: nodeId, sourceNodeId: nodeId,
        destinations: [], assignments: {} }, () => true), { kind: "restart-unsettled" });
    }
    assert.deepEqual(reopened.begin(replay, () => true), { kind: "restart-unsettled" });
    assert.equal(reopened.restartPending("claim"), false);
    assert.equal(reopened.restartPending("complete"), false);
  } finally {
    database.close();
  }
});

void test("only the departing lease can authorize its exact relaunch", (context) => {
  const database = new DatabaseSync(":memory:");
  const leases = new LeaseRegistry({ ttlMs: 1000, schedule: () => () => undefined });
  const authority = new MachineAuthorityRegistry({ sendOnControlLeg: () => true });
  context.after(() => database.close());
  context.after(authority.observeLeases(leases));
  const nodeId = "source";
  const target = { paneId: "workspace:p1", terminalId: "original", sessionId: "d87b3a9d-68f7-4c52-a8e8-9f895cbaff23" };
  const sessionKey = { nodeId, sessionId: target.sessionId };
  const caller = { sessionKey, ownerId: "operator", epoch: 1 };
  const leg = {};
  authority.controlAdmitted(nodeId, leg);
  leases.claim(sessionKey, caller.ownerId, "initial");
  authority.fenceAcknowledged(nodeId, leg, { type: "connector.fence.ack", fence: authority.inspect(nodeId).fence,
    legId: "leg", daemonGeneration: 1 });
  const moves = new BulkMoves(new BulkMoveStore(database), authority, () => null, 1000);
  const admission = moves.restartAdmission(leases).admitRestart(nodeId, target, caller)!;
  const prior = { pid: 140, startedAtMs: 1_000 };
  admission.prior(prior);
  admission.stopped(prior);
  const effect = admission.effect("relaunch")!;
  assert.equal(effect.admit({ ...caller, ownerId: "other" }, target.sessionId), false);
  assert.equal(effect.admit(caller, "other"), false);
  leases.release(sessionKey, caller.ownerId, caller.epoch, "occurrence-ended-original");
  assert.equal(effect.admit(caller, target.sessionId), false);
  leases.claim(sessionKey, "other", "takeover");
  leases.release(sessionKey, "other", 2, "departure", "departure");
  assert.equal(effect.admit(caller, target.sessionId), false);
  assert.equal(admission.effect("relaunch"), undefined);
});
