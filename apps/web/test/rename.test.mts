import assert from "node:assert/strict";
import test from "node:test";

import { createUnclaimedLeaseState, type LeaseState } from "../src/features/lease/index.ts";
import {
  machineOffersRename,
  renameLeaseStep,
  renameNotice,
  RenameStateStore,
} from "../src/features/rename/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const target = { nodeId: "office-mac", agentId: "term_1", occurrenceId: "occurrence-1" } as const;

function leaseState(kind: LeaseState["kind"], epoch = 0): LeaseState {
  return { ...createUnclaimedLeaseState(null, epoch), kind };
}

function bridgeWith(renameStore: RenameStateStore, socketAccepts = true) {
  const sentPayloads: string[] = [];
  const bridge = createLiveFleetSocketBridge(
    new LiveFleetSource(),
    {
      sendRef: {
        current: (payload: string): boolean => {
          sentPayloads.push(payload);
          return socketAccepts;
        },
      },
      closeForReconnectRef: { current: (): void => undefined },
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    renameStore,
  );
  return { bridge, sentPayloads };
}

void test("a waiting rename sends on its own lease, claims a free one once, and fails on someone else's", () => {
  assert.deepEqual(renameLeaseStep(leaseState("yours", 4), false, false), { kind: "send", epoch: 4 });
  assert.deepEqual(renameLeaseStep(leaseState("unclaimed"), false, false), { kind: "claim" });
  assert.deepEqual(renameLeaseStep(leaseState("unclaimed"), true, false), { kind: "fail", errorCode: "no-lease" });
  for (const kind of ["claim-pending", "release-pending", "lease-unknown"] as const) {
    assert.deepEqual(renameLeaseStep(leaseState(kind), true, false), { kind: "wait" }, kind);
  }
  assert.deepEqual(renameLeaseStep(leaseState("held-by-someone-else"), true, false), { kind: "fail", errorCode: "already-owned" });
});

void test("a rename on an expired lease claims it again and only says Rename failed if that claim is refused", () => {
  assert.deepEqual(renameLeaseStep(leaseState("stale-owner"), false, false), { kind: "claim" });
  assert.deepEqual(renameLeaseStep(leaseState("stale-owner"), true, false), { kind: "fail", errorCode: "stale-owner" });
  const store = new RenameStateStore();
  store.begin(target, "web-lane");
  store.fail(target.occurrenceId, "stale-owner");
  assert.equal(renameNotice(store.get(target.occurrenceId)), "Rename failed");
});

void test("a result settles only the rename it answers, and a refusal keeps one short label", () => {
  const store = new RenameStateStore({ schedule: manualTimer().schedule });
  const { bridge, sentPayloads } = bridgeWith(store);
  store.begin(target, "claude-cairn-orch");
  bridge.sendRename(target, 1, "claude-cairn-orch");
  const requestId = (JSON.parse(sentPayloads[0] ?? "null") as { requestId: string }).requestId;
  const result = {
    type: "agent.rename.result",
    nodeId: target.nodeId,
    agentId: target.agentId,
    occurrenceId: target.occurrenceId,
    outcome: "name-taken",
    name: "claude-cairn-orch",
    feedDueMs: 30_000,
  } as const;
  assert.equal(store.receive({ ...result, requestId: "someone-elses" }), false);
  assert.equal(store.receive({ ...result, requestId }), true);
  assert.equal(store.get(target.occurrenceId)?.status, "refused");
  assert.equal(renameNotice(store.get(target.occurrenceId)), "Name taken");

  store.begin(target, "web-lane");
  bridge.sendRename(target, 1, "web-lane");
  const renamedRequestId = (JSON.parse(sentPayloads[1] ?? "null") as { requestId: string }).requestId;
  store.receive({ ...result, requestId: renamedRequestId, outcome: "renamed", name: "web-lane" });
  assert.equal(store.get(target.occurrenceId)?.status, "confirming");
});

/** A timer the test fires by hand, recording each delay it was armed with. */
function manualTimer() {
  const armed: Array<{ delayMs: number; fire: () => void; cancelled: boolean }> = [];
  const schedule = (callback: () => void, delayMs: number): (() => void) => {
    const entry = { delayMs, fire: callback, cancelled: false };
    armed.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  return { armed, schedule };
}

function acceptedRename(store: RenameStateStore, feedDueMs = 30_000): void {
  const { bridge, sentPayloads } = bridgeWith(store);
  store.begin(target, "web-lane");
  bridge.sendRename(target, 1, "web-lane");
  const requestId = (JSON.parse(sentPayloads[0] ?? "null") as { requestId: string }).requestId;
  store.receive({
    type: "agent.rename.result",
    requestId,
    ...target,
    outcome: "renamed",
    name: "web-lane",
    feedDueMs,
  });
}

void test("a rename the feed has not shown fails after the sidecar's window, and a late match still settles it", () => {
  const timer = manualTimer();
  const store = new RenameStateStore({ schedule: timer.schedule });
  acceptedRename(store, 12_345);
  assert.deepEqual(timer.armed.map((entry) => entry.delayMs), [12_345]);
  timer.armed[0]?.fire();
  const record = store.get(target.occurrenceId);
  assert.equal(record?.status, "failed");
  assert.equal(record?.errorCode, "not-confirmed");
  assert.equal(renameNotice(record), "Rename not confirmed");
  store.confirmFromFeed(target.occurrenceId, "old-name");
  assert.equal(store.get(target.occurrenceId)?.status, "failed");
  store.confirmFromFeed(target.occurrenceId, "web-lane");
  assert.equal(store.get(target.occurrenceId)?.status, "renamed");
  assert.equal(renameNotice(store.get(target.occurrenceId)), null);
});

void test("a lease error and a lost socket each end the rename with a plain label", () => {
  const store = new RenameStateStore();
  const { bridge, sentPayloads } = bridgeWith(store);
  store.begin(target, "web-lane");
  bridge.sendRename(target, 1, "web-lane");
  const requestId = (JSON.parse(sentPayloads[0] ?? "null") as { requestId: string }).requestId;
  store.receive({ type: "error", requestId, code: "no-lease", message: "no lease" });
  assert.equal(renameNotice(store.get(target.occurrenceId)), "Rename failed");

  const refusingStore = new RenameStateStore();
  const refusing = bridgeWith(refusingStore, false);
  refusingStore.begin(target, "web-lane");
  assert.equal(refusing.bridge.sendRename(target, 1, "web-lane"), false);
  assert.equal(refusingStore.get(target.occurrenceId)?.status, "failed");
  assert.equal(renameNotice(refusingStore.get(target.occurrenceId)), "Rename failed");

  const lostStore = new RenameStateStore();
  lostStore.begin(target, "web-lane");
  lostStore.markConnectionLost();
  assert.equal(lostStore.get(target.occurrenceId)?.status, "failed");
});

void test("failing a rename that began while disconnected keeps its reason", () => {
  const store = new RenameStateStore();
  store.fail(target.occurrenceId, "machine-not-connected");
  assert.equal(store.get(target.occurrenceId), undefined);
  store.begin(target, "web-lane");
  store.fail(target.occurrenceId, "machine-not-connected");
  assert.equal(renameNotice(store.get(target.occurrenceId)), "Machine offline");
});

void test("only a machine that advertises agent.rename offers it", () => {
  assert.equal(machineOffersRename({ actionCapabilities: ["agent.rename", "pane.close"] }), true);
  assert.equal(machineOffersRename({ actionCapabilities: ["pane.close"] }), false);
  assert.equal(machineOffersRename({}), false);
  assert.equal(machineOffersRename(undefined), false);
});

void test("a rename or switch on a connection that takes over sends at once, whoever holds the agent", () => {
  for (const kind of ["held-by-someone-else", "unclaimed", "stale-owner", "lease-unknown", "claim-pending"] as const) {
    assert.deepEqual(renameLeaseStep(leaseState(kind), false, true), { kind: "send", epoch: 1 }, kind);
  }
});
