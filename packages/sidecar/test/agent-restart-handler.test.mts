import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BulkMoves, BulkMoveStore, managedStartRefusal } from "../src/bulk-moves.ts";
import { SenderIdentityStore, storedRoleLookup } from "../src/sender-identity.ts";
import test, { type TestContext } from "node:test";

import { LEASE_RENEW_CAPABILITY } from "@cairn/contract";
import type { AgentRestartMessage, AgentRestartResultMessage, ErrorMessage, ServerMessage } from "@cairn/contract";
import type { AgentStartActionPayload, AgentSwitchActionPayload, ManagedRoute, RawAgentSnapshot } from "@cairn/contract/fleet";
import type { SavedSwitchPort, SwitchPromptStep, SwitchStep } from "../src/restart/saved-switch.ts";

import { MachineAuthorityRegistry, type AuthorityCaller } from "../src/connector-uplink/machine-authority.ts";
import type {
  AgentLaunchRecord,
  KillTargetRecord,
  RawRecordObserver,
  RosterCompleteListener,
} from "../src/feed/index.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { readFleetOccupancy } from "../src/feed/lane-counts.ts";
import { composeRestartLaunches } from "../src/compose.ts";
import { operatorAskDisposition } from "../src/operator-asks.ts";
import { FailedSwitchAsks, type FailedSwitch } from "../src/restart/failed-asks.ts";
import type { FeedMessageListener } from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { FeedLeaseRouterController, type RouterHandlerContext } from "../src/router/index.ts";
import { SerialDispatcher } from "../src/router/router.ts";
import {
  AgentRestartHandler,
  RELAUNCH_REPEAT_MIN_MS,
  type RestartCaller,
  type RestartHandlerOptions,
  WRAP_UP_PROMPT,
  type ConversationHeld,
  type RestartFeedView,
  type RestartPort,
  type RestartScreenRead,
  type RestartStep, switchAnswer } from "../src/restart/index.ts";
import type { RestartEffect } from "../src/restart/holds.ts";
import { LaneReservations } from "../src/spawn/reservations.ts";
import { promptPermissionMode } from "../src/answer/index.ts";
import { PLAIN_SHELL_SCREEN, readPromptFixture, ScriptedFeedSource } from "./feed-question-harness.mts";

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
const DRAFT_IN_BOX = GEMINI_EMPTY.replace(/\r?\n>\r?\n/u, "\n> half a thought\n");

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

/** The old process exits: the feed drops it and the pane shows the shell instead of a Claude box. */
function departs(target: Readonly<{ port: FakePort; feed: FakeFeed }>): void {
  target.port.screen = PLAIN_SHELL_SCREEN;
  target.feed.depart(TERMINAL);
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
const GEMINI_QUEUED = readPromptFixture("agy-queued-turn-plain.txt");
const GEMINI_MENU = GEMINI_EXIT.replace(/^\? for shortcuts.*$/mu, [
  "> /exit              Exit the CLI", "  /explain-adjacent  Explain a new field to an expert", "",
  "  ↑/↓ Navigate · enter Select · tab Complete", "esc to cancel  Gemini 4 Neon",
].join("\n"));

function geminiWorld(options: Parameters<typeof world>[0] = {}, status: RawAgentSnapshot["agent_status"] = "idle") {
  const snapshot = agent({ agent: "agy", agent_status: status,
    agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: SESSION_ID } });
  const target = world({ snapshot, ...options });
  target.port.readProcess = () => Promise.resolve({ ...target.port.process, permissionMode: "default" });
  target.port.screen = GEMINI_EMPTY;
  target.port.echo = false;
  return { ...target, snapshot, switchMode: () => target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent) };
}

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

function hasWrite(port: FakePort, write: PortCall["write"]): boolean {
  return port.calls.some((call) => call.write === write);
}

async function relaunchPayload(snapshot: RawAgentSnapshot, others: readonly RawAgentSnapshot[],
  storedRoleFor?: RestartHandlerOptions["storedRoleFor"], elsewhere?: readonly RawAgentSnapshot[]) {
  const target = world({ snapshot, ...(storedRoleFor === undefined ? {} : { storedRoleFor }) });
  for (const other of others) target.feed.apply(other);
  if (elsewhere !== undefined) target.feed.elsewhere.set(OTHER_NODE, elsewhere);
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await until(() => hasWrite(target.port, "keys"), "the exit is entered");
  departs(target);
  await until(() => hasWrite(target.port, "start"), "the relaunch is sent");
  const start = target.port.calls.find((call) => call.write === "start");
  target.port.screen = BYPASS_BOX;
  target.feed.apply({ ...snapshot, permission_mode: "bypass", state_change_seq: 14 }, "occurrence-2");
  assert.equal(resultOf(await pending).outcome, "restarted");
  return start?.write === "start" ? start.payload : assert.fail("no relaunch payload");
}

void test("a switch of a paid agent names its key in the relaunch", async () => {
  const snapshot = agent({ paid_key: "work" });
  const target = world({ snapshot, paidKeyRefusalFor: () => Promise.resolve(undefined) });
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent, operatorCurrent);
  await until(() => hasWrite(target.port, "keys"), "the exit is entered");
  departs(target);
  await until(() => hasWrite(target.port, "start"), "the relaunch is sent");
  const start = target.port.calls.find((call) => call.write === "start");
  assert.equal(start?.write === "start" ? start.payload.paidKey : undefined, "work");
  target.port.screen = BYPASS_BOX;
  target.feed.apply({ ...snapshot, permission_mode: "bypass", state_change_seq: 14 }, "occurrence-2");
  assert.equal(resultOf(await pending).outcome, "restarted");
});

void test("a switch of a paid row needs the live operator, before anything is stopped", async () => {
  const target = world({ snapshot: agent({ paid_key: "work" }), paidKeyRefusalFor: () => Promise.resolve(undefined) });
  let answer: ServerMessage | undefined;
  void target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent, () => false).then(reply => { answer = reply; });
  await until(() => answer !== undefined || target.port.calls.length > 0, "the refusal or a first write");
  assert.deepEqual(target.port.calls, []);
  assert.equal(errorOf(answer!).code, "operator-session-required");
});


const ABSENT = "absent";

void test("a relaunch's role on the wire follows the evidence: a found role, null only for a checked absence, and nothing otherwise", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-restart-role-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const unbound = agent({ cairn_agent_id: null, cairn_agent_id_status: "unproven" });
  for (const [label, snapshot, designated, sessionRole, closed, expected] of [
    ["found under the Cairn ref", agent(), true, undefined, false, "director"],
    ["bound, no role under either ref", agent(), false, undefined, false, null],
    ["unreadable identity store", agent({ cairn_agent_id: null, cairn_agent_id_status: "store-unreadable" }), true, undefined, false, ABSENT],
    ["found under the session ref", unbound, false, "orchestrator", false, "orchestrator"],
    ["role store cannot be read", agent(), true, undefined, true, ABSENT],
    ["set under the Cairn ref while the director designation cannot be read", agent(), "throws", undefined, false, "orchestrator"],
  ] as const) {
    const designation = { ref: { kind: "cairn" as const, node: NODE_ID, value: CAIRN_AGENT_ID }, label: "boss", updatedAt: "2026-12-20T08:00:00.000Z" };
    const store = new SenderIdentityStore({ path: join(directory, `${label}.sqlite`), readDesignatedDirector: () => {
      if (designated === "throws") throw new Error("designation unreadable");
      return designated ? designation : null;
    } });
    if (designated === "throws") store.setRole({ kind: "cairn", node: NODE_ID, value: CAIRN_AGENT_ID }, "orchestrator");
    if (sessionRole !== undefined) store.setRole({ kind: "session", node: NODE_ID, value: JSON.stringify(["gemini", SESSION_ID]) }, sessionRole);
    if (closed) store.close();
    const payload = await relaunchPayload(snapshot, [], storedRoleLookup(store, () => undefined));
    store.close();
    assert.equal("agentRole" in payload ? payload.agentRole : ABSENT, expected, label);
  }
});

void test("a relaunch's parent on the wire follows the evidence: a found ID, null only for a proven absence, and nothing otherwise", async () => {
  const parentId = "9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
  const noParent = { parent_name: null, parent_node: null } as const;
  const link = (kind: "cairn" | "session", value: string) => agent({ ...noParent, parent_link: { ref: { kind, node: NODE_ID, value }, label: "orch" } });
  const parent = agent({ ...noParent, terminal_id: "term_orch", name: "claude-cairn-orch", cairn_agent_id: parentId, pane_id: "w1:p1" });
  for (const [label, snapshot, others, elsewhere, expected] of [
    ["Cairn parent link", link("cairn", parentId), [], undefined, parentId],
    ["named parent", agent(), [parent], undefined, parentId],
    ["same-machine parent", agent({ parent_node: null }), [parent], undefined, parentId],
    ["parent on another machine", agent({ parent_node: OTHER_NODE }), [], [parent], parentId],
    ["no parent", agent(noParent), [], undefined, null],
    ["no parent, identity store unreadable", agent({ ...noParent, cairn_agent_id: null, cairn_agent_id_status: "store-unreadable" }), [], undefined, ABSENT],
    ["parent's machine removed", agent({ parent_node: REMOVED_NODE }), [], undefined, ABSENT],
  ] as const) {
    const payload = await relaunchPayload(snapshot, others, undefined, elsewhere);
    assert.equal("parentAgentId" in payload ? payload.parentAgentId : ABSENT, expected, label);
  }
});

