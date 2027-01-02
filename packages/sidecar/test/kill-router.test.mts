import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import type { AgentKillMessage, AgentRole, ServerMessage } from "@cairn/contract";
import { FeedConsumer } from "../src/feed/index.ts";
import { LeaseRegistry, occurrenceLeaseKey } from "../src/lease/index.ts";
import { SessionKillHandler } from "../src/kill/index.ts";
import type { OrchestratorStop } from "../src/kill/agent-permission.ts";
import { FeedLeaseRouterController } from "../src/router/index.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { addCrewByDirector, countingCrews, crewTakenOff, DIRECTED_CREWS_SCHEMA, setCrewByOperator } from "../src/directed-crews.ts";
import {
  acceptClose,
  FakeKillPort,
  KILL_DEADLINE_MS,
  ManualClock,
  NODE_ID,
  OTHER_NODE_ID,
  rawAgent,
  ScriptedFeedSource,
  unannouncedAgent,
  type CloseBehaviour,
} from "./kill-harness.mts";

const OWNER = "kill-owner";

type RouterFixture = Readonly<{
  consumer: FeedConsumer;
  leases: LeaseRegistry;
  controller: FeedLeaseRouterController;
  clock: ManualClock;
  port: FakeKillPort;
  source: ScriptedFeedSource;
  killAgent(context: RouterHandlerContext, requestId: string, epoch: number,
    stop?: Pick<AgentKillMessage, "callerPaneId" | "callerScope" | "withLanesLeft" | "takeover">): Promise<void>;
  close(): void;
}>;

function makeContext(ownerId: string, messages: ServerMessage[]): RouterHandlerContext {
  return {
    ownerId,
    inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS,
    nodeIdDefault: NODE_ID,
    version: 6,
    peerCapabilities: [],
    send: (message) => messages.push(message),
    sendWithCompletion: () => Promise.resolve(),
    terminate: () => undefined,
  };
}

function createRouterFixture(behaviours: readonly CloseBehaviour[] = [], agents = [rawAgent("a")],
  orchestratorStop?: OrchestratorStop, diagnostics: (value: unknown) => void = () => undefined,
  other?: ScriptedFeedSource): RouterFixture {
  const source = new ScriptedFeedSource(NODE_ID);
  const consumer = new FeedConsumer([source, ...(other === undefined ? [] : [other])], { heartbeatSilenceMs: 60_000 });
  const leases = new LeaseRegistry({ ttlMs: 60_000 });
  const clock = new ManualClock();
  const port = new FakeKillPort(behaviours, acceptClose);
  const killHandler = new SessionKillHandler({
    feed: consumer,
    leases,
    port,
    deadlineMs: KILL_DEADLINE_MS,
    clock: clock.now,
    timer: clock.schedule,
  });
  const controller = new FeedLeaseRouterController(consumer, leases, diagnostics, {
    killHandler,
    ...(orchestratorStop === undefined ? {} : { orchestratorStop }),
  });
  source.open(1);
  source.list(agents);
  const dispositionTable = controller.createDispositionTable();
  const killDisposition = dispositionTable["agent.kill"];
  if (killDisposition.kind !== "handler") {
    throw new Error("agent.kill must be a handler disposition");
  }
  return {
    consumer,
    leases,
    controller,
    clock,
    port,
    source,
    killAgent: async (context, requestId, epoch, stop) => {
      const record = consumer.lookupKillTarget(NODE_ID, "terminal-a");
      if (record === undefined) {
        throw new Error("the fixture agent is missing");
      }
      const sessionId = record.sessionId ?? occurrenceLeaseKey(NODE_ID, record.occurrenceId).sessionId;
      await killDisposition.handle({
        type: "agent.kill",
        requestId,
        nodeId: NODE_ID,
        sessionId,
        agentId: "terminal-a",
        occurrenceId: record.occurrenceId,
        paneId: record.paneId,
        epoch,
        ...stop,
      }, context);
    },
    close: () => {
      leases.disconnect(OWNER);
      controller.close();
      consumer.close();
    },
  };
}

function claim(fixture: RouterFixture): number {
  const record = fixture.consumer.lookupKillTarget(NODE_ID, "terminal-a");
  const sessionId = record === undefined ? "session-a"
    : record.sessionId ?? occurrenceLeaseKey(NODE_ID, record.occurrenceId).sessionId;
  const granted = fixture.leases.claim(
    { nodeId: NODE_ID, sessionId },
    OWNER,
    "claim-a",
  );
  if (granted.type !== "lease.granted") {
    throw new Error("the claim was rejected");
  }
  return granted.epoch;
}

function stalledCount(messages: readonly ServerMessage[]): number {
  return messages.filter((message) => message.type === "agent.kill.stalled").length;
}

void test("a stalled report reaches the connection that asked, and only while it is open", async () => {
  // Test contract corrected because: an owner id now carries several connections at once, so a
  // second connection on the same id no longer ends the first. What must still hold is that a
  // report never reaches a connection that did not ask for the kill, and never reaches a closed
  // one, so the second connection is opened and the asking one is closed.
  // Red: resolve the report by ownerId at send time and the sibling connection receives a report
  // for a kill it never requested.
  const fixture = createRouterFixture();
  try {
    const originalMessages: ServerMessage[] = [];
    const siblingMessages: ServerMessage[] = [];
    const originalContext = makeContext(OWNER, originalMessages);
    fixture.controller.openConnection(originalContext);
    const epoch = claim(fixture);
    await fixture.killAgent(originalContext, "kill-across-contexts", epoch);
    const acknowledgedType = originalMessages.at(-1)?.type;
    assert.equal(acknowledgedType, "agent.kill.ack");

    const siblingContext = makeContext(OWNER, siblingMessages);
    fixture.controller.openConnection(siblingContext);
    fixture.controller.closeConnection(originalContext);
    fixture.clock.advance(KILL_DEADLINE_MS);

    assert.equal(stalledCount(siblingMessages), 0, "a sibling connection received another connection's report");
    assert.equal(stalledCount(originalMessages), 0, "the report was sent on a connection that has closed");
  } finally {
    fixture.close();
  }
});

