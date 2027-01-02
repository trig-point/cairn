import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs, { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import fc from "fast-check";
import WebSocket from "ws";
import {
  DIRECTOR_INBOX_PROTOCOL_VERSION_MIN as version, fleetParentRefFromWire, fleetParentRefKey, directorInboxRequestSchema, LINEAR_WEB_ORIGIN, parseServerMessage,
  type AskOperation, type DirectorGatewayRequestMessage, type DirectorInboxRequestMessage, type DirectorInboxResultMessage, type DirectorReport, type ProviderEndpointsRequest, type ProviderEndpointsResult, type TrackedWorkDirectorRequestMessage,
  AGENT_MESSAGE_MAX_BYTES, DIRECTOR_MESSAGE_MAX_BYTES, DIRECTOR_RESET_NOTICE_SENDER, HOST_INBOX_LIMITS, MESSAGE_KEPT_MS,
} from "@cairn/contract";
import { decodeSocketText, machineSubprotocols } from "@cairn/contract/fleet";
import { fleetAgentsDisposition, reportInbox, routeHeldMessage } from "../src/agent-message.ts";
import { machineSecretHash, RevocableMachineRegistry } from "../src/connector-uplink/registry.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { directorGatewayDisposition } from "../src/director-gateway.ts";
import { directorInboxDisposition, PENDING_RESET_NOTICE_SQL, hostInboxStorage, inTransaction, mergeRestoredInboxNotices, openInbox, readInboxNoticeSnapshot,
  reconcileNoticeState, type DirectorInboxMessage, type RestoredNoticeState } from "../src/director-inbox.ts";
import { directorStartupAsksDisposition } from "../src/director-startup-asks.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import { harnessSuccessors } from "../src/harness-successors.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { askOwner, operatorAskDisposition } from "../src/operator-asks.ts";
import { FeedLeaseRouterController } from "../src/router/feed-lease.ts";
import { ReportAttemptSource } from "../src/router/report-prompts.ts";
import { MessageRouter, type RouterHandlerContext } from "../src/router/router.ts";
import { checkNamedDirector } from "../src/named-director.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { serveBrowserSocket } from "../src/sidecar.ts";
import { createTrackedWorkDispositions } from "../src/tracked-work-read.ts";
import { TrackedWorkStore } from "../src/tracked-work-store.ts";
import { agentList, rawAgent, ScriptedFeedSource } from "./feed-question-harness.mts";
import { TEST_HANG_CEILING_MILLISECONDS as timeout } from "./helpers.mts";

const host = "test-host";
const member = "test-member";
const sender = { kind: "session", node: host, value: JSON.stringify(["claude", "session-orch"]) } as const;
const director = { kind: "session", node: member, value: JSON.stringify(["claude", "session-director"]) } as const;
const now = "2026-12-17T14:00:00.000Z";
const decision = { kind: "decision", ticket: "CAI-6096", need: "Select a release", evidence: "#3053", options: ["Ship"] } as const;
type Operation = DirectorInboxRequestMessage["operation"];
type Result = DirectorInboxResultMessage["result"];
const report = (body: DirectorReport = { ...decision, options: [...decision.options] }, id = randomUUID()) =>
  ({ action: "post", id, body } as const);

async function fixture(context: TestContext, beforeOpen?: (path: string) => void, hidden: (node: string, pane: string) => boolean = () => false) {
  const directory = await mkdtemp(join(tmpdir(), "director-inbox-"));
  const hostFeed = new ScriptedFeedSource(host);
  const memberFeed = new ScriptedFeedSource(member);
  const feedDiagnostics: unknown[] = [];
  const asks = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1");
  const { successor, inboxPredecessors, replacementStatus } = harnessSuccessors(asks.openDatabase, error => { failures.push(error); });
  const feed = new FeedConsumer([hostFeed, memberFeed], { heartbeatSilenceMs: timeout, successor, onDiagnostic: event => { feedDiagnostics.push(event); } });
  hostFeed.open();
  hostFeed.emit(agentList([rawAgent("orch"), rawAgent("director")]));
  memberFeed.open();
  memberFeed.emit(agentList([rawAgent("director"), rawAgent("other")]));
  const designation = { ref: director, label: null, updatedAt: now };
  asks.openDatabase()!.prepare("INSERT INTO director_designation VALUES (1, ?)").run(JSON.stringify(designation));
  const roles = new SenderIdentityStore({ path: join(directory, "roles.sqlite"), readDesignatedDirector: asks.readDirectorDesignation });
  roles.setRole(sender, "orchestrator");
  const crews = new Map<string, string>();
  const controller = new FeedLeaseRouterController(feed, new LeaseRegistry({ ttlMs: timeout }), () => undefined, {});
  const inboxPath = join(directory, "inbox.sqlite");
  beforeOpen?.(inboxPath);
  let at = new Date(now);
  const failures: unknown[] = [];
  const openInbox = () => directorInboxDisposition({ path: inboxPath, hosted: true, feed, identities: roles,
    asks, inboxPredecessors, replacementStatus, crewFor: node => crews.get(node), now: () => at, onError: error => { failures.push(error); },
  });
  let inbox = openInbox();
  const opened = TrackedWorkStore.open(join(directory, "tracked-work.sqlite"));
  assert.equal(opened.kind, "opened");
  const tracked = opened.store;
  const trackedRoutes = createTrackedWorkDispositions({ store: () => tracked, connections: [{ connectionId: "linear" }], policyFor: () => assert.fail("no page is read"),
    refreshItem: () => undefined, refreshInitiative: () => undefined, cancelItem: () => undefined,
  }, { checkDirector: (caller, paneId) => checkNamedDirector(caller, paneId, { feed, identities: roles, asks }) });
  const dispatched: ProviderEndpointsRequest[] = [];
  const recorded: string[] = [];
  const gateway = { answer: (request: ProviderEndpointsRequest): Promise<ProviderEndpointsResult> =>
    Promise.resolve(request.op === "list" ? { status: "available", endpoints: [] } : { status: "done" }) };
  const router = new MessageRouter({ nodeIdDefault: host, dispositions: {
    ...controller.createDispositionTable(
      { kind: "handler", handle: (message, caller) => inbox.handle(message, caller) },
      { kind: "handler", handle: (message, caller) => inbox.agentInbox.handle(message, caller) },
    ),
    "fleet-agents-request": fleetAgentsDisposition({ feed, director: asks.readDirectorDesignation,
      savedRole: ref => roles.roleForRef(ref, { explicitOnly: true }), machines: () => [host, member],
      hidden, identities: roles, inbox: inbox.hostInbox, diagnostics: error => { failures.push(error); } }),
    "operator.ask.request": asks,
    "director.startup-asks.request": directorStartupAsksDisposition({
      checkDirector: (caller, paneId) => checkNamedDirector(caller, paneId, { feed, identities: roles, asks }),
      readAsks: asks.readStartupAskWords, onError: error => { failures.push(error); },
    }),
    "director.gateway.request": directorGatewayDisposition({
      checkDirector: (caller, paneId) => checkNamedDirector(caller, paneId, { feed, identities: roles, asks }),
      dispatch: request => {
        dispatched.push(request);
        return gateway.answer(request);
      },
      record: line => { recorded.push(line); }, onError: error => { failures.push(error); },
    }),
    ...trackedRoutes,
  } });
  const reopen = () => { inbox.close(); inbox = openInbox(); };
  const credential = (nodeId: string, secret = nodeId + "-test-secret", credentialGeneration = 1) =>
    ({ nodeId, secretHash: machineSecretHash(secret), credentialGeneration });
  const hostCredential = credential(host);
  const memberCredential = credential(member);
  const registry = new RevocableMachineRegistry({ generation: 1, admitted: [hostCredential, memberCredential], revokedHashes: [] });
  const uplink = await ConnectorUplinkServer.start({ bindHost: "127.0.0.1", port: 0, helloTimeoutMs: timeout, verifier: registry,
    onLane: lane => serveBrowserSocket(lane.socket, { nodeId: host, helloTimeoutMilliseconds: timeout,
      onConnection: connection => router.onConnection(connection), inputOrigin: "automation", laneNodeId: lane.nodeId,
      revoked: lane.revoked, laneAskOwner: askOwner(registry.snapshot.admitted.find(row => row.nodeId === lane.nodeId)),
      laneCredentialCurrent: () => registry.admittedGenerations().get(lane.nodeId) === lane.credentialGeneration }),
  });
  const sockets: WebSocket[] = [];
  context.after(async () => {
    for (const socket of sockets) socket.terminate();
    router.close();
    feed.close();
    inbox.close();
    tracked.close();
    roles.close();
    asks.close();
    await uplink.close();
    await rm(directory, { recursive: true, force: true });
  });
  async function connect(secret: string) {
    const socket = new WebSocket(`ws://127.0.0.1:${uplink.address().port}/lane`, [...machineSubprotocols(secret)]);
    sockets.push(socket);
    await once(socket, "open");
    await runClientHello(socket, { requestId: "hello", protocolVersions: { min: version, max: version }, capabilities: [], timeoutMilliseconds: timeout });
    return socket;
  }
  const hostSocket = await connect(host + "-test-secret");
  let memberSocket = await connect(member + "-test-secret");
  const rotateDirectorCredential = async () => {
    const secret = member + "-replacement-secret";
    registry.applySnapshot({ generation: 2, admitted: [hostCredential, credential(member, secret, 2)], revokedHashes: [memberCredential.secretHash] });
    memberSocket.terminate();
    memberSocket = await connect(secret);
  };
  async function laneRequest(node: string, frame: object) {
    const socket = node === host ? hostSocket : memberSocket;
    const next = once(socket, "message");
    const requestId = randomUUID();
    socket.send(JSON.stringify({ ...frame, requestId }));
    const [data] = await next as [WebSocket.RawData];
    const reply = parseServerMessage(JSON.parse(decodeSocketText(data)));
    assert.ok("requestId" in reply);
    assert.equal(reply.requestId, requestId);
    return reply;
  }
  async function request<Kind extends Result["kind"]>(operation: Operation, kind: Kind, node = host, pane = node === host ? "orch" : "director") {
    const reply = await laneRequest(node, { type: "director.inbox.request", paneId: `pane-${pane}`, operation });
    if (reply.type !== "director.inbox.result" || reply.result.kind !== kind) assert.fail(JSON.stringify(reply));
    return reply.result as Extract<Result, { kind: Kind }>;
  }
  async function write(operation: TrackedWorkDirectorRequestMessage["operation"], node = member, pane = "director") {
    const reply = await laneRequest(node, { type: "tracked-work.director.request", paneId: `pane-${pane}`, operation });
    assert.equal(reply.type, "tracked-work.director.result", JSON.stringify(reply));
    return reply.result;
  }
  const operatorAsk = async (operation: AskOperation) => {
    const replies: Parameters<RouterHandlerContext["send"]>[0][] = [];
    await asks.handle({ type: "operator.ask.request", requestId: "asks", operation }, {
      version, nodeIdDefault: host, peerCapabilities: [], ownerId: "operator",
      operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: Date.now() + timeout },
      send: message => { replies.push(message); },
      sendWithCompletion: message => { replies.push(message); return Promise.resolve(); },
      terminate: reason => assert.fail(reason),
    });
    return parseServerMessage(replies[0]);
  };
  const listAsks = async () => {
    const frame = await operatorAsk({ action: "list", offset: 0 });
    assert.equal(frame.type, "operator.ask.result");
    assert.equal(frame.result.kind, "list");
    return frame.result.asks;
  };
  const endpoints = (operation: DirectorGatewayRequestMessage["operation"] | { op: "remove" }, node = member) =>
    laneRequest(node, { type: "director.gateway.request", operation });
  return { feed, feedDiagnostics, inbox, endpoints, gateway, dispatched, recorded, request, roles, crews, reopen, listAsks, asks, designation, failures, inboxPath, laneRequest, operatorAsk, hostFeed, memberFeed, rotateDirectorCredential, tracked, trackedRoutes, write,
    hostInbox: () => inbox.hostInbox,
    onInboxChange: inbox.onChange,
    advance: (ms: number) => { at = new Date(at.getTime() + ms); },
    closeInbox: () => inbox.close(),
    postMessage: (message: DirectorInboxMessage) => inbox.postMessage(message),
    postResetNotice: (key: string, text: string, confirmation?: boolean) => inbox.postResetNotice(key, host, text, confirmation),
    findMessage: (id: string, sender: DirectorInboxMessage["sender"], text: string, question = false, identity?: DirectorInboxMessage["identity"]) => inbox.findMessage(id, sender, text, question, identity),
    openEntries: () => inbox.openEntries(director) };
}

void test("agent list crosses the authenticated lane socket", { timeout }, async context => {
  const { laneRequest } = await fixture(context);
  const reply = await laneRequest(member, { type: "fleet-agents-request", paneId: "pane-director" });
  assert.equal(reply.type, "fleet-agents-result");
  assert.equal(reply.result.kind, "fleet");
  assert.ok(reply.result.agents.some(agent => agent.detail === "full" && agent.name === "agent-director" && agent.role === "director" && agent.model === null), JSON.stringify(reply.result));
  const refused = await laneRequest(member, { type: "fleet-agents-request", paneId: "pane-missing" });
  assert.equal(refused.type, "fleet-agents-result");
  assert.equal(refused.result.kind, "error");
});

void test("agent list marks a pending feed replacement unknown", { timeout }, async context => {
  const { laneRequest, feed, hostFeed } = await fixture(context);
  hostFeed.emit(agentList([rawAgent("orch"), rawAgent("director"), rawAgent("sessionless", { agent_session: null })]));
  assert.ok(feed.listedAgents(host)?.some(agent => agent.snapshot.terminal_id === "terminal-sessionless"));
  feed.evictSessionlessRecords(host);
  assert.equal(feed.getRoster({ completedOnly: true }).some(agent => agent.message.agentId === "terminal-sessionless"), false);
  assert.equal(feed.listedAgents(host), undefined);
  const reply = await laneRequest(member, { type: "fleet-agents-request", paneId: "pane-director" });
  assert.equal(reply.type, "fleet-agents-result");
  assert.equal(reply.result.kind, "fleet");
  assert.deepEqual(reply.result.unknownMachines, [host]);
  assert.equal(reply.result.unplaced, null);
  hostFeed.emit(agentList([rawAgent("orch")]));
  const partial = await laneRequest(member, { type: "fleet-agents-request", paneId: "pane-director" });
  assert.equal(partial.type, "fleet-agents-result");
  assert.equal(partial.result.kind, "fleet");
  assert.deepEqual(partial.result.unknownMachines, [host]);
  assert.equal(partial.result.unplaced, null);
  hostFeed.emit(agentList([rawAgent("orch")]));
  const reconciled = await laneRequest(member, { type: "fleet-agents-request", paneId: "pane-director" });
  assert.equal(reconciled.type, "fleet-agents-result");
  assert.equal(reconciled.result.kind, "fleet");
  assert.deepEqual(reconciled.result.unknownMachines, []);
  assert.equal(reconciled.result.unplaced, 0);
});