void test("an idle agent is stopped at an empty box and resumed in bypass in the same pane", async () => {
  const target = world();
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await until(() => hasWrite(target.port, "keys"), "the exit is entered");
  assert.deepEqual(target.port.writes(), [{ write: "type", text: "/exit" }, { write: "keys", keys: ["Enter"] }]);
  assert.equal(target.port.calls[0]?.write, "read", "the input box is read before anything is typed");
  assert.ok(target.port.callers.every((caller) => caller.ownerId === OPERATOR && caller.epoch === 1));

  target.feed.roster();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(hasWrite(target.port, "start"), false, "no relaunch while the agent is still listed");

  departs(target);
  await until(() => hasWrite(target.port, "start"), "the relaunch is sent");
  const start = target.port.calls.find((call) => call.write === "start");
  assert.deepEqual(start?.write === "start" ? start.payload : undefined, {
    paneId: PANE,
    name: "scratch-lane",
    kind: "gemini",
    args: [],
    workingDirectory: "/work/scratch",
    parentName: "claude-cairn-orch",
    parentNode: NODE_ID,
    model: "claude-sonnet-5-5",
    effort: "high",
    cairnAgentId: CAIRN_AGENT_ID,
    permissionMode: "bypass",
    resumeSessionId: SESSION_ID,
  });

  target.port.screen = BYPASS_BOX;
  target.feed.apply(agent({ permission_mode: "bypass", state_change_seq: 14 }), "occurrence-2");
  const result = resultOf(await pending);
  assert.equal(result.outcome, "restarted");
  assert.equal(result.sessionId, SESSION_ID);
  assert.equal(result.permissionMode, "bypass");
  assert.deepEqual(result.droppedFlags, []);
  assert.equal(target.feed.observerCount, 0, "every feed subscription ends with the switch");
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

void test("unsent text in the input box refuses the switch and types nothing", async () => {
  const target = world();
  target.port.screen = DRAFT_IN_BOX;
  const result = resultOf(await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent));
  assert.equal(result.outcome, "unsent-text");
  assert.deepEqual(target.port.writes(), []);
  assert.equal(target.feed.records.has(TERMINAL), true);
});

void test("a Gemini switch refuses a draft before writing to the pane", async () => {
  const target = world({ snapshot: agent({
    agent: "agy",
    agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: SESSION_ID },
  }) });
  target.port.readProcess = () => Promise.resolve({ ...target.port.process, permissionMode: "default" });
  target.port.screen = readPromptFixture("agy-1.5.27-typed-plain.txt");
  assert.equal(resultOf(await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent)).outcome, "unsent-text");
  assert.deepEqual(target.port.writes(), []);
});

void test("working Gemini gets a wrap-up prompt only with an empty composer", async () => {
  const snapshot = agent({ agent: "agy", agent_status: "working",
    agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: SESSION_ID } });
  const screen = readPromptFixture("agy-1.5.27-working-plain.txt");
  const empty = world({ snapshot });
  empty.port.readProcess = () => Promise.resolve({ ...empty.port.process, permissionMode: "default" });
  empty.port.screen = screen;
  empty.port.promptStep = { kind: "refused", code: "no-lease" };
  assert.equal((await empty.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent)).type, "error");
  assert.deepEqual(empty.port.writes(), [{ write: "prompt", text: WRAP_UP_PROMPT }]);

  const typed = world({ snapshot });
  typed.port.readProcess = () => Promise.resolve({ ...typed.port.process, permissionMode: "default" });
  typed.port.screen = screen.replace(/\r?\n>\r?\n/u, "\n> unsent draft\n");
  assert.equal(resultOf(await typed.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent)).outcome, "unsent-text");
  assert.deepEqual(typed.port.writes(), []);
});

void test("a Gemini gateway lane refuses the switch before writing to the pane", async () => {
  const target = world({ snapshot: agent({ agent: "agy", gemini_route: "gateway",
    agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: SESSION_ID } }) });
  target.port.readProcess = () => Promise.resolve({ ...target.port.process, permissionMode: "default" });
  target.port.screen = readPromptFixture("agy-1.5.27-empty-plain.txt");
  target.port.typeStep = { kind: "refused", code: "no-lease" };
  const result = errorOf(await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent));
  assert.equal(result.message, "Gemini gateway cannot switch permissions");
  assert.deepEqual(target.port.writes(), []);
});

void test("a Gemini switch confirms the replacement process has the requested mode", async () => {
  const emptyBox = readPromptFixture("agy-1.5.27-empty-plain.txt");
  const exitDraft = emptyBox.replace("\n>\n", "\n> /exit\n").replace("? for shortcuts", [
    "> /exit              Exit the CLI",
    "  /explain-adjacent  Explain a new field to an expert",
    "",
    "  ↑/↓ Navigate · enter Select · tab Complete",
    "esc to cancel",
  ].join("\n"));
  for (const mode of ["bypass", "default"] as const) {
    for (const correctMode of [true, false]) {
      const previousMode = mode === "bypass" ? "default" : "bypass";
      const snapshot = agent({ agent: "agy",
        agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: SESSION_ID } });
      const target = world({ snapshot });
      target.port.readProcess = () => Promise.resolve({ ...target.port.process, permissionMode: previousMode });
      target.port.screen = emptyBox;
      target.port.echo = false;
      const pending = target.handler.handle(restartMessage({ permissionMode: mode }), OPERATOR, "operator", operatorCurrent);
      await until(() => hasWrite(target.port, "type"), "the Gemini exit draft was sent");
      assert.deepEqual(target.port.writes(), [{ write: "type", text: "/exit" }]);
      target.port.screen = exitDraft;
      target.feed.roster();
      await until(() => hasWrite(target.port, "keys"), "the Gemini exit draft was confirmed");
      departs(target);
      await until(() => hasWrite(target.port, "start"), "the Gemini relaunch was sent");
      const start = target.port.writes().find(call => call.write === "start");
      assert.partialDeepStrictEqual(start?.payload, { kind: "gemini", resumeSessionId: SESSION_ID });
      assert.equal(start?.payload.permissionMode, mode === "bypass" ? "bypass" : undefined);
      let readReplacement = false;
      target.port.readProcess = () => {
        readReplacement = true;
        return Promise.resolve({ pid: 175, startedAtMs: 2_000, conversation: "own-login", permissionMode: correctMode ? mode : previousMode });
      };
      target.port.screen = emptyBox;
      target.feed.apply({ ...snapshot, permission_mode: mode === "bypass" ? "bypass" : undefined }, "occurrence-2");
      await until(() => readReplacement, "the replacement command line was checked");
      target.timers.fireAll();
      assert.equal(resultOf(await pending).outcome, correctMode ? "restarted" : "start-unconfirmed");
    }
  }
});

void test("an own sign-in Gemini lane switches and is resumed", async () => {
  const target = geminiWorld();
  const pending = target.switchMode();
  await until(() => hasWrite(target.port, "type"), "exit text");
  target.port.screen = GEMINI_MENU;
  target.feed.roster();
  await until(() => hasWrite(target.port, "keys"), "Enter for the idle slash menu");
  departs(target);
  await until(() => hasWrite(target.port, "start"), "the relaunch is sent");
  target.port.readProcess = () => Promise.resolve({ pid: 175, startedAtMs: 2_000, permissionMode: "bypass", conversation: "own-login" });
  target.port.screen = GEMINI_EMPTY;
  target.feed.apply(target.snapshot, "occurrence-2");
  assert.equal(resultOf(await pending).outcome, "restarted");
});

void test("Gemini switches permissions only for a conversation the member reports as own-login", async () => {
  for (const [conversation, message] of [
    ["gateway", "Gemini gateway cannot switch permissions"],
    ["unreadable", "Gemini conversation records cannot be read"],
  ] as const) {
    for (const read of [1, 2] as const) {
      const target = geminiWorld();
      const asked: Array<string | undefined> = [];
      target.port.readProcess = (...request: readonly unknown[]) => {
        asked.push(request[3] as string | undefined);
        const { conversation: own, ...process } = target.port.process;
        return Promise.resolve({ ...process, permissionMode: "default" as const, conversation: asked.length < read ? own : conversation });
      };
      let settled = false;
      const pending = target.switchMode().finally(() => { settled = true; });
      await until(() => settled || hasWrite(target.port, "type"), "a refusal or a pane write");
      assert.deepEqual(target.port.writes(), [], `${String(conversation)} at read ${String(read)}`);
      assert.equal(errorOf(await pending).message, message);
      assert.deepEqual(asked, Array.from({ length: read }, () => SESSION_ID));
    }
  }
  const own = geminiWorld();
  const pending = own.switchMode();
  await until(() => hasWrite(own.port, "type"), "an own-login conversation is switched");
  own.timers.fireAll();
  await pending;
});