void test("the same wait still reports when its own connection is the current one", async () => {
  // The control for the case above: without the replacement, exactly one report must arrive, or
  // the guard would be indistinguishable from a send that never happens.
  const fixture = createRouterFixture();
  try {
    const messages: ServerMessage[] = [];
    const context = makeContext(OWNER, messages);
    fixture.controller.openConnection(context);
    const epoch = claim(fixture);
    await fixture.killAgent(context, "kill-same-context", epoch);
    assert.equal(messages.at(-1)?.type, "agent.kill.ack");

    fixture.clock.advance(KILL_DEADLINE_MS);
    assert.equal(stalledCount(messages), 1);
    const report = messages.at(-1);
    if (report?.type !== "agent.kill.stalled") {
      assert.fail("expected a stalled report");
    }
    assert.equal(report.requestId, "kill-same-context");
    assert.equal(report.evidence, "departure-timeout");
  } finally {
    fixture.close();
  }
});

void test("a bare agent kill cannot close an orchestrator even with its lease", async context => {
  const fixture = createRouterFixture([], [rawAgent("a", { role: "orchestrator" })]);
  context.after(fixture.close);
  const messages: ServerMessage[] = [];
  const lane = { ...makeContext(OWNER, messages), inputOrigin: "automation" as const, laneNodeId: NODE_ID,
    laneAskOwner: OWNER, revoked: new AbortController().signal, laneCredentialCurrent: () => true };
  fixture.controller.openConnection(lane);
  await fixture.killAgent(lane, "bare-kill", claim(fixture));
  assert.equal(fixture.port.writeCount, 0);
  assert.equal(messages.at(-1)?.type, "error");
});

const directorRef = { kind: "session", node: NODE_ID, value: JSON.stringify(["claude", "session-director"]) } as const;
const namedDirector = { ref: directorRef, label: "cairn-director", updatedAt: "2026-12-29T00:00:00.000Z" };
const directorRow = rawAgent("director", { name: namedDirector.label });
const crewRow = rawAgent("crew", { name: "own-orch", role: "orchestrator" });
const targetRow = rawAgent("a", { name: "crew-leader", role: "orchestrator" });
const childRow = rawAgent("child", { name: "live-lane", parent_agent_id: targetRow.terminal_id });

function assertStopOutcome(fixture: RouterFixture, answer: ServerMessage | undefined, diagnostics: readonly unknown[],
  options: { reason?: string | undefined; operator: boolean; lane: boolean; unknown: boolean; child: boolean;
    daemonError?: "refused" | "failed" | undefined; withLanesLeft: boolean; auditRefusal: boolean }): void {
  if (options.daemonError !== undefined) {
    const code = options.daemonError === "refused" ? "kill-refused-by-daemon" : "kill-not-sent";
    assert.ok(answer?.type === "error");
    assert.equal(answer.code, code);
    assertAudit(diagnostics, { code, cause: answer.message, withLanesLeft: options.withLanesLeft });
    return;
  }
  if (options.reason !== undefined) {
    assert.deepEqual(answer, { type: "error", code: "unauthorized", requestId: "orchestrator-stop", message: options.reason });
    assert.equal(fixture.port.writeCount, 0);
    if (options.auditRefusal) assertAudit(diagnostics, { code: "unauthorized", cause: options.reason, withLanesLeft: options.withLanesLeft });
    return;
  }
  assert.equal(answer?.type, "agent.kill.ack");
  assert.equal(fixture.port.writeCount, 1);
  if (!options.operator && !options.lane) {
    assertAudit(diagnostics, { daemonResult: options.unknown ? "unknown" : "accepted",
      withLanesLeft: options.withLanesLeft, ...(options.unknown ? { cause: "reply lost" } : {}) });
  }
  if (options.child) assert.ok(fixture.consumer.lookupKillTarget(NODE_ID, childRow.terminal_id));
}

function assertAudit(diagnostics: readonly unknown[], fields: object): void {
  const audit = diagnostics.find(value => typeof value === "string" && value.includes('"action":"orchestrator-stop"'));
  assert.equal(typeof audit, "string");
  const record = JSON.parse(String(audit)) as Record<string, unknown>;
  for (const [key, expected] of Object.entries({ actor: namedDirector.label, ...fields })) assert.equal(record[key], expected, key);
}

function assertCrewStopAudit(diagnostics: readonly unknown[], role: AgentRole | undefined,
  answer: ServerMessage | undefined, actor: string | null): void {
  const action = role === "orchestrator" ? "orchestrator-stop" : "lane-stop";
  const entry = diagnostics.find(value => typeof value === "string" && value.includes(`"action":"${action}"`));
  assert.equal(typeof entry, "string");
  const audit = JSON.parse(String(entry)) as Record<string, unknown>;
  assert.equal(audit.actor, actor);
  if (answer?.type === "error") assert.deepEqual([audit.code, audit.cause], [answer.code, answer.message]);
  else assert.equal(audit.daemonResult, "accepted");
}

function expectedCrewStopActor(pane: string | undefined, target: ReturnType<typeof rawAgent>): string | null {
  return [directorRow, crewRow, target].find(agent => agent.pane_id === pane)?.name ?? null;
}

function saveCrewRole(identities: SenderIdentityStore, startedId: string | undefined, downgraded: boolean): typeof crewRow {
  const ref = startedId === undefined ? { ...directorRef, value: JSON.stringify(["claude", "session-crew"]) }
    : { kind: "cairn" as const, node: NODE_ID, value: startedId };
  identities.setRole(ref, downgraded ? "lane" : "orchestrator");
  return startedId === undefined ? crewRow : { ...crewRow, cairn_agent_id: startedId, cairn_agent_id_status: "bound" };
}

async function routeStop(fixture: RouterFixture, options: {
  operator: boolean; lane: boolean; crewStop: boolean; pane: string | undefined; withLanesLeft: boolean;
}): Promise<ServerMessage | undefined> {
  const messages: ServerMessage[] = [];
  const operator = { ...makeContext(OWNER, messages), browserSocket: options.operator };
  const connection = options.operator ? operator : { ...operator, inputOrigin: "automation" as const, laneNodeId: NODE_ID,
    laneAskOwner: OWNER, revoked: new AbortController().signal, laneCredentialCurrent: () => true };
  fixture.controller.openConnection(connection);
  await fixture.killAgent(connection, "orchestrator-stop", claim(fixture), options.operator || options.lane ? undefined
    : { callerPaneId: options.pane, callerScope: options.crewStop ? "crew" : undefined,
      withLanesLeft: options.withLanesLeft, takeover: true });
  return messages.at(-1);
}

function closeForTest(close: Parameters<CloseBehaviour>[0],
  outcome: "refused" | "failed" | "unknown" | undefined): ReturnType<CloseBehaviour> {
  switch (outcome) {
    case "refused": return close.attemptWrite() ?? { kind: "refused", daemonCode: "refused", message: "close refused" };
    case "failed": return { kind: "failed", message: "socket closed" };
    case "unknown": return close.attemptWrite() ?? { kind: "unknown", message: "reply lost" };
    default: return acceptClose(close);
  }
}