void test("agent list refuses a shared conversation role when the other pane has no state", { timeout }, async context => {
  let hideOther = false;
  const { laneRequest, feed, hostFeed } = await fixture(context, undefined, (_node, pane) => hideOther && pane === "pane-other");
  const session = { source: "herdr:claude", agent: "claude", kind: "id", value: "session-orch" } as const;
  const cairnId = randomUUID();
  hostFeed.emit(agentList([rawAgent("lane", { name: "agent-lane", agent_session: session, cairn_agent_id: cairnId, cairn_agent_id_status: "bound" }),
    rawAgent("other", { agent_status: "unknown", agent_session: session })]));
  assert.equal(feed.getUnlistedAgents().length, 1);
  const visible = await laneRequest(host, { type: "fleet-agents-request", paneId: "pane-lane" });
  hideOther = true;
  const hidden = await laneRequest(host, { type: "fleet-agents-request", paneId: "pane-lane" });
  for (const reply of [visible, hidden]) {
    assert.equal(reply.type, "fleet-agents-result");
    assert.equal(reply.result.kind, "fleet");
    assert.deepEqual(reply.result.agents.map(agent => agent.name), ["agent-lane"]);
    assert.equal(reply.result.agents[0]!.role, "lane");
  }
  hostFeed.emit(agentList([rawAgent("lane", { name: "agent-lane", agent_session: session, cairn_agent_id: cairnId, cairn_agent_id_status: "bound" }),
    rawAgent("other", { agent: undefined, agent_status: "unknown", agent_session: session })]));
  const unknownKind = await laneRequest(host, { type: "fleet-agents-request", paneId: "pane-lane" });
  assert.equal(unknownKind.type, "fleet-agents-result");
  assert.equal(unknownKind.result.kind, "fleet");
  assert.deepEqual(unknownKind.result.agents.map(agent => agent.name), ["agent-lane"]);
  hostFeed.emit(agentList([rawAgent("lane", { name: "agent-lane", agent_session: session }),
    rawAgent("other", { agent_status: "unknown", agent_session: session })]));
  const unbound = await laneRequest(host, { type: "fleet-agents-request", paneId: "pane-lane" });
  assert.equal(unbound.type, "fleet-agents-result");
  assert.equal(unbound.result.kind, "error");
  hostFeed.emit(agentList([rawAgent("lane", { name: "agent-lane", agent_session: session }),
    rawAgent("other", { agent: undefined, agent_status: "unknown", agent_session: session })]));
  const unboundUnknownKind = await laneRequest(host, { type: "fleet-agents-request", paneId: "pane-lane" });
  assert.equal(unboundUnknownKind.type, "fleet-agents-result");
  assert.equal(unboundUnknownKind.result.kind, "error");
});

void test("agent list includes an agent whose state is unknown", { timeout }, async context => {
  const { laneRequest, hostFeed, feed } = await fixture(context);
  hostFeed.emit(agentList([rawAgent("orch"), rawAgent("unknown", { agent_status: "unknown", lane_ticket: "TEST-321", live_launch: { model: "example-model" } })]));
  assert.equal(feed.getUnlistedAgents().length, 1);
  const reply = await laneRequest(member, { type: "fleet-agents-request", paneId: "pane-director" });
  assert.equal(reply.type, "fleet-agents-result");
  assert.equal(reply.result.kind, "fleet");
  const agent = reply.result.agents.find(row => row.name === "agent-unknown");
  assert.equal(agent?.detail, "full");
  assert.equal(agent.state, null);
  assert.equal(agent.ticket, "TEST-321");
  assert.equal(agent.model, "example-model");
});

void test("agent list keeps a row whose state cannot be converted", { timeout }, async context => {
  const { laneRequest, hostFeed, feedDiagnostics } = await fixture(context);
  hostFeed.emit(agentList([rawAgent("orch"), rawAgent("ordinary"), rawAgent("unproved", {
    agent_status: "unknown", cairn_agent_id: "unproved-id", cairn_agent_id_status: "unproven",
    lane_ticket: "TEST-456", live_launch: { model: "example-model" },
  })]));
  const reply = await laneRequest(member, { type: "fleet-agents-request", paneId: "pane-director" });
  assert.equal(reply.type, "fleet-agents-result");
  assert.equal(reply.result.kind, "fleet");
  const ordinary = reply.result.agents.find(agent => agent.name === "agent-ordinary");
  assert.equal(ordinary?.detail, "full");
  assert.equal(ordinary.state, "working");
  const unproved = reply.result.agents.find(agent => agent.name === "agent-unproved");
  assert.equal(unproved?.detail, "full");
  assert.equal(unproved.state, null);
  assert.equal(unproved.role, "unknown");
  assert.equal(unproved.ticket, "TEST-456");
  assert.equal(unproved.model, "example-model");
  assert.ok(feedDiagnostics.some(event => typeof event === "object" && event !== null
    && "kind" in event && event.kind === "unlisted-state-mapping-failed" && "error" in event));
});

void test("agent list shows both published and unlisted lanes to the successor", { timeout }, async context => {
  const { asks, roles, laneRequest, hostFeed } = await fixture(context);
  const next = { kind: "session", node: host, value: JSON.stringify(["claude", "session-next"]) } as const;
  roles.setRole(next, "orchestrator");
  asks.openDatabase()!.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)").run("switch", sender.value,
    JSON.stringify({ predecessor: { ref: sender, sessionRef: sender }, children: [] }),
    JSON.stringify({ ref: next, sessionRef: next }));
  const parent_link = { ref: sender, label: "agent-orch" };
  hostFeed.emit(agentList([rawAgent("orch"), rawAgent("next"), rawAgent("working", { parent_link }),
    rawAgent("unknown", { agent_status: "unknown", parent_link })]));
  const reply = await laneRequest(host, { type: "fleet-agents-request", paneId: "pane-next" });
  assert.equal(reply.type, "fleet-agents-result");
  assert.equal(reply.result.kind, "fleet");
  assert.deepEqual(reply.result.agents.flatMap(agent => agent.detail === "full" && agent.role === "lane"
    ? [{ name: agent.name, parent: agent.parent }] : []), [
    { name: "agent-working", parent: { kind: "named", name: "agent-next" } },
    { name: "agent-unknown", parent: { kind: "named", name: "agent-next" } },
  ]);
});

void test("host notice delivery honors receipts and director-first routing", { timeout }, async context => {
  const rig = await fixture(context);
  const routing: Parameters<typeof reportInbox>[0] = { feed: rig.feed, director: rig.asks.readDirectorDesignation, inbox: rig.inbox,
    savedRole: ref => rig.roles.roleForRef(ref), hidden: () => false, machines: () => [host, member], diagnostics: () => undefined };
  const routes = reportInbox(routing), attempts = new ReportAttemptSource(assert.fail), ids: string[] = [];
  const target = (nodeId: string, sessionId: string) => ({ nodeId, sessionId, occurrenceId: rig.feed.locateSession(nodeId, sessionId)!.occurrenceId });
  const orchestrator = target(host, "session-orch"), parent = target(member, "session-director");
  assert.equal(reportInbox({ ...routing, hidden: () => undefined }).destination(orchestrator), undefined);
  const calls: string[] = [], receipts = { wanted: () => calls.push("wanted") > 0, beforeDispatch: () => { calls.push("beforeDispatch"); },
    written: () => { calls.push("written"); }, settled: (outcome: string) => { calls.push(`settled:${outcome}`); } };
  const waiting = { ...receipts, wanted: () => "wait" as const, written: () => assert.fail("Unread notice was written"), settled: () => assert.fail("Unread notice was settled") };
  assert.equal(routes.notice(orchestrator, "unread crew", waiting), undefined);
  const lanes = ["lane-finished", "lane-auto-close", "startup-asks", "api-error"];
  for (const text of lanes) assert.equal(routes.notice(orchestrator, text, receipts), true);
  assert.deepEqual([routes.notice(orchestrator, "crew keel", receipts, "orchestrators"), routes.notice(parent, "director keel copy", receipts, "orchestrators"),
    routes.notice(target(member, "session-other"), "ordinary lane", receipts), routes.notice(orchestrator, "withdrawn", { ...receipts, wanted: () => false })], [true, true, false, true]);
  assert.deepEqual(calls, [...Array.from({ length: 6 }, () => ["wanted", "beforeDispatch", "written", "settled:written"]).flat(), "settled:not-written"]);
  for (const [box, texts] of [["lanes", lanes], ["orchestrators", ["crew keel"]]] as const)
    assert.partialDeepStrictEqual(rig.hostInbox().openEntries({ ref: sender }, box), { kind: "open", entries: texts.map(text => ({ entry: { text } })) });
  assert.deepEqual(rig.openEntries().map(entry => entry.body.kind === "message" && entry.body.text), ["director keel copy"]);
  for (let index = lanes.length; index < HOST_INBOX_LIMITS.boxEntries; index += 1) assert.equal(rig.hostInbox().send({ ref: sender }, sendRequest(), laneMail).kind, "committed");
  assert.deepEqual([routes.notice({ ...orchestrator, occurrenceId: "not listed" }, "wait", receipts), routes.notice(orchestrator, "full", receipts), calls.at(-1)], [undefined, undefined, "wanted"]);
  const recipient = { kind: "director", ref: director } as const, reportArgs = {
    id: "report:stable-id", sendId: "1234abcd", sender: undefined, target: parent, senderNodeId: host, text: "Still working" };
  attempts.onReportAttempts({ queued: report => { ids.push(report.sendId); }, settled: () => undefined });
  for (const [adapter, owner] of [[routes, recipient], [reportInbox(routing), recipient], [reportInbox(routing), "direct"]] as const)
    assert.deepEqual([adapter.report(owner, reportArgs, attempts), adapter.report(owner, reportArgs, attempts)], [undefined, false]);
  assert.deepEqual(ids, Array<string>(3).fill("1234abcd"));
  const orchestratorOwner = { kind: "orchestrator", ref: director } as const, first = { ...reportArgs, id: "bound-parent", sender: target(member, "session-other") };
  assert.deepEqual([routes.report(orchestratorOwner, first, attempts), routes.report({ ...orchestratorOwner, ref: cairnDirector(randomUUID()) }, { ...first, sender: undefined }, attempts),
    routes.report(orchestratorOwner, reportArgs, attempts)], [undefined, false, false]);
  const unlisted = reportInbox({ ...routing, inbox: { ...rig.inbox, holds: () => false } });
  assert.deepEqual([unlisted.report(recipient, reportArgs, attempts), unlisted.report("direct", reportArgs, attempts), ids.length], ["stored", undefined, 5]);
  const invalidReports = [[recipient, "column\tvalue"], [recipient, "a".repeat(DIRECTOR_MESSAGE_MAX_BYTES + 1)], [orchestratorOwner, "a".repeat(AGENT_MESSAGE_MAX_BYTES + 1)]] as const;
  invalidReports.forEach(([owner, text]) => assert.equal(routes.report(owner, { ...reportArgs, id: text, text }), "direct"));
  const failed = { notice: true, id: "saved:notice", text: "Delivery failed", target: { node: member, agentKind: "claude", sessionId: parent.sessionId } } as never;
  const failure = routeHeldMessage(routing, failed);
  assert.deepEqual([typeof failure === "function" && failure(), routeHeldMessage({ ...routing, hosted: false }, failed)], ["posted", "direct"]);
  const id = randomUUID(), db = new DatabaseSync(rig.inboxPath);
  try {
    routes.notice(parent, "API-error", receipts, { id }); rig.hostInbox().withdrawHostNotice(id);
    const pending = readInboxNoticeSnapshot(db).resets;
    assert.deepEqual([pending.length, db.prepare("SELECT id FROM entries WHERE id = ?").get(id)], [2, undefined]);
    assert.deepEqual([rig.hostInbox().ack(owner, [{ store: "director", id: String(pending[0]?.id) }]).kind, readInboxNoticeSnapshot(db).resets.length], ["acks", 1]);
    db.prepare(`DELETE FROM entries WHERE ${PENDING_RESET_NOTICE_SQL}`).run(DIRECTOR_RESET_NOTICE_SENDER);
    assert.equal(db.prepare("SELECT count(*) AS count FROM entries").get()?.count, 2);
  } finally { db.close(); }
});
void test("an inbox post survives reopening and a retry returns the saved entry", { timeout }, async context => {
  const { request, crews, reopen, roles } = await fixture(context);
  crews.set(host, "director-tier");
  crews.set(member, "director-tier");
  const post = report();
  const first = await request(post, "entry");
  assert.deepEqual(first.entry, { id: post.id, sender, director, postedAt: now, body: post.body, acknowledgedAt: null, askId: null });
  reopen();
  const readEntry = { ...first.entry, readAt: now };
  assert.deepEqual((await request({ action: "read" }, "unread", member)).entries, [readEntry]);
  assert.deepEqual(await request(post, "entry"), { ...first, entry: readEntry });
  const peer = { ...director, value: JSON.stringify(["claude", "session-other"]) };
  roles.setRole(peer, "orchestrator");
  assert.deepEqual((await request(report(), "entry", member, "other")).entry.sender, peer);
  roles.setRole(director, "director");
  assert.deepEqual((await request(report(), "entry", member)).entry.sender, director);
});

void test("unset and lane roles cannot post and a name does not grant a role", { timeout }, async context => {
  const { request, roles } = await fixture(context);
  roles.clearRole(sender);
  for (const [node, pane] of [[host, "orch"], [member, "director"]] as const) {
    assert.deepEqual(await request(report(), "error", node, pane),
      { kind: "error", code: "unauthorized", detail: "Set the agent's role from its menu in the agent list" });
  }
  roles.setRole(sender, "lane");
  assert.deepEqual(await request(report(), "error"), { kind: "error", code: "unauthorized", detail: "Orchestrator or director role required" });
});

void test("a crew member can only post to a director in the same crew", { timeout }, async context => {
  const { request, crews } = await fixture(context);
  crews.set(host, "build");
  for (const recipientCrew of [undefined, "ops"]) {
    if (recipientCrew !== undefined) crews.set(member, recipientCrew);
    assert.deepEqual(await request(report(), "error"), { kind: "error", code: "unauthorized", detail: "Director belongs to another crew" });
  }
});

