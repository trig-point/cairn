import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { BulkMoves, BulkMoveStore } from "../src/bulk-moves.ts";
import test from "node:test";

import { AGENT_MODEL_RESTART_OUTCOMES } from "@cairn/contract";
import type { AgentModelRestartMessage, AgentRestartMessage, AgentRestartResultMessage, ErrorMessage, ServerMessage } from "@cairn/contract";
import { AGENT_SWITCH_REFUSALS } from "@cairn/contract/fleet";
import type { AgentStartActionPayload, AgentSwitchActionPayload, ManagedRoute, RawAgentSnapshot } from "@cairn/contract/fleet";
import type { SavedSwitchPort, SwitchPromptStep, SwitchStep } from "../src/restart/saved-switch.ts";

import { MachineAuthorityRegistry, type AuthorityCaller } from "../src/connector-uplink/machine-authority.ts";
import type {
  AgentLaunchRecord,
  KillTargetRecord,
  RawRecordObserver,
  RosterCompleteListener,
} from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import {
  AgentRestartHandler,
  type RestartCaller,
  type RestartHandlerOptions,
  type ConversationHeld,
  type RestartFeedView,
  type RestartPort,
  type RestartScreenRead,
  type RestartStep } from "../src/restart/index.ts";
import { promptPermissionMode } from "../src/answer/index.ts";
import { readPromptFixture } from "./feed-question-harness.mts";

const NODE_ID = "office-mac";
const REMOVED_NODE = "removed-machine";
const OPERATOR = "operator-browser";
const operatorCurrent = () => true;
const SESSION_ID = "c67c2421-4c47-42ef-b73d-a7566dd5cb1b";
const TERMINAL = "term_65d6aec0f057a4d7";
const PANE = "w38G:p1";
const CAIRN_AGENT_ID = "0f8f5d9e-3c2b-4a1d-9e8f-7a6b5c4d3e2f";
const GEMINI_EMPTY = readPromptFixture("agy-1.5.27-empty-plain.txt");
const EMPTY_BOX = GEMINI_EMPTY;
const BYPASS_BOX = GEMINI_EMPTY;

function agent(overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot {
  return {
    terminal_id: TERMINAL,
    agent_status: "idle",
    agent: "agy",
    agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: SESSION_ID },
    cwd: "/work/scratch",
    name: "scratch-lane",
    parent_name: "claude-cairn-orch",
    parent_node: NODE_ID,
    observed_launch: { source: "observed", model: "claude-sonnet-5-5", effort: "high", otherFlags: [] },
    cairn_agent_id: CAIRN_AGENT_ID,
    cairn_agent_id_status: "bound",
    state_change_seq: 10,
    pane_id: PANE,
    workspace_id: "w38G",
    ...overrides,
  };
}

function claudeAgent(overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot {
  return agent({ agent: "claude", agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: SESSION_ID }, ...overrides });
}

const switchSteps = (port: FakePort) => port.calls.flatMap((call) => call.write === "switch" ? [call.payload.step] : []);

/** The retained records and roster ticks of one machine, applied by hand. */
class FakeFeed implements RestartFeedView {
  readonly records = new Map<string, Readonly<{ snapshot: RawAgentSnapshot; occurrenceId: string }>>();
  readonly elsewhere = new Map<string, readonly RawAgentSnapshot[]>();
  readonly #observers = new Set<RawRecordObserver>();
  readonly #rosterListeners = new Set<RosterCompleteListener>();

  public lookupKillTarget(nodeId: string, agentId: string): KillTargetRecord | undefined {
    const held = nodeId === NODE_ID ? this.records.get(agentId) : undefined;
    if (held === undefined) {
      return undefined;
    }
    const session = held.snapshot.agent_session?.value;
    return {
      occurrenceId: held.occurrenceId,
      paneId: held.snapshot.pane_id,
      sessionId: session === undefined || session.length === 0 ? undefined : session,
      generation: 1,
      announced: true,
      terminalId: held.snapshot.terminal_id,
      agentStatus: held.snapshot.agent_status,
    };
  }

  public observeRawRecords(nodeId: string, observer: RawRecordObserver): () => void {
    // The real consumer throws for a machine the registry removed.
    if (nodeId === REMOVED_NODE) throw new Error(`Unknown daemon feed machine: ${nodeId}`);
    for (const record of this.elsewhere.get(nodeId) ?? []) observer({ generation: 1, record, occurrenceId: "elsewhere" });
    if (nodeId === NODE_ID) {
      for (const { snapshot, occurrenceId } of this.records.values()) {
        observer({ generation: 1, record: snapshot, occurrenceId });
      }
    }
    this.#observers.add(observer);
    return () => {
      this.#observers.delete(observer);
    };
  }

  public onRosterComplete(listener: RosterCompleteListener): () => void {
    this.#rosterListeners.add(listener);
    return () => {
      this.#rosterListeners.delete(listener);
    };
  }