function saveTargetRole(identities: SenderIdentityStore, target: ReturnType<typeof rawAgent>, clearRole: boolean,
  registration?: "orchestrator" | "director") {
  const ref = target.cairn_agent_id
    ? { kind: "cairn" as const, node: NODE_ID, value: target.cairn_agent_id }
    : { ...directorRef, value: JSON.stringify(["claude", "session-a"]) };
  identities.clearRole(ref);
  if (target.role !== undefined && !clearRole) identities.setRole(ref, target.role);
  const cairnRef = { kind: "cairn" as const, node: NODE_ID, value: "unproven-cairn-id" };
  if (registration === "orchestrator") identities.setRole(cairnRef, "orchestrator");
  return registration === "director" ? cairnRef : ref;
}

function testMachines(throws: boolean, missingStatus: boolean): string[] {
  if (throws) throw new Error("fleet read failed");
  return missingStatus ? [NODE_ID, OTHER_NODE_ID] : [NODE_ID];
}

function testDesignation(badDirector: boolean, isTarget: boolean, targetRef: typeof namedDirector.ref | {
  kind: "cairn"; node: string; value: string;
}) {
  if (badDirector) throw new Error("director record unreadable");
  return isTarget ? { ...namedDirector, ref: targetRef } : namedDirector;
}

