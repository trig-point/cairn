import assert from "node:assert/strict";
import test from "node:test";

import type { ServerMessage } from "@cairn/contract";

import {
  KillStateStore,
  renderedKillState,
  type KillTarget,
} from "../src/features/kill/state.ts";

const target: KillTarget = {
  nodeId: "orbit",
  sessionId: "session-invoice-retry",
  agentId: "invoice-retry",
  occurrenceId: "occurrence-7",
  paneId: "pane-invoice-retry",
};
const requestId = "kill-1";

function createStore(): KillStateStore {
  return new KillStateStore({ now: () => "2026-09-09T12:00:00.000Z" });
}

/** Opens a confirmation and presses confirm on it, the only way a kill may start. */
function confirmedId(store: KillStateStore): string | null {
  const confirmationId = store.beginConfirm(target);
  if (confirmationId !== null) {
    store.confirm(target.occurrenceId, confirmationId);
  }
  return confirmationId;
}

function startKill(store: KillStateStore, killRequestId = requestId): boolean {
  const confirmationId = confirmedId(store);
  return confirmationId !== null
    && store.beginKill({ ...target, requestId: killRequestId, confirmationId });
}

function ack(daemonResult: "accepted" | "unknown"): ServerMessage {
  return {
    type: "agent.kill.ack",
    requestId,
    nodeId: target.nodeId,
    agentId: target.agentId,
    occurrenceId: target.occurrenceId,
    sessionId: target.sessionId,
    paneId: target.paneId,
    daemonResult,
  };
}

function stalled(evidence: "departure-timeout" | "post-reset-occupant"): ServerMessage {
  return {
    type: "agent.kill.stalled",
    requestId,
    nodeId: target.nodeId,
    agentId: target.agentId,
    occurrenceId: target.occurrenceId,
    sessionId: target.sessionId,
    paneId: target.paneId,
    waitedMs: 30_000,
    evidence,
  };
}

function gone(occurrenceId: string): ServerMessage {
  return {
    type: "agent.gone",
    nodeId: target.nodeId,
    agentId: target.agentId,
    sessionId: target.sessionId,
    paneId: target.paneId,
    occurrenceId,
    reason: "pane-closed",
  };
}

function killError(code: "no-lease" | "stale-owner", forRequestId = requestId): ServerMessage {
  return {
    type: "error",
    requestId: forRequestId,
    code,
    message: "the session lease is held elsewhere",
  };
}

void test("a confirmation renders confirming and cancelling returns the occurrence to idle", () => {
  const store = createStore();
  const confirmationId = store.beginConfirm(target);
  assert.notEqual(confirmationId, null);
  assert.equal(renderedKillState(store.get(target.occurrenceId), true), "confirming");
  assert.equal(store.cancel(target.occurrenceId, confirmationId ?? ""), true);
  assert.equal(renderedKillState(store.get(target.occurrenceId), true), "idle");
});

void test("a sent kill renders ending before any reply", () => {
  const store = createStore();
  assert.equal(startKill(store), true);
  assert.equal(renderedKillState(store.get(target.occurrenceId), true), "ending");
  assert.equal(store.get(target.occurrenceId)?.requestId, requestId);
});

void test("a stalled frame under a live feed renders did-not-take with its wait and evidence", () => {
  const store = createStore();
  startKill(store);
  store.receive(ack("accepted"));
  assert.equal(store.receive(stalled("departure-timeout")), true);
  assert.equal(renderedKillState(store.get(target.occurrenceId), true), "did-not-take");
  assert.equal(store.get(target.occurrenceId)?.waitedMs, 30_000);
  assert.equal(store.get(target.occurrenceId)?.stalledEvidence, "departure-timeout");
});

void test("a departure for the same occurrence renders departed", () => {
  const store = createStore();
  startKill(store);
  assert.equal(store.receive(gone(target.occurrenceId)), false);
  assert.equal(renderedKillState(store.get(target.occurrenceId), true), "departed");
});

void test("a lease refusal renders idle again and keeps the typed error code", () => {
  const store = createStore();
  startKill(store);
  assert.equal(store.receive(killError("no-lease")), true);
  assert.equal(renderedKillState(store.get(target.occurrenceId), true), "idle");
  assert.equal(store.get(target.occurrenceId)?.errorCode, "no-lease");
  assert.equal(store.get(target.occurrenceId)?.errorMessage, "the session lease is held elsewhere");
});

void test("a lost connection reports every in-flight kill instead of holding ending", () => {
  const store = createStore();
  startKill(store);
  store.markConnectionLost();
  assert.equal(renderedKillState(store.get(target.occurrenceId), true), "idle");
  assert.equal(
    store.get(target.occurrenceId)?.errorMessage,
    "connection lost while the kill was in flight",
  );
});

void test("a second kill for an occurrence already ending is refused", () => {
  const store = createStore();
  startKill(store);
  assert.equal(startKill(store, "kill-2"), false);
  assert.equal(store.get(target.occurrenceId)?.requestId, requestId);
});

void test("a kill that did not take can be confirmed again, carrying what the last attempt did", () => {
  const store = createStore();
  startKill(store);
  store.receive(stalled("departure-timeout"));
  assert.equal(renderedKillState(store.get(target.occurrenceId), true), "did-not-take");

  assert.notEqual(store.beginConfirm(target), null);
  const record = store.get(target.occurrenceId);
  assert.equal(renderedKillState(record, true), "confirming");
  assert.equal(record?.waitedMs, 30_000);
  assert.equal(record?.stalledEvidence, "departure-timeout");
  assert.equal(record?.requestId, null);
});

void test("a kill whose confirmation was opened but never confirmed is refused", () => {
  const store = createStore();
  const confirmationId = store.beginConfirm(target) ?? "";
  assert.equal(store.beginKill({ ...target, requestId, confirmationId }), false);
  assert.equal(store.get(target.occurrenceId)?.status, "confirming");
});
