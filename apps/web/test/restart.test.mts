import assert from "node:assert/strict";
import type { AgentRow } from "../src/shared/fleet/model.ts";
import test from "node:test";
import { PROTOCOL_VERSION_MIN } from "@cairn/contract";

import { LeaseStateStore } from "../src/features/lease/state.ts";
import { beginSwitch, claimAfterSwitch, restartSubjectOf,
  restartDetail,
  restartNotice,
  RestartStateStore,
} from "../src/features/restart/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const target = { nodeId: "office-mac", agentId: "term_1", occurrenceId: "occurrence-1" } as const;
const SESSION_ID = "c67c2421-4c47-42ef-b73d-a7566dd5cb1b";

function bridgeFixture(restartStore: RestartStateStore) {
  const sentPayloads: string[] = [];
  const bridge = createLiveFleetSocketBridge(
    new LiveFleetSource(),
    { sendRef: { current: (payload: string): boolean => { sentPayloads.push(payload); return true; } }, closeForReconnectRef: { current: (): void => undefined } },
    // The nineteen stores and callbacks before restartStore take their defaults.
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    restartStore,
  );
  const deliver = (message: Record<string, unknown>): void => {
    bridge.callbacks.onMessage(new MessageEvent("message", { data: JSON.stringify(message) }));
  };
  const hello = (protocolVersion: number): void => {
    bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
    const sentHello = JSON.parse(sentPayloads.at(-1) ?? "null") as { type: string; requestId: string };
    assert.equal(sentHello.type, "hello");
    deliver({
      type: "hello.ack", requestId: sentHello.requestId, protocolVersion, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: protocolVersion },
      capabilities: [], ownerId: "owner-test", nodeId: "office-mac",
    });
  };
  return { bridge, sentPayloads, deliver, hello };
}

void test("the switch goes out with the launch, the epoch and the mode, and shows Restarting", () => {
  const store = new RestartStateStore();
  const fixture = bridgeFixture(store);
  fixture.hello(PROTOCOL_VERSION_MIN);
  assert.equal(fixture.bridge.restartAvailable(), true);
  assert.equal(store.begin(target, "bypass", "claude", "scratch-lane"), true);
  assert.equal(store.begin(target, "default", "claude", "scratch-lane"), false, "one switch per agent at a time");
  assert.equal(fixture.bridge.sendRestart(target, 2, "bypass"), true);
  const sent = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
  assert.deepEqual({ ...sent, requestId: "fixed" }, { type: "agent.restart", requestId: "fixed", ...target, epoch: 2, permissionMode: "bypass" });
  assert.equal(restartNotice(store.get(target)), "Restarting");

  fixture.deliver({
    type: "agent.restart.result", requestId: sent.requestId, ...target, permissionMode: "bypass",
    outcome: "restarted", sessionId: SESSION_ID, droppedFlags: [],
  });
  assert.equal(store.get(target)?.status, "restarted");
  assert.equal(restartNotice(store.get(target)), null, "a clean switch leaves the row as it was");
});

void test("a failure after the stop says so and tells how to resume by hand", () => {
  const store = new RestartStateStore();
  const fixture = bridgeFixture(store);
  fixture.hello(PROTOCOL_VERSION_MIN);
  store.begin(target, "bypass", "gemini", "scratch-lane");
  fixture.bridge.sendRestart(target, 2, "bypass");
  const sent = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
  fixture.deliver({
    type: "agent.restart.result", requestId: sent.requestId, ...target, permissionMode: "bypass",
    outcome: "start-failed", sessionId: SESSION_ID, startCode: "bypass-unrecorded",
  });
  assert.equal(restartNotice(store.get(target)), "Stopped, not relaunched");
  assert.equal(restartDetail(store.get(target)), `Resume by hand: agy --conversation ${SESSION_ID} (bypass-unrecorded)`);
});