void test("the host limits orchestrator stops to the named director and its crews", async context => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-kill-router-"));
  const identities = new SenderIdentityStore({ path: join(directory, "identity.sqlite") });
  context.after(() => { identities.close(); rmSync(directory, { recursive: true, force: true }); });
  const fromDirector = { ...targetRow, cairn_agent_id: "cairn-start", cairn_agent_id_status: "bound" as const };
  const unproven = { ...rawAgent("a"), cairn_agent_id_status: "unproven" as const };
  const storeUnreadable = { ...rawAgent("a"), cairn_agent_id_status: "store-unreadable" as const };
  const unprovenSentence = `${PRODUCT_NAME} can't tell which agent this is. End it in its terminal, or use Kill in the app`;
  const crewLane = rawAgent("a", { role: "lane", name: "crew-lane", parent_agent_id: crewRow.terminal_id });
  const unparented = { ...crewLane, parent_agent_id: null };
  const unread = { ...crewLane, parent_links_unavailable: true };
  const started = { ...unparented, cairn_agent_id: fromDirector.cairn_agent_id, cairn_agent_id_status: "bound" as const };
  identities.recordDirectorStart(NODE_ID, fromDirector.cairn_agent_id, { ref: directorRef, name: namedDirector.label });

  const cases = [
    { target: { ...targetRow, name: crewRow.name }, ownCrew: true },
    { target: { ...targetRow, parent_agent_id: crewRow.terminal_id } },
    { target: fromDirector },
    { target: targetRow, reason: "you do not direct this orchestrator" },
    { target: targetRow, reason: "you do not direct this orchestrator", auditRefusal: true },
    { target: { ...targetRow, role: "director" as const }, reason: "cannot stop a director" },
    { target: targetRow, pane: targetRow.pane_id, reason: "cannot stop yourself" },
    { target: targetRow, pane: crewRow.pane_id, reason: "only the director named on the Operator asks page can do this" },
    { target: targetRow, badDirector: true, reason: "the director record could not be read" },
    { target: fromDirector, badCrews: true, reason: "the directed crew list could not be read" },
    { target: fromDirector, child: true, reason: `running lanes: live-lane on ${NODE_ID}` },
    { target: fromDirector, child: true, withLanesLeft: true },
    { target: fromDirector, unreadableParent: true, reason: `parent links unavailable: live-lane on ${NODE_ID}` },
    { target: fromDirector, unreadableParent: true, withLanesLeft: true },
    { target: fromDirector, dispatchUnread: true, reason: `parent links unavailable: live-lane on ${NODE_ID}` },
    { target: fromDirector, dispatchUnread: true, withLanesLeft: true },
    { target: fromDirector, offline: true, reason: `agent list unavailable: ${OTHER_NODE_ID}` },
    { target: fromDirector, offline: true, withLanesLeft: true, reason: `agent list unavailable: ${OTHER_NODE_ID}` },
    { target: fromDirector, pending: true, reason: `agent list unavailable: ${OTHER_NODE_ID}` },
    { target: fromDirector, missingStatus: true, reason: `agent list unavailable: ${OTHER_NODE_ID}` },
    { target: fromDirector, missingStatus: true, withLanesLeft: true, reason: `agent list unavailable: ${OTHER_NODE_ID}` },
    { target: { ...targetRow, parent_agent_id: crewRow.terminal_id }, missingStatus: true, withLanesLeft: true,
      reason: `agent list unavailable: ${OTHER_NODE_ID}` },
    { target: { ...targetRow, parent_agent_id: crewRow.terminal_id }, crewDowngraded: true,
      reason: "you do not direct this orchestrator" },
    { target: fromDirector, rosterThrows: true, reason: "the fleet roster could not be checked" },
    { target: fromDirector, unknown: true },
    { target: fromDirector, daemonError: "refused", withLanesLeft: true },
    { target: fromDirector, daemonError: "failed" },
    { target: fromDirector, callerBecomesTerminal: true, reason: "Operator sign-in required" },
    { target: fromDirector, losesCrews: true, reason: "the directed crew list could not be read" },
    { target: targetRow, operator: true },
    { target: rawAgent("a"), lane: true, offline: true },
    { target: rawAgent("a"), lane: true, isDesignatedDirector: true, reason: "cannot stop a director" },
    { target: unproven, lane: true, cairnRegistration: "orchestrator", reason: unprovenSentence },
    { target: unproven, lane: true, cairnRegistration: "director", reason: unprovenSentence },
    { target: storeUnreadable, lane: true, cairnRegistration: "orchestrator", reason: "the role record could not be read" },
    { target: fromDirector, clearRole: true, reason: "the target is no longer an orchestrator" },
    { target: rawAgent("a", { name: "old-orch" }), lane: true, reason: "run cairn director role set old-orch first" },
    { target: rawAgent("a"), lane: true, child: true, reason: "run cairn director role set agent-a first" },
    { target: rawAgent("a"), lane: true, badRole: true, reason: "the role record could not be read" },
    { target: crewLane, crewStop: true },
    { target: { ...unparented, parent_agent_id: directorRow.terminal_id }, crewStop: true },
    { target: { ...started, parent_links_unavailable: true }, crewStop: true, reason: `parent links unavailable: crew-lane on ${NODE_ID}` },
    { target: crewLane, crewStop: true, startedCrew: true, unrelatedCrew: true },
    { target: crewLane, crewStop: true, unrelatedCrew: true, reason: "you do not direct this agent" },
    { target: unparented, crewStop: true, reason: "you do not direct this agent" },
    { target: unread, crewStop: true, reason: `parent links unavailable: crew-lane on ${NODE_ID}` },
    { target: unread, crewStop: true, offline: true, reason: `agent list unavailable: ${OTHER_NODE_ID}` },
    { target: crewLane, crewStop: true, crewDowngraded: true, reason: "you do not direct this agent" },
    { target: crewLane, crewStop: true, pane: crewRow.pane_id, reason: "only the director named on the Operator asks page can do this" },
    { target: crewLane, crewStop: true, pane: undefined, reason: "only the named director can stop a crew agent" },
    { target: crewLane, crewStop: true, pane: crewLane.pane_id, reason: "cannot stop yourself" },
    { target: { ...crewLane, role: "director" as const }, crewStop: true, reason: "cannot stop a director" },
    { target: crewLane, crewStop: true, isDesignatedDirector: true, reason: "cannot stop a director" },
    { target: { ...crewLane, name: "another-director" }, crewStop: true, reason: "cannot stop a director" },
    { target: crewLane, crewStop: true, child: true, reason: "run cairn director role set crew-lane first" },
    { target: { ...crewLane, name: "old-orch", role: undefined }, crewStop: true, reason: "run cairn director role set old-orch first" },
    { target: crewLane, crewStop: true, withLanesLeft: true, reason: "--with-lanes-left requires an orchestrator" },
    { target: crewLane, crewStop: true, losesCrewBeforeWrite: true, reason: "you do not direct this agent" },
    { target: fromDirector, crewStop: true, child: true, reason: `running lanes: live-lane on ${NODE_ID}` },
  ] as const;
  for (const entry of cases) {
    const options = { ownCrew: false, operator: false, pane: directorRow.pane_id, lane: false, badDirector: false,
      crewStop: false, startedCrew: false, unrelatedCrew: false, losesCrewBeforeWrite: false,
      badCrews: false, losesCrews: false, child: false, withLanesLeft: false, unreadableParent: false, offline: false,
      pending: false, unknown: false, badRole: false, callerBecomesTerminal: false, reason: undefined,
      dispatchUnread: false, missingStatus: false, isDesignatedDirector: false, clearRole: false,
      daemonError: undefined, crewDowngraded: false, rosterThrows: false, auditRefusal: false, cairnRegistration: undefined, ...entry };
    const targetRef = saveTargetRole(identities, options.target, options.clearRole, options.cairnRegistration);
    const crew = saveCrewRole(identities, options.startedCrew ? fromDirector.cairn_agent_id : undefined, options.crewDowngraded);
    let unavailable = options.badCrews;
    let directed = !options.unrelatedCrew;
    let protectedCaller = false;
    const diagnostics: unknown[] = [];
    const other = options.offline || options.pending ? new ScriptedFeedSource(OTHER_NODE_ID) : undefined;
    const fixture = createRouterFixture([close => {
      if (options.losesCrews) unavailable = true;
      if (options.losesCrewBeforeWrite) directed = false;
      if (options.callerBecomesTerminal) protectedCaller = true;
      return closeForTest(close, options.unknown ? "unknown" : options.daemonError);
    }], [options.target, directorRow, ...(options.ownCrew ? [] : [crew]),
      ...(options.child || options.unreadableParent || options.dispatchUnread ? [{ ...childRow,
        parent_agent_id: options.dispatchUnread ? null : childRow.parent_agent_id,
        dispatch_roster_unavailable: options.dispatchUnread, parent_links_unavailable: options.unreadableParent }] : [])], {
      machines: () => testMachines(options.rosterThrows, options.missingStatus),
      identities: {
        resolvePaneIdentity: identities.resolvePaneIdentity.bind(identities),
        startedByDirector: identities.startedByDirector.bind(identities),
        storedRoleForStop: refs => {
          if (options.badRole) throw new Error("role record unreadable");
          return identities.storedRoleForStop(refs);
        },
      },
      asks: {
        readDirectorDesignation: () => testDesignation(options.badDirector,
          options.isDesignatedDirector || options.cairnRegistration === "director", targetRef),
        readDirectedCrews: () => {
          if (unavailable) throw new Error("crew list unreadable");
          return directed ? ["own-orch"] : [];
        },
        crewTakenOff: () => false,
      },
    }, value => diagnostics.push(value), other);
    fixture.controller.useTerminalProtection({
      feedView: (_connection, deliver) => ({ deliver: (_node, message) => deliver(message), close: () => undefined }),
      hidesLease: () => false,
      requestRefusal: message => protectedCaller && message.type === "agent.kill" && message.callerPaneId === directorRow.pane_id
        ? { code: "unauthorized", message: "Operator sign-in required" } : undefined,
    });
    if (options.pending) other?.open(1);
    try {
      const result = await routeStop(fixture, options);
      assertStopOutcome(fixture, result, diagnostics, { ...options, lane: options.lane || options.crewStop });
      if (options.crewStop) assertCrewStopAudit(diagnostics, options.target.role, result, expectedCrewStopActor(options.pane, options.target));
    } finally {
      fixture.close();
    }
  }
});