  public apply(snapshot: RawAgentSnapshot, occurrenceId = "occurrence-1"): void {
    this.records.set(snapshot.terminal_id, { snapshot, occurrenceId });
    for (const observer of [...this.#observers]) {
      observer({ generation: 1, record: snapshot, occurrenceId });
    }
  }

  public roster(): void {
    for (const listener of [...this.#rosterListeners]) {
      listener(NODE_ID);
    }
  }

  public depart(terminalId: string): void {
    this.records.delete(terminalId);
    this.roster();
  }

  holding: string | undefined;


  public onAuthoritativeList(): () => void {
    return () => undefined;
  }

  public get observerCount(): number {
    return this.#observers.size + this.#rosterListeners.size;
  }
}

type PortCall =
  | Readonly<{ write: "prompt" | "type"; text: string }>
  | Readonly<{ write: "keys"; keys: readonly string[] }>
  | Readonly<{ write: "start"; payload: AgentStartActionPayload }>
  | Readonly<{ write: "switch"; payload: AgentSwitchActionPayload }>
  | Readonly<{ write: "read" }>;

class FakePort implements RestartPort, SavedSwitchPort {
  readonly calls: PortCall[] = [];
  screen: string = EMPTY_BOX;
  held: ConversationHeld = "held";
  process: { pid: number; startedAtMs: number; conversation: "own-login"; permissionMode: "default" | "bypass" }
    = { pid: 140, startedAtMs: 1_000, conversation: "own-login", permissionMode: "default" };

  /** As on a machine: a start that was taken runs a new process in the mode it named. */
  readPaidModel?: NonNullable<RestartPort["readPaidModel"]>;

  public readProcess(): Promise<typeof this.process | undefined> {
    const started = this.calls.findLast((call) => call.write === "start");
    return Promise.resolve(started?.write !== "start" ? this.process
      : { ...this.process, pid: 141, startedAtMs: 2_000, permissionMode: started.payload.permissionMode ?? "default" });
  }

  readonly callers: AuthorityCaller[] = [];

  /** The attempt, counted from one, whose start rejects after it was sent. */
  run = 1;
  emptyPane = true;

  /** A machine that refuses the save: a run is then seen by its one step, and ends there. */
  readonly link = {};

  public switchWords = "A switch is already open";

  public connection(): object {
    return this.link;
  }

  public switchStep(_nodeId: string, _caller: RestartCaller, payload: AgentSwitchActionPayload): Promise<SwitchStep> {
    this.calls.push({ write: "switch", payload });
    return Promise.resolve({ kind: "refused", code: "busy", words: this.switchWords });
  }

  public promptWrapUp(): Promise<SwitchPromptStep> {
    return Promise.resolve({ kind: "unknown" });
  }

  public escapeQuestion(): Promise<RestartStep> {
    return Promise.resolve({ kind: "unknown" });
  }

  public herdrRun(): number {
    return this.run;
  }


  /** Typed text shows in the box at once; a case that steers the box itself turns this off. */
  status: (() => string | undefined) | undefined;

  /** Holds the next read's answer until released; the answer is the screen as it was when read. */
  readGate: Promise<void> | undefined;

  public async readScreen(): Promise<RestartScreenRead> {
    this.calls.push({ write: "read" });
    const text = this.screen === GEMINI_EMPTY && this.status?.() === "working" ? GEMINI_WORKING : this.screen;
    const gate = this.readGate;
    this.readGate = undefined;
    await gate;
    return { kind: "read", text };
  }

  public holdsConversation(): Promise<ConversationHeld> {
    return Promise.resolve(this.held);
  }

  public writes(): readonly PortCall[] {
    return this.calls.filter((call) => call.write !== "read");
  }
}

/** One agent's input order: each operation starts after the one before it ends. */
class AgentOrder {
  #tail: Promise<void> = Promise.resolve();

  public run<Result>(operation: () => Promise<Result>): Promise<Result> {
    const ran = this.#tail.then(operation);
    this.#tail = ran.then(() => undefined, () => undefined);
    return ran;
  }
}


/** Phase timers that fire only when a test says so. */
class ManualTimers {
  readonly #armed = new Map<number, Readonly<{ callback: () => void; delayMs: number }>>();
  #nextId = 1;

  public readonly schedule = (callback: () => void, delayMs: number): (() => void) => {
    const id = this.#nextId;
    this.#nextId += 1;
    this.#armed.set(id, { callback, delayMs });
    return () => {
      this.#armed.delete(id);
    };
  };

  public fireAll(): void {
    const armed = [...this.#armed.values()];
    this.#armed.clear();
    for (const { callback } of armed) {
      callback();
    }
  }

  public armedDelays(): readonly number[] {
    return [...this.#armed.values()].map(({ delayMs }) => delayMs);
  }
}

const WAITS = { wrapUpWaitMs: 600_000 } as const;

function world(options: Readonly<{
  snapshot?: RawAgentSnapshot;
  bypass?: "allowed" | "not-allowed" | undefined;
  resume?: boolean;
  museSwitch?: boolean;
  accountRefusalFor?: RestartHandlerOptions["accountRefusalFor"];
  gatewayStartRefusal?: RestartHandlerOptions["gatewayStartRefusal"];
  paidKeyRefusalFor?: RestartHandlerOptions["paidKeyRefusalFor"];
  readPaidModel?: NonNullable<RestartPort["readPaidModel"]>;
  held?: ConversationHeld;
  launchRecord?: AgentLaunchRecord;
  claimLease?: boolean;
  leases?: LeaseRegistry;
  agentOrder?: AgentOrder;
  admitRestart?: RestartHandlerOptions["admitRestart"];
  expectedRouteFor?: RestartHandlerOptions["expectedRouteFor"];
  onDiagnostic?: (error: unknown) => void;
  forgetLaunchModel?: RestartHandlerOptions["forgetLaunchModel"];
  inAgentOrder?: RestartHandlerOptions["inAgentOrder"];
  storedRoleFor?: RestartHandlerOptions["storedRoleFor"];
}> = {}) {
  const feed = new FakeFeed();
  feed.apply(options.snapshot ?? agent());
  const port = new FakePort();
  if (options.readPaidModel !== undefined) port.readPaidModel = options.readPaidModel;
  port.held = options.held ?? "held";
  port.status = () => feed.records.get(TERMINAL)?.snapshot.agent_status;
  if ((options.snapshot?.live_permission_mode ?? options.snapshot?.permission_mode) === "bypass") port.process.permissionMode = "bypass";
  const timers = new ManualTimers();
  const leases = options.leases ?? new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined, schedule: () => () => undefined });
  if (options.claimLease !== false) {
    assert.equal(leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, OPERATOR, "claim-1").type, "lease.granted");
  }
  const handler = new AgentRestartHandler({
    feed,
    port,
    switchPort: port,
    ...(options.expectedRouteFor === undefined ? {} : { expectedRouteFor: options.expectedRouteFor }),
    leases,
    isConnectedFor: () => true,
    resumeFor: () => options.resume ?? true,
    museSwitchFor: () => options.museSwitch === true,
    bypassFor: () => ("bypass" in options ? options.bypass : "allowed"),
    accountRefusalFor: options.accountRefusalFor ?? (() => undefined),
    ...(options.gatewayStartRefusal === undefined ? {} : { gatewayStartRefusal: options.gatewayStartRefusal }),
    ...(options.paidKeyRefusalFor === undefined ? {} : { paidKeyRefusalFor: options.paidKeyRefusalFor }),
    ...(options.admitRestart === undefined ? {} : { admitRestart: options.admitRestart }),
    ...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
    ...(options.forgetLaunchModel === undefined ? {} : { forgetLaunchModel: options.forgetLaunchModel }),
    ...(options.inAgentOrder === undefined ? {} : { inAgentOrder: options.inAgentOrder }),
    ...(options.storedRoleFor === undefined ? {} : { storedRoleFor: options.storedRoleFor }),
    // FeedConsumer deletes a launch record when it publishes the agent's departure.
    ...WAITS,
    schedule: timers.schedule,
    ...(options.agentOrder === undefined ? {} : {
      inAgentOrder: <Result>(_nodeId: string, _sessionId: string, _occurrenceId: string, operation: () => Promise<Result>) =>
        options.agentOrder!.run(operation),
    }),
  });
  return { feed, port, timers, handler, leases };
}

function restartMessage(overrides: Partial<AgentRestartMessage> = {}): AgentRestartMessage {
  return {
    type: "agent.restart",
    requestId: "restart-1",
    nodeId: NODE_ID,
    agentId: TERMINAL,
    occurrenceId: "occurrence-1",
    epoch: 1,
    permissionMode: "bypass",
    ...overrides,
  };
}

const GEMINI_WORKING = readPromptFixture("agy-1.5.27-working-plain.txt");


async function until(condition: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 10_000; turn += 1) {
    if (condition()) {
      return;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`never reached: ${what}`);
}

function resultOf(response: ServerMessage): AgentRestartResultMessage {
  assert.equal(response.type, "agent.restart.result", JSON.stringify(response));
  if (response.type !== "agent.restart.result") {
    throw new Error("expected an agent.restart.result");
  }
  assert.equal(response.requestId, "restart-1");
  assert.equal(response.agentId, TERMINAL);
  return response;
}

function errorOf(response: ServerMessage): ErrorMessage {
  assert.equal(response.type, "error", JSON.stringify(response));
  return response;
}



void test("a switch of a paid row needs the live operator, before anything is stopped", async () => {
  const target = world({ snapshot: agent({ paid_key: "work" }), paidKeyRefusalFor: () => Promise.resolve(undefined) });
  let answer: ServerMessage | undefined;
  void target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent, () => false).then(reply => { answer = reply; });
  await until(() => answer !== undefined || target.port.calls.length > 0, "the refusal or a first write");
  assert.deepEqual(target.port.calls, []);
  assert.equal(errorOf(answer!).code, "operator-session-required");
});