void test("only the addressed director can read, acknowledge or escalate an entry", { timeout }, async context => {
  const { request, roles, asks, designation } = await fixture(context);
  const post = report();
  await request(report(), "entry");
  await request(post, "entry");
  const operations = [{ action: "read" }, { action: "status-read" }, { action: "ack", id: post.id }, { action: "escalate", id: post.id }] as const;
  roles.setRole({ ...director, value: JSON.stringify(["claude", "session-other"]) }, "director");
  for (const operation of operations) {
    assert.equal((await request(operation, "error", member, "other")).code, "unauthorized");
    assert.equal((await request(operation, "error", host, "director")).code, "unauthorized");
  }
  assert.equal((await request({ action: "ack", id: post.id }, "entry", member)).entry.acknowledgedAt, now);
  assert.equal((await request({ action: "read" }, "unread", member)).entries.length, 1);
  const replacement = { ...designation, ref: { ...director, value: JSON.stringify(["claude", "session-other"]) } };
  asks.openDatabase()!.prepare("UPDATE director_designation SET record = ?").run(JSON.stringify(replacement));
  assert.deepEqual(await request({ action: "read" }, "unread", member, "other"), { kind: "unread", entries: [], hasMore: false });
  for (const operation of operations.slice(2)) {
    assert.equal((await request(operation, "error", member, "other")).code, "not-found");
  }
});

void test("a blocked report under 30 minutes is refused over the lane socket", { timeout }, async context => {
  const { request } = await fixture(context);
  const blocked = { kind: "blocked", ticket: "CAI-6096", need: "Waiting on CI", evidence: "#3053" } as const;
  const short = report({ ...blocked, blockedSince: "2026-12-17T13:30:00.001Z" });
  assert.deepEqual(await request(short, "error"), { kind: "error", code: "invalid", detail: "Block must last at least 30 minutes" });
  const accepted = { ...short, body: { ...blocked, blockedSince: "2026-12-17T13:30:00.000Z" } };
  assert.deepEqual((await request(accepted, "entry")).entry.body, accepted.body);
});

void test("the director reads the operator's answer to its escalation", { timeout }, async context => {
  const { request, laneRequest, operatorAsk, rotateDirectorCredential } = await fixture(context);
  const post = report();
  await request(post, "entry");
  const { entry } = await request({ action: "escalate", id: post.id }, "entry", member);
  assert.ok(entry.askId);
  const ask = await operatorAsk({ action: "get", id: entry.askId });
  assert.equal(ask.type, "operator.ask.result");
  assert.equal(ask.result.kind, "detail");
  const answered = await operatorAsk({ action: "answer", id: entry.askId, answer: "Ship", updatedAt: ask.result.ask.updatedAt });
  assert.equal(answered.type, "operator.ask.result");
  await rotateDirectorCredential();
  const reply = await laneRequest(member, { type: "operator.ask.request", operation: { action: "get", id: entry.askId } });
  assert.equal(reply.type, "operator.ask.result", JSON.stringify(reply));
  assert.equal(reply.result.kind, "detail");
  assert.equal(reply.result.ask.answer, "Ship");
});

void test("the designated session keeps inbox access after its pane gains a Cairn ID", { timeout }, async context => {
  const { request, memberFeed } = await fixture(context);
  const post = report();
  await request(post, "entry");
  memberFeed.emit(agentList([rawAgent("director", { cairn_agent_id: randomUUID(), cairn_agent_id_status: "bound" }), rawAgent("other")]));
  assert.deepEqual((await request({ action: "read" }, "unread", member)).entries.map(entry => entry.id), [post.id]);
  assert.ok((await request({ action: "escalate", id: post.id }, "entry", member)).entry.askId);
  assert.equal((await request({ action: "ack", id: post.id }, "entry", member)).entry.acknowledgedAt, now);
});

void test("an escalation retry restores a missing ask under its original UUID", { timeout }, async context => {
  const { request, asks, listAsks } = await fixture(context);
  const post = report();
  await request(post, "entry");
  const escalate = { action: "escalate", id: post.id } as const;
  const { entry } = await request(escalate, "entry", member);
  assert.ok(entry.askId);
  assert.equal(asks.openDatabase()!.prepare("DELETE FROM asks WHERE id = ?").run(entry.askId).changes, 1);
  assert.deepEqual(await listAsks(), []);
  assert.equal((await request(escalate, "entry", member)).entry.askId, entry.askId);
  assert.deepEqual((await listAsks()).map(ask => ask.id), [entry.askId]);
});

void test("an escalation retry returns the existing ask after the director credential rotates", { timeout }, async context => {
  const { request, rotateDirectorCredential, listAsks, asks, laneRequest } = await fixture(context);
  const post = report();
  await request(post, "entry");
  const escalate = { action: "escalate", id: post.id } as const;
  const saved = await request(escalate, "entry", member);
  assert.ok(saved.entry.askId);
  await rotateDirectorCredential();
  assert.deepEqual(await request(escalate, "entry", member), saved);
  assert.deepEqual((await listAsks()).map(ask => ask.id), [saved.entry.askId]);
  asks.openDatabase()!.prepare("DELETE FROM asks WHERE id = ?").run(saved.entry.askId);
  assert.deepEqual(await request(escalate, "entry", member), saved);
  const restored = await laneRequest(member, { type: "operator.ask.request", operation: { action: "get", id: saved.entry.askId } });
  assert.equal(restored.type, "operator.ask.result");
});

void test("reselecting the same director by Cairn ID preserves entries and status addressed to its session", { timeout }, async context => {
  const { request, memberFeed, asks, designation } = await fixture(context);
  const original = report();
  await request(original, "entry");
  const status = { ticket: "CAI-6096", timestamp: now, whatChanged: "Build passed" };
  await request({ action: "status-put", body: status }, "status-saved");
  const cairnId = randomUUID();
  memberFeed.emit(agentList([rawAgent("director", { cairn_agent_id: cairnId, cairn_agent_id_status: "bound" }), rawAgent("other")]));
  const selected = { ...designation, ref: { kind: "cairn", node: member, value: cairnId } };
  asks.openDatabase()!.prepare("UPDATE director_designation SET record = ?").run(JSON.stringify(selected));
  const next = report();
  assert.deepEqual((await request(next, "entry")).entry.director, selected.ref);
  assert.deepEqual((await request({ action: "read" }, "unread", member)).entries.map(entry => entry.id), [original.id, next.id]);
  assert.deepEqual((await request({ action: "status-read" }, "status", member)).snapshots, [{ sender, body: status }]);
  assert.ok((await request({ action: "escalate", id: original.id }, "entry", member)).entry.askId);
  assert.equal((await request({ action: "ack", id: original.id }, "entry", member)).entry.acknowledgedAt, now);
  asks.openDatabase()!.prepare("UPDATE director_designation SET record = ?").run(JSON.stringify(designation));
  assert.deepEqual((await request({ action: "read" }, "unread", member)).entries.map(entry => entry.id), [next.id]);
});

void test("a post retry with a different report conflicts with the saved UUID", { timeout }, async context => {
  const { request } = await fixture(context);
  const post = report();
  const first = await request(post, "entry");
  const altered = { ...post, body: { ...post.body, need: "Choose a different release" } };
  assert.deepEqual(await request(altered, "error"), { kind: "error", code: "conflict", detail: "Entry ID already used" });
  assert.deepEqual(await request(post, "entry"), first);
});

void test("escalation saves one operator ask across retries and reopening", { timeout }, async context => {
  const { request, listAsks, reopen, failures, inboxPath } = await fixture(context);
  const post = report();
  await request(post, "entry");
  assert.deepEqual(await listAsks(), []);
  const escalate = { action: "escalate", id: post.id } as const;
  const control = new DatabaseSync(inboxPath);
  try {
    control.exec(`CREATE TRIGGER fail_link BEFORE UPDATE ON entries
      WHEN json_extract(NEW.record, '$.askId') IS NOT json_extract(OLD.record, '$.askId')
      BEGIN SELECT raise(ABORT, 'Link write failed'); END`);
    assert.equal((await request(escalate, "error", member)).code, "unavailable");
    assert.match(String(failures[0]), /Link write failed/u);
    assert.equal((await request({ action: "read" }, "unread", member)).entries[0]?.askId, null);
    control.exec("DROP TRIGGER fail_link");
  } finally {
    control.close();
  }
  const savedAsks = await listAsks();
  assert.equal(savedAsks.length, 1);
  assert.deepEqual(savedAsks[0]?.title, "CAI-6096 decision");
  reopen();
  const first = await request(escalate, "entry", member);
  assert.equal(first.entry.askId, savedAsks[0]?.id);
  reopen();
  assert.deepEqual(await request(escalate, "entry", member), first);
  assert.deepEqual(await listAsks(), savedAsks);
});

void test("unread results page at 20 entries and at 8 KiB of UTF-8 JSON", { timeout }, async context => {
  const { request } = await fixture(context);
  const small = { kind: "decision", ticket: "CAI-1", need: "A", evidence: "#1" } as const;
  for (let index = 0; index < 21; index++) await request(report(small), "entry");
  const read = () => request({ action: "read" }, "unread", member);
  const first = await read();
  assert.equal(first.entries.length, 20);
  assert.equal(first.hasMore, true);
  for (const { id } of first.entries) await request({ action: "ack", id }, "entry", member);
  const tail = await read();
  assert.equal(tail.entries.length, 1);
  assert.equal(tail.hasMore, false);
  await request({ action: "ack", id: tail.entries[0]!.id }, "entry", member);
  for (let index = 0; index < 20; index++) {
    await request(report({ ...decision, need: "界".repeat(200), options: ["選".repeat(100)] }), "entry");
  }
  const page = await read();
  assert.ok(page.entries.length > 0 && page.entries.length < 20);
  assert.ok(Buffer.byteLength(JSON.stringify(page.entries)) <= 8192);
  assert.equal(page.hasMore, true);
});

void test("a status replaces the sender's snapshot without adding an unread entry", { timeout }, async context => {
  const { request, reopen } = await fixture(context);
  for (const whatChanged of ["Build started", "Build passed"]) {
    await request({ action: "status-put", body: { ticket: "CAI-6096", whatChanged, timestamp: now } }, "status-saved");
  }
  reopen();
  assert.deepEqual(await request({ action: "status-read" }, "status", member),
    { kind: "status", snapshots: [{ sender, body: { ticket: "CAI-6096", whatChanged: "Build passed", timestamp: now } }] });
  assert.deepEqual(await request({ action: "read" }, "unread", member), { kind: "unread", entries: [], hasMore: false });
});

void test("open and unread caps refuse new posts while leaving existing entries retryable", { timeout }, async context => {
  const { request } = await fixture(context);
  const posts = Array.from({ length: 128 }, () => report());
  for (const post of posts) await request(post, "entry");
  assert.deepEqual(await request(report(), "error"), { kind: "error", code: "inbox-full", detail: "Too many open entries" });
  const first = posts[0]!;
  assert.equal((await request(first, "entry")).entry.id, first.id);
  for (const { id } of posts) await request({ action: "escalate", id }, "entry", member);
  const more = Array.from({ length: posts.length }, () => report());
  for (const post of more) await request(post, "entry");
  assert.deepEqual(await request(report(), "error"), { kind: "error", code: "inbox-full", detail: "Too many unread entries" });
  const open = await request({ action: "read" }, "unread", member);
  assert.equal(open.entries[0]?.id, first.id);
  await request({ action: "ack", id: more[0]!.id }, "entry", member);
  await request(report(), "entry");
});

const boundDirector = (cairnId: string, session = "session-director") =>
  rawAgent("director", { cairn_agent_id: cairnId, cairn_agent_id_status: "bound",
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: session } });
const cairnDirector = (cairnId: string) => ({ kind: "cairn", node: member, value: cairnId } as const);
const designate = (asks: { openDatabase(): DatabaseSync | undefined }, designation: object, ref: object) =>
  asks.openDatabase()!.prepare("UPDATE director_designation SET record = ?").run(JSON.stringify({ ...designation, ref }));

void test("the director reads, acknowledges and escalates an entry saved under its session after a /clear", { timeout }, async context => {
  const { request, memberFeed, asks, designation } = await fixture(context);
  const cairnId = randomUUID();
  memberFeed.emit(agentList([boundDirector(cairnId), rawAgent("other")]));
  const post = report();
  await request(post, "entry");
  designate(asks, designation, cairnDirector(cairnId));
  memberFeed.emit(agentList([boundDirector(cairnId, "session-director-cleared"), rawAgent("other")]));
  assert.deepEqual((await request({ action: "read" }, "unread", member)).entries.map(entry => entry.id), [post.id]);
  assert.ok((await request({ action: "escalate", id: post.id }, "entry", member)).entry.askId);
  assert.equal((await request({ action: "ack", id: post.id }, "entry", member)).entry.acknowledgedAt, now);
});

void test("with the director's pane offline the open cap counts entries under every proven key", { timeout }, async context => {
  const { request, memberFeed, asks, designation } = await fixture(context);
  const cairnId = randomUUID();
  memberFeed.emit(agentList([boundDirector(cairnId), rawAgent("other")]));
  for (let index = 0; index < 64; index++) await request(report(), "entry");
  designate(asks, designation, cairnDirector(cairnId));
  for (let index = 0; index < 64; index++) await request(report(), "entry");
  memberFeed.emit(agentList([rawAgent("other")]));
  assert.deepEqual(await request(report(), "error"), { kind: "error", code: "inbox-full", detail: "Too many open entries" });
});

void test("an alias is saved only when the roster resolves both refs to the director's pane", { timeout }, async context => {
  const { request, memberFeed, inboxPath } = await fixture(context);
  const aliases = () => {
    const control = new DatabaseSync(inboxPath);
    try {
      return control.prepare("SELECT director, alias FROM aliases ORDER BY director, alias").all().map(row => [row.director, row.alias]);
    } finally {
      control.close();
    }
  };
  await request(report(), "entry");
  memberFeed.emit(agentList([rawAgent("director"), rawAgent("other", { cairn_agent_id: randomUUID(), cairn_agent_id_status: "bound" })]));
  await request(report(), "entry");
  memberFeed.emit(agentList([rawAgent("other")]));
  await request(report(), "entry");
  assert.deepEqual(aliases(), []);
  const cairnId = randomUUID();
  memberFeed.emit(agentList([boundDirector(cairnId), rawAgent("other")]));
  await request(report(), "entry");
  const sessionKey = fleetParentRefKey(fleetParentRefFromWire(director));
  const cairnKey = fleetParentRefKey(fleetParentRefFromWire(cairnDirector(cairnId)));
  assert.deepEqual(aliases(), [[cairnKey, sessionKey], [sessionKey, cairnKey]].sort());
});