void test("crew lane stops refuse an offline feed or unreadable child at admission and before the write", async context => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-crew-stop-fleet-"));
  const identities = new SenderIdentityStore({ path: join(directory, "identity.sqlite") });
  context.after(() => { identities.close(); rmSync(directory, { recursive: true, force: true }); });
  const target = rawAgent("a", { role: "lane", cairn_agent_id: "director-start", cairn_agent_id_status: "bound" });
  saveTargetRole(identities, target, false);
  identities.recordDirectorStart(NODE_ID, "director-start", { ref: directorRef, name: namedDirector.label });
  const stop = { operator: false, lane: false, crewStop: true, pane: directorRow.pane_id, withLanesLeft: false };
  const ports = { identities, asks: { readDirectorDesignation: () => namedDirector, readDirectedCrews: () => [],
    crewTakenOff: () => false } };
  for (const beforeWrite of [false, true]) {
    for (const offline of [false, true]) {
      await context.test(`${beforeWrite ? "before write" : "at admission"}: ${offline ? "offline" : "unreadable child"}`, async subtest => {
        const remote = new ScriptedFeedSource(OTHER_NODE_ID);
        const roster = [target, directorRow];
        const unreadable = { ...childRow, parent_links_unavailable: true };
        const diagnostics: unknown[] = [];
        const loseEvidence = () => {
          if (offline) remote.close("fixture offline");
          else fixture.source.list([...roster, unreadable]);
        };
        const fixture = createRouterFixture([close => { loseEvidence(); return acceptClose(close); }], roster, ports, value => diagnostics.push(value), remote);
        subtest.after(fixture.close);
        remote.open(1);
        remote.list([]);
        if (!beforeWrite) loseEvidence();
        const answer = await routeStop(fixture, stop);
        const reason = offline ? `agent list unavailable: ${OTHER_NODE_ID}` : `parent links unavailable: live-lane on ${NODE_ID}`;
        assert.partialDeepStrictEqual(answer, { type: "error", code: "unauthorized", message: reason });
        assert.equal(fixture.port.writeCount, 0);
        assertCrewStopAudit(diagnostics, "lane", answer, namedDirector.label);
      });
    }
  }
});

void test("a named director gets registration instructions for a listed name-only crew leader", async context => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-crew-stop-role-"));
  const identities = new SenderIdentityStore({ path: join(directory, "identity.sqlite") });
  context.after(() => { identities.close(); rmSync(directory, { recursive: true, force: true }); });
  const target = rawAgent("a", { name: crewRow.name });
  const ports = { identities, asks: { readDirectorDesignation: () => namedDirector,
    readDirectedCrews: () => [crewRow.name!], crewTakenOff: () => false } };
  const fixture = createRouterFixture([], [target, directorRow], ports);
  context.after(fixture.close);
  const answer = await routeStop(fixture, { operator: false, lane: false, crewStop: true, pane: directorRow.pane_id, withLanesLeft: false });
  assert.partialDeepStrictEqual(answer, { type: "error", code: "unauthorized", message: "run cairn director role set own-orch first" });
  assert.equal(fixture.port.writeCount, 0);
});

void test("operator crew removal overrides start records until the operator restores the crew", async context => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-crew-stop-removed-"));
  const identities = new SenderIdentityStore({ path: join(directory, "identity.sqlite") });
  const db = new DatabaseSync(":memory:");
  db.exec(DIRECTED_CREWS_SCHEMA);
  context.after(() => { db.close(); identities.close(); rmSync(directory, { recursive: true, force: true }); });
  const startedId = "crew-start";
  const crewRef = { kind: "cairn", node: NODE_ID, value: startedId } as const;
  const holders = () => [[crewRef]];
  const configured = [crewRow.name!];
  identities.recordDirectorStart(NODE_ID, startedId, { ref: directorRef, name: namedDirector.label });
  for (const crewStop of [false, true]) {
    const target = crewStop ? rawAgent("a", { name: "crew-lane", role: "lane", parent_agent_id: crewRow.terminal_id })
      : { ...targetRow, name: crewRow.name, cairn_agent_id: startedId, cairn_agent_id_status: "bound" as const };
    saveTargetRole(identities, target, false);
    const crew = saveCrewRole(identities, startedId, false);
    for (const directed of [false, true]) {
      await context.test(`${crewStop ? "lane" : "orchestrator"}: ${directed ? "restored" : "removed"}`, async subtest => {
        setCrewByOperator(db, configured, crewRow.name!, directed, holders);
        const ports = { identities, asks: { readDirectorDesignation: () => namedDirector,
          readDirectedCrews: () => countingCrews(db, configured, holders),
          crewTakenOff: (agents: Parameters<typeof crewTakenOff>[1]) => crewTakenOff(db, agents) } };
        const fixture = createRouterFixture([], [target, directorRow, ...(crewStop ? [crew] : [])], ports);
        subtest.after(fixture.close);
        const answer = await routeStop(fixture, { operator: false, lane: false, crewStop, pane: directorRow.pane_id, withLanesLeft: false });
        assert.equal(answer?.type, directed ? "agent.kill.ack" : "error", JSON.stringify({ crewStop, directed, answer }));
        assert.equal(fixture.port.writeCount, directed ? 1 : 0);
      });
    }
  }
});

void test("restoring a crew clears removal marks under its old alias", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(DIRECTED_CREWS_SCHEMA);
    const ref = { kind: "cairn", node: NODE_ID, value: "renamed-crew" } as const;
    const refs = [ref];
    const configured = ["old-orch"];
    assert.equal(addCrewByDirector(db, configured, "new-orch", namedDirector.label, refs).outcome, "done");
    setCrewByOperator(db, configured, "old-orch", false, () => [refs]);
    const current = { name: "new-orch", refs };
    assert.equal(crewTakenOff(db, [current]), true);
    setCrewByOperator(db, configured, "new-orch", true, () => [refs]);
    assert.equal(crewTakenOff(db, [current]), false);
  } finally { db.close(); }
});

void test("restoring a reused or offline name preserves the removed crew's other alias", async context => {
  const previousRefs = [{ kind: "cairn", node: NODE_ID, value: "renamed-crew" }] as const;
  const currentRefs = [{ kind: "cairn", node: NODE_ID, value: "new-crew" }] as const;
  for (const live of [true, false]) {
    await context.test(live ? "reused name" : "offline name", subtest => {
      const db = new DatabaseSync(":memory:");
      subtest.after(() => db.close());
      db.exec(DIRECTED_CREWS_SCHEMA);
      for (const name of ["old-orch", "new-orch"]) {
        assert.equal(addCrewByDirector(db, [], name, namedDirector.label, previousRefs).outcome, "done");
      }
      setCrewByOperator(db, [], "old-orch", false, () => []);
      assert.deepEqual(countingCrews(db, [], () => []), []);
      setCrewByOperator(db, [], "old-orch", true, () => live ? [currentRefs] : []);
      assert.equal(crewTakenOff(db, [{ name: "old-orch", refs: live ? currentRefs : [] }]), false);
      assert.equal(crewTakenOff(db, [{ name: "new-orch", refs: previousRefs }]), true);
    });
  }
});