void test("a paid agent gets no line that would resume it on the subscriptions", () => {
  for (const outcome of ["start-failed", "start-unconfirmed", "stop-timeout"] as const) {
    const store = new RestartStateStore();
    const fixture = bridgeFixture(store);
    fixture.hello(PROTOCOL_VERSION_MIN);
    store.begin(target, "bypass", "claude", "scratch-lane", undefined, true);
    fixture.bridge.sendRestart(target, 2, "bypass");
    const sent = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
    fixture.deliver({ type: "agent.restart.result", requestId: sent.requestId, ...target, permissionMode: "bypass", outcome, sessionId: SESSION_ID });
    assert.equal(restartDetail(store.get(target)), outcome === "start-failed" ? "Paid conversation: resume it in Cairn Web"
      : "If it is not running: resume it in Cairn Web", outcome);
  }
});

void test("a row's paid key, or its unreadable record, reaches the restart state as paid", () => {
  const said = [{ paidKey: "work" }, { paidRecord: "unreadable" as const }, {}].map((mark) => {
    const store = new RestartStateStore();
    const fixture = bridgeFixture(store);
    fixture.hello(PROTOCOL_VERSION_MIN);
    const row = { machine: target.nodeId, id: target.agentId, occurrenceId: target.occurrenceId, sessionId: SESSION_ID, agentKind: "gemini",
      name: "scratch-lane", ...mark } as unknown as AgentRow;
    beginSwitch(store, target, "bypass", restartSubjectOf(row), { nodeId: target.nodeId, sessionId: SESSION_ID });
    fixture.bridge.sendRestart(target, 2, "bypass");
    const sent = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
    fixture.deliver({ type: "agent.restart.result", requestId: sent.requestId, ...target, permissionMode: "bypass", outcome: "start-failed", sessionId: SESSION_ID });
    return restartDetail(store.get(target));
  });
  assert.deepEqual(said, ["Paid conversation: resume it in Cairn Web", "Paid conversation: resume it in Cairn Web", `Resume by hand: agy --conversation ${SESSION_ID}`]);
});

void test("a stop not confirmed says only that, and tells how to resume if the agent is gone", () => {
  const store = new RestartStateStore();
  store.begin(target, "bypass", "gemini", "scratch-lane");
  store.markSending(target, "restart-1");
  store.receive({ type: "agent.restart.result", requestId: "restart-1", ...target, permissionMode: "bypass",
    outcome: "stop-timeout", sessionId: SESSION_ID });
  assert.equal(restartNotice(store.get(target)), "Agent stop not confirmed");
  assert.equal(restartDetail(store.get(target)), `If it is not running: agy --conversation ${SESSION_ID}`);
});

void test("a switch refused for the home folder says so on the row", () => {
  const store = new RestartStateStore();
  store.begin(target, "bypass", "claude", "scratch-lane");
  store.markSending(target, "restart-1");
  store.receive({ type: "agent.restart.result", requestId: "restart-1", ...target, permissionMode: "bypass", outcome: "home-folder" });
  assert.equal(restartNotice(store.get(target)), "Claude can't restart in the home folder");
});

void test("a result or error settles only the switch it answers", () => {
  const store = new RestartStateStore();
  store.begin(target, "bypass", "claude", "scratch-lane");
  store.markSending(target, "restart-1");
  assert.equal(store.receive({ type: "error", requestId: "someone-else", code: "internal", message: "no" }), false);
  assert.equal(store.get(target)?.status, "sending");
  assert.equal(store.receive({ type: "error", requestId: "restart-1", code: "no-lease", message: "no" }), true);
  assert.equal(restartNotice(store.get(target)), "Input held elsewhere");
  store.clear(target);
  assert.equal(store.get(target), undefined);
});

