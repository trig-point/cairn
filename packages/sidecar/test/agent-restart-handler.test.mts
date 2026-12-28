import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BulkMoveStore } from "../src/bulk-moves.ts";
import test from "node:test";

import type { AgentRestartMessage, AgentRestartResultMessage, ErrorMessage, ServerMessage } from "@cairn/contract";
import type { AgentStartActionPayload, AgentSwitchActionPayload, ManagedRoute, RawAgentSnapshot } from "@cairn/contract/fleet";
import type { SavedSwitchPort, SwitchPromptStep, SwitchStep } from "../src/restart/saved-switch.ts";

import { type AuthorityCaller } from "../src/connector-uplink/machine-authority.ts";
import type {
  AgentLaunchRecord,
  KillTargetRecord,
  RawRecordObserver,
  RosterCompleteListener,
} from "../src/feed/index.ts";
import { operatorAskDisposition } from "../src/operator-asks.ts";
import { FailedSwitchAsks, type FailedSwitch } from "../src/restart/failed-asks.ts";
import type { FeedMessageListener } from "../src/feed/index.ts";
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
import type { RestartEffect } from "../src/restart/holds.ts";
import { promptPermissionMode } from "../src/answer/index.ts";
import { readPromptFixture } from "./feed-question-harness.mts";