void test("Gemini working screens override idle rosters and require two fresh resting rosters", async () => {
  for (const [screen, status] of [[GEMINI_WORKING, "idle"], [GEMINI_QUEUED, "done"]] as const) {
    const target = geminiWorld({}, status);
    target.port.screen = screen;
    target.port.typeStep = { kind: "refused", code: "no-lease" };
    let settled = false;
    const pending = target.switchMode().then(reply => { settled = true; return reply; });
    await until(() => hasWrite(target.port, "prompt") || settled, "wrap-up prompt or refusal");
    assert.deepEqual(target.port.writes(), [{ write: "prompt", text: WRAP_UP_PROMPT }]);
    const roster = async (text: string) => {
      target.port.screen = text;
      target.feed.roster();
      await new Promise(resolve => setImmediate(resolve));
    };
    await roster(GEMINI_EMPTY);
    await roster(screen);
    target.port.screen = GEMINI_EMPTY;
    let releaseRead!: () => void;
    target.port.readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    const readCount = target.port.calls.length;
    target.feed.roster();
    await until(() => target.port.calls.length > readCount, "idle screen read in progress");
    target.feed.apply(target.snapshot);
    target.feed.roster();
    target.feed.roster();
    releaseRead();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(target.port.writes(), [{ write: "prompt", text: WRAP_UP_PROMPT }]);
    await roster(GEMINI_EMPTY);
    assert.equal(errorOf(await pending).code, "no-lease");
    assert.deepEqual(target.port.writes(), [{ write: "prompt", text: WRAP_UP_PROMPT }, { write: "type", text: "/exit" }]);

    const draft = geminiWorld({}, status);
    draft.port.screen = screen.replace(/\r?\n>\r?\n/u, "\n> keep this draft\n");
    assert.equal(resultOf(await draft.switchMode()).outcome, "unsent-text");
    assert.deepEqual(draft.port.writes(), []);
  }
});

void test("Gemini waits through entry task strips, redraws, and approvals before settling", async () => {
  for (const [fixture, status] of [
    ["agy-task-strip-plain.txt", "idle"], ["agy-turn-ending-plain.txt", "idle"],
    ["agy-mid-redraw-plain.txt", "done"], ["agy-1.5.27-approval-plain.txt", "blocked"],
  ] as const) {
    const target = geminiWorld({}, status);
    target.port.screen = readPromptFixture(fixture);
    target.port.typeStep = { kind: "refused", code: "no-lease" };
    const pending = target.switchMode();
    await new Promise(resolve => setImmediate(resolve));
    const beforeIdle = status === "blocked" ? [{ write: "keys", keys: ["Escape"] }] : [];
    assert.deepEqual(target.port.writes(), beforeIdle, fixture);
    assert.ok(target.feed.observerCount > 0, fixture);
    target.port.screen = GEMINI_EMPTY;
    target.feed.apply(agent({ ...target.snapshot, agent_status: "idle" }));
    target.feed.roster();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(target.port.writes(), beforeIdle, fixture);
    target.feed.roster();
    assert.equal(errorOf(await pending).code, "no-lease", fixture);
  }
});

void test("Gemini retries two failed wrap-up reads and preserves expiry while reading", async () => {
  for (const failures of [1, 2, 3, "expired"] as const) {
    const target = geminiWorld();
    let reads = 0;
    const readScreen = target.port.readScreen.bind(target.port);
    target.port.readScreen = async () => {
      reads += 1;
      const screen = await readScreen();
      return typeof failures === "number" && reads <= failures ? { kind: "failed", reason: "snapshot unavailable" } : screen;
    };
    let releaseRead!: () => void;
    target.port.readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    target.port.typeStep = { kind: "refused", code: "no-lease" };
    const pending = target.switchMode();
    await until(() => reads === 1, "first screen read");
    target.feed.roster();
    target.feed.roster();
    if (failures === "expired") target.timers.fireAll();
    releaseRead();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(target.port.writes(), [], failures.toString());
    if (failures === "expired") {
      assert.equal(resultOf(await pending).outcome, "wrap-up-timeout");
    } else {
      assert.equal(reads, 1, "backlogged rosters count once");
      for (let roster = 0; roster < (failures === 3 ? 2 : failures + 1); roster += 1) {
        target.feed.roster();
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(errorOf(await pending).code, failures === 3 ? "internal" : "no-lease");
      if (failures === 3) assert.deepEqual(target.port.writes(), []);
    }
  }
});

void test("Gemini never sends exit or Enter when a turn appears during a process read", async () => {
  for (const active of [
    GEMINI_QUEUED.replace(/\r?\n>\r?\n/u, "\n> /exit\n"),
    GEMINI_MENU.replace(/^(─+)\r?\n> \/exit/mu, "⣾ Running command...\n$1\n> /exit"),
    GEMINI_MENU.replace(/^(─+)\r?\n> \/exit/mu, "▸ queued note...\n$1\n> /exit"),
  ]) {
    const target = geminiWorld();
    const readProcess = target.port.readProcess.bind(target.port);
    target.port.readProcess = () => {
      if (hasWrite(target.port, "type") && target.port.screen === GEMINI_MENU) target.port.screen = active;
      return readProcess();
    };
    const pending = target.switchMode();
    await until(() => hasWrite(target.port, "type"), "exit text");
    target.port.screen = GEMINI_MENU;
    target.feed.roster();
    await new Promise(resolve => setImmediate(resolve));
    target.timers.fireAll();
    assert.equal(resultOf(await pending).outcome, "exit-not-entered");
    assert.deepEqual(target.port.writes(), [{ write: "type", text: "/exit" }]);
  }
  const target = geminiWorld();
  const readProcess = target.port.readProcess.bind(target.port);
  let reads = 0;
  target.port.readProcess = () => {
    reads += 1;
    if (reads === 2) target.port.screen = GEMINI_QUEUED;
    return readProcess();
  };
  target.port.typeStep = { kind: "refused", code: "no-lease" };
  assert.equal(errorOf(await target.switchMode()).code, "spawn-failed");
  assert.deepEqual(target.port.writes(), []);
});

void test("a working agent is asked once to wrap up, and stopped only after resting across two rosters", async () => {
  const target = world({ snapshot: agent({ agent_status: "working" }) });
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await until(() => hasWrite(target.port, "prompt"), "the wrap-up prompt");
  assert.deepEqual(target.port.writes(), [{ write: "prompt", text: WRAP_UP_PROMPT }]);
  assert.deepEqual(target.timers.armedDelays(), [WAITS.wrapUpWaitMs]);

  target.feed.apply(agent({ agent_status: "working", state_change_seq: 11 }));
  target.feed.apply(agent({ agent_status: "done", state_change_seq: 12 }));
  target.feed.roster();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(hasWrite(target.port, "type"), false, "one resting roster is not enough after a wrap-up");
  target.feed.roster();
  await until(() => hasWrite(target.port, "keys"), "the exit after two resting rosters");
  assert.deepEqual(target.port.writes().filter((call) => call.write === "prompt").length, 1);

  departs(target);
  await until(() => hasWrite(target.port, "start"), "the relaunch");
  target.port.screen = BYPASS_BOX;
  target.feed.apply(agent({ permission_mode: "bypass" }), "occurrence-2");
  assert.equal(resultOf(await pending).outcome, "restarted");
});

void test("a paid key removed during the wrap-up refuses the switch before the stop", async () => {
  let asked = 0;
  const target = world({ snapshot: agent({ agent_status: "working", paid_key: "work" }),
    paidKeyRefusalFor: () => Promise.resolve(++asked === 1 ? undefined : "Paid key work is not in Settings.") });
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent, operatorCurrent);
  await until(() => hasWrite(target.port, "prompt"), "the wrap-up prompt");
  target.feed.apply(agent({ agent_status: "done", state_change_seq: 12, paid_key: "work" }));
  target.feed.roster();
  await new Promise((resolve) => setImmediate(resolve));
  let answer: ServerMessage | undefined;
  void pending.then(reply => { answer = reply; });
  target.feed.roster();
  // A switch that goes on would wait for the agent for ever, so its exit text ends the wait too.
  await until(() => answer !== undefined || target.port.writes().length > 1, "the refusal or the exit text");
  assert.deepEqual([asked, target.port.writes().map((call) => call.write)], [2, ["prompt"]]);
  assert.equal(errorOf(answer!).message, "Paid key work is not in Settings.");
});