const modelMessage = { type: "agent.model.restart", requestId: "restart-1", nodeId: NODE_ID, agentId: TERMINAL,
  occurrenceId: "occurrence-1", epoch: 1, model: "gemini-4-neon", effort: "high" } as const satisfies AgentModelRestartMessage;

/** A machine that answers the save and the end; a refusal is its own fixed words. */
function switching(port: FakePort, refuses: Readonly<{ step?: "save" | "end"; words?: string }> = {}): void {
  port.switchStep = (_nodeId, _caller, payload) => {
    port.calls.push({ write: "switch", payload });
    return Promise.resolve(payload.step === refuses.step ? { kind: "refused", code: "busy", words: refuses.words! }
      : { kind: "done", switch: { id: payload.switchId, permissionMode: "default", state: "waiting" } });
  };
}

void test("a model switch saves the pair, ends the agent at once and types nothing", async () => {
  for (const status of ["idle", "working"] as const) {
    const forgotten: string[] = [];
    const target = world({ snapshot: agent({ agent_status: status }), forgetLaunchModel: (_nodeId, paneId) => forgotten.push(paneId) });
    switching(target.port);
    const reply = await target.handler.handle(modelMessage, OPERATOR, "operator", operatorCurrent);
    assert.partialDeepStrictEqual(reply, { type: "agent.model.restart.result", outcome: "switching", model: "gemini-4-neon", effort: "high" });
    assert.deepEqual(target.port.writes().map((call) => call.write === "switch" ? call.payload.step : call.write), ["save", "save", "end"]);
    const [save] = target.port.writes();
    assert.ok(save?.write === "switch" && save.payload.step === "save");
    assert.deepEqual([save.payload.launch, save.payload.permissionMode], [{ to: { model: "gemini-4-neon", effort: "high" } }, undefined]);
    assert.deepEqual(forgotten, [PANE]);
  }
});

void test("what the machine refuses a model switch for reaches the page as its own outcome, and nothing is left saved", async () => {
  const table = [
    ["save", AGENT_SWITCH_REFUSALS.busy, "working"],
    ["save", AGENT_SWITCH_REFUSALS.draft, "draft"],
    ["save", AGENT_SWITCH_REFUSALS.backgroundTask, "background-task"],
    ["save", AGENT_SWITCH_REFUSALS.queued, "queued"],
    ["save", AGENT_SWITCH_REFUSALS.question, "question"],
    ["save", AGENT_SWITCH_REFUSALS.open, "in-progress"],
    ["save", AGENT_SWITCH_REFUSALS.sameModel, "same-pair"],
    ["save", "Cairn can't read this agent's permission mode", "mode-unread"],
    ["save", "Harborwall can't read this agent's permission mode", "mode-unread"],
    ["end", AGENT_SWITCH_REFUSALS.modelNotServed, "model-not-served"],
    ["end", AGENT_SWITCH_REFUSALS.busy, "working"],
    ["end", AGENT_SWITCH_REFUSALS.input, "screen-unread"],
    ["end", AGENT_SWITCH_REFUSALS.modelsUnread, "models-unread"],
    ["end", AGENT_SWITCH_REFUSALS.modelNotPassed, "model-not-passed"],
    ["save", AGENT_SWITCH_REFUSALS.modelNotPassed, "model-not-passed"],
    ["save", AGENT_SWITCH_REFUSALS.bypass, "bypass-not-allowed"],
  ] as const;
  // Totality: every outcome is a machine's words above, or one the host decides by itself.
  const hostOwn = ["switching", "no-conversation", "conversation-unreadable", "conversation-saved-twice", "no-name", "unsupported"];
  assert.deepEqual([...new Set([...table.map(([, , outcome]) => outcome), ...hostOwn])].sort(), [...AGENT_MODEL_RESTART_OUTCOMES].sort());
  for (const [step, words, outcome] of table) {
    const forgotten: string[] = [];
    const target = world({ forgetLaunchModel: (_nodeId, paneId) => forgotten.push(paneId) });
    switching(target.port, { step, words });
    const reply = await target.handler.handle(modelMessage, OPERATOR, "operator", operatorCurrent);
    assert.partialDeepStrictEqual(reply, { type: "agent.model.restart.result", outcome }, words);
    assert.deepEqual(switchSteps(target.port), step === "save" ? ["save"] : ["save", "save", "end", "cancel"], words);
    assert.deepEqual(forgotten, [], words);
  }
});