function directorLaneStopFixture(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "cairn-departed-parent-"));
  const identities = new SenderIdentityStore({ path: join(directory, "identity.sqlite") });
  const db = new DatabaseSync(":memory:");
  db.exec(DIRECTED_CREWS_SCHEMA);
  context.after(() => { db.close(); identities.close(); rmSync(directory, { recursive: true, force: true }); });
  const startedId = "director-start";
  const lane = rawAgent("a", { role: "lane", cairn_agent_id: startedId, cairn_agent_id_status: "bound" });
  identities.recordDirectorStart(NODE_ID, startedId, { ref: directorRef, name: namedDirector.label });
  const ports = { identities, asks: { readDirectorDesignation: () => namedDirector, readDirectedCrews: () => [],
    crewTakenOff: (agents: Parameters<typeof crewTakenOff>[1]) => crewTakenOff(db, agents) } };
  const stop = { operator: false, lane: false, crewStop: true, pane: directorRow.pane_id, withLanesLeft: false };
  return { db, lane, ports, stop };
}

void test("restoring a reused or offline name preserves refs from its only removal mark", async context => {
  const removedCrew = { name: "new-orch", refs: [{ kind: "cairn", node: NODE_ID, value: "removed-crew" }] } as const;
  const newHolder = { name: "old-orch", refs: [{ kind: "cairn", node: NODE_ID, value: "new-holder" }] } as const;
  for (const scenario of ["single holder", "mixed refs", "offline"] as const) {
    await context.test(scenario, subtest => {
      const db = new DatabaseSync(":memory:");
      subtest.after(() => db.close());
      db.exec(DIRECTED_CREWS_SCHEMA);
      const holders = scenario === "mixed refs" ? [removedCrew.refs, newHolder.refs] : [removedCrew.refs];
      setCrewByOperator(db, [newHolder.name], newHolder.name, false, () => holders);
      setCrewByOperator(db, [], newHolder.name, true, () => scenario === "offline" ? [] : [newHolder.refs]);

      assert.equal(crewTakenOff(db, [newHolder]), false);
      assert.equal(crewTakenOff(db, [removedCrew]), true);
      assert.equal(addCrewByDirector(db, [], removedCrew.name, namedDirector.label, removedCrew.refs).outcome, "refused");
      setCrewByOperator(db, [], removedCrew.name, true, () => [removedCrew.refs]);
      assert.equal(crewTakenOff(db, [removedCrew]), false);
    });
  }
});

void test("unlisted live agents are included in running lane and parent link checks", async context => {
  const { lane, ports, stop } = directorLaneStopFixture(context);
  const hidden = unannouncedAgent("hidden");
  const orchestrator = { ...lane, role: "orchestrator" as const };
  const cases = [
    { name: "running lane", target: orchestrator, hidden: { ...hidden, parent_agent_id: orchestrator.terminal_id },
      reason: `running lanes: agent-hidden on ${NODE_ID}` },
    { name: "plain lane with child", target: lane, hidden: { ...hidden, parent_name: lane.name, parent_node: NODE_ID },
      reason: "run cairn director role set agent-a first", bare: true },
    { name: "unreadable link", target: orchestrator, hidden: { ...hidden, parent_links_unavailable: true },
      reason: `parent links unavailable: agent-hidden on ${NODE_ID}` },
    { name: "unreadable dispatch roster", target: lane, hidden: { ...hidden, dispatch_roster_unavailable: true },
      reason: `parent links unavailable: agent-hidden on ${NODE_ID}` },
    { name: "unresolved link", target: lane, hidden: { ...hidden, parent_name: "missing-orch", parent_node: NODE_ID },
      reason: `parent links unavailable: agent-hidden on ${NODE_ID}` },
    { name: "no link", target: lane, hidden, reason: undefined },
  ] as const;
  for (const scenario of cases) {
    await context.test(scenario.name, async subtest => {
      const { target, reason } = scenario;
      saveTargetRole(ports.identities, target, false);
      const fixture = createRouterFixture([], [target, directorRow, scenario.hidden], ports);
      subtest.after(fixture.close);
      assert.equal(fixture.consumer.getRoster().some(row => row.message.agentId === hidden.terminal_id), false);
      const answer = await routeStop(fixture, { ...stop, lane: "bare" in scenario, crewStop: target.role === "lane" });
      assert.deepEqual([answer?.type, fixture.port.writeCount], reason === undefined ? ["agent.kill.ack", 1] : ["error", 0]);
      if (reason !== undefined) assert.partialDeepStrictEqual(answer, { code: "unauthorized", message: reason });
    });
  }
});

void test("an unreadable live ancestor identity blocks a director-started lane stop", async context => {
  const { db, lane, ports, stop } = directorLaneStopFixture(context);
  const removed = { kind: "cairn", node: NODE_ID, value: "removed-crew" } as const;
  const oldSession = { kind: "session", node: NODE_ID, value: JSON.stringify(["claude", "session-old-crew"]) } as const;
  ports.identities.setRole(removed, "orchestrator");
  setCrewByOperator(db, [], "old-orch", false, () => [[removed, oldSession]]);

  for (const status of ["unproven", "store-unreadable"] as const) {
    await context.test(status, async subtest => {
      const parent = rawAgent("new-crew", { name: "team-lead", cairn_agent_id_status: status });
      const target = { ...lane, parent_name: parent.name, parent_node: NODE_ID };
      const fixture = createRouterFixture([], [target, directorRow, parent], ports);
      subtest.after(fixture.close);
      const answer = await routeStop(fixture, stop);
      assert.deepEqual([answer?.type, fixture.port.writeCount], ["error", 0]);
      const expected = status === "unproven"
        ? `${PRODUCT_NAME} can't tell which agent parent team-lead on ${NODE_ID} is`
        : "the role record could not be read";
      assert.partialDeepStrictEqual(answer, { code: "unauthorized", message: expected });
    });
  }
});

void test("departed Cairn, session and name parents still carry the operator's removal veto", async context => {
  const { db, lane, ports, stop } = directorLaneStopFixture(context);
  const parent = rawAgent("departed", { name: "gone-orch", cairn_agent_id: "gone", cairn_agent_id_status: "bound" });
  const cairn = { kind: "cairn", node: NODE_ID, value: "gone" } as const;
  const session = { kind: "session", node: NODE_ID, value: JSON.stringify(["claude", "session-departed"]) } as const;
  for (const kind of ["cairn", "session", "name"] as const) {
    await context.test(kind, async subtest => {
      const target = { ...lane, ...(kind === "name" ? { parent_name: parent.name, parent_node: NODE_ID }
        : { parent_link: { ref: kind === "cairn" ? cairn : session, label: "gone-orch" } }) };
      for (const removed of [false, true]) {
        setCrewByOperator(db, [], "gone-orch", !removed, () => [[cairn, session]]);
        const fixture = createRouterFixture([], [target, directorRow, parent], ports);
        subtest.after(fixture.close);
        fixture.source.closePane(parent.pane_id);
        fixture.source.list([target, directorRow]);
        const answer = await routeStop(fixture, stop);
        if (removed) assert.partialDeepStrictEqual(answer, { type: "error", code: "unauthorized", message: "you do not direct this agent" });
        else assert.equal(answer?.type, "agent.kill.ack", JSON.stringify(answer));
        assert.equal(fixture.port.writeCount, removed ? 0 : 1);
      }
    });
  }
});