void test("a lost socket marks an unsent switch not sent, and a sent one's outcome unknown", () => {
  const unsent = new RestartStateStore();
  unsent.begin(target, "bypass", "claude", "scratch-lane");
  unsent.markConnectionLost();
  assert.equal(restartNotice(unsent.get(target)), "Restart not sent");
  const sent = new RestartStateStore();
  sent.begin(target, "bypass", "claude", "scratch-lane");
  sent.markSending(target, "restart-1");
  sent.markConnectionLost();
  assert.equal(restartNotice(sent.get(target)), "Restart outcome unknown");
});

void test("a switch that fails on an expired lease says Restart failed, not that the input is held", () => {
  const store = new RestartStateStore();
  store.begin(target, "bypass", "claude", "scratch-lane");
  store.fail(target, "stale-owner");
  assert.equal(restartNotice(store.get(target)), "Restart failed");
});

void test("a failed switch shows the server's message in the tooltip, not in the label", () => {
  const store = new RestartStateStore();
  store.begin(target, "bypass", "gemini", "scratch-lane");
  store.markSending(target, "restart-1");
  store.receive({ type: "error", requestId: "restart-1", code: "spawn-failed", message: "Gemini launch route unusable" });
  assert.equal(restartNotice(store.get(target)), "Restart failed");
  assert.equal(restartDetail(store.get(target)), "Gemini launch route unusable");
});

void test("the lease is claimed back once, and only after the page lists the relaunch as a new launch", () => {
  const store = new RestartStateStore();
  store.begin(target, "bypass", "claude", "scratch-lane");
  store.markSending(target, "restart-1");
  const relaunch = { occurrenceId: "occurrence-2", sessionId: SESSION_ID };
  assert.equal(store.takeLeaseToReclaim(target, relaunch), undefined, "nothing before the switch worked");
  store.receive({
    type: "agent.restart.result", requestId: "restart-1", ...target, permissionMode: "bypass",
    outcome: "restarted", sessionId: SESSION_ID, droppedFlags: [],
  });
  assert.equal(store.takeLeaseToReclaim(target, { ...relaunch, occurrenceId: target.occurrenceId }), undefined, "the departed launch is still listed");
  assert.equal(store.takeLeaseToReclaim(target, { ...relaunch, sessionId: null }), undefined, "the relaunch is listed before its session");
  assert.deepEqual(store.takeLeaseToReclaim(target, relaunch), { nodeId: target.nodeId, sessionId: SESSION_ID });
  assert.equal(store.takeLeaseToReclaim(target, relaunch), undefined, "a second render claims nothing");
});

const switching = (permissionMode: "bypass" | "default" = "bypass") => {
  const store = new RestartStateStore();
  const fixture = bridgeFixture(store);
  fixture.hello(PROTOCOL_VERSION_MIN);
  store.begin(target, permissionMode, "claude", "scratch-lane", { nodeId: target.nodeId, sessionId: SESSION_ID });
  fixture.bridge.sendRestart(target, 2, permissionMode);
  const sent = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
  fixture.deliver({ type: "agent.restart.result", requestId: sent.requestId, ...target, permissionMode, outcome: "switching",
    sessionId: SESSION_ID, switchId: "switch-1" });
  return store;
};
const saved = (state: "waiting" | "starting" | "stopped" | "closed", id = "switch-1") => ({ id, permissionMode: "bypass" as const, state });
const row = (changes: Partial<Parameters<RestartStateStore["settleSwitch"]>[1]> = {}) =>
  ({ sessionId: SESSION_ID, agentSwitch: undefined, away: undefined, bypass: true, ...changes });

void test("a switch that is done gives the input back once, also where the launch is the same one", () => {
  const store = switching();
  assert.equal(restartNotice(store.get(target)), null);
  for (const waiting of [row({ agentSwitch: saved("starting") }), row({ agentSwitch: saved("stopped") }), row({ away: true }),
    row({ sessionId: null })]) {
    assert.equal(store.settleSwitch(target, waiting), undefined);
    assert.equal(store.get(target)?.status, "switching");
  }
  assert.deepEqual(store.settleSwitch(target, row()), { nodeId: target.nodeId, sessionId: SESSION_ID });
  assert.equal(store.settleSwitch(target, row()), undefined);
});

