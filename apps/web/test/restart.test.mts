import assert from "node:assert/strict";
import type { AgentRow } from "../src/shared/fleet/model.ts";
import test from "node:test";
import { PROTOCOL_VERSION_MIN } from "@cairn/contract";

import { LeaseStateStore } from "../src/features/lease/state.ts";
import { restartItem } from "../src/app/pages/restartItem.ts";
import { awaitsRow, claimAfterSwitch,
  MODEL_RESTART_OUTCOME_WORDS,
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
    outcome: "switching", sessionId: SESSION_ID, switchId: "switch-1",
  });
  assert.equal(store.get(target)?.status, "switching");
  assert.equal(restartNotice(store.get(target)), null, "a saved switch is told by its row");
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
  assert.equal(restartNotice(store.get(target)), "Restart failed");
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

void test("a refused switch shows the server's line on the row and in the tooltip", () => {
  const store = new RestartStateStore();
  store.begin(target, "bypass", "gemini", "scratch-lane");
  store.markSending(target, "restart-1");
  store.receive({ type: "error", requestId: "restart-1", code: "spawn-failed", message: "Gemini launch route unusable" });
  assert.equal(restartNotice(store.get(target)), "Gemini launch route unusable");
  assert.equal(restartDetail(store.get(target)), "Gemini launch route unusable");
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

void test("a gateway Gemini agent's menu offers the switch", () => {
  const row = { machine: target.nodeId, id: target.agentId, occurrenceId: target.occurrenceId, sessionId: SESSION_ID,
    agentKind: "gemini", feed: "live", geminiRoute: "gateway" } as unknown as AgentRow;
  const item = restartItem(row, { bypass: "allowed" } as never, { busy: false } as never, () => undefined);
  assert.deepEqual([item.label, item.disabled], ["Switch to bypass permissions", false]);
});

void test("MODEL_RESTART_OUTCOME_WORDS covers every model restart outcome with its exact text", () => {
  assert.deepEqual(MODEL_RESTART_OUTCOME_WORDS, {
    switching: "Switching",
    working: "Agent is busy",
    draft: "Input box is not empty",
    "background-task": "A background task is running",
    queued: "A message is queued",
    question: "A question is waiting",
    "in-progress": "A switch is already open",
    "same-pair": "Already runs that model",
    "model-not-served": "That model is not served here",
    "models-unread": "Model list unread",
    "model-not-passed": "The start would not pass the model",
    "mode-unread": "Cairn can't read this agent's permission mode",
    "screen-unread": "Input box unreadable",
    "bypass-not-allowed": "Bypass not allowed here",
    "no-conversation": "No conversation to resume",
    "conversation-unreadable": "Conversation unreadable",
    "conversation-saved-twice": "Conversation saved twice",
    "no-name": "Give it a name first",
    unsupported: "Can't switch this agent's model",
  });
});

void test("a model restart sends agent.model.restart, shows refusals, and finishes once gone from the row", () => {
  const store = new RestartStateStore();
  const { bridge, hello, sentPayloads } = bridgeFixture(store);
  hello(PROTOCOL_VERSION_MIN);
  const pair = { model: "gemini-4-neon", effort: "high" as const };
  assert.equal(store.begin(target, "default", "gemini", "gem", { nodeId: target.nodeId, sessionId: SESSION_ID }, undefined, undefined, pair), true);
  assert.equal(bridge.sendRestart(target, 3, "default", undefined, undefined, pair), true);
  const sent = JSON.parse(sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
  assert.equal(sent.type, "agent.model.restart");
  assert.equal(sent.model, "gemini-4-neon");
  assert.equal(sent.effort, "high");
  assert.equal(store.receive({
    type: "agent.model.restart.result", requestId: String(sent.requestId), ...target,
    model: pair.model, effort: pair.effort, outcome: "switching", sessionId: SESSION_ID, switchId: "model-sw-1",
  }), true);
  const launch = { to: pair, from: { model: "gemini-3.8-flash", effort: null } };
  const active = { id: "model-sw-1", permissionMode: "default" as const, state: "starting" as const, launch };
  assert.equal(store.settleSwitch(target, { sessionId: SESSION_ID, agentSwitch: active, away: undefined, bypass: false }), undefined);
  // Done as soon as the switch disappears from the row, even while the row still shows the old model.
  assert.deepEqual(store.settleSwitch(target, { sessionId: SESSION_ID, agentSwitch: undefined, away: undefined, bypass: false }),
    { nodeId: target.nodeId, sessionId: SESSION_ID });
  assert.equal(store.get(target)?.status, "restarted");
  assert.equal(store.begin(target, "default", "gemini", "gem", undefined, undefined, undefined, pair), true);
  store.markSending(target, "model-refused-1");
  assert.equal(store.receive({
    type: "agent.model.restart.result", requestId: "model-refused-1", ...target,
    model: pair.model, effort: pair.effort, outcome: "model-not-served",
  }), true);
  assert.equal(restartNotice(store.get(target)), "That model is not served here");
});

void test("a model restart with a lost answer stays unknown when the row has no switch", () => {
  const store = new RestartStateStore();
  const pair = { model: "gemini-4-neon", effort: "high" as const };
  const key = { nodeId: target.nodeId, sessionId: SESSION_ID };
  store.begin(target, "default", "gemini", "gem", key, undefined, undefined, pair);
  store.markSending(target, "model-lost-1");
  store.markConnectionLost();
  assert.equal(store.settleSwitch(target, { sessionId: SESSION_ID, agentSwitch: undefined, away: undefined, bypass: false,
    model: "gemini-3.8-flash", effort: undefined }), undefined);
  assert.equal(store.get(target)?.status, "failed");
  assert.equal(restartNotice(store.get(target)), "Restart outcome unknown");
  // Reports the new model directly -> counts as done.
  assert.deepEqual(store.settleSwitch(target, { sessionId: SESSION_ID, agentSwitch: undefined, away: undefined, bypass: false,
    model: pair.model, effort: pair.effort }), key);
  assert.equal(store.get(target)?.status, "restarted");
});

void test("a model restart with a lost answer finishes after the row shows the switch and it clears", () => {
  const store = new RestartStateStore();
  const pair = { model: "gemini-4-neon", effort: "high" as const };
  const key = { nodeId: target.nodeId, sessionId: SESSION_ID };
  const launch = { to: pair, from: { model: "gemini-3.8-flash", effort: null } };
  const active = { id: "model-sw-lost", permissionMode: "default" as const, state: "starting" as const, launch };
  store.begin(target, "default", "gemini", "gem", key, undefined, undefined, pair);
  store.markSending(target, "model-lost-2");
  store.markConnectionLost();
  assert.equal(store.settleSwitch(target, { sessionId: SESSION_ID, agentSwitch: active, away: undefined, bypass: false,
    model: "gemini-3.8-flash" }), undefined);
  assert.equal(store.get(target)?.status, "switching");
  assert.equal(store.get(target)?.shown, true);
  assert.deepEqual(store.settleSwitch(target, { sessionId: SESSION_ID, agentSwitch: undefined, away: undefined, bypass: false,
    model: "gemini-3.8-flash" }), key);
  assert.equal(store.get(target)?.status, "restarted");
});

void test("a model restart keeps waiting when switching arrives before the row shows it, then reports unknown", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new RestartStateStore();
  const pair = { model: "gemini-4-neon", effort: "high" as const };
  const key = { nodeId: target.nodeId, sessionId: SESSION_ID };
  store.begin(target, "default", "gemini", "gem", key, undefined, undefined, pair);
  store.markSending(target, "model-early-1");
  store.receive({
    type: "agent.model.restart.result", requestId: "model-early-1", ...target,
    model: pair.model, effort: pair.effort, outcome: "switching", sessionId: SESSION_ID, switchId: "model-sw-early",
  });
  assert.equal(store.settleSwitch(target, { sessionId: SESSION_ID, agentSwitch: undefined, away: undefined, bypass: false,
    model: "gemini-3.8-flash" }), undefined);
  assert.equal(store.get(target)?.status, "switching");
  context.mock.timers.tick(15_000);
  assert.equal(store.get(target)?.status, "failed");
  assert.equal(restartNotice(store.get(target)), "Restart outcome unknown");
  // A later sighting of the new model corrects unknown to restarted; Start with old is never success.
  assert.deepEqual(store.settleSwitch(target, { sessionId: SESSION_ID, agentSwitch: undefined, away: undefined, bypass: false,
    model: pair.model, effort: pair.effort, modelSource: "live" }), key);
  assert.equal(store.get(target)?.status, "restarted");
  // A late refusal after unknown replaces unknown; Start with <old> closes the pick as ended.
  store.begin(target, "default", "gemini", "gem", key, undefined, undefined, pair, "model-sw-cancelled");
  store.markSending(target, "model-lost-prev");
  store.markConnectionLost();
  const prev = { id: "model-sw-cancelled", permissionMode: "default" as const, state: "closed" as const, reason: "cancelled" as const,
    launch: { to: pair, from: { model: "gemini-3.8-flash", effort: null } } };
  assert.equal(store.settleSwitch(target, { sessionId: SESSION_ID, agentSwitch: prev, away: undefined, bypass: false, model: "gemini-3.8-flash" }), undefined);
  assert.equal(restartNotice(store.get(target)), "Restart outcome unknown");
  assert.equal(store.receive({ type: "agent.model.restart.result", requestId: "model-lost-prev", ...target, model: pair.model, effort: pair.effort, outcome: "in-progress" }), true);
  assert.equal(restartNotice(store.get(target)), "A switch is already open");
  assert.equal(store.settleSwitch(target, { sessionId: SESSION_ID, agentSwitch: undefined, away: undefined, bypass: false, model: "gemini-3.8-flash", modelSource: "live" }), undefined);
  assert.equal(store.get(target), undefined);
  // Start with <old> on another screen is not a success of the picked model.
  store.begin(target, "default", "gemini", "gem", key, undefined, undefined, pair);
  store.markSending(target, "model-from-1");
  store.receive({ type: "agent.model.restart.result", requestId: "model-from-1", ...target, model: pair.model, effort: pair.effort, outcome: "switching", sessionId: SESSION_ID, switchId: "sw-from" });
  const back = { id: "sw-from", permissionMode: "default" as const, state: "waiting" as const, launch: { to: pair, from: { model: "gemini-3.8-flash", effort: null }, next: "from" as const } };
  assert.equal(store.settleSwitch(target, { sessionId: SESSION_ID, agentSwitch: back, away: undefined, bypass: false }), undefined);
  assert.equal(store.get(target)?.status, "ended");
});

function recordForSwitch(status: "sending" | "switching") {
  const store = new RestartStateStore();
  store.begin(target, "bypass", "claude", "scratch-lane");
  store.markSending(target, "restart-1");
  if (status === "switching") {
    store.receive({ type: "agent.restart.result", requestId: "restart-1", ...target, permissionMode: "bypass",
      outcome: "switching", sessionId: SESSION_ID, switchId: "switch-1" });
  }
  const record = store.get(target);
  assert.equal(record?.status, status);
  return record;
}

const disabledSwitchCases = [
  { title: "a Codex switch explains its limit", changes: { agentKind: "codex" }, reason: "Codex can't be switched here yet" },
  { title: "an unsupported agent explains its limit", changes: { agentKind: undefined }, reason: "Not available for this agent" },
  { title: "a switch without live data says so", changes: { feed: "dropped" }, reason: "No live data from this machine" },
  { title: "a switch without a conversation says so", changes: { sessionId: null }, reason: "No conversation yet" },
  { title: "a gone parent on a live machine says the agent is gone", changes: { isParentStub: true, isOrphanedParent: true, agentKind: undefined, occurrenceId: undefined }, machineState: "live", reason: "This agent is gone" },
  { title: "a parent on a live machine has no switch available", changes: { isParentStub: true, agentKind: undefined, occurrenceId: undefined }, machineState: "live", reason: "Not available for this agent" },
  { title: "a parent without a live machine has no live data", changes: { isParentStub: true, isOrphanedParent: true, agentKind: undefined, occurrenceId: undefined }, machineState: "unreachable", reason: "No live data from this machine" },
  { title: "a row without an occurrence has no live data for a switch", changes: { occurrenceId: undefined }, reason: "No live data from this machine" },
  { title: "a Codex switch keeps its limit without live data", changes: { agentKind: "codex", feed: "dropped" }, reason: "Codex can't be switched here yet" },
  { title: "a running switch says it is restarting", changes: { sessionId: null }, busy: true, reason: "Restarting" },
  { title: "a stopped switch gives the row's reason", changes: { away: true, agentSwitch: { id: "switch-1", permissionMode: "bypass", state: "stopped", reason: "start-refused" } }, reason: "Did not come back: start refused" },
  { title: "a saved switch in progress says it is restarting", changes: { agentSwitch: { id: "switch-1", permissionMode: "bypass", state: "starting" } }, reason: "Restarting" },
  { title: "a saved stopped switch gives its reason while the restart is busy", changes: { away: true, agentSwitch: { id: "switch-1", permissionMode: "bypass", state: "stopped", reason: "start-refused" } }, busy: true, record: recordForSwitch("switching"), reason: "Did not come back: start refused" },
  { title: "a request on the wire takes precedence over a stopped switch", changes: { away: true, agentSwitch: { id: "switch-1", permissionMode: "bypass", state: "stopped", reason: "start-refused" } }, busy: true, record: recordForSwitch("sending"), reason: "Restarting" },
  { title: "a pressed Start takes precedence over a stopped switch", changes: { away: true, agentSwitch: { id: "switch-1", permissionMode: "bypass", state: "stopped", reason: "start-refused" } }, startState: { kind: "starting", switchId: "switch-1" }, reason: "Restarting" },
  { title: "a machine that forbids bypass says so", changes: {}, bypass: "not-allowed", reason: "Bypass not allowed on this machine" },
  { title: "a starting agent on a machine that forbids bypass says so", changes: { sessionId: null }, bypass: "not-allowed", reason: "Bypass not allowed on this machine" },
  { title: "a Muse switch without an offer says so", changes: { agentKind: "muse" }, reason: "Muse permissions unavailable" },
] as const;

for (const entry of disabledSwitchCases) {
  const { title, changes, reason } = entry;
  void test(title, () => {
    const agent = { machine: target.nodeId, id: target.agentId, occurrenceId: target.occurrenceId, sessionId: SESSION_ID,
      agentKind: "claude", feed: "live", ...changes } as AgentRow;
    const item = restartItem(agent, { feed: "machineState" in entry ? entry.machineState : "live", bypass: "bypass" in entry ? entry.bypass : "allowed" } as never,
      { busy: "busy" in entry && entry.busy, record: "record" in entry ? entry.record : undefined } as never, () => undefined,
      "startState" in entry ? entry.startState : { kind: "idle" });
    assert.equal(item.disabled, true);
    assert.equal(item.title, reason);
  });
}

void test("a refused Gemini switch says why on the row, and one whose answer was lost waits for the row", () => {
  const store = new RestartStateStore();
  store.begin(target, "bypass", "gemini", "scratch-lane");
  store.markSending(target, "restart-1");
  store.receive({ type: "error", requestId: "restart-1", code: "spawn-failed", message: "A question is waiting" });
  assert.equal(restartNotice(store.get(target)), "A question is waiting");
  assert.equal(awaitsRow({ ...store.get(target)!, errorCode: "answer-lost" }), true);
});

void test("a restart for the role says so on the wire and is judged done by the start role, whatever the mode", () => {
  const store = new RestartStateStore();
  const fixture = bridgeFixture(store);
  fixture.hello(PROTOCOL_VERSION_MIN);
  store.begin(target, "default", "claude", "scratch-lane", { nodeId: target.nodeId, sessionId: SESSION_ID }, "orchestrator");
  assert.equal(fixture.bridge.sendRestart(target, 2, "default", true), true);
  const sent = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as { requestId: string; forRole?: true };
  assert.equal(sent.forRole, true);
  fixture.deliver({ type: "agent.restart.result", requestId: sent.requestId, ...target, permissionMode: "bypass",
    outcome: "switching", sessionId: SESSION_ID, switchId: "switch-1" });
  // The machine read bypass where the page had not.
  assert.deepEqual(store.settleSwitch(target, row({ startedRole: "orchestrator" })), { nodeId: target.nodeId, sessionId: SESSION_ID });
});

void test("a restart for the role waits until the row shows it, and without the role it is not restarted", () => {
  const store = new RestartStateStore();
  store.begin(target, "default", "claude", "scratch-lane", { nodeId: target.nodeId, sessionId: SESSION_ID }, "orchestrator");
  store.markSending(target, "restart-1");
  store.receive({ type: "agent.restart.result", requestId: "restart-1", ...target, permissionMode: "default",
    outcome: "switching", sessionId: SESSION_ID, switchId: "switch-1" });
  // The list from before the switch.
  assert.equal(store.settleSwitch(target, row({ startedRole: "lane" })), undefined);
  assert.equal(store.get(target)?.status, "switching");
  assert.equal(store.settleSwitch(target, row({ agentSwitch: saved("waiting"), startedRole: "lane" })), undefined);
  // Resumed by hand, or failed: the conversation is back without the role.
  assert.equal(store.settleSwitch(target, row({ startedRole: "lane" })), undefined);
  assert.equal(restartNotice(store.get(target)), "Not restarted");
});

void test("a restart for the role whose switch no row has shown takes a new click, and one that was shown does not", () => {
  const store = new RestartStateStore();
  const begin = () => store.begin(target, "default", "claude", "scratch-lane", { nodeId: target.nodeId, sessionId: SESSION_ID }, "orchestrator");
  const answerSwitching = () => {
    store.markSending(target, "restart-1");
    store.receive({ type: "agent.restart.result", requestId: "restart-1", ...target, permissionMode: "default",
      outcome: "switching", sessionId: SESSION_ID, switchId: "switch-1" });
  };
  begin();
  answerSwitching();
  assert.equal(begin(), true);
  answerSwitching();
  store.settleSwitch(target, row({ agentSwitch: saved("waiting") }));
  assert.equal(begin(), false);
});

void test("Muse waits for the committed mode before reclaiming input", () => {
  const key = { nodeId: target.nodeId, sessionId: SESSION_ID };
  for (const lost of [false, true]) {
    const store = new RestartStateStore();
    store.begin(target, "default", "muse", "scratch-lane", key);
    store.markSending(target, "restart-1");
    if (lost) store.markConnectionLost();
    else store.receive({ type: "agent.restart.result", requestId: "restart-1", ...target, permissionMode: "default",
      outcome: "switching", sessionId: SESSION_ID, switchId: "switch-1" });
    assert.equal(store.settleSwitch(target, row({ bypass: false })), undefined);
    assert.equal(store.get(target)?.status, "switching");
    assert.deepEqual(store.settleSwitch(target, row({ bypass: false, livePermissionMode: "default" })), key);
    assert.equal(store.get(target)?.status, "restarted");
    assert.equal(store.settleSwitch(target, row({ bypass: false })), undefined);
  }
});

void test("Muse adopts a saved switch that appears after reconnect and reclaims input on cancellation", () => {
  const store = new RestartStateStore();
  const key = { nodeId: target.nodeId, sessionId: SESSION_ID };
  store.begin(target, "bypass", "muse", "scratch-lane", key);
  store.markSending(target, "restart-1");
  store.markConnectionLost();
  store.settleSwitch(target, row());
  store.settleSwitch(target, row({ agentSwitch: saved("waiting") }));
  const cancelled = { ...saved("closed"), reason: "cancelled" } as const;
  assert.deepEqual(store.settleSwitch(target, row({ agentSwitch: cancelled })), key);
  assert.equal(store.get(target)?.cancelled, true);
});

void test("Muse keeps reconnect adoption open when an intermediate row still shows the old mode", () => {
  const store = new RestartStateStore();
  const key = { nodeId: target.nodeId, sessionId: SESSION_ID };
  store.begin(target, "bypass", "muse", "scratch-lane", key);
  store.markSending(target, "restart-1");
  store.markConnectionLost();
  store.settleSwitch(target, row());
  store.settleSwitch(target, row({ livePermissionMode: "default" }));
  assert.equal(store.get(target)?.status, "switching");
  const cancelled = { ...saved("closed"), reason: "cancelled" } as const;
  assert.deepEqual(store.settleSwitch(target, row({ agentSwitch: cancelled })), key);
});

void test("Muse ends an unread mode wait without another feed row", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new RestartStateStore();
  store.begin(target, "bypass", "muse", "scratch-lane", { nodeId: target.nodeId, sessionId: SESSION_ID });
  store.markSending(target, "restart-1");
  store.markConnectionLost();
  store.settleSwitch(target, row());
  context.mock.timers.tick(14_999);
  store.settleSwitch(target, row());
  assert.equal(store.get(target)?.status, "switching");
  context.mock.timers.tick(1);
  assert.equal(store.get(target)?.status, "ended");
  assert.equal(store.begin(target, "bypass", "muse", "scratch-lane"), true);
});

void test("Muse offers a permission switch only with live mode and the machine offer", () => {
  const muse = { machine: target.nodeId, id: target.agentId, occurrenceId: target.occurrenceId, sessionId: SESSION_ID,
    agentKind: "muse", feed: "live" } as const as AgentRow;
  const offer = { bypass: "allowed", museSwitch: true } as const;
  const choose = () => undefined;
  assert.equal(restartItem(muse, offer as never, { busy: false } as never, choose).disabled, true);
  assert.equal(restartItem(muse, offer as never, { busy: true } as never, choose).title, "Restarting");
  assert.equal(restartItem({ ...muse, livePermissionMode: "default" }, { bypass: "allowed" } as never, { busy: false } as never, choose).disabled, true);
  assert.equal(restartItem({ ...muse, livePermissionMode: "default" }, offer as never, { busy: false } as never, choose).disabled, false);
});

void test("the Muse permission switch offer is withdrawn when the browser loses transport", () => {
  const source = new LiveFleetSource();
  source.setTransportState("live");
  const status = { type: "agent.feed.status", nodeId: target.nodeId, status: "feed-available", museSwitch: true } as const;
  source.receive(status);
  assert.equal(source.snapshot().feeds[0]?.museSwitch, true);
  source.markTransportUnavailable();
  assert.equal(source.snapshot().feeds[0]?.museSwitch, undefined);
});

void test("the Codex speed request sends both targets and settles on the speed read from the row", () => {
  for (const codexSpeed of ["priority", "default"] as const) {
    const store = new RestartStateStore();
    const fixture = bridgeFixture(store);
    fixture.hello(PROTOCOL_VERSION_MIN);
    assert.equal(store.begin(target, "bypass", "codex", "scratch-lane", undefined, undefined, codexSpeed), true);
    assert.equal(fixture.bridge.sendRestart(target, 2, "bypass", undefined, codexSpeed), true);
    const sent = JSON.parse(fixture.sentPayloads.at(-1) ?? "null") as Record<string, unknown>;
    assert.deepEqual({ ...sent, requestId: "fixed" },
      { type: "agent.speed.restart", requestId: "fixed", ...target, epoch: 2, codexSpeed });
    fixture.deliver({ type: "agent.speed.restart.result", requestId: sent.requestId, ...target, codexSpeed,
      outcome: "switching", switchId: "switch-1", sessionId: SESSION_ID });
    const row = { sessionId: SESSION_ID, agentSwitch: undefined, away: undefined, bypass: true };
    assert.equal(store.settleSwitch(target, row), undefined);
    assert.deepEqual(store.settleSwitch(target, { ...row, codexSpeed }), { nodeId: target.nodeId, sessionId: SESSION_ID });
  }
});