void test("a model switch is the operator's own, and only a Gemini agent's", async () => {
  const lane = world();
  assert.equal(errorOf(await lane.handler.handle(modelMessage, OPERATOR, "automation", operatorCurrent)).code, "operator-session-required");
  const claude = world({ snapshot: claudeAgent() });
  assert.partialDeepStrictEqual(await claude.handler.handle(modelMessage, OPERATOR, "operator", operatorCurrent), { outcome: "unsupported" });
  assert.deepEqual([...lane.port.calls, ...claude.port.calls], []);
});

void test("a Gemini click where the agent's mode cannot be read says that, and writes nothing", async () => {
  const target = world();
  target.port.readProcess = () => Promise.resolve(undefined);
  const refused = errorOf(await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent));
  assert.equal(refused.message, "Harborwall can't read this agent's permission mode");
  assert.deepEqual(target.port.writes(), []);
});

void test("a conversation that cannot be resumed ends the switch by name, before anything is written", async () => {
  for (const [held, outcome] of [["not-held", "no-conversation"], ["unreadable", "conversation-unreadable"],
    ["saved-twice", "conversation-saved-twice"], ["profile-unverified", "profile-pinned"]] as const) {
    const target = world({ held });
    assert.equal(resultOf(await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent)).outcome, outcome);
    assert.deepEqual(target.port.writes(), [], held);
  }
});

void test("a source claim and permission restart exclude each other before terminal writes", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    const moves = new BulkMoveStore(database);
    const request = { principal: OPERATOR, requestId: "move", sourceNodeId: NODE_ID, destinations: [], assignments: {} };
    let canStop = false;
    const target = world({ admitRestart: (nodeId, restartTarget) => moves.active(nodeId) === undefined
      ? moves.restarts.start(nodeId, restartTarget, () => canStop) : undefined });
    const restarting = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
    assert.deepEqual(moves.begin(request, () => true), { kind: "restart-unsettled" });
    assert.equal(errorOf(await restarting).code, "spawn-failed");
    canStop = true;
    target.port.held = "not-held";
    assert.equal(resultOf(await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent)).outcome, "no-conversation");
    assert.equal(moves.restarts.running(NODE_ID), false);
    assert.equal(moves.begin(request, () => true).kind, "accepted");
    assert.equal(errorOf(await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent)).code, "spawn-failed");
    assert.deepEqual(target.port.writes(), []);
  } finally {
    database.close();
  }
});


void test("a Claude switch reads the live permission mode before the launch stamp", async () => {
  for (const [snapshot, permissionMode] of [
    [claudeAgent({ live_permission_mode: "bypass" }), "default"],
    [claudeAgent({ permission_mode: "bypass", live_permission_mode: "default" }), "bypass"],
    // What the connector lists right after a switch, before the resumed process has recorded a mode.
    [claudeAgent({ permission_mode: "bypass" }), "default"],
  ] as const) {
    const target = world({ snapshot });
    await target.handler.handle(restartMessage({ permissionMode }), OPERATOR, "operator", operatorCurrent);
    assert.deepEqual(switchSteps(target.port), ["save"], permissionMode);
  }
});

void test("a switch in the home folder is refused before anything is typed, and in a project folder it goes ahead", async () => {
  const home = world({ snapshot: claudeAgent({ observed_launch: { source: "observed", homeFolder: true } }) });
  assert.equal(resultOf(await home.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent)).outcome, "home-folder");
  assert.deepEqual(home.port.calls, []);
  const project = world({ snapshot: claudeAgent({ observed_launch: { source: "observed", otherFlags: [] } }) });
  await project.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  assert.deepEqual(switchSteps(project.port), ["save"]);
});

void test("refusals that stop nothing", async (context) => {
  const cases: readonly Readonly<{ name: string; build: () => ReturnType<typeof world>; message?: Partial<AgentRestartMessage>; outcome: string }>[] = [
    { name: "already in bypass", build: () => world({ snapshot: claudeAgent({ permission_mode: "bypass" }) }), outcome: "same-mode" },
    { name: "already in default", build: () => world({ snapshot: claudeAgent() }), message: { permissionMode: "default" }, outcome: "same-mode" },
    { name: "live bypass with no launch stamp", build: () => world({ snapshot: claudeAgent({ live_permission_mode: "bypass" }) }), outcome: "same-mode" },
    { name: "bypass not allowed", build: () => world({ snapshot: claudeAgent(), bypass: "not-allowed" }), outcome: "bypass-not-allowed" },
    { name: "bypass never reported", build: () => world({ snapshot: claudeAgent(), bypass: undefined }), outcome: "bypass-not-allowed" },
    { name: "connector cannot resume", build: () => world({ snapshot: claudeAgent(), resume: false }), outcome: "unsupported" },
    { name: "Claude profile pin", build: () => world({ held: "not-held", snapshot: claudeAgent({
      observed_launch: { source: "observed", profilePinned: true },
    }) }), outcome: "profile-pinned" },
    { name: "Codex with unheld conversation stops before wrap-up", build: () => world({ held: "not-held", snapshot: claudeAgent({ agent: "codex",
      agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: SESSION_ID },
    }) }), outcome: "no-conversation" },
    { name: "pending Claude launch readback", build: () => {
      const snapshot = { ...claudeAgent() };
      delete snapshot.observed_launch;
      return world({ held: "not-held", snapshot });
    }, outcome: "not-read-yet" },
    { name: "an agent with no name", build: () => world({ snapshot: claudeAgent({ name: "  " }) }), outcome: "no-name" },
    { name: "no working directory", build: () => world({ snapshot: claudeAgent({ cwd: null }) }), outcome: "unsupported" },
    { name: "a session that is not a UUID", build: () => world({
      snapshot: claudeAgent({ agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "Not-A-Uuid" } }),
    }), outcome: "no-conversation" },
  ];
  for (const { name, build, message, outcome } of cases) {
    await context.test(name, async () => {
      const target = build();
      if (name === "a session that is not a UUID") {
        target.leases.claim({ nodeId: NODE_ID, sessionId: "Not-A-Uuid" }, OPERATOR, "claim-2");
      }
      const result = resultOf(await target.handler.handle(restartMessage(message), OPERATOR, "operator", operatorCurrent));
      assert.equal(result.outcome, outcome);
      assert.deepEqual(target.port.calls, []);
    });
  }
});

