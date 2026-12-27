import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import fc from "fast-check";
import { readFleetOccupancy } from "../src/feed/lane-counts.ts";
import { LaneReservations } from "../src/spawn/reservations.ts";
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

void test("a move the source refuses for an open switch leaves no claim behind", async (context) => {
  const database = new DatabaseSync(":memory:");
  context.after(() => database.close());
  const nodeId = "source";
  const leg = {};
  const authority = new MachineAuthorityRegistry({ sendOnControlLeg: () => true });
  authority.controlAdmitted(nodeId, leg);
  authority.fenceAcknowledged(nodeId, leg, { type: "connector.fence.ack", fence: authority.inspect(nodeId).fence,
    legId: "leg", daemonGeneration: 1 });
  let reason = "switch-open";
  authority.bindDispatcher({ dispatch: (_node: string, _action: string, payload: { operationId: string }) => Promise.resolve(reason === "refused"
    ? { outcome: "refused", requestId: "request", reason: { code: "busy" } }
    : { outcome: "ok", requestId: "request", result: { operationId: payload.operationId, inventory: { kind: "unknown", reason } } }) } as never);
  const store = new BulkMoveStore(database);
  const moves = new BulkMoves(store, authority, () => null, 1000);
  const request = { principal: "operator", requestId: "move", sourceNodeId: nodeId, destinations: [], assignments: {} };
  assert.deepEqual(await moves.begin(request), { kind: "switch-open" });
  assert.equal(store.active(nodeId), undefined);
  reason = "coverage-unproven";
  const held = await moves.begin(request);
  assert.ok(held.kind === "accepted");
  // A later check of a move already held answers the switch and keeps the claim.
  reason = "switch-open";
  assert.deepEqual(await moves.checkInventory(held.operationId), { kind: "unknown", reason: "switch-open" });
  assert.equal(store.active(nodeId), held.operationId);
  const other = new BulkMoves(new BulkMoveStore(new DatabaseSync(":memory:")), authority, () => null, 1000);
  // A first hold the source refuses, as over a record it cannot read, holds nothing on either side.
  reason = "refused";
  assert.deepEqual(await other.begin(request), { kind: "source-unavailable" });
});

void test("a running switch sends each write once, and an ended switch's write stays refused", () => {
  const database = new DatabaseSync(":memory:");
  try {
    const store = new BulkMoveStore(database);
    const target = { paneId: "workspace:p1", sessionId: "d87b3a9d-68f7-4c52-a8e8-9f895cbaff23" };
    const first = store.restarts.start("source", target, () => true)!;
    assert.equal(store.restarts.start("source", target, () => true), undefined, "one switch per pane");
    assert.equal(first.effect("relaunch"), undefined, "no relaunch before the stop was seen");
    first.stopped();
    const relaunch = first.effect("relaunch")!;
    assert.equal(managedStartRefusal("source", store, null, { action: "agent.start", paneId: target.paneId }), "source-held");
    assert.equal(managedStartRefusal("source", store, null, { action: "agent.start", paneId: target.paneId }, relaunch), undefined);
    assert.equal(relaunch.admit(), true);
    assert.equal(relaunch.admit(), false);
    const escape = first.effect("escape")!;
    first.finish();
    const second = store.restarts.start("source", target, () => true)!;
    const current = second.effect("escape")!;
    assert.equal(escape.admit(), false);
    first.finish();
    assert.equal(store.restarts.holds("source", target.paneId, undefined), true, "the older switch releases only itself");
    assert.equal(current.admit(), true);
    second.finish();
    assert.equal(store.restarts.running("source"), false);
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
  const target = { paneId: "workspace:p1", sessionId: "d87b3a9d-68f7-4c52-a8e8-9f895cbaff23" };
  const sessionKey = { nodeId, sessionId: target.sessionId };
  const caller = { sessionKey, ownerId: "operator", epoch: 1 };
  const leg = {};
  authority.controlAdmitted(nodeId, leg);
  leases.claim(sessionKey, caller.ownerId, "initial");
  authority.fenceAcknowledged(nodeId, leg, { type: "connector.fence.ack", fence: authority.inspect(nodeId).fence,
    legId: "leg", daemonGeneration: 1 });
  const moves = new BulkMoves(new BulkMoveStore(database), authority, () => null, 1000);
  const admission = moves.restartAdmission(leases).admitRestart(nodeId, target, caller)!;
  admission.stopped();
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

void test("opening the store drops the old restart rows and keeps every move and launch row", async (context) => {
  for (const withRecordColumn of [true, false]) {
    await context.test(withRecordColumn ? "with the record column" : "without the record column", (caseContext) => {
      const directory = mkdtempSync(join(tmpdir(), "cairn-restart-table-"));
      const path = join(directory, "state.sqlite");
      caseContext.after(() => rmSync(directory, { recursive: true, force: true }));
      const open = () => LaneReservations.open(path, undefined, () => readFleetOccupancy([], [], 0, 0, 0));
      const first = open();
      first.launches.transaction(() => first.launches.insert("launch", { nodeId: "source", generation: 1, management: false },
        { agentName: "lane", harness: "claude", model: "claude-opus-5-5", effort: "high" }));
      assert.equal(first.bulkMoves.begin({ principal: "operator", requestId: "move", sourceNodeId: "source",
        destinations: [], assignments: {} }, () => true).kind, "accepted");
      first.close();
      // The first reopen ends the unfinished launch, which is recovery and not under test.
      open().close();
      const database = new DatabaseSync(path);
      database.exec(`DROP TABLE IF EXISTS bulk_move_restarts;
        CREATE TABLE bulk_move_restarts (node_id TEXT NOT NULL, restart_id TEXT NOT NULL, ${withRecordColumn ? "record TEXT, " : ""}
          PRIMARY KEY(node_id, restart_id)) STRICT;
        INSERT INTO bulk_move_restarts (node_id, restart_id) VALUES ('source', 'open-row')`);
      const names = () => database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(({ name }) => String(name));
      const rows = () => names().filter((name) => name !== "bulk_move_restarts")
        .map((name) => [name, database.prepare(`SELECT * FROM "${name}" ORDER BY 1`).all()]);
      const before = rows();
      open().close();
      assert.equal(names().includes("bulk_move_restarts"), false);
      assert.deepEqual(rows(), before);
      database.close();
    });
  }
});