void test("a newly designated director does not inherit the previous director's aliases", { timeout }, async context => {
  const { request, memberFeed, asks, designation } = await fixture(context);
  const cairnId = randomUUID();
  memberFeed.emit(agentList([boundDirector(cairnId), rawAgent("other")]));
  const post = report();
  await request(post, "entry");
  designate(asks, designation, cairnDirector(cairnId));
  await request({ action: "read" }, "unread", member);
  memberFeed.emit(agentList([rawAgent("other")]));
  designate(asks, designation, { ...director, value: JSON.stringify(["claude", "session-other"]) });
  assert.deepEqual(await request({ action: "read" }, "unread", member, "other"), { kind: "unread", entries: [], hasMore: false });
  assert.equal((await request({ action: "ack", id: post.id }, "error", member, "other")).code, "not-found");
});

void test("an unreadable alias table refuses director reads and reports the failure", { timeout }, async context => {
  const { request, memberFeed, asks, designation, inboxPath, failures } = await fixture(context);
  const cairnId = randomUUID();
  memberFeed.emit(agentList([boundDirector(cairnId), rawAgent("other")]));
  const post = report();
  await request(post, "entry");
  designate(asks, designation, cairnDirector(cairnId));
  const control = new DatabaseSync(inboxPath);
  try {
    control.exec("DROP TABLE aliases; CREATE TABLE aliases (unrelated TEXT)");
  } finally {
    control.close();
  }
  assert.equal((await request({ action: "read" }, "error", member)).code, "unavailable");
  memberFeed.emit(agentList([boundDirector(cairnId, "session-director-cleared"), rawAgent("other")]));
  assert.equal((await request({ action: "read" }, "error", member)).code, "unavailable");
  assert.ok(failures.length > 0);
  assert.match(String(failures.at(-1)), /alias/u);
});

const address = (slug: string) => `${LINEAR_WEB_ORIGIN}/example/project/board-${slug}`;

void test("the director's tracked-work writes are refused to everyone else, with nothing stored", { timeout }, async context => {
  const { write, tracked, trackedRoutes, memberFeed, roles, asks } = await fixture(context);
  const added = tracked.register({ projectRef: { connectionId: "linear", externalId: "0123456789ab" }, words: "Board", tier: "now", doneCheck: { kind: "merged-prs" } });
  assert.equal(added.kind, "registered");
  const before = tracked.listItems();
  const writes = [{ action: "add", url: address("8a3f2c1b9d0e") }, { action: "set-orchestrator", itemId: added.itemId, name: "build-orch" }, { action: "board-setting" }, { action: "set-board-setting", projects: [added.itemId] },
    { action: "workflow-setting", itemId: added.itemId }, { action: "workflow-setting", itemId: added.itemId, value: null }] as const;
  const refused = async (who: string, code: string, node: string, pane: string) => {
    for (const operation of writes) assert.deepEqual(await write(operation, node, pane), { kind: "error", code }, `${who}: ${operation.action}`);
  };
  const other = { ...director, value: JSON.stringify(["claude", "session-other"]) };
  roles.setRole(other, "lane");
  await refused("an orchestrator", "not-the-director", host, "orch");
  await refused("a lane", "not-the-director", member, "other");
  roles.setRole(other, "director");
  await refused("the director role without the name", "not-the-director", member, "other");
  await refused("an unknown pane", "pane-not-found", member, "gone");
  await refused("a pane of another machine", "pane-not-found", host, "other");
  memberFeed.emit(agentList([rawAgent("director"), rawAgent("other", { pane_id: "pane-director" })]));
  await refused("a pane found twice", "pane-not-found", member, "director");
  memberFeed.emit(agentList([rawAgent("director"), rawAgent("other")]));
  const route = trackedRoutes["tracked-work.director.request"];
  assert.equal(route.kind, "handler");
  for (const current of [false, true]) {
    const replies: unknown[] = [];
    const lane = { laneNodeId: member, laneAskOwner: "owner", laneCredentialCurrent: () => current, revoked: current ? AbortSignal.abort() : new AbortController().signal,
      send: (reply: unknown) => { replies.push(reply); } } as unknown as RouterHandlerContext;
    void route.handle({ type: "tracked-work.director.request", requestId: "revoked", paneId: "pane-director", operation: writes[0] }, lane);
    assert.partialDeepStrictEqual(replies, [{ result: { kind: "error", code: "not-signed-in-as-lane" } }]);
  }
  asks.openDatabase()!.exec("DELETE FROM director_designation");
  await refused("no named director", "no-director-named", member, "director");
  assert.deepEqual(tracked.listItems(), before);
  assert.equal(tracked.boardSetting((error) => assert.fail(String(error))).sequence, 0);
});

void test("the named director adds a project and sets its orchestrator but cannot remove it, and a new director counts from the next message", { timeout }, async context => {
  const { write, tracked, laneRequest, asks, designation } = await fixture(context);
  const name = (ref: object, label: string) => asks.openDatabase()!.prepare("UPDATE director_designation SET record = ?").run(JSON.stringify({ ...designation, ref, label }));
  name(director, "first-director");
  const added = await write({ action: "add", url: address("8a3f2c1b9d0e") });
  assert.equal(added.kind, "added", JSON.stringify(added));
  const { itemId } = added;
  const set = { action: "set-orchestrator", itemId, name: "build-orch" } as const;
  assert.deepEqual(await write(set), { kind: "orchestrator-set", itemId, state: "unknown" });
  const first = { kind: "director", ref: director, name: "first-director" };
  assert.partialDeepStrictEqual(tracked.item(itemId), { orchestratorName: "build-orch", addedBy: first, orchestratorSetBy: first });
  const removal = await laneRequest(member, { type: "tracked-work.remove", version: "1", itemId });
  assert.equal(removal.type === "error" && removal.code, "unauthorized");
  const next = { ...director, value: JSON.stringify(["claude", "session-other"]) };
  name(next, "second-director");
  assert.deepEqual(await write(set), { kind: "error", code: "not-the-director" });
  assert.deepEqual(await write({ ...set, name: null }, member, "other"), { kind: "orchestrator-cleared", itemId });
  assert.deepEqual([tracked.item(itemId)?.orchestratorName, tracked.item(itemId)?.addedBy, tracked.item(itemId)?.orchestratorSetBy],
    [undefined, first, { kind: "director", ref: next, name: "second-director" }]);
});

async function startupFixture(context: TestContext) {
  const live = await fixture(context);
  const post = (id: string, machine: string) => live.asks.postStartupAsk({ id, machine, owner: "owner", crew: undefined,
    title: `lane on ${machine} needs you`, body: "Asking to sign in", startup: { nodeId: machine, agentId: `agent-${id}`, occurrenceId: id } });
  const read = async (node = member, pane = "director") => {
    const reply = await live.laneRequest(node, { type: "director.startup-asks.request", paneId: `pane-${pane}` });
    assert.equal(reply.type, "director.startup-asks.result", JSON.stringify(reply));
    return reply.result;
  };
  const stored = () => live.asks.openDatabase()!.prepare("SELECT * FROM asks ORDER BY id").all();
  return { ...live, post, read, stored };
}

void test("the named director reads the open start-up asks oldest first, and no closed or ordinary ask", { timeout }, async context => {
  const { asks, post, read, stored } = await startupFixture(context);
  const [first, closed, second] = [randomUUID(), randomUUID(), randomUUID()];
  for (const id of [first, closed, second]) assert.equal(post(id, host), undefined);
  asks.withdrawStartupAsk(closed);
  assert.equal(asks.postInboxAsk(member, "owner", "pane-other", { action: "post", id: randomUUID(), crew: "build", title: "Ordinary", body: "Choose", options: [] }), undefined);
  const before = stored();
  assert.equal(before.length, 4);
  const result = await read();
  assert.ok(result.kind === "open", JSON.stringify(result));
  assert.deepEqual(result.asks.map(({ createdAt, ...ask }) => ({ ...ask, dated: !Number.isNaN(Date.parse(createdAt)) })),
    [first, second].map(id => ({ id, title: `lane on ${host} needs you`, machine: host, body: "Asking to sign in", dated: true })));
  assert.deepEqual(stored(), before, "asking changes no stored record");
});

void test("start-up asks are refused to another agent, without a designation and from an unknown pane", { timeout }, async context => {
  const { asks, post, read } = await startupFixture(context);
  post(randomUUID(), host);
  assert.deepEqual(await read(member, "other"), { kind: "error", code: "not-the-director" });
  assert.deepEqual(await read(host, "orch"), { kind: "error", code: "not-the-director" });
  assert.deepEqual(await read(member, "nowhere"), { kind: "error", code: "pane-not-found" });
  asks.openDatabase()!.prepare("DELETE FROM director_designation").run();
  assert.deepEqual(await read(), { kind: "error", code: "no-director-named" });
});

void test("a start-up ask store that cannot be read answers unavailable, never an empty list", { timeout }, async context => {
  const { asks, read, failures } = await startupFixture(context);
  assert.deepEqual(await read(), { kind: "open", asks: [] });
  asks.openDatabase()!.prepare("INSERT INTO asks VALUES (?, ?, ?)").run("damaged", -1, JSON.stringify({ startup: {} }));
  assert.deepEqual(await read(), { kind: "error", code: "unavailable" });
  assert.equal(failures.length, 1);
});

void test("the named director renames and toggles an endpoint and each change is recorded; a lane, another session and a raw remove are refused", { timeout }, async context => {
  const { endpoints, dispatched, recorded } = await fixture(context);
  const revision = "r".repeat(43);
  const target = { name: "local", revision };
  const answer = async (operation: Parameters<typeof endpoints>[0], node = member) => {
    const reply = await endpoints(operation, node);
    if (reply.type !== "director.gateway.result") assert.fail(JSON.stringify(reply));
    return reply.result;
  };
  for (const change of [{ op: "rename", ...target, newName: "spare" }, { op: "off", ...target }, { op: "on", ...target }] as const) {
    assert.deepEqual(await answer({ ...change, paneId: "pane-director" }), { kind: "answered", reply: JSON.stringify({ status: "done" }) });
  }
  assert.deepEqual(dispatched, [{ balancer: "endpoints", op: "rename", ...target, newName: "spare" },
    { balancer: "endpoints", op: "off", ...target }, { balancer: "endpoints", op: "on", ...target }]);
  assert.deepEqual(recorded, ['Director null: endpoint rename "local" to "spare": done', 'Director null: endpoint off "local": done',
    'Director null: endpoint on "local": done']);
  for (const [node, pane] of [[member, "other"], [host, "orch"]] as const) {
    assert.deepEqual(await answer({ op: "off", ...target, paneId: `pane-${pane}` }, node), { kind: "error", code: "not-the-director" });
  }
  assert.deepEqual(await answer({ op: "off", ...target, revision: "stale", paneId: "pane-director" }), { kind: "error", code: "invalid-change" });
  const removal = await endpoints({ op: "remove", ...target, paneId: "pane-director" } as Parameters<typeof endpoints>[0]);
  assert.equal(removal.type === "error" && removal.code, "validation-failed");
  assert.equal(dispatched.length, 3);
  assert.equal(recorded.length, 3);
  assert.deepEqual(await answer({ op: "list" }, host), { kind: "answered", reply: JSON.stringify({ status: "available", endpoints: [] }) });
});

void test("an endpoint change that fails or is refused is logged with its outcome, and only a valid name is written", { timeout }, async context => {
  const { endpoints, gateway, recorded, failures, asks, designation } = await fixture(context);
  asks.openDatabase()!.prepare("DELETE FROM director_designation").run();
  asks.openDatabase()!.prepare("INSERT INTO director_designation VALUES (1, ?)").run(JSON.stringify({ ...designation, label: "lead" }));
  const rename = async (newName: string) => {
    const reply = await endpoints({ op: "rename", name: "local", newName, revision: "r".repeat(43), paneId: "pane-director" });
    if (reply.type !== "director.gateway.result" || reply.result.kind !== "answered") assert.fail(JSON.stringify(reply));
    return JSON.parse(reply.result.reply) as ProviderEndpointsResult;
  };
  gateway.answer = () => Promise.reject(new Error("lost"));
  assert.deepEqual(await rename("spare"), { status: "unconfirmed" });
  assert.equal(failures.length, 1);
  gateway.answer = () => Promise.resolve({ status: "unavailable", reason: "name-invalid" });
  await rename(["https:", "", ["models", "example", "test"].join("."), "v1"].join("/"));
  assert.deepEqual(recorded, ['Director "lead": endpoint rename "local" to "spare": unconfirmed',
    'Director "lead": endpoint rename "local" to (name not valid): unavailable (name-invalid)']);
});

const message = (text = "DONE is near", id = randomUUID()): DirectorInboxMessage => ({ id, sender, name: "lane-a", machine: host, text });

void test("a stored message is one unread entry with its text and sender, also when stored again after a restart", { timeout }, async context => {
  const { postMessage, findMessage, openEntries, reopen, request } = await fixture(context);
  const sent = message();
  const first = postMessage(sent);
  assert.ok(first.kind === "entry");
  assert.deepEqual(first.entry.body, { kind: "message", text: sent.text, from: { name: "lane-a", machine: host } });
  // The host stopped between storing and answering, so the same message comes again.
  reopen();
  assert.deepEqual(postMessage(sent), first);
  assert.equal(openEntries().length, 1);
  assert.deepEqual((await request({ action: "read" }, "unread", member)).entries.map(entry => entry.body), [first.entry.body]);
  assert.deepEqual(postMessage({ ...sent, text: "another" }), { kind: "error", code: "conflict", detail: "Entry ID already used" });
  assert.deepEqual([findMessage(sent.id, sent.sender, sent.text), findMessage(sent.id, sent.sender, "another"), findMessage("unknown", sent.sender, sent.text)],
    ["same", "differs", undefined]);
  const identity = { senderKey: "pane-key", written: "--parent" };
  const question = { ...message("Answer needed.\nCan you check?"), question: true, identity };
  assert.equal(postMessage(question).kind, "entry");
  reopen();
  assert.equal(findMessage(question.id, question.sender, question.text, true), "same");
  assert.equal(findMessage(question.id, question.sender, question.text), "differs");
  await request({ action: "ack", id: question.id }, "entry", member);
  assert.equal(findMessage(question.id, question.sender, question.text, true, identity), "same");
  assert.equal(findMessage(sent.id, sent.sender, sent.text, false, identity), "same");
  assert.equal(findMessage(sent.id, sent.sender, sent.text, false, { ...identity, written: "other" }), "differs");
});