void test("a switch needs the session's input lease and a known launch", async () => {
  const unleased = world({ claimLease: false });
  assert.equal(errorOf(await unleased.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent)).code, "no-lease");
  const leased = world();
  assert.equal(errorOf(await leased.handler.handle(restartMessage({ occurrenceId: "occurrence-old" }), OPERATOR, "operator", operatorCurrent)).code, "target-not-found");
  assert.equal(errorOf(await leased.handler.handle(restartMessage({ epoch: 7 }), OPERATOR, "operator", operatorCurrent)).code, "stale-owner");
  assert.deepEqual(leased.port.calls, []);
});

void test("a connection that is not the operator's is refused before anything is read or typed, in both directions", async () => {
  for (const permissionMode of ["bypass", "default"] as const) {
    const target = world(permissionMode === "default" ? { snapshot: agent({ permission_mode: "bypass" }) } : {});
    if (permissionMode === "default") {
      target.port.screen = BYPASS_BOX;
    }
    let reply: ServerMessage | undefined;
    void target.handler.handle(restartMessage({ permissionMode }), OPERATOR, "automation", operatorCurrent).then((response) => {
      reply = response;
    });
    await until(() => reply !== undefined || target.port.calls.length > 0, "a reply or a machine call");
    assert.deepEqual(target.port.calls, [], `nothing is read or typed for a ${permissionMode} switch`);
    assert.equal(errorOf(reply!).code, "operator-session-required");
  }
});


void test("a Claude footer under an empty box reads as bypass or default; anything unproven reads as nothing", () => {
  const BYPASS_BOX = readPromptFixture("live-boxes/meeting-orch-box-ansi.txt");
  const EMPTY_BOX = readPromptFixture("claude-mac-idle.txt");
  const DRAFT_IN_BOX = readPromptFixture("claude-mac-typed-suggestion-ansi.txt");
  assert.equal(promptPermissionMode(BYPASS_BOX, "claude"), "bypass");
  assert.equal(promptPermissionMode(readPromptFixture("live-footers/claude-onboarding-orch-bypass-permissions-ansi.txt"), "claude"), undefined);
  assert.equal(promptPermissionMode(EMPTY_BOX, "claude"), "default");
  assert.equal(promptPermissionMode(readPromptFixture("claude-windows-idle.txt"), "claude"), "default");
  assert.equal(promptPermissionMode(DRAFT_IN_BOX, "claude"), undefined);
  assert.equal(promptPermissionMode(BYPASS_BOX, "codex"), undefined);
  assert.equal(promptPermissionMode("", "claude"), undefined);
});









void test("a permission switch the gateway has no account for leaves the running agent alone, in both directions", async () => {
  for (const [permission_mode, permissionMode] of [["default", "bypass"], ["bypass", "default"]] as const) {
    const target = world({ snapshot: agent({ agent_status: "working", permission_mode }), accountRefusalFor: () => "no account" });
    let answer: ServerMessage | undefined;
    void target.handler.handle(restartMessage({ permissionMode }), OPERATOR, "operator", operatorCurrent).then(reply => { answer = reply; });
    await until(() => answer !== undefined, "the refusal");
    const response = errorOf(answer!);
    assert.deepEqual([response.code, response.message], ["spawn-failed", "no account"]);
    assert.deepEqual(target.port.calls, []);
  }
});

void test("a switch is refused while the paid record cannot be read, before anything is stopped", async () => {
  const target = world({ snapshot: agent({ agent_status: "working", permission_mode: "default", paid_record: "unreadable" }), accountRefusalFor: () => "no subscription" });
  let answer: ServerMessage | undefined;
  void target.handler.handle(restartMessage({ permissionMode: "bypass" }), OPERATOR, "operator", operatorCurrent).then(reply => { answer = reply; });
  await until(() => answer !== undefined || target.port.calls.length > 0, "the refusal or a first write");
  assert.deepEqual(target.port.calls, []);
  assert.equal(errorOf(answer!).message, "Paid record unreadable.");
});

void test("a switch is refused while an ordinary agent is on a paid conversation, before anything is stopped", async () => {
  const target = world({ snapshot: agent({ agent_status: "working", permission_mode: "default", paid_record: "unmatched" }) });
  let answer: ServerMessage | undefined;
  void target.handler.handle(restartMessage({ permissionMode: "bypass" }), OPERATOR, "operator", operatorCurrent).then(reply => { answer = reply; });
  await until(() => answer !== undefined || target.port.calls.length > 0, "the refusal or a first write");
  assert.deepEqual(target.port.calls, []);
  assert.equal(errorOf(answer!).message, "This conversation is recorded on a paid key.");
});

void test("a switch of a paid agent asks for its exact row, not for a subscription, before anything is stopped", async () => {
  const asked: string[] = [];
  const target = world({ snapshot: agent({ agent_status: "working", permission_mode: "default", paid_key: "work" }), accountRefusalFor: () => "no account",
    paidKeyRefusalFor: (_nodeId, name) => { asked.push(name); return Promise.resolve("Paid key work is not in Settings."); } });
  let answer: ServerMessage | undefined;
  void target.handler.handle(restartMessage({ permissionMode: "bypass" }), OPERATOR, "operator", operatorCurrent, operatorCurrent).then(reply => { answer = reply; });
  // A switch that goes on would wait for the agent for ever, so its first write ends the wait too.
  await until(() => answer !== undefined || target.port.calls.length > 0, "the refusal or a first write");
  assert.deepEqual(target.port.calls, []);
  const response = errorOf(answer!);
  assert.deepEqual([response.code, response.message], ["spawn-failed", "Paid key work is not in Settings."]);
  assert.deepEqual([asked, target.port.calls], [["work"], []]);
});