void test("a departed terminal ID alone cannot establish whether the parent was taken off", async context => {
  const { lane, ports, stop } = directorLaneStopFixture(context);
  const target = { ...lane, parent_agent_id: "terminal-departed", parent_label: "gone-orch" };
  const fixture = createRouterFixture([], [target, directorRow], ports);
  context.after(fixture.close);
  const answer = await routeStop(fixture, stop);
  assert.partialDeepStrictEqual(answer, { type: "error", code: "unauthorized", message: "you do not direct this agent" });
  assert.equal(fixture.port.writeCount, 0);
});

void test("a raw parent hidden from the fleet list blocks a stop until a fresh list proves departure", async context => {
  const { lane, ports, stop } = directorLaneStopFixture(context);
  const parent = { ...unannouncedAgent("hidden"), name: null, restored_name: "hidden-orch",
    cairn_agent_id: "hidden-cairn", cairn_agent_id_status: "unproven" as const };
  const target = { ...lane, parent_name: parent.restored_name, parent_node: NODE_ID };
  const fixture = createRouterFixture([], [target, directorRow, parent], ports);
  context.after(fixture.close);
  assert.equal(fixture.consumer.absenceProvenFor(NODE_ID), true);
  assert.equal(fixture.consumer.getRoster().some(row => row.message.agentId === parent.terminal_id), false);
  const answer = await routeStop(fixture, stop);
  assert.partialDeepStrictEqual(answer, { type: "error", code: "unauthorized", message: `parent links unavailable: agent-a on ${NODE_ID}` });
  assert.equal(fixture.port.writeCount, 0);
  const parentRefs = [
    { kind: "name", name: parent.restored_name },
    { kind: "id", id: parent.terminal_id },
    { kind: "session", id: JSON.stringify(["claude", "session-hidden"]) },
    { kind: "cairn", id: "hidden-cairn" },
    { kind: "cairn", id: "possibly-hidden-cairn" },
  ] as const;
  for (const ref of parentRefs) assert.equal(fixture.consumer.parentRefAbsent({ ...ref, node: NODE_ID }), false, JSON.stringify(ref));
  assert.equal(fixture.consumer.parentRefAbsent({ kind: "name", node: OTHER_NODE_ID, name: parent.restored_name }), false);
  fixture.source.closePane(parent.pane_id);
  fixture.source.list([target, directorRow]);
  for (const ref of parentRefs) assert.equal(fixture.consumer.parentRefAbsent({ ...ref, node: NODE_ID }), true, JSON.stringify(ref));
  assert.equal((await routeStop(fixture, stop))?.type, "agent.kill.ack");
  assert.equal(fixture.port.writeCount, 1);
});

void test("director stops respect fleet absence, settled ancestry and stable crew identity", async context => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-crew-stop-evidence-"));
  const identities = new SenderIdentityStore({ path: join(directory, "identity.sqlite") });
  const db = new DatabaseSync(":memory:");
  db.exec(DIRECTED_CREWS_SCHEMA);
  context.after(() => { db.close(); identities.close(); rmSync(directory, { recursive: true, force: true }); });
  const startId = "protected-start";
  const baseTarget = rawAgent("a", { role: "lane", cairn_agent_id: startId, cairn_agent_id_status: "bound" });
  identities.recordDirectorStart(NODE_ID, startId, { ref: directorRef, name: namedDirector.label });
  const parent = rawAgent("departed", { name: "gone-orch" });
  const parentLink = { parent_name: parent.name, parent_node: NODE_ID };
  const orphan = { ...childRow, ...parentLink };
  const configured: string[] = [];
  setCrewByOperator(db, configured, "old-orch", false, () => []);
  const ports = { identities, asks: { readDirectorDesignation: () => namedDirector,
    readDirectedCrews: () => configured,
    crewTakenOff: (agents: Parameters<typeof crewTakenOff>[1]) => crewTakenOff(db, agents) } };
  for (const scenario of [
    { name: "offline with lanes left", role: "orchestrator", offline: true, reason: `agent list unavailable: ${OTHER_NODE_ID}` },
    { name: "unreadable ancestry with lanes left", role: "orchestrator", unreadable: true, reason: `parent links unavailable: agent-a on ${NODE_ID}` },
    { name: "unproven replacement feed", role: "lane", replacement: true, reason: `agent list unavailable: ${OTHER_NODE_ID}` },
    { name: "orphaned target", role: "lane", orphaned: true },
    { name: "another orphan in the fleet", role: "lane", otherOrphan: true },
    { name: "lane reuses the name of a removed crew", role: "lane", reusedName: true },
  ] as const) {
    await context.test(scenario.name, async subtest => {
      const flags = { offline: false, unreadable: false, replacement: false, orphaned: false, otherOrphan: false, reusedName: false, reason: undefined, ...scenario };
      const target = { ...baseTarget, role: flags.role, ...(flags.orphaned ? parentLink : {}),
        ...(flags.unreadable ? { dispatch_roster_unavailable: true } : {}),
        ...(flags.reusedName ? { name: "old-orch" } : {}) };
      saveTargetRole(identities, target, false);
      const remote = new ScriptedFeedSource(OTHER_NODE_ID);
      const rows = [target, directorRow, ...(flags.otherOrphan ? [orphan] : [])];
      const fixture = createRouterFixture([], [...rows, parent], ports, undefined, remote);
      subtest.after(fixture.close);
      fixture.source.closePane(parent.pane_id);
      if (!flags.offline) {
        remote.open(1);
        remote.list([rawAgent("remote-lane")]);
      }
      if (flags.replacement) {
        fixture.consumer.evictSessionlessRecords(OTHER_NODE_ID);
        remote.list([]);
        assert.equal(fixture.consumer.getFeedStatuses().find(row => row.nodeId === OTHER_NODE_ID)?.message.rosterComplete, true);
        assert.equal(fixture.consumer.absenceProvenFor(OTHER_NODE_ID), false);
      }
      const answer = await routeStop(fixture, { operator: false, lane: false, crewStop: flags.role === "lane",
        pane: directorRow.pane_id, withLanesLeft: flags.role === "orchestrator" });
      if (flags.reason === undefined) assert.equal(answer?.type, "agent.kill.ack", JSON.stringify(answer));
      else assert.partialDeepStrictEqual(answer, { type: "error", code: "unauthorized", message: flags.reason });
      assert.equal(fixture.port.writeCount, flags.reason === undefined ? 1 : 0);
    });
  }
});