void test("a paid record that becomes unreadable during the wrap-up stops nothing", async () => {
  const target = world({ snapshot: agent({ agent_status: "working", paid_key: "work" }), paidKeyRefusalFor: () => Promise.resolve(undefined) });
  let answer: ServerMessage | undefined;
  void target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent, operatorCurrent).then(reply => { answer = reply; });
  await until(() => hasWrite(target.port, "prompt"), "the wrap-up prompt");
  target.feed.apply(agent({ agent_status: "done", state_change_seq: 12, paid_record: "unreadable" }));
  target.feed.roster();
  await new Promise((resolve) => setImmediate(resolve));
  target.feed.roster();
  await until(() => answer !== undefined || target.port.writes().length > 1, "the refusal or the exit text");
  assert.deepEqual(target.port.writes().map((call) => call.write), ["prompt"]);
  assert.equal(errorOf(answer!).message, "Paid record unreadable.");
});

void test("an agent that takes up work while its key is looked up is not stopped", async () => {
  let asked = 0;
  const target: ReturnType<typeof world> = world({ snapshot: agent({ paid_key: "work" }), paidKeyRefusalFor: () => {
    if (++asked === 2) target.feed.apply(agent({ agent_status: "working", state_change_seq: 11, paid_key: "work" }));
    return Promise.resolve(undefined);
  } });
  let answer: ServerMessage | undefined;
  void target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent, operatorCurrent).then(reply => { answer = reply; });
  await until(() => answer !== undefined || target.port.writes().length > 0, "the refusal or the exit text");
  assert.deepEqual([asked, target.port.writes()], [2, []]);
  assert.equal(errorOf(answer!).message, "Gemini input box not idle");
});

void test("a paid switch that could not relaunch is raised as paid", async () => {
  const failed: FailedSwitch[] = [];
  const target = world({ snapshot: agent({ paid_key: "work" }), paidKeyRefusalFor: () => Promise.resolve(undefined), onStartFailed: (entry) => failed.push(entry) });
  target.port.startStep = { kind: "refused", code: "unsupported" };
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent, operatorCurrent);
  await leave(target);
  await pending;
  assert.deepEqual(failed.map((entry) => entry.paid), [true]);
});

void test("an agent that does not leave after its exit is reported, and nothing is started", async () => {
  const target = world();
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await until(() => hasWrite(target.port, "keys"), "the exit");
  assert.deepEqual(target.timers.armedDelays(), [WAITS.stopWaitMs]);
  target.feed.roster();
  target.timers.fireAll();
  const result = resultOf(await pending);
  assert.equal(result.outcome, "stop-timeout");
  assert.equal(result.sessionId, SESSION_ID);
  assert.equal(hasWrite(target.port, "start"), false);
});