void test("each Claude click saves under a new switch ID, though the request ID repeats after a reload", async () => {
  const target = world({ snapshot: claudeAgent() });
  await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  const ids = target.port.calls.flatMap((call) => call.write === "switch" ? [call.payload.switchId] : []);
  assert.equal(new Set(ids).size, 2);
});

void test("only a replaced process is answered as a restart, and an unread one keeps its own words", async () => {
  for (const [words, shown] of [["Process changed", "The agent restarted meanwhile. Try again."], ["Process unread", "Process unread"]] as const) {
    const target = world({ snapshot: claudeAgent() });
    target.port.switchWords = words;
    assert.equal(errorOf(await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent)).message, shown);
  }
});

void test("a Claude switch carries the gateway route only on a gateway machine", async () => {
  const route = { label: "Claude gateway", revision: "e".repeat(64) } as ManagedRoute;
  for (const expected of [route, undefined]) {
    const target = world({ snapshot: claudeAgent(), expectedRouteFor: () => expected });
    await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
    const save = target.port.calls.find((call) => call.write === "switch");
    assert.deepEqual(save?.write === "switch" && save.payload.step === "save" ? save.payload.expectedRoute : "no save", expected);
  }
});

void test("a paid Claude row needs the live operator before anything is saved", async () => {
  const target = world({ snapshot: claudeAgent({ paid_key: "work" }), paidKeyRefusalFor: () => Promise.resolve(undefined) });
  const reply = errorOf(await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent, () => false));
  assert.equal(reply.code, "operator-session-required");
  assert.deepEqual(target.port.calls, []);
});

void test("a restart the move refuses leaves the running agent alone", async () => {
  const target = world({ snapshot: claudeAgent({ agent_status: "working", permission_mode: "default" }), gatewayStartRefusal: () => "Gateways are moving" });
  let answer: ServerMessage | undefined;
  void target.handler.handle(restartMessage({ permissionMode: "bypass" }), OPERATOR, "operator", operatorCurrent).then(reply => { answer = reply; });
  await until(() => answer !== undefined || target.port.calls.length > 0, "the refusal or a first write");
  assert.deepEqual(target.port.calls, []);
  assert.equal(errorOf(answer!).message, "Gateways are moving");
});

void test("a Claude click saves a switch and never types or relaunches", async () => {
  const target = world({ snapshot: claudeAgent() });
  const reply = errorOf(await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent));
  assert.equal(reply.message, "A switch is already open");
  assert.deepEqual(target.port.calls.map((call) => call.write), ["switch"]);
});

/** A machine whose fence was just raised, as taking control of an agent does, behind the real admission. */
function fencedWorld(context: { after: (cleanup: () => void) => void }) {
  const database = new DatabaseSync(":memory:");
  context.after(() => database.close());
  const authority = new MachineAuthorityRegistry({ sendOnControlLeg: () => true });
  const leg = {};
  const acknowledge = () => authority.fenceAcknowledged(NODE_ID, leg, { type: "connector.fence.ack",
    fence: authority.inspect(NODE_ID).fence, legId: "leg", daemonGeneration: 1 });
  authority.controlAdmitted(NODE_ID, leg);
  acknowledge();
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined, schedule: () => () => undefined });
  authority.observeLeases(leases);
  const deadline = new ManualTimers();
  const moves = new BulkMoves(new BulkMoveStore(database), authority, () => null, 1000);
  const target = world({ leases, snapshot: claudeAgent({ live_permission_mode: "bypass" }),
    ...moves.restartAdmission({ deadlineMs: 5_000, timer: deadline.schedule, clock: () => 0 }) });
  const click = () => target.handler.handle(restartMessage({ permissionMode: "default" }), OPERATOR, "operator", operatorCurrent);
  return { ...target, authority, leg, acknowledge, deadline, click, raise: () => authority.credentialGenerationChanged([NODE_ID]) };
}

void test("a switch sent before the machine acknowledged the new fence waits for it and runs once", async (context) => {
  const target = fencedWorld(context);
  target.raise();
  const clicked = target.click();
  assert.equal(resultOf(await target.click()).outcome, "in-progress");
  assert.deepEqual(target.port.writes(), []);
  target.acknowledge();
  // The fake machine refuses every save in its own words, so hearing them proves the switch reached it.
  assert.equal(errorOf(await clicked).message, target.port.switchWords);
  assert.deepEqual(switchSteps(target.port), ["save"]);
});

void test("a switch on an acknowledged fence arms no wait", async (context) => {
  const target = fencedWorld(context);
  const clicked = target.click();
  assert.deepEqual(target.deadline.armedDelays(), []);
  assert.equal(errorOf(await clicked).message, target.port.switchWords);
});

void test("a switch that waited for the fence is refused, with nothing written, when the wait ends badly", async (context) => {
  type Fenced = ReturnType<typeof fencedWorld>;
  const endings: Readonly<Record<string, (target: Fenced) => void>> = {
    "no acknowledgement in time": (target) => target.deadline.fireAll(),
    "the connection ends": (target) => {
      target.authority.legGone(NODE_ID, target.leg);
      target.deadline.fireAll();
    },
    "control is lost meanwhile": (target) => {
      target.leases.release({ nodeId: NODE_ID, sessionId: SESSION_ID }, OPERATOR, 1, "release-1");
      target.acknowledge();
    },
  };
  for (const [ending, end] of Object.entries(endings)) {
    const target = fencedWorld(context);
    target.raise();
    const clicked = target.click();
    end(target);
    assert.equal(errorOf(await clicked).message, "Source admission unavailable", ending);
    assert.deepEqual(target.port.writes(), [], ending);
  }
});

void test("a switch takes over an agent another browser holds and is saved once", async () => {
  const target = world({ claimLease: false });
  target.leases.claim({ nodeId: NODE_ID, sessionId: SESSION_ID }, "other-browser", "claim-other");
  await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent, undefined, (key) => {
    const grant = target.leases.claim(key, OPERATOR, "restart-1", { takeover: true });
    assert.ok(grant.type === "lease.granted");
    return { epoch: grant.epoch };
  });
  assert.equal(switchSteps(target.port).length, 1);
});