const NODE_ID = "office-mac";
const REMOVED_NODE = "removed-machine";
const OTHER_NODE = "other-machine";
const OPERATOR = "operator-browser";
const operatorCurrent = () => true;
const SESSION_ID = "c67c2421-4c47-42ef-b73d-a7566dd5cb1b";
const TERMINAL = "term_65d6aec0f057a4d7";
const PANE = "w38G:p1";
const CAIRN_AGENT_ID = "0f8f5d9e-3c2b-4a1d-9e8f-7a6b5c4d3e2f";
const MINTED_AGENT_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const GEMINI_EMPTY = readPromptFixture("agy-1.5.27-empty-plain.txt");
const GEMINI_EXIT = GEMINI_EMPTY.replace(/\r?\n>\r?\n/u, "\n> /exit\n");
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

  public switchHolds(_nodeId: string, paneId: string): boolean {
    return paneId === this.holding;
  }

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
  startStep: RestartStep = { kind: "done" };
  typeStep: RestartStep = { kind: "done" };
  enterStep: RestartStep = { kind: "done" };
  process: { pid: number; startedAtMs: number; conversation: "own-login"; permissionMode: "default" | "bypass" }
    = { pid: 140, startedAtMs: 1_000, conversation: "own-login", permissionMode: "default" };

  /** As on a machine: a start that was taken runs a new process in the mode it named. */
  public readProcess(): Promise<typeof this.process | undefined> {
    const started = this.calls.findLast((call) => call.write === "start");
    return Promise.resolve(started?.write !== "start" ? this.process
      : { ...this.process, pid: 141, startedAtMs: 2_000, permissionMode: started.payload.permissionMode ?? "default" });
  }

  public processExited(): Promise<boolean> {
    return Promise.resolve(true);
  }
  readonly callers: AuthorityCaller[] = [];

  /** The answers to successive starts; startStep answers once these run out. */
  startSteps: RestartStep[] = [];
  readonly startLimits: unknown[] = [];
  /** The attempt, counted from one, whose start rejects after it was sent. */
  throwOnStart: number | undefined;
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

  public paneEmpty(): Promise<boolean> {
    return Promise.resolve(this.emptyPane);
  }

  /** Typed text shows in the box at once; a case that steers the box itself turns this off. */
  echo = true;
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

  public promptStep: RestartStep = { kind: "done" };

  public submitPrompt(_nodeId: string, caller: RestartCaller, _paneId: string, text: string, effect?: RestartEffect): Promise<RestartStep> {
    if (caller.operatorCurrent?.() === false) return Promise.resolve({ kind: "refused", code: "operator-session-required" });
    this.callers.push(caller);
    this.calls.push({ write: "prompt", text });
    return Promise.resolve(effect?.admit() === false ? { kind: "refused", code: "not-authorized" } : this.promptStep);
  }

  public sendKeys(_nodeId: string, caller: RestartCaller, _paneId: string, keys: readonly string[], effect?: RestartEffect): Promise<RestartStep> {
    if (caller.operatorCurrent?.() === false) return Promise.resolve({ kind: "refused", code: "operator-session-required" });
    assert.notEqual(effect?.admit(), false);
    this.callers.push(caller);
    this.calls.push({ write: "keys", keys });
    return Promise.resolve(keys[0] === "Enter" ? this.enterStep : { kind: "done" });
  }

  public sendText(_nodeId: string, caller: RestartCaller, _paneId: string, text: string, effect?: RestartEffect): Promise<RestartStep> {
    if (caller.operatorCurrent?.() === false) return Promise.resolve({ kind: "refused", code: "operator-session-required" });
    assert.notEqual(effect?.admit(), false);
    this.callers.push(caller);
    this.calls.push({ write: "type", text });
    if (this.typeStep.kind === "done" && this.echo) this.screen = GEMINI_EXIT;
    return Promise.resolve(this.typeStep);
  }

  public start(_nodeId: string, caller: RestartCaller, payload: AgentStartActionPayload, effect?: RestartEffect,
    beforeDispatch?: () => void, onSent?: () => void, limits?: unknown): Promise<RestartStep> {
    this.startLimits.push(limits);
    if (caller.operatorCurrent?.() === false) return Promise.resolve({ kind: "refused", code: "operator-session-required" });
    this.calls.push({ write: "start", payload });
    if (effect?.admit() === false) return Promise.resolve({ kind: "refused", code: "not-authorized" });
    beforeDispatch?.();
    onSent?.();
    if (this.throwOnStart === this.startLimits.length) return Promise.reject(new Error("reply lost"));
    return Promise.resolve(this.startSteps.shift() ?? this.startStep);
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

const WAITS = { wrapUpWaitMs: 600_000, stopWaitMs: 60_000, startWaitMs: 90_000 } as const;

function world(options: Readonly<{
  snapshot?: RawAgentSnapshot;
  bypass?: "allowed" | "not-allowed" | undefined;
  resume?: boolean;
  accountRefusalFor?: RestartHandlerOptions["accountRefusalFor"];
  gatewayStartRefusal?: RestartHandlerOptions["gatewayStartRefusal"];
  paidKeyRefusalFor?: RestartHandlerOptions["paidKeyRefusalFor"];
  held?: ConversationHeld;
  launchRecord?: AgentLaunchRecord;
  launchRecordFor?: RestartHandlerOptions["launchRecordFor"];
  claimLease?: boolean;
  leases?: LeaseRegistry;
  agentOrder?: AgentOrder;
  admitRestart?: RestartHandlerOptions["admitRestart"];
  holdManagedRestart?: RestartHandlerOptions["holdManagedRestart"];
  trackLaunch?: RestartHandlerOptions["trackLaunch"];
  now?: () => number;
  expectedRouteFor?: RestartHandlerOptions["expectedRouteFor"];
  onDiagnostic?: (error: unknown) => void;
  onStartFailed?: RestartHandlerOptions["onStartFailed"];
  storedRoleFor?: RestartHandlerOptions["storedRoleFor"];
}> = {}) {
  const feed = new FakeFeed();
  feed.apply(options.snapshot ?? agent());
  const port = new FakePort();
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
    bypassFor: () => ("bypass" in options ? options.bypass : "allowed"),
    accountRefusalFor: options.accountRefusalFor ?? (() => undefined),
    ...(options.gatewayStartRefusal === undefined ? {} : { gatewayStartRefusal: options.gatewayStartRefusal }),
    ...(options.paidKeyRefusalFor === undefined ? {} : { paidKeyRefusalFor: options.paidKeyRefusalFor }),
    ...(options.admitRestart === undefined ? {} : { admitRestart: options.admitRestart }),
    ...(options.holdManagedRestart === undefined ? {} : { holdManagedRestart: options.holdManagedRestart }),
    ...(options.trackLaunch === undefined ? {} : { trackLaunch: options.trackLaunch }),
    ...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
    ...(options.onStartFailed === undefined ? {} : { onStartFailed: options.onStartFailed }),
    ...(options.storedRoleFor === undefined ? {} : { storedRoleFor: options.storedRoleFor }),
    // FeedConsumer deletes a launch record when it publishes the agent's departure.
    launchRecordFor: options.launchRecordFor ?? (() => feed.records.has(TERMINAL) ? options.launchRecord : undefined),
    ...WAITS,
    ...(options.now === undefined ? {} : { now: options.now }),
    schedule: timers.schedule,
    mintAgentId: () => MINTED_AGENT_ID,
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
    { name: "Codex stops before wrap-up", build: () => world({ held: "not-held", snapshot: claudeAgent({ agent: "codex",
      agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: SESSION_ID },
    }) }), outcome: "unsupported" },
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

void test("a failed paid switch whose name cannot go into a command names no resume by hand", async () => {
  const posted: string[] = [];
  const asks = { postCommandAsk: (ask: unknown) => { posted.push(JSON.stringify(ask)); return undefined; }, openAskIds: () => [] };
  const watch = new FailedSwitchAsks({ feed: { getRoster: () => [], subscribe: () => () => undefined }, rootFolder: () => Promise.resolve("/work"),
    asks: asks as unknown as ConstructorParameters<typeof FailedSwitchAsks>[0]["asks"], owner: () => undefined, crew: () => undefined, onError: () => undefined });
  await watch.post({ nodeId: NODE_ID, paneId: PANE, terminalId: TERMINAL, occurrenceId: "occurrence-1", cwd: "/work/scratch",
    name: "not a command name!", kind: "claude", sessionId: SESSION_ID, permissionMode: "bypass", reason: "unsupported", paid: true });
  assert.equal(posted.length, 1);
  assert.match(posted[0]!, /Paid conversation: resume it in Cairn Web\./u);
  assert.doesNotMatch(posted[0]!, /by hand|cairn lane resume/u);
});

void test("a switch that could not start the agent raises one ask with the resume command, withdrawn once the session is listed again", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-failed-switch-"));
  const asks = operatorAskDisposition(join(directory, "asks"), undefined, true, undefined, undefined, () => true);
  context.after(() => { asks.close(); rmSync(directory, { recursive: true, force: true }); });
  const errors: string[] = [];
  let listener: FeedMessageListener | undefined;
  let roster: unknown[] = [];
  let reading = (): Promise<string> => Promise.resolve("/work");
  const getRoster = () => roster as ReturnType<ConstructorParameters<typeof FailedSwitchAsks>[0]["feed"]["getRoster"]>;
  const watch = () => new FailedSwitchAsks({ feed: { getRoster, subscribe: (next) => { listener = next; return () => undefined; } }, asks,
    rootFolder: () => reading(), owner: () => undefined, crew: () => undefined, onError: (error) => errors.push(error.message) });
  const failed = { nodeId: NODE_ID, paneId: PANE, terminalId: TERMINAL, occurrenceId: "occurrence-1", cwd: "/work/scratch",
    name: "scratch-lane", kind: "claude", sessionId: SESSION_ID, permissionMode: "bypass", reason: "unsupported" } as const;
  const listed = (occurrenceId: string, sessionId = SESSION_ID) => listener!({ nodeId: NODE_ID,
    message: { type: "agent.state", nodeId: NODE_ID, occurrenceId, sessionId } } as unknown as Parameters<FeedMessageListener>[0]);
  const open = () => asks.openAskIds();
  const stored = () => asks.openDatabase()!.prepare("SELECT record FROM asks").all().map((row) => JSON.parse(String(row.record)) as
    { status: string; title: string; command: { nodeId: string; folder: string; text: string } });
  await watch().post(failed);
  listed("occurrence-1");
  listed("occurrence-9", "another-session");
  assert.equal(open().length, 1);
  assert.deepEqual(stored().map((ask) => [ask.status, ask.title, ask.command]), [["open", "scratch-lane did not restart", {
    nodeId: NODE_ID, folder: "/work",
    text: `cairn lane resume scratch-lane --kind claude --pane ${PANE} --terminal ${TERMINAL} --session ${SESSION_ID} --permission-mode bypass`,
  }]]);
  // A restarted host reads the open asks again.
  watch();
  listed("occurrence-2");
  assert.deepEqual([open(), stored().map((ask) => ask.status), errors], [[], ["withdrawn"], []]);
  // Failed again, twice: each failure is its own ask with no earlier run, and only the newest stays open.
  const first = asks.openDatabase()!.prepare("SELECT id FROM asks").get()!.id;
  const restarted = watch();
  await restarted.post({ ...failed, occurrenceId: "occurrence-2" });
  const second = open();
  // The very same failure again: the page numbers its requests from 1 on every load, so nothing of it names the ask.
  await restarted.post({ ...failed, occurrenceId: "occurrence-2" });
  assert.deepEqual([second.length, open().length, second.includes(String(first)), open()[0] === second[0], stored().filter((ask) => ask.status === "open").length, errors],
    [1, 1, false, false, 1, []]);
  // The earlier failures stay in the history, each as an entry of its own.
  assert.deepEqual(stored().map((ask) => ask.status).sort(), ["open", "withdrawn", "withdrawn"]);
  // Listed again while the root folder is read: that listing withdrew nothing, so nothing is posted.
  const before = stored().length;
  reading = () => { roster = [{ nodeId: NODE_ID, message: { type: "agent.state", sessionId: SESSION_ID, occurrenceId: "occurrence-3" } }]; return Promise.resolve("/work"); };
  await restarted.post({ ...failed, occurrenceId: "occurrence-2" });
  assert.equal(stored().length, before);
  roster = [];
  reading = () => Promise.resolve("/work");
  // Back on another machine is back too.
  listener!({ nodeId: OTHER_NODE, message: { type: "agent.state", nodeId: OTHER_NODE, occurrenceId: "elsewhere", sessionId: SESSION_ID } } as unknown as Parameters<FeedMessageListener>[0]);
  assert.deepEqual(open(), []);
  // A withdrawal that fails does not stop the new ask, and a name that is not a name builds no command.
  const stuck = new FailedSwitchAsks({ feed: { getRoster, subscribe: () => () => undefined }, rootFolder: () => Promise.resolve(undefined),
    asks: { openAskIds: () => asks.openAskIds(), postCommandAsk: (post) => asks.postCommandAsk(post), withdrawCommandAsk: () => { throw new Error("disk full"); } },
    owner: () => undefined, crew: () => undefined, onError: (error) => errors.push(error.message) });
  await stuck.post(failed);
  await stuck.post({ ...failed, name: "a; rm -rf ~" });
  const unnamed = stored().at(-1) ?? assert.fail("no ask");
  assert.deepEqual([open().length, stored().filter((ask) => ask.command === undefined).length, errors], [2, 1, ["Restart ask not withdrawn: disk full"]], unnamed.title);
});




void test("a Claude click saves a switch and never types, relaunches, holds a slot or raises an ask", async () => {
  const raised: FailedSwitch[] = [];
  let held = 0;
  const target = world({ snapshot: claudeAgent(), onStartFailed: (failed) => raised.push(failed),
    holdManagedRestart: () => { held += 1; return undefined; } });
  const reply = errorOf(await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent));
  assert.equal(reply.message, "A switch is already open");
  assert.deepEqual([target.port.calls.map((call) => call.write), raised, held], [["switch"], [], 0]);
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