void test("a message over the limit, or too large once quoted, is refused with its own words and blocks no reading", { timeout }, async context => {
  const { postMessage, request } = await fixture(context);
  assert.deepEqual(postMessage(message("a".repeat(6_001))),
    { kind: "error", code: "invalid", detail: "A message holds at most 6000 bytes. For a longer one use cairn director post" });
  assert.deepEqual(postMessage(message('\n"'.repeat(2_900))), { kind: "error", code: "invalid",
    detail: "This message is too large once quoted for the inbox. Shorten it, or use cairn director post" });
  assert.equal(postMessage(message("a".repeat(6_000))).kind, "entry");
  assert.equal((await request({ action: "read" }, "unread", member)).entries.length, 1);
});

void test("a message never becomes a question to the operator", { timeout }, async context => {
  const { postMessage, request, listAsks } = await fixture(context);
  const sent = message();
  postMessage(sent);
  assert.deepEqual(await request({ action: "escalate", id: sent.id }, "error", member),
    { kind: "error", code: "invalid", detail: "A message cannot become a question" });
  assert.deepEqual(await listAsks(), []);
  assert.notEqual((await request({ action: "ack", id: sent.id }, "entry", member)).entry.acknowledgedAt, null);
});

void test("no request can post a message entry", () => {
  const frame = { type: "director.inbox.request", requestId: "post", paneId: "pane-orch", operation: { action: "post", id: randomUUID(),
    body: { kind: "message", text: "hello", from: { name: "lane-a", machine: host } } } };
  const parsed = directorInboxRequestSchema.safeParse(frame);
  assert.match(parsed.error?.issues[0]?.message ?? "", /^kind: Use decision, blocked, or named-result\./u);
});

void test("a message without a text or a sender name is not stored and the inbox still reads", { timeout }, async context => {
  const { postMessage, request } = await fixture(context);
  const refused = { kind: "error", code: "invalid", detail: "A message needs a text, and its sender's name and machine" };
  assert.deepEqual(postMessage(message("")), refused);
  assert.deepEqual(postMessage({ ...message(), name: "" }), refused);
  assert.deepEqual((await request({ action: "read" }, "unread", member)).entries, []);
});

void test("a host reset notice uses the same inbox entry after restart", async context => {
  const { postResetNotice, openEntries, reopen } = await fixture(context);
  assert.equal(postResetNotice("codex:reset:post:123", "Codex reset reported."), true);
  const first = openEntries();
  assert.equal(first.length, 1);
  reopen();
  assert.equal(postResetNotice("codex:reset:post:123", "Codex reset reported by two sources."), true);
  assert.deepEqual(openEntries(), first);
  assert.equal(postResetNotice("codex:reset:post:123", "界".repeat(4_000), true), false);
  assert.deepEqual(openEntries(), first);
  assert.equal(postResetNotice("codex:reset:post:123", "Codex reset landed.", true), true);
  const confirmed = openEntries();
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0]?.id, first[0]?.id);
  assert.partialDeepStrictEqual(confirmed[0]?.body, { text: "Codex reset landed." });
});

void test("a first landing reopens an acknowledged reset notice once", async context => {
  const { inbox, request, openEntries } = await fixture(context);
  const cases = [
    ["posted", "@thsottiaux mentioned a reset."],
    ["announced", "Codex reset announced."],
  ] as const;
  for (const [kind, text] of cases) {
    const key = `codex:${kind}:post:123`;
    assert.equal(inbox.postResetNotice(key, host, text), true);
    const [entry] = openEntries();
    assert.ok(entry);
    await request({ action: "ack", id: entry.id }, "entry", member);
    assert.equal(inbox.postResetNotice(key, host, `${text}\nData from SI Resets`, true), true);
    assert.deepEqual(openEntries(), []);
    assert.equal(inbox.postResetNotice(key, host, "Codex reset reported.", "landed"), true);
    assert.deepEqual(openEntries().map(item => item.id), [entry.id]);
    assert.partialDeepStrictEqual(openEntries()[0]?.body, { text: "Codex reset reported." });
    await request({ action: "ack", id: entry.id }, "entry", member);
    assert.equal(inbox.postResetNotice(key, host, "Codex reset reported.", "landed"), true);
    assert.equal(inbox.postResetNotice(key, host, "Codex reset landed.\nAccount 1: 70% to 0%", true), true);
    assert.deepEqual(openEntries(), []);
  }
});

void test("A pre-upgrade reset report can still receive one confirmation", async context => {
  const { inboxPath, postResetNotice, openEntries } = await fixture(context);
  const key = "codex:landed:post:123";
  assert.equal(postResetNotice(key, "Codex reset reported."), true);
  const database = new DatabaseSync(inboxPath);
  try {
    database.prepare("DELETE FROM reset_notice_entries WHERE key = ?").run(key);
  } finally { database.close(); }
  assert.equal(postResetNotice(key, "Codex reset landed.", true), true);
  assert.equal(postResetNotice(key, "Codex reset landed.", true), true);
  assert.deepEqual(openEntries().map(entry => entry.body).filter(body => body.kind === "message").map(body => body.text).sort(),
    ["Codex reset landed.", "Codex reset reported."]);
});

void test("version zero director data survives opening the two-box store", { timeout }, async context => {
  const old = report();
  const resetKey = "codex:reset:post:old";
  const status = { ticket: decision.ticket, whatChanged: "Saved before upgrade", timestamp: now };
  const directorKey = fleetParentRefKey(fleetParentRefFromWire(director));
  const { request, inboxPath, postResetNotice } = await fixture(context, path => {
    const database = new DatabaseSync(path);
    try {
      database.exec(readFileSync(new URL("./stores/director-inbox-v0.sql", import.meta.url), "utf8"));
      database.prepare("INSERT INTO entries (id, director, ask_key, record) VALUES (?, ?, ?, ?)")
        .run(old.id, directorKey, randomUUID(), JSON.stringify({ id: old.id, director, sender, body: old.body, postedAt: now, acknowledgedAt: null, askId: null }));
      database.prepare("INSERT INTO snapshots VALUES (?, ?, ?)").run(fleetParentRefKey(fleetParentRefFromWire(sender)), directorKey,
        JSON.stringify({ sender, body: status }));
      database.prepare("INSERT INTO host_notices VALUES (?)").run(resetKey);
    } finally { database.close(); }
  });
  assert.equal(postResetNotice(resetKey, "Already announced"), true);
  assert.deepEqual((await request({ action: "read" }, "unread", member)).entries.map(entry => entry.id), [old.id]);
  assert.deepEqual((await request({ action: "status-read" }, "status", member)).snapshots, [{ sender, body: status }]);
  assert.ok((await request({ action: "escalate", id: old.id }, "entry", member)).entry.askId);
  assert.equal((await request({ action: "ack", id: old.id }, "entry", member)).entry.acknowledgedAt, now);
  const database = new DatabaseSync(inboxPath, { readOnly: true });
  try {
    assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 0);
    assert.equal(database.prepare("SELECT count(*) AS count FROM inbox_receipts").get()?.count, 0);
  } finally { database.close(); }
});

async function hostFixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "host-inbox-"));
  const path = join(directory, "inbox.sqlite");
  let db: DatabaseSync | undefined;
  let at = new Date(now);
  const errors: unknown[] = [];
  const database = () => db ??= openInbox(path);
  const reopen = () => { db?.close(); db = undefined; };
  const inbox = hostInboxStorage(database, error => { errors.push(error); }, () => at);
  context.after(async () => { reopen(); await rm(directory, { recursive: true, force: true }); });
  return { inbox, database, path, errors, reopen, advance: (ms: number) => { at = new Date(at.getTime() + ms); } };
}

const owner = { ref: director };
const laneMail = { box: "lanes", priority: "normal", senderName: "writer", senderMachine: host } as const;
const sendRequest = (text = "A report") => ({ id: randomUUID(), senderRef: sender, written: "--parent", text, question: false });
const noticeFor = (sequence: number, text = "Turn finished") => ({
  subjectLaneRef: sender, noticeKind: "turn", completionIdentity: { generation: 1, sequence }, text,
});
const storedId = (result: ReturnType<ReturnType<typeof hostInboxStorage>["send"]>): string => {
  assert.equal(result.kind, "committed");
  return result.receipt.entryId;
};
const hostTarget = (id: string) => ({ store: "orchestrator", id } as const);

void test("inbox commits entry and full send receipt together and retries keep the receipt", async context => {
  const { inbox, database, reopen } = await hostFixture(context);
  const message = { ...sendRequest("First\r\nSecond"), urgent: { kind: "live-fault", reason: "Service interrupted" } };
  database().exec("CREATE TRIGGER refuse_receipt BEFORE INSERT ON inbox_receipts BEGIN SELECT raise(ABORT, 'receipt failed'); END");
  assert.deepEqual(inbox.send(owner, message, laneMail), { kind: "error", code: "unavailable", detail: "receipt failed" });
  assert.deepEqual(inbox.openEntries(owner, "lanes"), { kind: "open", entries: [] });
  database().exec("DROP TRIGGER refuse_receipt");
  const accepted = inbox.send(owner, message, laneMail);
  const target = hostTarget(storedId(accepted));
  assert.deepEqual(inbox.ack(owner, [target]), { kind: "acks", results: [{ target, kind: "acked" }] });
  reopen();
  assert.deepEqual(inbox.receipt({ ...message, text: "First\nSecond" }), { ...accepted, urgentPrompt: "pending" });
  assert.deepEqual(inbox.send({ ref: sender }, message, { ...laneMail, box: "orchestrators" }), { ...accepted, replayed: true, urgentPrompt: "pending" });
  database().prepare("UPDATE inbox_entries SET id = ? WHERE id = ?").run(randomUUID(), target.id);
  assert.deepEqual(inbox.receipt(message), accepted);
  for (const changes of [{ text: "Edited" }, { text: "" }, { written: "by-name" }, { question: true }, { senderRef: director },
    { urgent: { ...message.urgent, reason: "Support" } }, { urgent: { ...message.urgent, kind: "operator-waiting" } }]) {
    assert.deepEqual(inbox.send(owner, { ...message, ...changes }, laneMail), { kind: "error", code: "conflict", detail: "Message ID already used" });
  }
  assert.deepEqual(inbox.openEntries(owner, "lanes"), { kind: "open", entries: [] });
});

void test("a newer turn notice keeps its wait and invalidates stale acknowledgements", async context => {
  const { inbox, advance, reopen } = await hostFixture(context);
  const earlier = inbox.upsertNotice(owner, noticeFor(1));
  assert.equal(earlier.kind, "stored");
  const stale = hostTarget(earlier.id);
  inbox.read(owner, "lanes");
  inbox.setWakeProblem(owner, [stale], "Could not wake");
  advance(1);
  const later = inbox.upsertNotice(owner, noticeFor(2, "Latest turn"));
  assert.equal(later.kind, "stored");
  assert.notEqual(later.id, earlier.id);
  assert.equal(inbox.upsertNotice(owner, noticeFor(1)).kind, "replayed");
  assert.equal(inbox.upsertNotice(owner, noticeFor(3, "x".repeat(AGENT_MESSAGE_MAX_BYTES + 1))).kind, "error");
  const open = inbox.openEntries(owner, "lanes");
  assert.equal(open.kind, "open");
  assert.equal(open.entries.length, 1);
  const item = open.entries[0]!;
  assert.equal(item.store, "orchestrator");
  assert.deepEqual([item.entry.id, item.entry.text, item.entry.postedAt, item.entry.readAt, item.entry.wakeProblem],
    [later.id, "Latest turn", now, null, null]);
  const current = hostTarget(later.id);
  assert.deepEqual(inbox.ack(owner, [stale, current]), { kind: "acks", results: [{ target: stale, kind: "not-found" }, { target: current, kind: "acked" }] });
  reopen();
  assert.equal(inbox.upsertNotice(owner, noticeFor(2)).kind, "replayed");
  assert.equal(inbox.upsertNotice(owner, noticeFor(3)).kind, "stored");
  assert.equal(inbox.withdrawNotice(owner, noticeFor(3)).kind, "withdrawn");
  assert.equal(inbox.upsertNotice(owner, noticeFor(3)).kind, "replayed");
  assert.deepEqual(inbox.openEntries(owner, "lanes"), { kind: "open", entries: [] });
});

void test("pages count JSON escaping and carry maximum-size mail on a page by itself", async context => {
  const { inbox } = await hostFixture(context);
  const oldest = storedId(inbox.send(owner, sendRequest(), laneMail));
  const large = storedId(inbox.send(owner, sendRequest('"'.repeat(AGENT_MESSAGE_MAX_BYTES)), { ...laneMail, priority: "director" }));
  const escaped = storedId(inbox.send(owner, sendRequest('"'.repeat(HOST_INBOX_LIMITS.pageBytes / 2)), laneMail));
  assert.equal(inbox.send(owner, sendRequest("x".repeat(AGENT_MESSAGE_MAX_BYTES + 1)), laneMail).kind, "error");
  let after: Extract<ReturnType<typeof inbox.read>, { kind: "page" }>["next"];
  for (const id of [large, oldest, escaped]) {
    const page = inbox.read(owner, "lanes", after);
    assert.equal(page.kind, "page");
    assert.deepEqual(page.entries.map(item => item.entry.id), [id]);
    after = page.next;
  }
  assert.equal(after, undefined);
  assert.deepEqual(inbox.read(owner, "orchestrators"), { kind: "page", entries: [] });
});

void test("a full box refuses new mail while a fitting notice can replace its row", async context => {
  const { inbox } = await hostFixture(context);
  assert.equal(inbox.upsertNotice(owner, noticeFor(1)).kind, "stored");
  for (let index = 1; index < HOST_INBOX_LIMITS.boxEntries; index++) storedId(inbox.send(owner, sendRequest(), laneMail));
  const overflow = sendRequest();
  assert.equal(inbox.send(owner, overflow, laneMail).kind, "error");
  assert.deepEqual(inbox.receipt(overflow), { kind: "missing" });
  assert.equal(inbox.upsertNotice(owner, noticeFor(2)).kind, "stored");
  const byteOwner = { ref: sender };
  const quoted = '"'.repeat(AGENT_MESSAGE_MAX_BYTES);
  for (let index = 0; index < 26; index++) storedId(inbox.send(byteOwner, sendRequest(quoted), laneMail));
  assert.deepEqual(inbox.send(byteOwner, sendRequest(quoted), laneMail), { kind: "error", code: "inbox-full", detail: "Inbox box is full" });
});