void test("a switch whose take-over is refused answers with that refusal and writes nothing", async () => {
  const target = world({ claimLease: false });
  const refusal = { type: "error", requestId: "restart-1", code: "unauthorized", message: "refused" } as const;
  assert.deepEqual(await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent, undefined, () => refusal), refusal);
  assert.deepEqual(target.port.calls, []);
});

void test("a second browser's click during a switch takes no control, and the first switch goes through", async () => {
  const target = world();
  let release!: (held: ConversationHeld) => void;
  target.port.holdsConversation = () => new Promise<ConversationHeld>((resolve) => { release = resolve; });
  const first = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  const key = { nodeId: NODE_ID, sessionId: SESSION_ID };
  const second = await target.handler.handle(restartMessage({ requestId: "restart-1" }), "other-browser", "operator", operatorCurrent, undefined,
    (leaseKey) => {
      const grant = target.leases.claim(leaseKey, "other-browser", "restart-1", { takeover: true });
      assert.ok(grant.type === "lease.granted");
      return { epoch: grant.epoch };
    });
  assert.equal(resultOf(second).outcome, "in-progress");
  assert.equal(target.leases.authorizeSessionMutation(key, OPERATOR, 1).ok, true);
  // Admission is awaited, so the second answer can come before the first switch reads the conversation.
  await until(() => release !== undefined, "the first switch reading the conversation");
  release("held");
  await first;
  assert.equal(switchSteps(target.port).length, 1);
});

const orchestratorSet = () => ({ cairnRef: "orchestrator" as const });
const savedPayloads = (port: FakePort) => port.calls.flatMap((call) => call.write === "switch" && call.payload.step === "save" ? [call.payload] : []);

async function clicked(target: ReturnType<typeof world>, overrides: Partial<AgentRestartMessage>) {
  const reply = await target.handler.handle(restartMessage(overrides), OPERATOR, "operator", operatorCurrent);
  return { reply, saved: savedPayloads(target.port).map(({ agentRole, forRole, permissionMode }) => ({ agentRole, forRole, permissionMode })) };
}

void test("a switch of either kind carries the role that is set now, and one with unread roles goes on without it", async () => {
  for (const [snapshot, storedRoleFor, agentRole] of [
    [claudeAgent({ live_permission_mode: "default" }), orchestratorSet, "orchestrator"],
    [agent(), orchestratorSet, "orchestrator"],
    [agent(), () => ({ cairnRef: null, sessionRef: null }), null],
    [claudeAgent({ live_permission_mode: "default" }), () => "unreadable" as const, undefined],
  ] as const) {
    const { saved } = await clicked(world({ snapshot, storedRoleFor }), { permissionMode: "bypass" });
    assert.deepEqual(saved, [{ agentRole, forRole: undefined, permissionMode: "bypass" }]);
  }
});

void test("a model switch starts with the role that is set now, as no restart for the role", async () => {
  const target = world({ snapshot: agent({ started_role: "lane" }), storedRoleFor: orchestratorSet });
  switching(target.port);
  await target.handler.handle(modelMessage, OPERATOR, "operator", operatorCurrent);
  assert.deepEqual(savedPayloads(target.port).map(({ agentRole, forRole }) => [agentRole, forRole]),
    [["orchestrator", undefined], ["orchestrator", undefined]]);
});

void test("a model switch's end waits its turn behind input already on its way", async () => {
  let release = (): void => undefined;
  const earlier = new Promise<void>((resolve) => { release = resolve; });
  let queued = (): void => undefined;
  const waiting = new Promise<void>((resolve) => { queued = resolve; });
  const target = world({ inAgentOrder: async (_nodeId, _sessionId, _occurrenceId, operation) => {
    queued();
    await earlier;
    return await operation();
  } });
  switching(target.port);
  const reply = target.handler.handle(modelMessage, OPERATOR, "operator", operatorCurrent);
  const first = await Promise.race([waiting.then(() => "queued"), reply.then(() => "replied")]);
  release();
  assert.equal(first, "queued");
  assert.deepEqual(switchSteps(target.port), ["save", "save"]);
  await reply;
  assert.deepEqual(switchSteps(target.port), ["save", "save", "end"]);
});

void test("a restart for the role leaves the mode to the machine, and goes out where the row lists none", async () => {
  for (const snapshot of [claudeAgent({ live_permission_mode: "auto", started_role: "lane" }), claudeAgent(), agent({ started_role: "lane" })]) {
    // The host's own checks would refuse this mode: the machine is what reads it.
    const { saved } = await clicked(world({ snapshot, storedRoleFor: orchestratorSet, bypass: "not-allowed" }),
      { forRole: true, permissionMode: "bypass" });
    assert.deepEqual(saved, [{ agentRole: "orchestrator", forRole: true, permissionMode: "bypass" }]);
  }
});

void test("a restart for the role is refused without a new set role or readable roles", async () => {
  const claude = claudeAgent({ live_permission_mode: "default", started_role: "lane" });
  for (const [options, answer] of [
    [{ snapshot: claude, storedRoleFor: () => ({ cairnRef: "lane" as const }) }, "same-mode"],
    [{ snapshot: claude, storedRoleFor: () => ({ cairnRef: null, sessionRef: null }) }, "same-mode"],
    [{ snapshot: claude, storedRoleFor: () => "unreadable" as const }, "Saved roles unreadable"],
  ] as const) {
    const target = world(options);
    const { reply } = await clicked(target, { forRole: true, permissionMode: "default" });
    assert.equal(reply.type === "agent.restart.result" ? reply.outcome : errorOf(reply).message, answer);
    assert.deepEqual(target.port.writes(), [], answer);
  }
  const target = world({ snapshot: agent({ started_role: "lane" }), storedRoleFor: orchestratorSet });
  switching(target.port, { step: "save", words: "Cairn can't read this agent's permission mode" });
  const { reply } = await clicked(target, { forRole: true, permissionMode: "default" });
  assert.equal(errorOf(reply).message, "Harborwall can't read this agent's permission mode");
});