void test("unproven targets use a matching open start record for director stops and protect roles and parents", async context => {
  const directory = mkdtempSync(join(tmpdir(), "cairn-unproven-stop-"));
  const identities = new SenderIdentityStore({ path: join(directory, "identity.sqlite") });
  context.after(() => { identities.close(); rmSync(directory, { recursive: true, force: true }); });
  const crew = saveCrewRole(identities, undefined, false);
  const unprovenSentence = `${PRODUCT_NAME} can't tell which agent this is. End it in its terminal, or use Kill in the app`;
  const crewParentRef = { kind: "name" as const, node: NODE_ID, value: crew.name! };
  const otherParent = rawAgent("other", { name: "other-orch", role: "orchestrator" });
  const unprovenParent = rawAgent("parent", { name: "pending-orch", cairn_agent_id_status: "unproven" });
  const sessionless = (overrides: Partial<ReturnType<typeof rawAgent>> = {}) => rawAgent("a", {
    name: "stuck-lane", agent_session: null, cairn_agent_id: null, cairn_agent_id_status: "unproven", ...overrides,
  });
  const baseStart = { name: "stuck-lane", role: "lane" as const, parentAgentId: crew.terminal_id, parentRef: crewParentRef, cairnAgentId: "unproven-id" };
  const scenarios = [
    { title: "director stops unproven lane via start record", target: sessionless(), start: baseStart, crewStop: true },
    { title: "rebuilt before write refuses when start record ends", target: sessionless(), start: baseStart, crewStop: true, dropBeforeWrite: true, reason: unprovenSentence },
    { title: "unreadable start store logs and refuses", target: sessionless(), startThrows: true, crewStop: true, reason: "the start record could not be read" },
    { title: "store-unreadable ignores start record", target: sessionless({ cairn_agent_id_status: "store-unreadable" }), start: baseStart, crewStop: true, reason: "the role record could not be read" },
    { title: "stop without caller pane is refused", target: sessionless(), start: baseStart, lane: true, reason: "only the named director can stop an unconfirmed agent" },
    { title: "non-director caller is refused", target: sessionless(), start: baseStart, crewStop: true, pane: crew.pane_id, reason: "only the director named on the Operator asks page can do this" },
    { title: "listed parent wins over start record", target: sessionless({ parent_name: otherParent.name, parent_node: NODE_ID }), start: baseStart, crewStop: true, reason: "you do not direct this agent" },
    { title: "parentLinksUnavailable blocks filled parent", target: sessionless({ parent_links_unavailable: true }), start: baseStart, crewStop: true, reason: `parent links unavailable: stuck-lane on ${NODE_ID}` },
    { title: "parentRosterUnread blocks filled parent", target: sessionless({ dispatch_roster_unavailable: true }), start: baseStart, crewStop: true, reason: `parent links unavailable: stuck-lane on ${NODE_ID}` },
    { title: "saved director role overrides record role", target: sessionless(), start: baseStart, savedRole: "director" as const, crewStop: true, reason: "cannot stop a director" },
    { title: "saved lane role overrides record orchestrator role", target: sessionless(), start: { ...baseStart, role: "orchestrator" as const }, savedRole: "lane" as const, crewStop: true },
    { title: "record orchestrator role blocks bare kill", target: sessionless(), start: { ...baseStart, role: "orchestrator" as const }, lane: true, reason: "only the named director can stop an orchestrator" },
    { title: "record orchestrator role enforces running lanes", target: sessionless(), start: { ...baseStart, role: "orchestrator" as const }, crewStop: true, child: true, reason: `running lanes: live-lane on ${NODE_ID}` },
    { title: "unproven parent is refused and named", target: sessionless(), start: { ...baseStart, parentRef: { kind: "name" as const, node: NODE_ID, value: unprovenParent.name! } }, crewStop: true, reason: `${PRODUCT_NAME} can't tell which agent parent pending-orch on ${NODE_ID} is` },
  ] as const;
  for (const scenario of scenarios) {
    await context.test(scenario.title, async subtest => {
      const options = { crewStop: false, lane: false, pane: directorRow.pane_id, child: false, dropBeforeWrite: false,
        startThrows: false, start: undefined, savedRole: undefined, reason: undefined, ...scenario };
      const cairnRef = { kind: "cairn" as const, node: NODE_ID, value: baseStart.cairnAgentId };
      identities.clearRole(cairnRef);
      if (options.savedRole !== undefined) identities.setRole(cairnRef, options.savedRole);
      let activeStart = options.start;
      const diagnostics: unknown[] = [];
      const rows = [options.target, directorRow, crew, otherParent, unprovenParent,
        ...(options.child ? [{ ...childRow, parent_agent_id: options.target.terminal_id }] : [])];
      const fixture = createRouterFixture([close => {
        if (options.dropBeforeWrite) activeStart = undefined;
        return acceptClose(close);
      }], rows, {
        identities,
        unconfirmedStart: () => {
          if (options.startThrows) throw new Error("start store closed");
          return activeStart;
        },
        asks: { readDirectorDesignation: () => namedDirector, readDirectedCrews: () => [crew.name!], crewTakenOff: () => false },
      }, value => diagnostics.push(value));
      subtest.after(fixture.close);
      const answer = await routeStop(fixture, { operator: false, lane: options.lane, crewStop: options.crewStop, pane: options.pane, withLanesLeft: false });
      if (options.reason === undefined) {
        assert.equal(answer?.type, "agent.kill.ack", JSON.stringify(answer));
        assert.equal(fixture.port.writeCount, 1);
        // Bound status must never leak back onto the feed's own row.
        assert.equal(fixture.consumer.getRoster().find(entry => entry.message.agentId === "terminal-a")?.message.cairnAgentIdStatus, "unproven");
      } else {
        assert.partialDeepStrictEqual(answer, { type: "error", code: "unauthorized", message: options.reason });
        assert.equal(fixture.port.writeCount, 0);
        if (options.startThrows) assert.ok(diagnostics.some(value => value instanceof Error && value.message === "start store closed"));
      }
    });
  }
});