void test("a switch that ended without switching says so and claims nothing", () => {
  for (const ended of [row({ bypass: false }), row({ sessionId: "9d3b0c1e-0000-4000-8000-000000000000" }),
    row({ agentSwitch: saved("closed"), bypass: false })]) {
    const store = switching();
    assert.equal(store.settleSwitch(target, ended), undefined);
    assert.equal(restartNotice(store.get(target)), "Not switched");
  }
});

void test("a cancelled switch says so and gives the input of the same conversation back once", () => {
  const store = switching();
  const cancelled = row({ agentSwitch: { ...saved("closed"), reason: "cancelled" }, bypass: false });
  assert.deepEqual(store.settleSwitch(target, cancelled), { nodeId: target.nodeId, sessionId: SESSION_ID });
  assert.equal(restartNotice(store.get(target)), "Switch cancelled");
  assert.equal(store.settleSwitch(target, cancelled), undefined);
});

void test("a refused Claude switch shows the machine's reason as its one line", () => {
  const store = new RestartStateStore();
  const fixture = bridgeFixture(store);
  fixture.hello(PROTOCOL_VERSION_MIN);
  store.begin(target, "bypass", "claude", "scratch-lane");
  fixture.bridge.sendRestart(target, 2, "bypass");
  const sent = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
  fixture.deliver({ type: "error", requestId: sent.requestId, code: "spawn-failed", message: "A switch is already open" });
  assert.equal(restartNotice(store.get(target)), "A switch is already open");
});

void test("a second click leaves a running switch and the input it holds alone", () => {
  const store = switching();
  assert.equal(store.begin(target, "default", "claude", "scratch-lane"), false);
  assert.deepEqual(store.settleSwitch(target, row()), { nodeId: target.nodeId, sessionId: SESSION_ID });
});

void test("after a reconnect the row gives the input back once, though the answer never came", () => {
  const lost = () => {
    const store = new RestartStateStore();
    store.begin(target, "bypass", "claude", "scratch-lane", { nodeId: target.nodeId, sessionId: SESSION_ID });
    store.markSending(target, "restart-1");
    store.markConnectionLost();
    return store;
  };
  const key = { nodeId: target.nodeId, sessionId: SESSION_ID };
  const seen = lost();
  assert.equal(seen.settleSwitch(target, row({ bypass: false })), undefined);
  assert.equal(restartNotice(seen.get(target)), "Restart outcome unknown");
  assert.equal(seen.settleSwitch(target, row({ agentSwitch: saved("starting"), bypass: false })), undefined);
  assert.equal(restartNotice(seen.get(target)), null);
  assert.deepEqual(seen.settleSwitch(target, row()), key);
  assert.equal(seen.settleSwitch(target, row()), undefined);
  // It was over before the page was back.
  const over = lost();
  assert.deepEqual(over.settleSwitch(target, row()), key);
  assert.equal(over.settleSwitch(target, row()), undefined);
});

void test("after a lost connection the input is claimed back, and never from somebody who holds it", () => {
  const lease = new LeaseStateStore();
  const claimed: unknown[] = [];
  const key = { nodeId: target.nodeId, sessionId: SESSION_ID };
  const transport = { store: lease, claimLease: (of: unknown) => claimed.push(of) };
  lease.setConnectionIdentity("page");
  lease.beginClaim(key, "claim-1");
  claimAfterSwitch(transport, key);
  assert.deepEqual(claimed, [], "a claim on its way");
  lease.receive({ type: "lease.granted", ...key, requestId: "claim-1", ownerId: "page", epoch: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(), expiresInMilliseconds: 60_000 });
  lease.markConnectionLost();
  assert.equal(lease.get(key).kind, "lease-unknown");
  claimAfterSwitch(transport, key);
  assert.deepEqual(claimed, [key]);
});