void test("a second browser's first click takes control, waits for the new fence and switches once", async (context) => {
  const target = fencedWorld(context);
  // The first browser's typing is still unanswered, which is what makes the take-over raise the fence.
  target.authority.bindDispatcher({ resolveMutations: () => undefined, unresolvedMutations: () => [{ requestId: "typed", action: "pane.input", fence: 1,
    leaseAuthority: { keys: [{ sessionId: SESSION_ID, holder: { ownerId: OPERATOR, epoch: 1 } }] } }] } as never);
  const clicked = target.handler.handle(restartMessage({ permissionMode: "default" }), "other-browser", "operator", operatorCurrent, undefined,
    (key) => {
      const grant = target.leases.claim(key, "other-browser", "restart-1", { takeover: true });
      assert.ok(grant.type === "lease.granted");
      return { epoch: grant.epoch };
    });
  assert.deepEqual(target.port.writes(), []);
  target.acknowledge();
  assert.equal(errorOf(await clicked).message, target.port.switchWords);
  assert.deepEqual(switchSteps(target.port), ["save"]);
});

void test("a Codex agent switches permissions in both directions with a waiting role and maps same-mode and pinned profile", async () => {
  const codex = (live: "default" | "bypass" | undefined) => agent({
    agent: "codex", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: SESSION_ID },
    started_role: "lane", ...(live === undefined ? {} : { live_permission_mode: live }),
  });
  for (const [live, permissionMode, bypass] of [["default", "bypass", "allowed"], ["bypass", "default", "not-allowed"]] as const) {
    const target = world({ snapshot: codex(live), bypassFor: () => bypass, storedRoleFor: orchestratorSet });
    assert.deepEqual((await clicked(target, { permissionMode })).saved[0], { agentRole: "orchestrator", forRole: undefined, permissionMode });
  }
  const earlySame = world({ snapshot: codex("bypass") });
  assert.deepEqual([resultOf((await clicked(earlySame, { permissionMode: "bypass" })).reply).outcome, earlySame.port.writes()], ["same-mode", []]);
  const lateSame = world({ snapshot: codex(undefined) }); switching(lateSame.port, { step: "save", words: AGENT_SWITCH_REFUSALS.sameMode });
  assert.equal(resultOf((await clicked(lateSame, { permissionMode: "bypass" })).reply).outcome, "same-mode");
  const pinned = world({ snapshot: codex("default") }); switching(pinned.port, { step: "save", words: AGENT_SWITCH_REFUSALS.codexProfile });
  assert.equal(errorOf((await clicked(pinned, { permissionMode: "bypass" })).reply).message, AGENT_SWITCH_REFUSALS.codexProfile);
  assert.deepEqual((await clicked(world({ snapshot: codex("default"), storedRoleFor: orchestratorSet }), { forRole: true, permissionMode: "default" })).saved[0],
    { agentRole: "orchestrator", forRole: true, permissionMode: "default" });
});

void test("a paid Codex restart asks for its session model without consulting Claude accounts", async () => {
  const asked: unknown[] = [];
  const target = world({
    snapshot: agent({ agent: "codex", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: SESSION_ID },
      started_role: "lane", paid_key: "work" }),
    storedRoleFor: orchestratorSet,
    paidKeyRefusalFor: () => Promise.resolve("Paid key work is not in Settings."),
    readPaidModel: (nodeId, payload) => {
      asked.push([nodeId, payload]);
      return Promise.resolve({ answer: "served", route: { label: "Paid route", revision: "e".repeat(64) } });
    },
  });
  const message = restartMessage({ forRole: true, permissionMode: "default" });
  const reply = await target.handler.handle(message, OPERATOR, "operator", operatorCurrent, () => true);
  assert.equal(savedPayloads(target.port).length, 1, JSON.stringify(reply));
  assert.ok(asked.length >= 2);
  assert.deepEqual(asked, asked.map(() => [NODE_ID, { name: "work", sessionId: SESSION_ID }]));
});

void test("Muse admission requires the switch offer and refuses a known same mode or a role restart", async () => {
  const snapshot = agent({ agent: "muse", agent_session: { source: "herdr:muse", agent: "muse", kind: "id", value: SESSION_ID },
    live_permission_mode: "bypass" });
  for (const { offer, forRole, outcome } of [
    { offer: false, forRole: false, outcome: "unsupported" },
    { offer: true, forRole: true, outcome: "unsupported" },
    { offer: true, forRole: false, outcome: "same-mode" },
  ]) {
    const { handler, port } = world({ snapshot, museSwitch: offer });
    assert.partialDeepStrictEqual(await handler.handle(restartMessage(forRole ? { forRole: true } : {}), OPERATOR, "operator", () => true),
      { type: "agent.restart.result", outcome });
    assert.deepEqual(switchSteps(port), []);
  }
});

void test("Codex speed uses the saved switch and carries refusals to the operator", async () => {
  const snapshot = agent({ agent: "codex", codex_speed: "default",
    agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: SESSION_ID } });
  const message = { type: "agent.speed.restart", requestId: "restart-1", nodeId: NODE_ID, agentId: TERMINAL,
    occurrenceId: "occurrence-1", epoch: 1, codexSpeed: "priority" } as const;
  const lane = world({ snapshot });
  assert.equal(errorOf(await lane.handler.handle(message, OPERATOR, "automation", operatorCurrent)).code, "operator-session-required");
  assert.deepEqual(switchSteps(lane.port), []);
  for (const step of ["save", "end"] as const) {
    for (const words of [AGENT_SWITCH_REFUSALS.busy, AGENT_SWITCH_REFUSALS.draft, AGENT_SWITCH_REFUSALS.question,
      AGENT_SWITCH_REFUSALS.queued, AGENT_SWITCH_REFUSALS.open, AGENT_SWITCH_REFUSALS.sameSpeed]) {
      const target = world({ snapshot });
      switching(target.port, { step, words });
      const reply = await target.handler.handle(message, OPERATOR, "operator", operatorCurrent);
      assert.partialDeepStrictEqual(reply, { type: "error", message: words });
      assert.deepEqual(switchSteps(target.port), step === "save" ? ["save"] : ["save", "save", "end", "cancel"]);
    }
  }
  const target = world({ snapshot });
  switching(target.port);
  assert.partialDeepStrictEqual(await target.handler.handle(message, OPERATOR, "operator", operatorCurrent),
    { type: "agent.speed.restart.result", codexSpeed: "priority", outcome: "switching" });
  const [saved] = target.port.writes();
  assert.ok(saved?.write === "switch" && saved.payload.step === "save");
  assert.equal(saved.payload.codexSpeed, "priority");
  assert.deepEqual(switchSteps(target.port), ["save", "save", "end"]);
});