void test("success needs the same session back in the new mode; anything else ends unconfirmed", async () => {
  const target = world();
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await until(() => hasWrite(target.port, "keys"), "the exit");
  departs(target);
  await until(() => hasWrite(target.port, "start"), "the relaunch");
  assert.deepEqual(target.timers.armedDelays(), [WAITS.startWaitMs]);
  target.port.screen = BYPASS_BOX;
  target.feed.apply(agent(), "occurrence-2");
  target.feed.apply(agent({
    permission_mode: "bypass",
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "9d3b0c1e-0000-4000-8000-000000000000" },
  }), "occurrence-3");
  target.feed.apply(agent({ permission_mode: "bypass", pane_id: "w99:p1", terminal_id: "term_other" }), "occurrence-4");
  await new Promise((resolve) => setImmediate(resolve));
  target.timers.fireAll();
  const result = resultOf(await pending);
  assert.equal(result.outcome, "start-unconfirmed");
  assert.equal(result.sessionId, SESSION_ID);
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

void test("an agent Cairn never recorded gets a new ID and reports the flags its relaunch dropped", async context => {
  const directory = mkdtempSync(join(tmpdir(), "restarted-launch-"));
  const path = join(directory, "attempts.sqlite");
  const open = () => LaneReservations.open(path, undefined, () => readFleetOccupancy([], [], 0, 0, 0));
  let reservations = open();
  context.after(() => {
    try { reservations.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  const target = world({
    ...composeRestartLaunches(reservations, nodeId => ({ nodeId, generation: 1, management: false })),
    snapshot: agent({
      cairn_agent_id: null,
      cairn_agent_id_status: "none",
      observed_launch: { source: "observed", model: "claude-opus-5-5", otherFlags: ["--add-dir", "other arguments"] },
    }),
  });
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await until(() => hasWrite(target.port, "keys"), "the exit");
  departs(target);
  await until(() => hasWrite(target.port, "start"), "the relaunch");
  const start = target.port.calls.find((call) => call.write === "start");
  assert.equal(start?.write === "start" ? start.payload.cairnAgentId : undefined, MINTED_AGENT_ID);
  target.port.screen = BYPASS_BOX;
  target.feed.apply(agent({ permission_mode: "bypass" }), "occurrence-2");
  assert.partialDeepStrictEqual(resultOf(await pending), { outcome: "restarted", droppedFlags: ["--add-dir", "other arguments"] });
  reservations.close();
  reservations = open();
  assert.partialDeepStrictEqual(reservations.withLaunchStore(true, launches =>
    launches.lookup(NODE_ID, 1, TERMINAL, CAIRN_AGENT_ID)), { model: "claude-opus-5-5" });
});

void test("a replacement in the same pane and name restarts without the previous launch settings", async context => {
  const reservations = LaneReservations.open(":memory:", undefined, () => readFleetOccupancy([], [], 0, 0, 0));
  context.after(() => reservations.close());
  const { launches } = reservations;
  const previous = launches.transaction(() => launches.insert("previous", { nodeId: NODE_ID, generation: 1, management: false },
    { agentName: "scratch-lane", harness: "claude", model: "claude-opus-5-5", effort: "high" }));
  assert.equal(launches.bind(previous, PANE, "previous-terminal"), true);
  assert.equal(launches.arm(previous, PANE, MINTED_AGENT_ID), true);
  launches.live(previous, PANE, "previous-terminal", MINTED_AGENT_ID);
  const target = world({ snapshot: agent({ observed_launch: { source: "observed", otherFlags: [] } }),
    launchRecordFor: (nodeId, ...keys) => launches.lookup(nodeId, 1, ...keys) });
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await until(() => hasWrite(target.port, "keys"), "the exit");
  departs(target);
  await until(() => hasWrite(target.port, "start"), "the replacement relaunch");
  target.port.screen = BYPASS_BOX;
  target.feed.apply(agent({ permission_mode: "bypass" }), "occurrence-2");
  assert.equal(resultOf(await pending).outcome, "restarted");
  const start = target.port.calls.find(call => call.write === "start");
  assert.deepEqual([start?.payload.model, start?.payload.effort], [undefined, undefined]);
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

/** Lease expiry timers that fire only when a test steps past them. */
class LeaseClockSteps {
  readonly armed: { delayMs: number; callback: () => void; cancelled: boolean }[] = [];
  public readonly schedule = (delayMs: number, callback: () => void): (() => void) => {
    const timer = { delayMs, callback, cancelled: false };
    this.armed.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  /** Fires the first `count` timers armed that nothing cancelled, as a clock stepped past them would. */
  public stepPastFirst(count: number): void {
    for (const timer of this.armed.slice(0, count)) {
      if (!timer.cancelled) {
        timer.callback();
      }
    }
  }
}

void test("a lease renewal on the same connection is answered while a switch waits for its agent to wrap up", async () => {
  const leaseClock = new LeaseClockSteps();
  const leases = new LeaseRegistry({ ttlMs: 30_000, onListenerError: () => undefined, schedule: leaseClock.schedule });
  const target = world({ snapshot: agent({ agent_status: "working" }), leases });
  const controller = new FeedLeaseRouterController(new FeedConsumer([], { heartbeatSilenceMs: 20_000 }), leases, () => undefined, {
    restartHandler: target.handler,
  });
  const messages: ServerMessage[] = [];
  const connection: RouterHandlerContext = {
    ownerId: OPERATOR,
    inputOrigin: "operator",
    nodeIdDefault: NODE_ID,
    version: 34,
    peerCapabilities: [LEASE_RENEW_CAPABILITY],
    send: (message) => messages.push(message),
    sendWithCompletion: () => Promise.resolve(),
    terminate: () => undefined,
  };
  controller.openConnection(connection);
  const table = controller.createDispositionTable();
  const restartDisposition = table["agent.restart"];
  const renewDisposition = table["lease.renew"];
  if (restartDisposition.kind !== "handler" || renewDisposition.kind !== "handler") {
    throw new Error("agent.restart and lease.renew must be configured");
  }
  const dispatcher = new SerialDispatcher();
  void dispatcher.dispatch(() => restartDisposition.handle(restartMessage(), connection));
  await until(() => hasWrite(target.port, "prompt"), "the wrap-up prompt");
  const armedBeforeRenewal = leaseClock.armed.length;
  void dispatcher.dispatch(() => renewDisposition.handle(
    { type: "lease.renew", requestId: "renew-1", nodeId: NODE_ID, sessionId: SESSION_ID, epoch: restartMessage().epoch },
    connection,
  ));
  await until(() => messages.some((message) => message.type === "lease.granted"), "the renewal's grant");
  leaseClock.stepPastFirst(armedBeforeRenewal);
  assert.equal(
    leases.heldLeases().some((held) => held.key.sessionId === SESSION_ID),
    true,
    "the renewed lease outlives the first lease's expiry while the agent finishes its step",
  );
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

void test("terminal input that arrives while the empty box is being read waits until /exit and Enter are written", async () => {
  const agentOrder = new AgentOrder();
  const target = world({ agentOrder });
  let releaseRead: () => void = () => undefined;
  let reads = 0;
  const readScreen = target.port.readScreen.bind(target.port);
  // The second read is the look at the box that the stop types after.
  target.port.readScreen = () => {
    reads += 1;
    if (reads === 2) target.port.readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    return readScreen();
  };
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await until(() => reads === 2, "the empty-box read");
  const typed = agentOrder.run(() => {
    target.port.calls.push({ write: "type", text: "keep this draft" });
    target.port.screen = DRAFT_IN_BOX;
    return Promise.resolve();
  });
  await new Promise((resolve) => setImmediate(resolve));
  releaseRead();
  await until(() => target.port.writes().length >= 3, "the exit and the held keystroke");
  await typed;
  assert.deepEqual(target.port.writes(), [
    { write: "type", text: "/exit" },
    { write: "keys", keys: ["Enter"] },
    { write: "type", text: "keep this draft" },
  ], "the draft never lands between the empty read and /exit");
  target.timers.fireAll();
  assert.equal(resultOf(await pending).outcome, "stop-timeout");
});

void test("a stop timer after acknowledged exit text admits a later restart", async (context) => {
  const database = new DatabaseSync(":memory:");
  context.after(() => database.close());
  const moves = new BulkMoveStore(database);
  const target = world({ admitRestart: (nodeId, restartTarget) => moves.restarts.start(nodeId, restartTarget, () => true) });
  target.port.echo = false;
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await until(() => hasWrite(target.port, "type"), "exit text was sent");
  target.timers.fireAll();
  const aborted = resultOf(await pending);
  assert.deepEqual(target.port.writes(), [{ write: "type", text: "/exit" }]);

  target.port.screen = GEMINI_EXIT;
  const retry = await target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  assert.equal(resultOf(retry).outcome, "unsent-text");
  assert.equal(aborted.outcome, "exit-not-entered");
});

void test("a switch whose typed command shows the command menu presses Enter once and ends restarted", async (context) => {
  const database = new DatabaseSync(":memory:");
  context.after(() => database.close());
  const moves = new BulkMoveStore(database);
  const target = world({ admitRestart: (nodeId, restartTarget) => moves.restarts.start(nodeId, restartTarget, () => true) });
  target.port.startStep = { kind: "done", replacement: { agentId: TERMINAL, paneId: PANE, sessionId: SESSION_ID, cairnAgentId: CAIRN_AGENT_ID } };
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await until(() => hasWrite(target.port, "type"), "exit text was sent");
  target.port.screen = GEMINI_MENU;
  target.feed.roster();
  await until(() => hasWrite(target.port, "keys"), "the exit is entered");
  departs(target);
  await until(() => hasWrite(target.port, "start"), "the relaunch is sent");
  target.port.process = { ...target.port.process, pid: 175, startedAtMs: 2_000 };
  target.port.screen = BYPASS_BOX;
  target.feed.apply(agent({ permission_mode: "bypass", state_change_seq: 14, interactive_ready: true }), "occurrence-2");
  assert.equal(resultOf(await pending).outcome, "restarted");
  assert.deepEqual(target.port.writes().filter(call => call.write === "keys"), [{ write: "keys", keys: ["Enter"] }]);
});

void test("an expired sign-in ends a switch, names a stopped session and holds nothing", async (context) => {
  for (const boundary of ["enter", "relaunch", "unconfirmed-text"] as const) {
    await context.test(boundary, async (caseContext) => {
      const stopped = boundary === "relaunch";
      const expiresAt = 2_000;
      caseContext.mock.timers.enable({ apis: ["Date"], now: 1_000 });
      const expire = () => caseContext.mock.timers.setTime(expiresAt);
      const database = new DatabaseSync(":memory:");
      caseContext.after(() => database.close());
      const moves = new BulkMoveStore(database);
      const target = world({ admitRestart: (nodeId, restartTarget) => moves.restarts.start(nodeId, restartTarget, () => true) });
      if (boundary === "enter") {
        const sendKeys = target.port.sendKeys.bind(target.port);
        target.port.sendKeys = (...args) => {
          expire();
          return sendKeys(...args);
        };
      } else if (stopped) {
        target.port.processExited = () => {
          expire();
          return Promise.resolve(true);
        };
      } else {
        target.port.typeStep = { kind: "unknown" };
        const sendText = target.port.sendText.bind(target.port);
        target.port.sendText = (...args) => {
          const sent = sendText(...args);
          expire();
          return sent;
        };
      }
      const messages: ServerMessage[] = [];
      const connection: RouterHandlerContext = {
        ownerId: OPERATOR, inputOrigin: "operator", accessRequired: true,
        operatorAccess: { email: "operator@localhost", assertion: "verified", expiresAt },
        nodeIdDefault: NODE_ID, version: 34, peerCapabilities: [], send: message => messages.push(message),
        sendWithCompletion: () => Promise.resolve(), terminate: () => undefined,
      };
      const controller = new FeedLeaseRouterController(new FeedConsumer([], { heartbeatSilenceMs: 20_000 }),
        target.leases, () => undefined, { restartHandler: target.handler });
      caseContext.after(() => controller.close());
      controller.openConnection(connection);
      const restart = controller.createDispositionTable()["agent.restart"];
      assert.equal(restart.kind, "handler");
      await restart.handle(restartMessage(), connection);
      await until(() => hasWrite(target.port, "type"), "exit text dispatch");
      target.port.screen = GEMINI_EXIT;
      target.feed.roster();
      await until(() => messages.length > 0 || hasWrite(target.port, "keys"), "Enter or a result");
      assert.equal(hasWrite(target.port, "keys"), stopped);
      if (stopped) departs(target);
      await until(() => messages.length > 0, "restart result");
      assert.deepEqual(target.port.writes(), stopped
        ? [{ write: "type", text: "/exit" }, { write: "keys", keys: ["Enter"] }]
        : [{ write: "type", text: "/exit" }]);
      if (stopped) {
        const result = resultOf(messages[0]!);
        assert.deepEqual([result.outcome, result.sessionId, result.startCode], ["start-failed", SESSION_ID, "operator-session-required"]);
      } else {
        assert.equal(errorOf(messages[0]!).code, boundary === "enter" ? "operator-session-required" : "spawn-failed");
        assert.equal(target.feed.records.has(TERMINAL), true);
      }
      assert.equal(moves.restarts.running(NODE_ID), false);
    });
  }
});

void test("a switch counts only a ready replacement process", async () => {
  for (const scenario of ["replacement", "same-process", "wrong-terminal"] as const) {
    const database = new DatabaseSync(":memory:");
    try {
      const moves = new BulkMoveStore(database);
      const target = world({ admitRestart: (nodeId, restartTarget) => moves.restarts.start(nodeId, restartTarget, () => true) });
      target.port.start = (_nodeId, _caller, payload, effect) => {
        assert.equal(effect?.admit(), true);
        target.port.calls.push({ write: "start", payload });
        return Promise.resolve({ kind: "done", replacement: { agentId: scenario === "wrong-terminal" ? "other" : TERMINAL,
          paneId: PANE, sessionId: null } });
      };
      if (scenario === "same-process") target.port.readProcess = () => Promise.resolve(target.port.process);
      const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
      await until(() => hasWrite(target.port, "type"), "exit text was sent");
      target.port.screen = GEMINI_EXIT;
      target.feed.roster();
      await until(() => hasWrite(target.port, "keys"), "Enter was sent");
      departs(target);
      await until(() => hasWrite(target.port, "start"), "relaunch was dispatched");
      let replacementRead = false;
      if (scenario === "replacement") {
        target.port.readProcess = () => {
          if (!replacementRead) {
            replacementRead = true;
            return Promise.resolve(undefined);
          }
          return Promise.resolve({ pid: 175, startedAtMs: 2_000, conversation: "own-login" as const, permissionMode: "bypass" as const });
        };
      }
      target.port.screen = BYPASS_BOX;
      target.feed.apply(agent({ permission_mode: "bypass", interactive_ready: true }), "occurrence-2");
      if (scenario === "replacement") {
        await until(() => replacementRead, "the initial replacement process read");
        target.feed.roster();
      }
      assert.equal(resultOf(await pending).outcome, scenario === "replacement" ? "restarted" : "start-unconfirmed");
      assert.equal(moves.restarts.running(NODE_ID), false);
    } finally {
      database.close();
    }
  }
});

const SECOND_SESSION = "7d3b1a90-2f64-4c1e-9b0a-5e8f2c6d4a17";
const SECOND_TERMINAL = "term_second";
const SECOND_PANE = "w38G:p2";
const OTHER_PANE = "w38G:p9";

function secondAgent(): RawAgentSnapshot {
  return agent({ terminal_id: SECOND_TERMINAL, pane_id: SECOND_PANE, name: "second-lane",
    agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id", value: SECOND_SESSION } });
}

function claimSecond(leases: LeaseRegistry): void {
  assert.equal(leases.claim({ nodeId: NODE_ID, sessionId: SECOND_SESSION }, OPERATOR, "claim-second").type, "lease.granted");
}

/** Types /exit, shows it in the box and waits for Enter, with the switch still unfinished. */
async function toEnter(target: ReturnType<typeof world>): Promise<void> {
  await until(() => hasWrite(target.port, "type"), "exit text was sent");
  target.port.screen = GEMINI_EXIT;
  target.feed.roster();
  await until(() => hasWrite(target.port, "keys"), "Enter was sent");
}

/** A relaunch reply that sends the switch on to confirm the replacement. */
const REPLACED: RestartStep = { kind: "done", replacement: { agentId: TERMINAL, paneId: PANE, sessionId: SESSION_ID } };

type Admission = NonNullable<ReturnType<NonNullable<RestartHandlerOptions["admitRestart"]>>>;
type Ending = Readonly<{
  name: string;
  /** What the reply must be: a named outcome, which names the session unless no exit was entered, or an error code. */
  expected: Readonly<{ outcome: string; startCode?: string; session?: "none" }> | Readonly<{ error: string }>;
  arrange?: (target: ReturnType<typeof world>, control: { connected: boolean; signedIn: boolean }) => void;
  admission?: (admission: Admission) => Admission;
  /** The error the switch must report as a diagnostic. */
  throws?: string;
  drive: (target: ReturnType<typeof world>) => Promise<void>;
}>;

async function leave(target: ReturnType<typeof world>): Promise<void> {
  await toEnter(target);
  departs(target);
}

const ENDINGS: readonly Ending[] = [
  { name: "a stop limit after Enter", expected: { outcome: "stop-timeout" },
    drive: async (target) => { await toEnter(target); target.timers.fireAll(); } },
  { name: "a refused relaunch", expected: { outcome: "start-failed", startCode: "unsupported" },
    arrange: (target) => { target.port.startStep = { kind: "refused", code: "unsupported" }; }, drive: leave },
  { name: "an unconfirmed relaunch", expected: { outcome: "start-unconfirmed" },
    drive: async (target) => { await leave(target); await until(() => hasWrite(target.port, "start"), "the relaunch"); target.timers.fireAll(); } },
  { name: "no reply to Enter", expected: { outcome: "stop-timeout" },
    arrange: (target) => { target.port.enterStep = { kind: "unknown" }; }, drive: toEnter },
  { name: "a refused Enter", expected: { error: "internal" },
    arrange: (target) => { target.port.enterStep = { kind: "refused", code: "not-found" }; }, drive: toEnter },
  { name: "a sign-in that ended", expected: { outcome: "start-failed", startCode: "operator-session-required" },
    drive: leave, arrange: (target, control) => {
      target.port.processExited = () => { control.signedIn = false; return Promise.resolve(true); };
    } },
  { name: "a reconnect after the stop", expected: { outcome: "start-failed", startCode: "source-held" },
    drive: leave, arrange: (target, control) => {
      target.port.processExited = () => { control.connected = false; return Promise.resolve(true); };
    } },
  { name: "a relaunch that is not admitted", expected: { outcome: "start-failed", startCode: "source-held" },
    admission: (admission) => ({ ...admission, effect: (phase) => phase === "relaunch" ? undefined : admission.effect(phase) }),
    drive: leave },
  { name: "an error thrown before the stop was seen", expected: { outcome: "stop-timeout" }, drive: leave,
    throws: "process read failed", arrange: (target) => { target.port.processExited = () => Promise.reject(new Error("process read failed")); } },
  { name: "an error thrown after the stop was seen", expected: { outcome: "start-failed", startCode: "internal" }, drive: leave,
    throws: "start failed", arrange: (target) => { target.port.start = () => Promise.reject(new Error("start failed")); } },
  { name: "an error thrown while the replacement is confirmed", expected: { outcome: "start-unconfirmed" },
    throws: "screen read failed", arrange: (target) => { target.port.startStep = REPLACED; }, drive: async (target) => {
      await leave(target);
      await until(() => hasWrite(target.port, "start"), "the relaunch");
      target.port.readScreen = () => Promise.reject(new Error("screen read failed"));
      target.feed.apply(agent({ permission_mode: "bypass", interactive_ready: true }), "occurrence-2");
    } },
  { name: "an error thrown before Enter", expected: { error: "internal" }, drive: () => Promise.resolve(),
    throws: "type failed", arrange: (target) => { target.port.sendText = () => Promise.reject(new Error("type failed")); } },
  // An unanswered prompt ends the switch at once, so the limit that follows it finds nothing to end.
  ...([["done", { outcome: "wrap-up-timeout", session: "none" }], ["unknown", { error: "spawn-failed" }]] as const).map(([kind, expected]): Ending => ({
    name: `a wrap-up limit after a prompt answered ${kind}`, expected,
    arrange: (target) => { target.feed.apply(agent({ agent_status: "working" })); target.port.promptStep = { kind }; },
    drive: async (target) => { await until(() => hasWrite(target.port, "prompt"), "the wrap-up prompt"); target.timers.fireAll(); },
  })),
];

void test("after every ending of a switch, the machine accepts other starts and another switch", async (context) => {
  for (const ending of ENDINGS) {
    await context.test(ending.name, async (caseContext) => {
      const database = new DatabaseSync(":memory:");
      caseContext.after(() => database.close());
      const moves = new BulkMoveStore(database);
      const control = { connected: true, signedIn: true };
      const diagnostics: unknown[] = [];
      const failed: FailedSwitch[] = [];
      const target = world({ onDiagnostic: (error) => diagnostics.push(error), onStartFailed: (entry) => failed.push(entry), admitRestart: (nodeId, restartTarget) => {
        const admission = moves.restarts.start(nodeId, restartTarget, () => control.connected);
        return admission === undefined || ending.admission === undefined ? admission : ending.admission(admission);
      } });
      target.feed.apply(secondAgent());
      claimSecond(target.leases);
      const sendText = target.port.sendText.bind(target.port);
      const processExited = target.port.processExited.bind(target.port);
      const start = target.port.start.bind(target.port);
      const readScreen = target.port.readScreen.bind(target.port);
      ending.arrange?.(target, control);
      const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", () => control.signedIn);
      await ending.drive(target);
      const response = await pending;
      if ("error" in ending.expected) {
        assert.equal(errorOf(response).code, ending.expected.error);
      } else {
        const result = resultOf(response);
        assert.deepEqual([result.outcome, result.startCode, result.sessionId],
          [ending.expected.outcome, ending.expected.startCode, ending.expected.session === "none" ? undefined : SESSION_ID]);
      }

      assert.deepEqual(diagnostics.map((error) => (error as Error).message), ending.throws === undefined ? [] : [ending.throws]);
      // Only a start that failed for good is raised to the operator, with the mode that was asked for.
      assert.deepEqual(failed.map((entry) => [entry.permissionMode, entry.reason, entry.paneId]),
        "outcome" in ending.expected && ending.expected.outcome === "start-failed" ? [["bypass", ending.expected.startCode, PANE]] : []);
      assert.equal(managedStartRefusal(NODE_ID, moves, null, { action: "agent.start", paneId: OTHER_PANE }), undefined, "a lane start in another pane");
      assert.equal(managedStartRefusal(NODE_ID, moves, null, { action: "agent.start", paneId: PANE }), undefined, "a start in the switched pane");
      assert.equal(managedStartRefusal(NODE_ID, moves, null, { action: "agent.start", paneId: OTHER_PANE, resumeSessionId: SESSION_ID }), undefined,
        "a resume of the conversation");
      assert.equal(managedStartRefusal(NODE_ID, moves, null, { action: "workspace.create" }), undefined, "a workspace create");
      Object.assign(control, { connected: true, signedIn: true });
      Object.assign(target.port, { sendText, processExited, start, readScreen, readProcess: () => Promise.resolve(target.port.process), screen: EMPTY_BOX, enterStep: { kind: "done" }, promptStep: { kind: "done" } });
      target.feed.apply(agent());
      const typed = () => target.port.calls.filter((call) => call.write === "type").length;
      const typedBefore = typed();
      let reply: ServerMessage | undefined;
      const second = target.handler.handle(restartMessage({ agentId: SECOND_TERMINAL }), OPERATOR, "operator", operatorCurrent)
        .then((message) => { reply = message; });
      await until(() => reply !== undefined || typed() > typedBefore, "the second switch typing or answering");
      assert.equal(reply, undefined, `the second switch is admitted: ${JSON.stringify(reply)}`);
      target.timers.fireAll();
      await second;
    });
  }
});

void test("a switch that reached its stop limit leaves no feed subscription behind", async () => {
  const moves = new BulkMoveStore(new DatabaseSync(":memory:"));
  const target = world({ admitRestart: (nodeId, restartTarget) => moves.restarts.start(nodeId, restartTarget, () => true) });
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await toEnter(target);
  target.timers.fireAll();
  await pending;
  assert.equal(target.feed.observerCount, 0);
});

void test("a stop limit that passes while the typed /exit is read sends no Enter", async () => {
  const moves = new BulkMoveStore(new DatabaseSync(":memory:"));
  const target = world({ admitRestart: (nodeId, restartTarget) => moves.restarts.start(nodeId, restartTarget, () => true) });
  let releaseRead: () => void = () => undefined;
  const sendText = target.port.sendText.bind(target.port);
  target.port.sendText = (...args) => {
    target.port.screen = GEMINI_EXIT;
    target.port.readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    return sendText(...args);
  };
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await until(() => target.port.calls.findIndex((call) => call.write === "type") >= 0
    && target.port.calls.at(-1)?.write === "read", "the read of the typed /exit");
  target.timers.fireAll();
  releaseRead();
  assert.equal(resultOf(await pending).outcome, "exit-not-entered");
  assert.equal(hasWrite(target.port, "keys"), false);
});

void test("a running switch holds its own pane and conversation and nothing else", async () => {
  const moves = new BulkMoveStore(new DatabaseSync(":memory:"));
  const target = world({ admitRestart: (nodeId, restartTarget) => moves.restarts.start(nodeId, restartTarget, () => true) });
  target.port.startStep = REPLACED;
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await toEnter(target);
  const authority = new MachineAuthorityRegistry({ sendOnControlLeg: () => true });
  assert.equal(new BulkMoves(moves, authority, () => null, 1000).holdForPlacement(NODE_ID), "clear", "a placed lane start");
  assert.equal(managedStartRefusal(NODE_ID, moves, null, { action: "agent.start", paneId: OTHER_PANE }), undefined);
  assert.equal(managedStartRefusal(NODE_ID, moves, null, { action: "workspace.create" }), undefined);
  assert.equal(managedStartRefusal(NODE_ID, moves, null, { action: "agent.start", paneId: PANE }), "source-held");
  departs(target);
  await until(() => hasWrite(target.port, "start"), "the relaunch is sent and no agent is listed");
  const resume = (sessionId: string) => managedStartRefusal(NODE_ID, moves, null, { action: "agent.start", paneId: OTHER_PANE, resumeSessionId: sessionId });
  assert.equal(resume(SESSION_ID), "source-held", "a resume of the switched conversation");
  assert.equal(resume(SECOND_SESSION), undefined, "a resume of another conversation");
  // The same conversation resumed by hand in a second pane has its own row and its own switch.
  target.feed.apply(agent({ terminal_id: SECOND_TERMINAL, pane_id: SECOND_PANE, name: "second-lane" }));
  target.port.screen = EMPTY_BOX;
  const writes = () => target.port.calls.filter((call) => call.write !== "read").length;
  const switchSecond = () => target.handler.handle(restartMessage({ agentId: SECOND_TERMINAL }), OPERATOR, "operator", operatorCurrent);
  const writesBefore = writes();
  let reply: ServerMessage | undefined;
  const refused = switchSecond().then((message) => { reply = message; });
  await until(() => reply !== undefined || writes() > writesBefore, "the second switch of the conversation answering or writing");
  assert.equal(reply && errorOf(reply).code, "spawn-failed", "a second switch of the conversation");
  await refused;
  assert.equal(writes(), writesBefore);
  target.timers.fireAll();
  await pending;
  target.port.readProcess = () => Promise.resolve(target.port.process);
  const admitted = switchSecond();
  await until(() => writes() > writesBefore, "the second switch of the conversation is admitted");
  target.timers.fireAll();
  await admitted;
  assert.equal(managedStartRefusal(NODE_ID, moves, null, { action: "agent.start", paneId: PANE }), undefined);
  assert.equal(resume(SESSION_ID), undefined);
});

void test("two switches on one machine both bring their agents back, and the end of one leaves the other held", async () => {
  const moves = new BulkMoveStore(new DatabaseSync(":memory:"));
  const target = world({ admitRestart: (nodeId, restartTarget) => moves.restarts.start(nodeId, restartTarget, () => true) });
  target.feed.apply(secondAgent());
  claimSecond(target.leases);
  const agents = [
    { pane: PANE, terminal: TERMINAL, snapshot: agent(), session: SESSION_ID },
    { pane: SECOND_PANE, terminal: SECOND_TERMINAL, snapshot: secondAgent(), session: SECOND_SESSION },
  ] as const;
  const screens = new Map<string, string>(agents.map(({ pane }) => [pane, EMPTY_BOX]));
  const processes = new Map<string, typeof target.port.process>(agents.map(({ pane }) => [pane, target.port.process]));
  const entered = new Set<string>();
  const started = new Set<string>();
  target.port.readScreen = (_nodeId?: string, paneId?: string) => Promise.resolve({ kind: "read", text: screens.get(paneId!)! });
  target.port.readProcess = (_nodeId?: string, paneId?: string) => Promise.resolve(processes.get(paneId!));
  target.port.sendText = (_nodeId, _caller, paneId, _text, effect) => {
    assert.equal(effect?.admit(), true);
    screens.set(paneId, GEMINI_EXIT);
    target.feed.roster();
    return Promise.resolve({ kind: "done" });
  };
  target.port.sendKeys = (_nodeId, _caller, paneId, _keys, effect) => {
    assert.equal(effect?.admit(), true);
    entered.add(paneId);
    return Promise.resolve({ kind: "done" });
  };
  target.port.start = (_nodeId, _caller, payload, effect) => {
    assert.equal(effect?.admit(), true);
    started.add(payload.paneId);
    const back = agents.find(({ pane }) => pane === payload.paneId)!;
    return Promise.resolve({ kind: "done", replacement: { agentId: back.terminal, paneId: back.pane, sessionId: back.session } });
  };
  const replies = agents.map(({ terminal }) =>
    target.handler.handle(restartMessage({ agentId: terminal }), OPERATOR, "operator", operatorCurrent));
  await until(() => entered.size === 2, "both exits entered");
  for (const { pane, terminal } of agents) {
    screens.set(pane, PLAIN_SHELL_SCREEN);
    target.feed.depart(terminal);
  }
  await until(() => started.size === 2, "both relaunches");
  const comeBack = async (index: 0 | 1) => {
    const { pane, snapshot } = agents[index];
    processes.set(pane, { ...target.port.process, pid: 175 + index, startedAtMs: 2_000, permissionMode: "bypass" });
    screens.set(pane, BYPASS_BOX);
    target.feed.apply({ ...snapshot, permission_mode: "bypass", interactive_ready: true }, "occurrence-2");
    const reply = await replies[index]!;
    assert.equal(reply.type === "agent.restart.result" ? reply.outcome : reply.type, "restarted", JSON.stringify(reply));
  };
  await comeBack(0);
  assert.equal(managedStartRefusal(NODE_ID, moves, null, { action: "agent.start", paneId: PANE }), undefined);
  assert.equal(managedStartRefusal(NODE_ID, moves, null, { action: "agent.start", paneId: SECOND_PANE }), "source-held");
  await comeBack(1);
  assert.equal(managedStartRefusal(NODE_ID, moves, null, { action: "agent.start", paneId: SECOND_PANE }), undefined);
});

void test("a lane whose relaunch stays unconfirmed and whose pane is gone no longer counts as a used slot", async (context) => {
  const source = new ScriptedFeedSource(NODE_ID);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 20_000 });
  context.after(() => consumer.close());
  const slots = () => readFleetOccupancy(consumer.occupancyInventory(), [], performance.now(), Infinity, Infinity)
    .nodes[NODE_ID]?.slotOccupancy;
  const launch = agent({ role: "orchestrator" });
  const listed = (agents: readonly RawAgentSnapshot[]) => source.emit({ event: "agent.list", agents });
  source.open();
  listed([]);
  const settle = consumer.beginManagedLaunch(NODE_ID, "managed-request",
    { paneId: PANE, terminalId: TERMINAL, agentName: launch.name!, agentKind: "gemini" });
  settle("delivered");
  listed([launch]);
  assert.equal(slots(), 1);
  const occurrenceId = consumer.getRoster()[0]!.message.occurrenceId;
  const target = world({ holdManagedRestart: (nodeId) => consumer.holdManagedRestart(nodeId, occurrenceId) });
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await until(() => hasWrite(target.port, "keys"), "the exit is entered");
  departs(target);
  listed([]);
  await until(() => hasWrite(target.port, "start"), "the relaunch");
  target.timers.fireAll();
  assert.equal(resultOf(await pending).outcome, "start-unconfirmed");
  listed([]);
  assert.equal(slots(), 0);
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

const FENCED: RestartStep = { kind: "refused", code: "stale-fence" };
const BUSY: RestartStep = { kind: "refused", code: "busy" };

/** A switch under a real restart admission, driven to its first relaunch with the given answers queued. */
async function switchRefused(context: TestContext, steps: readonly RestartStep[],
  arrange: (target: ReturnType<typeof world>) => void = () => undefined, options: Parameters<typeof world>[0] = {}) {
  const database = new DatabaseSync(":memory:");
  context.after(() => database.close());
  const moves = new BulkMoveStore(database);
  const records: string[] = [];
  const target = world({ ...options,
    admitRestart: (nodeId, restartTarget) => moves.restarts.start(nodeId, restartTarget, () => true),
    trackLaunch: () => {
      records.push("open");
      const index = records.length - 1;
      return () => { records[index] = "finished"; };
    } });
  target.port.startSteps = [...steps];
  arrange(target);
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await leave(target);
  const starts = () => target.port.calls.flatMap((call) => call.write === "start" ? [call.payload] : []);
  return { target, pending, records, starts };
}

void test("a relaunch refused by the fence is sent again and the agent comes back once", async (context) => {
  const { target, pending, records, starts } = await switchRefused(context, [FENCED, REPLACED],
    (world) => { world.port.readProcess = () => Promise.resolve({ ...world.port.process, ...(world.port.calls.filter((call) => call.write === "start").length > 1 ? { pid: 141, startedAtMs: 2_000, permissionMode: "bypass" as const } : {}) }); });
  await until(() => starts().length === 2, "the second relaunch");
  target.port.screen = BYPASS_BOX;
  target.feed.apply(agent({ permission_mode: "bypass", interactive_ready: true }), "occurrence-2");
  assert.equal(resultOf(await pending).outcome, "restarted");
  assert.equal(starts()[0], starts()[1], "the payload is built once");
  assert.deepEqual(records, ["finished", "finished"]);
});

void test("a relaunch is repeated only after a fence refusal, three times at most", async (context) => {
  let now = 0;
  let exited = true;
  const rows: readonly Readonly<{ name: string; steps: readonly RestartStep[]; starts: number; startCode?: string;
    arrange?: (target: ReturnType<typeof world>) => void }>[] = [
    { name: "refused three times", steps: [FENCED, FENCED, FENCED], starts: 3, startCode: "stale-fence" },
    { name: "busy after a fence refusal", steps: [FENCED, BUSY, { kind: "refused", code: "session-live" }], starts: 3, startCode: "session-live" },
    { name: "busy without one", steps: [BUSY], starts: 1, startCode: "busy" },
    { name: "a fence wait that ran out", steps: [{ kind: "refused", code: "fence-wait-expired" }], starts: 1, startCode: "fence-wait-expired" },
    { name: "an agent already in the pane", steps: [FENCED], starts: 1, startCode: "stale-fence",
      arrange: (target) => { target.port.emptyPane = false; } },
    { name: "another Herdr run", steps: [FENCED], starts: 1, startCode: "stale-fence",
      arrange: (target) => { target.port.paneEmpty = () => { target.port.run = 2; return Promise.resolve(true); }; } },
    { name: "too little time left", steps: [FENCED], starts: 1, startCode: "stale-fence",
      arrange: (target) => { target.port.paneEmpty = () => { now = WAITS.startWaitMs - RELAUNCH_REPEAT_MIN_MS + 1; return Promise.resolve(true); }; } },
    { name: "an old process that may still run", steps: [FENCED], starts: 1, startCode: "stale-fence",
      arrange: (target) => {
        target.port.processExited = () => { const answer = exited; exited = false; return Promise.resolve(answer); };
      } },
  ];
  for (const row of rows) {
    await context.test(row.name, async (caseContext) => {
      now = 0;
      exited = true;
      const { pending, records, starts } = await switchRefused(caseContext, row.steps, row.arrange, { now: () => now });
      const result = resultOf(await pending);
      assert.deepEqual([result.outcome, result.startCode, starts().length], ["start-failed", row.startCode, row.starts]);
      assert.deepEqual(records, Array.from({ length: row.starts }, () => "finished"));
    });
  }
});

void test("a relaunch with no answer is not repeated", async (context) => {
  const { target, pending, starts } = await switchRefused(context, [{ kind: "unknown" }]);
  await until(() => starts().length === 1, "the relaunch");
  target.timers.fireAll();
  assert.deepEqual([resultOf(await pending).outcome, starts().length], ["start-unconfirmed", 1]);
});

void test("a repeated relaunch with no answer or an error ends unconfirmed, with no third attempt", async (context) => {
  for (const lost of ["no answer", "an error"] as const) {
    await context.test(lost, async (caseContext) => {
      const { target, pending, starts } = await switchRefused(caseContext, [FENCED, { kind: "unknown" }],
        (world) => { if (lost === "an error") world.port.throwOnStart = 2; });
      await until(() => starts().length === 2, "the second relaunch");
      target.timers.fireAll();
      assert.deepEqual([resultOf(await pending).outcome, starts().length], ["start-unconfirmed", 2]);
    });
  }
});

void test("each attempt gets what is left of the start wait, and a repeat a minimum", async (context) => {
  let now = 0;
  const { target, pending } = await switchRefused(context, [FENCED, { kind: "refused", code: "session-live" }],
    (world) => { world.port.paneEmpty = () => { now = 5_000; return Promise.resolve(true); }; }, { now: () => now });
  await pending;
  assert.deepEqual(target.port.startLimits,
    [{ leftMs: WAITS.startWaitMs, minimumMs: 0 }, { leftMs: WAITS.startWaitMs - 5_000, minimumMs: RELAUNCH_REPEAT_MIN_MS }]);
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

void test("a Gemini switch refuses a pane that an open saved switch holds", async () => {
  const target = geminiWorld();
  target.feed.holding = PANE;
  assert.equal(errorOf(await target.switchMode()).message, "A switch is already open");
  assert.deepEqual(target.port.calls, []);
});

void test("after a save the page is told success or one plain line", () => {
  const stoppedBy = (reason: string, detail?: string) => switchAnswer({ kind: "stopped", reason,
    ...(detail === undefined ? {} : { detail }) } as Parameters<typeof switchAnswer>[0]);
  const rows: readonly (readonly [string, string | undefined, string])[] = [
    ["left", undefined, "saved"], ["end-unconfirmed", undefined, "saved"],
    ["unsent-text", undefined, "unsent-text"], ["wrap-up-timeout", undefined, "wrap-up-timeout"],
    ["operator-required", undefined, "operator-required"], ["gone", undefined, "gone"],
    ["connection-lost", undefined, "Machine disconnected"], ["not-saved", undefined, "Switch not saved"],
    ["not-saved", "A switch is already open", "A switch is already open"],
    ["screen-unread", undefined, "Input box unreadable"], ["write-failed", "busy", "Could not message the agent"],
    ["paid-key", undefined, "Paid key unavailable"], ["paid-key", "Paid key changed.", "Paid key changed."],
    ["end-refused", undefined, "Could not end Claude"], ["switch-closed", undefined, "Switch cancelled"],
    ["held", undefined, "Source held for move"], ["failed", undefined, "Switch failed"],
  ];
  for (const [reason, detail, told] of rows) {
    const answer = stoppedBy(reason, detail);
    assert.equal(answer.kind === "unavailable" ? answer.words : answer.kind, told, reason);
  }
});

void test("a restart the move refuses leaves the running agent alone", async () => {
  const target = world({ snapshot: claudeAgent({ agent_status: "working", permission_mode: "default" }), gatewayStartRefusal: () => "Gateways are moving" });
  let answer: ServerMessage | undefined;
  void target.handler.handle(restartMessage({ permissionMode: "bypass" }), OPERATOR, "operator", operatorCurrent).then(reply => { answer = reply; });
  await until(() => answer !== undefined || target.port.calls.length > 0, "the refusal or a first write");
  assert.deepEqual(target.port.calls, []);
  assert.equal(errorOf(answer!).message, "Gateways are moving");
});

void test("a move that opens during the wrap-up refuses the switch before the stop", async () => {
  let asked = 0;
  const target = world({ snapshot: agent({ agent_status: "working" }), gatewayStartRefusal: () => ++asked === 1 ? undefined : "Gateways are moving" });
  const pending = target.handler.handle(restartMessage(), OPERATOR, "operator", operatorCurrent);
  await until(() => hasWrite(target.port, "prompt"), "the wrap-up prompt");
  target.feed.apply(agent({ agent_status: "done", state_change_seq: 12 }));
  target.feed.roster();
  await new Promise((resolve) => setImmediate(resolve));
  target.feed.roster();
  await until(() => asked > 1 || hasWrite(target.port, "keys"), "the second question or a stop");
  const answer = await pending;
  assert.equal(errorOf(answer).message, "Gateways are moving");
  assert.equal(hasWrite(target.port, "keys"), false);
});