void test("retention purges old acknowledged mail and receipts while keeping open mail", async context => {
  const { inbox, database, advance } = await hostFixture(context);
  const closed = sendRequest(), waiting = sendRequest();
  const target = hostTarget(storedId(inbox.send(owner, closed, laneMail)));
  const waitingId = storedId(inbox.send(owner, waiting, laneMail));
  inbox.ack(owner, [target]);
  advance(MESSAGE_KEPT_MS);
  inbox.purge();
  assert.equal(inbox.receipt(closed).kind, "committed");
  advance(1);
  inbox.purge();
  assert.deepEqual(inbox.receipt(closed), { kind: "missing" });
  assert.equal(database().prepare("SELECT id FROM inbox_entries WHERE id = ?").get(target.id), undefined);
  assert.equal(inbox.receipt(waiting).kind, "committed");
  const open = inbox.openEntries(owner, "lanes");
  assert.equal(open.kind, "open");
  assert.deepEqual(open.entries.map(item => item.entry.id), [waitingId]);
  inbox.ack(owner, [hostTarget(waitingId)]);
  advance(MESSAGE_KEPT_MS + 1);
  inbox.purge();
  storedId(inbox.send(owner, sendRequest(), laneMail));
  assert.equal(database().prepare("SELECT seq FROM inbox_entries").get()?.seq, 3);
});

void test("proven aliases merge transitively, including notices under the old keys", async context => {
  const { inbox } = await hostFixture(context);
  const bound = cairnDirector(randomUUID());
  const previous = { ...director, value: JSON.stringify(["claude", "session-previous"]) };
  const oldOwner = { ref: previous };
  const oldMail = storedId(inbox.send(oldOwner, sendRequest(), laneMail));
  assert.equal(inbox.upsertNotice(oldOwner, noticeFor(1)).kind, "stored");
  const latest = inbox.upsertNotice(owner, noticeFor(2));
  assert.equal(latest.kind, "stored");
  inbox.bindAlias({ ref: bound, provenAlias: director });
  inbox.bindAlias({ ref: director, provenAlias: previous });
  assert.deepEqual(inbox.holds(bound, previous), { kind: "ownership", same: true });
  const read = inbox.read({ ref: bound }, "lanes");
  assert.equal(read.kind, "page");
  assert.deepEqual(read.entries.map(item => item.entry.id), [oldMail, latest.id]);
});

void test("unread mail follows a promoted or demoted director by identity", { timeout }, async context => {
  const { roles, asks, designation, request, hostInbox } = await fixture(context);
  const legacy = report();
  await request(legacy, "entry");
  roles.setRole(director, "orchestrator");
  const other = { ...director, value: JSON.stringify(["claude", "session-other"]) };
  designate(asks, designation, other);
  const demoted = hostInbox().read(owner, "orchestrators");
  assert.equal(demoted.kind, "page");
  assert.deepEqual(demoted.entries.map(item => item.entry.id), [legacy.id]);
  assert.deepEqual(hostInbox().read({ ref: other }, "orchestrators"), { kind: "page", entries: [] });
  const peerMail = storedId(hostInbox().send(owner, sendRequest(), { ...laneMail, box: "orchestrators" }));
  designate(asks, designation, director);
  const promoted = hostInbox().read(owner, "orchestrators");
  assert.equal(promoted.kind, "page");
  assert.deepEqual(promoted.entries.map(item => item.entry.id), [legacy.id, peerMail]);
  assert.deepEqual((await request({ action: "read" }, "unread", member)).entries.map(entry => entry.id), [legacy.id]);
});

void test("corrupt and empty inbox files fail closed without being replaced", async context => {
  const { inbox, path, errors } = await hostFixture(context);
  for (const bytes of [Buffer.from("not a SQLite file"), Buffer.alloc(0)]) {
    writeFileSync(path, bytes);
    const read = inbox.read(owner, "lanes");
    assert.equal(read.kind, "error");
    assert.equal(read.code, "unavailable");
    assert.equal(inbox.send(owner, sendRequest(), laneMail).kind, "error");
    assert.deepEqual(readFileSync(path), bytes);
  }
  assert.equal(errors.length, 4);
});

void test("an incomplete upgraded inbox refuses to recreate a missing receipt table", async context => {
  const { inbox, database, reopen, path } = await hostFixture(context);
  database().exec("DROP TABLE inbox_receipts");
  reopen();
  const before = readFileSync(path);
  const result = inbox.read(owner, "lanes");
  assert.equal(result.kind, "error");
  assert.equal(result.code, "unavailable");
  assert.match(result.detail, /missing tables: inbox_receipts/u);
  assert.deepEqual(readFileSync(path), before);
});

void test("a failed first initialization leaves no empty inbox at the final path", async context => {
  const { path } = await hostFixture(context);
  const blockWal = context.mock.method(DatabaseSync.prototype, "prepare", () => { throw new Error("WAL unavailable"); });
  assert.throws(() => openInbox(path), /WAL unavailable/u);
  assert.throws(() => readFileSync(path), { code: "ENOENT" });
  blockWal.mock.restore();
  openInbox(path).close();
});

void test("alias bindings cannot join distinct Cairn IDs across old sessions", async context => {
  const { inbox, database } = await hostFixture(context);
  const first = cairnDirector(randomUUID()), second = cairnDirector(randomUUID());
  assert.deepEqual(inbox.bindAlias({ ref: first, provenAlias: director }), { kind: "bound" });
  database().exec("CREATE TRIGGER reject_alias BEFORE INSERT ON aliases BEGIN SELECT raise(ABORT, 'attempted alias write'); END");
  assert.deepEqual(inbox.bindAlias({ ref: second, provenAlias: director }), { kind: "error", code: "conflict",
    detail: "Inbox aliases join distinct Harborwall IDs" });
  database().exec("DROP TRIGGER reject_alias");
  assert.deepEqual(inbox.holds(first, second), { kind: "ownership", same: false });
  database().prepare("INSERT INTO aliases VALUES (?, ?)").run(fleetParentRefKey(fleetParentRefFromWire(second)), fleetParentRefKey(fleetParentRefFromWire(director)));
  assert.deepEqual(inbox.holds(first, director), { kind: "ownership", same: false });
});

for (const scenario of ["conflicting bindings", "one binding", "unread count"] as const) {
  void test(`a successor inbox handles ${scenario} for a session predecessor`, { timeout }, async context => {
    const { asks, hostInbox, inboxPath } = await fixture(context);
    const primary = cairnDirector("previous-id"), next = cairnDirector("next-id");
    const inbox = hostInbox();
    assert.equal(inbox.bindAlias({ ref: primary, provenAlias: director }).kind, "bound");
    storedId(inbox.send({ ref: scenario === "conflicting bindings" ? director : primary }, sendRequest(), laneMail));
    if (scenario === "conflicting bindings") {
      const database = new DatabaseSync(inboxPath);
      try {
        const key = (ref: typeof primary | typeof director) => fleetParentRefKey(fleetParentRefFromWire(ref));
        database.prepare("INSERT INTO aliases VALUES (?, ?)").run(key(director), key(cairnDirector("conflicting-id")));
      } finally { database.close(); }
    }
    const predecessor = scenario === "unread count" ? primary : director;
    asks.openDatabase()!.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)").run("switch", predecessor.value,
      JSON.stringify({ predecessor: { ref: predecessor, sessionRef: director }, children: [] }),
      JSON.stringify({ ref: next, sessionRef: { ...director, value: '["codex","next-session"]' } }));
    if (scenario === "unread count") assert.deepEqual(inbox.unreadCount({ ref: next }), { kind: "count", count: 1 });
    const page = inbox.read({ ref: next }, "lanes");
    assert.equal(page.kind, "page");
    assert.equal(page.entries.length, scenario === "conflicting bindings" ? 0 : 1);
  });
}

void test("a reopened agent cannot read or acknowledge the successor's inherited inbox", { timeout }, async context => {
  const { asks, hostInbox, laneRequest, memberFeed } = await fixture(context);
  const previous = cairnDirector("previous-id"), next = cairnDirector("next-id");
  const nextSession = { ...director, value: '["claude","next-session"]' };
  const id = storedId(hostInbox().send({ ref: director }, sendRequest(), laneMail));
  asks.openDatabase()!.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)").run("switch", previous.value,
    JSON.stringify({ predecessor: { ref: previous, sessionRef: director }, children: [] }),
    JSON.stringify({ ref: next, sessionRef: nextSession }));
  const requestInbox = async (operation: object) => {
    const reply = await laneRequest(member, { type: "agent.inbox.request", paneId: "pane-director", operation });
    assert.equal(reply.type, "agent.inbox.result");
    return reply.result;
  };
  memberFeed.emit(agentList([boundDirector("reopened-id")]));
  const refused = { kind: "error", code: "unauthorized", detail: "Agent was replaced" };
  const read = { action: "read" }, ack = { action: "ack", ids: [id] };
  const reopened = [await requestInbox(read), await requestInbox(ack)];
  memberFeed.emit(agentList([boundDirector(next.value, "next-session")]));
  assert.deepEqual(reopened, [refused, refused]);
  const inherited = await requestInbox(read);
  assert.equal(inherited.kind, "entries");
  assert.deepEqual(inherited.entries.map(entry => entry.id), [id]);
  assert.equal(inherited.entries[0]?.acknowledgedAt, undefined);
  assert.deepEqual(await requestInbox(ack), { kind: "acked", results: [{ id, status: "acked" }] });
});

void test("a reopened director cannot read status or escalate inbox entries", { timeout }, async context => {
  const { asks, request, laneRequest, memberFeed, designation } = await fixture(context);
  const reopened = cairnDirector(randomUUID());
  const { entry } = await request(report(), "entry");
  memberFeed.emit(agentList([boundDirector(reopened.value)]));
  designate(asks, designation, reopened);
  asks.openDatabase()!.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)").run("switch", director.value,
    JSON.stringify({ predecessor: { ref: director, sessionRef: director }, children: [] }),
    JSON.stringify({ ref: sender, sessionRef: sender }));
  const call = (operation: Operation) => laneRequest(member, { type: "director.inbox.request", paneId: "pane-director", operation });
  const replies = [await call({ action: "status-read" }), await call({ action: "escalate", id: entry.id })];
  assert.partialDeepStrictEqual(replies, [{ result: { detail: "Agent was replaced" } }, { result: { detail: "Agent was replaced" } }]);
});

void test("a saved inbox alias is checked before the successor inherits it", { timeout }, async context => {
  const { asks, laneRequest, memberFeed, hostInbox } = await fixture(context);
  const old = cairnDirector(randomUUID()), next = cairnDirector(randomUUID());
  assert.equal(hostInbox().bindAlias({ ref: old, provenAlias: director }).kind, "bound");
  const id = storedId(hostInbox().send({ ref: old }, sendRequest(), laneMail));
  asks.openDatabase()!.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)").run("switch", director.value,
    JSON.stringify({ predecessor: { ref: director, sessionRef: director }, children: [] }),
    JSON.stringify({ ref: next, sessionRef: { ...director, value: '["claude","next-session"]' } }));
  const read = () => laneRequest(member, { type: "agent.inbox.request", paneId: "pane-director", operation: { action: "read" } });
  memberFeed.emit(agentList([boundDirector(old.value, "after-clear")]));
  assert.partialDeepStrictEqual(await read(), { result: { kind: "error", detail: "Agent was replaced" } });
  memberFeed.emit(agentList([boundDirector(next.value, "next-session")]));
  assert.partialDeepStrictEqual(await read(), { result: { kind: "entries", entries: [{ id }] } });
});

void test("agent inbox refuses read and acknowledge when the switch store cannot be read", { timeout }, async context => {
  const { asks, laneRequest } = await fixture(context);
  asks.openDatabase()!.exec("DROP TABLE harness_switches");
  const read = { action: "read" }, ack = { action: "ack", ids: [randomUUID()] };
  for (const operation of [read, ack]) {
    const reply = await laneRequest(member, { type: "agent.inbox.request", paneId: "pane-director", operation });
    assert.partialDeepStrictEqual(reply, { type: "agent.inbox.result", result: { kind: "error", code: "unavailable",
      detail: "Inbox temporarily unavailable. Try again in a minute." } });
  }
});

void test("a damaged switch row only refuses the inbox it could name", { timeout }, async context => {
  const { asks, hostInbox, laneRequest, memberFeed, failures } = await fixture(context);
  const healthy = { ...director, value: '["claude","healthy-session"]' };
  const id = storedId(hostInbox().send({ ref: healthy }, sendRequest(), laneMail));
  const database = asks.openDatabase()!;
  database.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)").run("damaged", fleetParentRefKey(fleetParentRefFromWire(director)),
    JSON.stringify({ predecessor: null, children: [] }), JSON.stringify({}));
  const read = async (session: string) => {
    memberFeed.emit(agentList([boundDirector(randomUUID(), session)]));
    const reply = await laneRequest(member, { type: "agent.inbox.request", paneId: "pane-director", operation: { action: "read" } });
    assert.equal(reply.type, "agent.inbox.result");
    return reply.result;
  };
  assert.partialDeepStrictEqual(await read("session-director"), { kind: "error", code: "unavailable" });
  database.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, NULL)").run("unrelated", healthy.value,
    JSON.stringify({ predecessor: { ref: healthy, sessionRef: healthy }, children: [] }));
  const page = await read("healthy-session");
  assert.equal(page.kind, "entries");
  assert.deepEqual(page.entries.map(entry => entry.id), [id]);
  assert.equal(failures.filter(error => String(error).includes("Skipped harness switch damaged")).length, 1);
});

void test("a resumed director can read and post under a new Cairn ID on a previously bound session", { timeout }, async context => {
  const { request, memberFeed, failures, postResetNotice, hostInbox } = await fixture(context);
  const previous = cairnDirector(randomUUID());
  const resumed = cairnDirector(randomUUID());
  memberFeed.emit(agentList([boundDirector(previous.value), rawAgent("other")]));
  const oldPost = report();
  await request(oldPost, "entry");
  memberFeed.emit(agentList([boundDirector(resumed.value), rawAgent("other")]));
  const ownPost = report();
  await request(ownPost, "entry");
  assert.deepEqual((await request({ action: "read" }, "unread", member)).entries.map(entry => entry.id), [ownPost.id]);
  assert.equal((await request({ action: "ack", id: oldPost.id }, "error", member)).code, "not-found");
  assert.equal((await request({ action: "ack", id: ownPost.id }, "entry", member)).entry.acknowledgedAt, now);
  assert.equal(postResetNotice("new-director-reset", "Reset seen"), true);
  assert.deepEqual(hostInbox().holds(previous, resumed), { kind: "ownership", same: false });
  assert.match(String(failures.at(-1)), /distinct Harborwall IDs/u);
});

void test("a version zero double binding leaves each Cairn inbox readable without crossing the shared session", { timeout }, async context => {
  const oldRef = cairnDirector(randomUUID()), newRef = cairnDirector(randomUUID());
  const safeSession = { ...director, value: JSON.stringify(["claude", "earlier-safe-session"]) };
  const oldPost = report(), newPost = report(), sharedPost = report(), safePost = report();
  const key = (ref: typeof director | typeof oldRef) => fleetParentRefKey(fleetParentRefFromWire(ref));
  const { request, memberFeed, failures } = await fixture(context, path => {
    const database = new DatabaseSync(path);
    try {
      database.exec(readFileSync(new URL("./stores/director-inbox-v0.sql", import.meta.url), "utf8"));
      for (const [ref, alias] of [[oldRef, director], [director, newRef], [newRef, safeSession]] as const) {
        database.prepare("INSERT INTO aliases VALUES (?, ?)").run(key(ref), key(alias));
      }
      for (const [ref, post] of [[oldRef, oldPost], [newRef, newPost], [director, sharedPost], [safeSession, safePost]] as const) {
        database.prepare("INSERT INTO entries (id, director, ask_key, record) VALUES (?, ?, ?, ?)")
          .run(post.id, key(ref), randomUUID(), JSON.stringify({ id: post.id, director: ref, sender, body: post.body, postedAt: now, acknowledgedAt: null, askId: null }));
      }
    } finally { database.close(); }
  });
  memberFeed.emit(agentList([boundDirector(newRef.value), rawAgent("other")]));
  assert.deepEqual((await request({ action: "read" }, "unread", member)).entries.map(entry => entry.id), [newPost.id, safePost.id]);
  const after = report();
  await request(after, "entry");
  assert.deepEqual((await request({ action: "read" }, "unread", member)).entries.map(entry => entry.id), [after.id, newPost.id, safePost.id]);
  memberFeed.emit(agentList([boundDirector(oldRef.value), rawAgent("other")]));
  assert.deepEqual((await request({ action: "read" }, "unread", member)).entries.map(entry => entry.id), [oldPost.id]);
  assert.match(String(failures.at(-1)), /distinct Harborwall IDs/u);
});

void test("inbox creation publishes the staged database when hard links are unavailable", async context => {
  const { path } = await hostFixture(context);
  const link = context.mock.method(fs, "linkSync", () => {
    throw Object.assign(new Error("Hard links unavailable"), { code: "ENOTSUP" });
  });
  syncBuiltinESMExports();
  try { openInbox(path).close(); }
  finally { link.mock.restore(); syncBuiltinESMExports(); }
  const db = openInbox(path);
  try { assert.equal(db.prepare("PRAGMA quick_check").get()?.quick_check, "ok"); }
  finally { db.close(); }
});

void test("equal turn completions keep the earliest pending notice and stay closed after acknowledgement", async context => {
  const { inbox, advance } = await hostFixture(context);
  const bound = cairnDirector(randomUUID());
  const earliest = inbox.upsertNotice(owner, noticeFor(1, "First arrival"));
  assert.equal(earliest.kind, "stored");
  advance(1);
  assert.equal(inbox.upsertNotice({ ref: bound }, noticeFor(1, "Second arrival")).kind, "stored");
  inbox.bindAlias({ ref: bound, provenAlias: director });
  const read = inbox.read({ ref: bound }, "lanes");
  assert.equal(read.kind, "page");
  assert.deepEqual(read.entries.map(item => item.entry.id), [earliest.id]);
  const separate = { ...director, value: "another-session" };
  assert.equal(inbox.upsertNotice({ ref: separate }, noticeFor(1)).kind, "stored");
  inbox.ack(owner, [hostTarget(earliest.id)]);
  inbox.bindAlias({ ref: bound, provenAlias: separate });
  assert.deepEqual(inbox.openEntries(owner, "lanes"), { kind: "open", entries: [] });
  assert.equal(inbox.upsertNotice(owner, noticeFor(1)).kind, "replayed");
});

void test("unread legacy entries count toward the orchestrators box limit", { timeout }, async context => {
  const { request, hostInbox } = await fixture(context);
  const legacy = report();
  await request(legacy, "entry");
  const inbox = hostInbox();
  const peerMail = { ...laneMail, box: "orchestrators" } as const;
  for (let index = 1; index < HOST_INBOX_LIMITS.boxEntries; index++) storedId(inbox.send(owner, sendRequest(), peerMail));
  const overflow = sendRequest();
  assert.deepEqual(inbox.send(owner, overflow, peerMail), { kind: "error", code: "inbox-full", detail: "Inbox box is full" });
  assert.deepEqual(await request(report(), "error"), { kind: "error", code: "inbox-full", detail: "Inbox box is full" });
  await request({ action: "ack", id: legacy.id }, "entry", member);
  assert.equal(inbox.send(owner, overflow, peerMail).kind, "committed");
});

void test("retention keeps legacy post IDs and a cleanup failure leaves reads available", { timeout }, async context => {
  const { request, hostInbox, advance, inboxPath, failures } = await fixture(context);
  const post = report();
  await request(post, "entry");
  const acknowledged = await request({ action: "ack", id: post.id }, "entry", member);
  const stored = storedId(hostInbox().send(owner, sendRequest(), laneMail));
  hostInbox().ack(owner, [hostTarget(stored)]);
  const waiting = report();
  await request(waiting, "entry");
  const control = new DatabaseSync(inboxPath);
  try {
    control.exec("CREATE TRIGGER fail_purge BEFORE DELETE ON inbox_entries BEGIN SELECT raise(ABORT, 'cleanup failed'); END");
    advance(MESSAGE_KEPT_MS + 1);
    assert.deepEqual((await request({ action: "read" }, "unread", member)).entries.map(entry => entry.id), [waiting.id]);
    assert.match(String(failures.at(-1)), /cleanup failed/u);
    control.exec("DROP TRIGGER fail_purge");
    assert.deepEqual(await request(post, "entry"), acknowledged);
    assert.equal(control.prepare("SELECT id FROM inbox_entries WHERE id = ?").get(stored), undefined);
  } finally { control.close(); }
});

void test("reset notices report alias write failures and a closed host inbox refuses calls", { timeout }, async context => {
  const { request, memberFeed, inboxPath, failures, postResetNotice, hostInbox, closeInbox, laneRequest } = await fixture(context);
  await request(report(), "entry");
  memberFeed.emit(agentList([boundDirector(randomUUID()), rawAgent("other")]));
  const control = new DatabaseSync(inboxPath);
  try {
    control.exec("CREATE TRIGGER fail_alias BEFORE INSERT ON aliases BEGIN SELECT raise(ABORT, 'alias write failed'); END");
    assert.equal(postResetNotice("reset", "Reset seen"), false);
    assert.match(String(failures.at(-1)), /alias write failed/u);
    assert.equal(control.prepare("SELECT count(*) AS count FROM host_notices").get()?.count, 0);
  } finally { control.close(); }
  closeInbox();
  const previousFailures = failures.length;
  const reply = await laneRequest(member, { type: "agent.inbox.request", paneId: "pane-director", operation: { action: "read" } });
  assert.equal(reply.type, "agent.inbox.result");
  assert.deepEqual(reply.result, { kind: "error", code: "unavailable" });
  assert.equal(failures.length, previousFailures);
  assert.equal(hostInbox().read(owner, "lanes").kind, "error");
});

function checkNoticeReferences(db: DatabaseSync): void {
  assert.deepEqual(db.prepare(`SELECT entry_id FROM inbox_notices
    WHERE entry_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inbox_entries WHERE id = entry_id AND acked_at IS NULL)
    UNION ALL SELECT id FROM inbox_entries
    WHERE acked_at IS NULL AND json_extract(record, '$.source') = 'host' AND json_extract(record, '$.noticeKind') <> id
      AND NOT EXISTS (SELECT 1 FROM inbox_notices WHERE entry_id = id)`).all(), []);
}

const noNotice = { kind: "absent" } as const;
type NoticeSample = Readonly<{ sequence: number; kind: "absent" | "pending" | "settled" }>;

function seedRestoreNotice(db: DatabaseSync, sample: NoticeSample, text: string): RestoredNoticeState {
  if (sample.kind === "absent") return noNotice;
  const notice = noticeFor(sample.sequence, text);
  const inbox = hostInboxStorage(() => db, error => assert.fail(String(error)), () => new Date(now));
  if (sample.kind === "settled") {
    assert.equal(inbox.withdrawNotice(owner, notice).kind, "withdrawn");
    return { kind: "settled", completion: notice.completionIdentity };
  }
  assert.equal(inbox.upsertNotice(owner, notice).kind, "stored");
  const found = [...readInboxNoticeSnapshot(db).pending.values()][0]!;
  return { kind: "pending", ...found, completion: notice.completionIdentity };
}

function checkJoinedState(original: RestoredNoticeState, newer: RestoredNoticeState, expected: RestoredNoticeState, label: string): void {
  const joined = reconcileNoticeState(original, newer);
  assert.strictEqual(joined, expected, label);
  assert.strictEqual(reconcileNoticeState(joined, newer), joined, label);
  if (original.kind !== "absent") assert.strictEqual(reconcileNoticeState(original, noNotice), original, label);
  if (newer.kind !== "absent") assert.strictEqual(reconcileNoticeState(noNotice, newer), newer, label);
}

function checkRestoredTurn(actual: ReturnType<typeof readInboxNoticeSnapshot>, expected: RestoredNoticeState,
  original: RestoredNoticeState, unrelatedId: string, label: string): void {
  const turn = actual.notices.find(row => row.kind === "turn");
  if (expected.kind === "absent") assert.equal(turn, undefined, label);
  else {
    assert.deepEqual(turn?.completion, expected.completion, label);
    assert.equal(turn?.entryId, expected.kind === "pending" ? expected.entry.id : null, label);
  }
  if (expected.kind === "pending") {
    const persisted = actual.pending.get(expected.entry.id)?.entry;
    assert.equal(persisted?.postedAt, expected.entry.postedAt, label);
    assert.equal(persisted?.text, expected.entry.text, label);
    if (original.kind === "pending") {
      assert.equal(persisted?.seq, original.entry.seq, label);
      assert.deepEqual([...actual.pending.keys()], [expected.entry.id, unrelatedId], label);
    }
  }
}

const rank = (sample: NoticeSample) => sample.sequence * 2 + Number(sample.kind === "settled");

function checkNoticePair(saved: Awaited<ReturnType<typeof hostFixture>>, live: Awaited<ReturnType<typeof hostFixture>>,
  before: NoticeSample, after: NoticeSample): void {
  const label = JSON.stringify([before, after]);
  for (const db of [saved.database(), live.database()]) db.exec("DELETE FROM inbox_notices; DELETE FROM inbox_entries");
  const original = seedRestoreNotice(saved.database(), before, "Saved body");
  const newer = seedRestoreNotice(live.database(), after, "Live body");
  const expected = rank(after) > rank(before) ? newer : original;
  checkJoinedState(original, newer, expected, label);

  const unrelated = saved.inbox.upsertNotice(owner, { ...noticeFor(1), noticeKind: "other-turn" });
  assert.equal(unrelated.kind, "stored");
  const snapshot = readInboxNoticeSnapshot(live.database());
  inTransaction(saved.database(), () => mergeRestoredInboxNotices(saved.database(), snapshot));
  saved.reopen();
  checkNoticeReferences(saved.database());
  const actual = readInboxNoticeSnapshot(saved.database());
  checkRestoredTurn(actual, expected, original, unrelated.id, label);
}

void test("notice reconciliation covers every saved and live state pair in SQLite", async context => {
  const saved = await hostFixture(context), live = await hostFixture(context);
  const cases: readonly NoticeSample[] = [{ sequence: 0, kind: "absent" },
    { sequence: 1, kind: "pending" }, { sequence: 1, kind: "settled" },
    { sequence: 2, kind: "pending" }, { sequence: 2, kind: "settled" }];
  for (const before of cases) for (const after of cases) checkNoticePair(saved, live, before, after);
});

void test("restore joins aliased recipient and subject notices by completion", async context => {
  const saved = await hostFixture(context), live = await hostFixture(context);
  const recipient = cairnDirector(randomUUID()), subject = { ...recipient, node: host, value: randomUUID() };
  const older = saved.inbox.upsertNotice(owner, noticeFor(1));
  const newer = saved.inbox.upsertNotice({ ref: recipient }, { ...noticeFor(2), subjectLaneRef: subject });
  assert.equal(older.kind, "stored");
  assert.equal(newer.kind, "stored");
  assert.equal(live.inbox.bindAlias({ ref: recipient, provenAlias: director }).kind, "bound");
  assert.equal(live.inbox.bindAlias({ ref: subject, provenAlias: sender }).kind, "bound");
  assert.equal(live.inbox.withdrawNotice({ ref: recipient }, { ...noticeFor(1), subjectLaneRef: subject }).kind, "withdrawn");

  assert.equal(live.inbox.appendNotice(owner, { id: randomUUID(), box: "orchestrators", subject: sender, text: "Crew update" }).kind, "stored");
  inTransaction(saved.database(), () => mergeRestoredInboxNotices(saved.database(), readInboxNoticeSnapshot(live.database())));
  assert.partialDeepStrictEqual(saved.inbox.openEntries(owner, "orchestrators"), { kind: "open", entries: [{ entry: { text: "Crew update" } }] });
  checkNoticeReferences(saved.database());
  assert.deepEqual(readInboxNoticeSnapshot(saved.database()).notices.map(row => row.entryId), [newer.id]);
  assert.equal(saved.inbox.upsertNotice(owner, noticeFor(2)).kind, "replayed");
  assert.equal(saved.inbox.withdrawHostNotice(newer.id).kind, "withdrawn"); checkNoticeReferences(saved.database());
});

const restoreOperation = fc.record({
  action: fc.constantFrom("notice", "mail", "ack", "purge", "save", "alias", "rollback", "empty-live", "interrupted-open"),
  key: fc.integer({ min: 0, max: 2 }),
});
type RestoreOperation = typeof restoreOperation extends fc.Arbitrary<infer Operation> ? Operation : never;
type ModelNotice = Readonly<{ sequence: number; id: string | null }>;
type InboxModel = { notices: Map<number, ModelNotice>; mail: Map<string, boolean>; bound: boolean };
const blankModel = (): InboxModel => ({ notices: new Map(), mail: new Map(), bound: false });

function checkInboxModel(db: DatabaseSync, inbox: ReturnType<typeof hostInboxStorage>, current: InboxModel,
  bound: ReturnType<typeof cairnDirector>, other: ReturnType<typeof cairnDirector>): void {
  checkNoticeReferences(db);
  const snapshot = readInboxNoticeSnapshot(db);
  assert.deepEqual(new Map(snapshot.notices.map(row => [Number(row.kind), { sequence: row.completion.sequence, id: row.entryId }])), current.notices);
  const open = inbox.openEntries(owner, "lanes");
  assert.equal(open.kind, "open");
  assert.deepEqual(new Set(open.entries.filter(item => item.entry.kind === "message").map(item => item.entry.id)),
    new Set([...current.mail].filter(([, acked]) => !acked).map(([id]) => id)));
  for (const [kind, accepted] of current.notices) {
    assert.equal(inbox.upsertNotice(owner, { ...noticeFor(accepted.sequence), noticeKind: String(kind) }).kind, "replayed");
  }
  assert.deepEqual(inbox.holds(bound, director), { kind: "ownership", same: current.bound });
  assert.deepEqual(inbox.holds(bound, other), { kind: "ownership", same: false });
  if (current.bound) {
    const checkCollision = hostInboxStorage(() => db, () => undefined);
    assert.equal(checkCollision.bindAlias({ ref: other, provenAlias: director }).kind, "error");
    assert.deepEqual(checkCollision.holds(other, director), { kind: "ownership", same: false });
  }
}

function acknowledgeModelEntry(inbox: ReturnType<typeof hostInboxStorage>, model: InboxModel, key: number): void {
  const notice = model.notices.get(key);
  const mail = [...model.mail].find(([, acked]) => !acked);
  const id = notice?.id ?? mail?.[0];
  if (id === undefined) return;
  const target = hostTarget(id);
  assert.deepEqual(inbox.ack(owner, [target]), { kind: "acks", results: [{ kind: "acked", target }] });
  if (notice?.id != null) model.notices.set(key, { ...notice, id: null });
  else model.mail.set(id, true);
}

function restoreModel(saved: InboxModel, live: InboxModel): InboxModel {
  const notices = new Map(saved.notices);
  for (const [kind, after] of live.notices) {
    const before = notices.get(kind);
    if (before === undefined || after.sequence > before.sequence || (after.sequence === before.sequence && after.id === null)) {
      notices.set(kind, after);
    }
  }
  return { notices, mail: new Map(saved.mail), bound: saved.bound || (live.bound && live.notices.size > 0) };
}

function exerciseInboxRestore(path: string, steps: readonly RestoreOperation[]): void {
  const backup = path + ".backup";
  let db = openInbox(path), at = Date.parse(now), sequence = 0;
  let current = blankModel(), saved = blankModel();
  const inbox = hostInboxStorage(() => db, error => assert.fail(String(error)), () => new Date(at));
  const bound = cairnDirector(randomUUID()), other = cairnDirector(randomUUID());
  const replace = (from?: string) => {
    db.close();
    rmSync(path);
    if (from !== undefined) copyFileSync(from, path);
    db = openInbox(path);
  };
  try {
    for (const { action, key } of steps) {
      const notice = { ...noticeFor(sequence), noticeKind: String(key) };
      switch (action) {
        case "notice": {
          sequence += 1;
          const stored = inbox.upsertNotice(owner, { ...notice, completionIdentity: { generation: 1, sequence } });
          assert.equal(stored.kind, "stored");
          current.notices.set(key, { sequence, id: stored.id });
          break;
        }
        case "mail": current.mail.set(storedId(inbox.send(owner, sendRequest(), laneMail)), false); break;
        case "ack": acknowledgeModelEntry(inbox, current, key); break;
        case "purge":
          at += MESSAGE_KEPT_MS + 1;
          assert.equal(inbox.purge().kind, "purged");
          current.mail = new Map([...current.mail].filter(([, acked]) => !acked));
          break;
        case "save":
          db.close();
          copyFileSync(path, backup);
          db = openInbox(path);
          saved = { notices: new Map(current.notices), mail: new Map(current.mail), bound: current.bound };
          break;
        case "alias":
          assert.equal(inbox.bindAlias({ ref: bound, provenAlias: director }).kind, "bound");
          current.bound = true;
          break;
        case "empty-live":
          replace();
          current = blankModel();
          break;
        case "rollback": {
          const snapshot = readInboxNoticeSnapshot(db);
          replace(backup);
          inTransaction(db, () => mergeRestoredInboxNotices(db, snapshot));
          current = restoreModel(saved, current);
          break;
        }
        case "interrupted-open":
          db.exec("BEGIN IMMEDIATE; DELETE FROM inbox_notices");
          db.close();
          db = openInbox(path);
          break;
      }
      checkInboxModel(db, inbox, current, bound, other);
    }
  } finally { db.close(); }
}

void test("notice state survives sends, acknowledgements, purge, alias binds and interrupted restores", async context => {
  const { path } = await hostFixture(context);
  fc.assert(fc.property(fc.array(restoreOperation, { maxLength: 36 }), steps => {
    rmSync(path, { force: true });
    const setup: RestoreOperation[] = [
      { action: "notice", key: 0 }, { action: "notice", key: 1 }, { action: "mail", key: 0 }, { action: "save", key: 0 },
      { action: "empty-live", key: 0 }, { action: "rollback", key: 0 }, { action: "alias", key: 0 },
      { action: "ack", key: 1 }, { action: "purge", key: 0 }, { action: "notice", key: 0 },
      { action: "interrupted-open", key: 0 }, { action: "rollback", key: 0 },
    ];
    exerciseInboxRestore(path, [...setup, ...steps]);
  }), { seed: 7956, numRuns: 40 });
});

void test("agent inbox keeps aliased backlog with its demoted owner and scopes batch acknowledgements", { timeout }, async context => {
  const { laneRequest, hostInbox, roles, memberFeed, advance, onInboxChange } = await fixture(context);
  const changes: string[] = [];
  onInboxChange(change => { changes.push(change); });
  const wire = async (node: string, paneId: string, operation: object) => {
    const reply = await laneRequest(node, { type: "agent.inbox.request", paneId, operation });
    assert.equal(reply.type, "agent.inbox.result", JSON.stringify(reply));
    return reply.result;
  };
  const historical = storedId(hostInbox().send(owner, sendRequest(), laneMail));
  const foreign = storedId(hostInbox().send({ ref: sender }, sendRequest(), laneMail));
  const ack = (ids: string[]) => ({ action: "ack", ids });
  assert.deepEqual(await wire(host, "pane-missing", { action: "read" }), { kind: "error", code: "not-found" });
  assert.deepEqual(await wire(host, "pane-director", { action: "read" }), { kind: "entries", entries: [], hasMore: false });
  assert.deepEqual(await wire(host, "pane-director", ack([historical])),
    { kind: "acked", results: [{ id: historical, status: "not-found" }] });

  const cairnId = randomUUID();
  roles.setRole(director, "lane");
  memberFeed.emit(agentList([rawAgent("director", { cairn_agent_id: cairnId, cairn_agent_id_status: "bound" })]));
  const read = await wire(member, "pane-director", { action: "read" });
  assert.equal(read.kind, "entries");
  assert.deepEqual(read.entries.map(entry => entry.id), [historical]);

  memberFeed.emit(agentList([rawAgent("director", { cairn_agent_id: cairnId, cairn_agent_id_status: "bound",
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "replacement" } })]));
  const missing = randomUUID();
  const batch = await wire(member, "pane-director", ack([historical, historical, missing, foreign]));
  assert.deepEqual(batch, { kind: "acked", results: [
    { id: historical, status: "acked" }, { id: historical, status: "already-acked" },
    { id: missing, status: "not-found" }, { id: foreign, status: "not-found" },
  ] });
  assert.deepEqual(changes, []);
  advance(MESSAGE_KEPT_MS + 1);
  assert.equal(hostInbox().purge().kind, "purged");
  assert.deepEqual(await wire(member, "pane-director", ack([historical])),
    { kind: "acked", results: [{ id: historical, status: "not-found" }] });
});

void test("agent inbox pages order both boxes and bind cursors to an owner and snapshot", { timeout }, async context => {
  const { laneRequest, hostInbox, inboxPath, request, postResetNotice } = await fixture(context);
  const send = (box: "lanes" | "orchestrators", priority: "normal" | "director" = "normal", text?: string) =>
    storedId(hostInbox().send(owner, sendRequest(text), { ...laneMail, box, priority }));
  const lane = send("lanes");
  const peer = send("orchestrators");
  const laneLater = send("lanes");
  const peerLater = send("orchestrators");
  const large = send("orchestrators", "director", "x".repeat(HOST_INBOX_LIMITS.pageBytes + 1));
  const wire = async (fields: object, node = member, paneId = "pane-director") => {
    const reply = await laneRequest(node, { type: "agent.inbox.request", paneId, operation: { action: "read", ...fields } });
    assert.equal(reply.type, "agent.inbox.result", JSON.stringify(reply));
    return reply.result;
  };
  assert.equal(postResetNotice("reset", "Reset reported"), true);
  const first = await wire({});
  assert.equal(first.kind, "entries");
  assert.deepEqual(first.entries.map(entry => entry.id), [large]);
  assert.equal(first.hasMore, true);
  assert.ok(first.nextCursor);
  const database = new DatabaseSync(inboxPath, { readOnly: true });
  try {
    assert.deepEqual(database.prepare("SELECT read_at FROM inbox_entries ORDER BY seq").all().map(row => row.read_at), [null, null, null, null, now]);
  } finally { database.close(); }

  const cursor = first.nextCursor;
  const invalid = { kind: "error", code: "invalid", detail: "Invalid inbox cursor" };
  assert.deepEqual(await wire({ cursor, box: "lanes" }), invalid);
  assert.deepEqual(await wire({ cursor }, host, "pane-orch"), invalid);
  assert.deepEqual(await wire({ cursor: "malformed" }), invalid);
  assert.deepEqual(await wire({ cursor: cursor.replace(/^\d+/, "99") }), invalid);
  send("orchestrators");
  send("lanes");
  await request(report(), "entry");
  assert.equal(postResetNotice("reset", "Reset confirmed", true), true);
  const next = await wire({ cursor });
  assert.equal(next.kind, "entries");
  assert.deepEqual(next.entries.map(entry => entry.id), [peer, peerLater, lane, laneLater]);
  assert.equal(next.hasMore, false);
  assert.equal(next.nextCursor, undefined);
  const filtered = await wire({ box: "orchestrators" });
  assert.equal(filtered.kind, "entries");
  assert.deepEqual(filtered.entries.map(entry => entry.id), [large]);
});

void test("a demoted director can acknowledge legacy mail and free space", { timeout }, async context => {
  const { request, laneRequest, hostInbox, asks, roles, onInboxChange } = await fixture(context);
  const legacy = report();
  await request(legacy, "entry");
  const box = { ...laneMail, box: "orchestrators" } as const;
  for (let index = 1; index < HOST_INBOX_LIMITS.boxEntries; index++) storedId(hostInbox().send(owner, sendRequest(), box));
  assert.equal(hostInbox().send(owner, sendRequest(), box).kind, "error");
  asks.openDatabase()!.exec("DELETE FROM director_designation");
  roles.setRole(director, "lane");
  await request({ action: "read" }, "error", member);
  const changes: string[] = [];
  onInboxChange(change => { changes.push(change); });
  const wire = async (operation: object, node = member) => {
    const reply = await laneRequest(node, { type: "agent.inbox.request", paneId: "pane-director", operation });
    assert.equal(reply.type, "agent.inbox.result");
    return reply.result;
  };
  assert.deepEqual(await wire({ action: "ack", ids: [legacy.id] }, host),
    { kind: "acked", results: [{ id: legacy.id, status: "not-found" }] });
  const read = await wire({ action: "read" });
  assert.equal(read.kind, "entries");
  assert.equal(read.entries[0]?.id, legacy.id);
  assert.equal(read.entries[0]?.readAt, now);
  assert.match(read.entries[0].text, /Select a release/);
  assert.deepEqual(await wire({ action: "ack", ids: [legacy.id, legacy.id] }), { kind: "acked",
    results: [{ id: legacy.id, status: "acked" }, { id: legacy.id, status: "already-acked" }] });
  assert.deepEqual(changes, ["read", "changed"]);
  assert.equal(hostInbox().send(owner, sendRequest(), box).kind, "committed");
});

void test("agent inbox resumes across boxes without reading replacement notices", { timeout }, async context => {
  const { laneRequest, hostInbox } = await fixture(context);
  const storage = hostInbox();
  const lane = storedId(storage.send(owner, sendRequest(), laneMail));
  const priority = storedId(storage.send(owner, sendRequest(), { ...laneMail, priority: "director" }));
  assert.equal(storage.upsertNotice(owner, noticeFor(1)).kind, "stored");
  const peers = Array.from({ length: 16 }, () =>
    storedId(storage.send(owner, sendRequest(), { ...laneMail, box: "orchestrators" })));
  const read = async (cursor?: string) => {
    const reply = await laneRequest(member, { type: "agent.inbox.request", paneId: "pane-director",
      operation: { action: "read", cursor } });
    assert.equal(reply.type, "agent.inbox.result");
    assert.equal(reply.result.kind, "entries");
    return reply.result;
  };
  const first = await read();
  assert.deepEqual(first.entries.map(entry => entry.id), peers.slice(0, 15));
  assert.ok(first.nextCursor);
  const replacement = storage.upsertNotice(owner, noticeFor(2));
  assert.equal(replacement.kind, "stored");
  const next = await read(first.nextCursor);
  assert.deepEqual(next.entries.map(entry => entry.id), [peers[15], priority, lane]);
  assert.equal(next.hasMore, false);
  const open = storage.openEntries(owner, "lanes");
  assert.equal(open.kind, "open");
  const notice = open.entries.find(item => item.entry.id === replacement.id);
  assert.equal(notice?.store, "orchestrator");
  assert.equal(notice.entry.readAt, null);
});

void test("agent inbox returns at most 20 small entries per page", { timeout }, async context => {
  const { laneRequest, hostInbox, inboxPath, memberFeed } = await fixture(context);
  const sessionId = "short";
  memberFeed.emit(agentList([rawAgent("director", {
    agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: sessionId },
  })]));
  const recipientRef = { ...director, value: JSON.stringify(["claude", sessionId]) };
  const shortSender = { kind: "cairn", node: "x", value: "x" };
  assert.equal(hostInbox().bindAlias({ ref: recipientRef }).kind, "bound");
  const database = new DatabaseSync(inboxPath);
  try {
    const insert = database.prepare(`INSERT INTO inbox_entries (id, recipient, box, priority, record, posted_at)
      VALUES (?, ?, 'lanes', 1, ?, ?)`);
    const record = JSON.stringify({ recipientRef, text: "x", kind: "message", source: "agent",
      senderRef: shortSender, senderName: "x", senderMachine: shortSender.node, question: false });
    const key = fleetParentRefKey(fleetParentRefFromWire(recipientRef));
    for (let index = 1; index <= 21; index++) insert.run(String(index), key, record, now);
  } finally { database.close(); }
  const reply = await laneRequest(member, { type: "agent.inbox.request", paneId: "pane-director", operation: { action: "read" } });
  assert.equal(reply.type, "agent.inbox.result");
  assert.equal(reply.result.kind, "entries");
  assert.equal(reply.result.entries.length, 20);
  assert.ok(reply.result.nextCursor);
});
