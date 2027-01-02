import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import WebSocket from "ws";
import { APPROVE_REVIEW_ROUND, DECLINE_REVIEW_ROUND, OPERATOR_ANSWERS_PATH, OPERATOR_ASKS_PATH, operatorAskRequestSchema, type ServerMessage, type ReviewRoundWrite, PROTOCOL_VERSION_MIN as version, PROTOCOL_VERSION_MAX, fleetRailGroupsSnapshotSchema, parseServerMessage,
  DIRECTOR_PANE_STATE_PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX, type AskOperation, type AskResult, type FleetRailGroupsRequestMessage } from "@cairn/contract";
import { decodeSocketText, machineSubprotocols, type ReviewHistoryServeOperation } from "@cairn/contract/fleet";
import { createReviewHistory, dispatchReviewHistoryTool, openReviewHistory, openReviewRoundWriter, provisionReviewReceipts } from "@cairn/review-store";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import type { UplinkActionSettlement } from "../src/connector-uplink/action-dispatcher.ts";
import { machineSecretHash, RevocableMachineRegistry } from "../src/connector-uplink/registry.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import { configuredPublicBrowserOrigin } from "@cairn/contract/config";
import { askOwner, openAsks, openTicketAsks, operatorAskDisposition, ticketAskStates, type AskDelivery } from "../src/operator-asks.ts";
import { repositoryNames } from "../src/repository-names.ts";
import { memberReviewRoundPort, reviewRoundTarget, selectReviewMembers, sendReviewReceipt } from "../src/operator-review-round.ts";
import type { HostReviewRead } from "../src/host-review-reads.ts";
import { createRailGroupsDisposition } from "../src/rail-groups.ts";
import { askAnswerDelivery } from "../src/operator-ask-delivery.ts";
import { harnessSuccessors } from "../src/harness-successors.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { SessionInputHandler, type DaemonInputPort } from "../src/input/index.ts";
import { RemoteInputPort } from "../src/input/remote-port.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { MessageRouter, type RouterDispositionTable, type RouterHandlerContext } from "../src/router/router.ts";
import { serveBrowserSocket, startSidecar, type SidecarConnection } from "../src/sidecar.ts";
import { TEST_OPERATOR_ACCESS, openLocalPage, recordingAuthority, sidecarConfig, TEST_HANG_CEILING_MILLISECONDS as ceiling, waitForTestCondition } from "./helpers.mts";
import { agentList, rawAgent as agentSnapshot, ScriptedFeedSource, ScriptedPaneReader, RecordingQuestionObserver, CLAUDE_EMPTY_PROMPT_SCREEN } from "./feed-question-harness.mts";

const rawAgent = (name: string, overrides?: Parameters<typeof agentSnapshot>[1]) =>
  agentSnapshot(name, { agent_status: "idle", ...overrides });

async function request(socket: WebSocket, operation: AskOperation) {
  const requestId = randomUUID();
  const next = once(socket, "message");
  socket.send(JSON.stringify({ type: "operator.ask.request", requestId, operation }));
  const [data] = await next as [WebSocket.RawData];
  const reply = parseServerMessage(JSON.parse(decodeSocketText(data)));
  assert.equal("requestId" in reply && reply.requestId, requestId);
  return reply;
}

async function result<Kind extends AskResult["kind"]>(socket: WebSocket, operation: AskOperation, kind: Kind) {
  const reply = await request(socket, operation);
  if (reply.type !== "operator.ask.result" || reply.result.kind !== kind) assert.fail(JSON.stringify(reply));
  return reply.result as Extract<AskResult, { kind: Kind }>;
}
const detail = (socket: WebSocket, operation: AskOperation) => result(socket, operation, "detail");
void test("an operator ask link leads to a durable crew answer and withdrawn asks leave the list", { timeout: ceiling }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "operator-asks-"));
  const origin = "http://127.0.0.1:5186";
  const file = join(directory, "asks.sqlite");
  const source = new ScriptedFeedSource("member");
  const directorSource = new ScriptedFeedSource("director-host");
  const reader = new ScriptedPaneReader();
  for (const pane of ["pane-poster", "pane-other"]) reader.screens.set(pane, CLAUDE_EMPTY_PROMPT_SCREEN);
  const feed = new FeedConsumer([source, directorSource], { heartbeatSilenceMs: ceiling,
    question: { reader, observer: new RecordingQuestionObserver(), paneReadLines: 80 },
  });
  source.open(1);
  directorSource.open(1);
  source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
  const leases = new LeaseRegistry({ ttlMs: ceiling, schedule: () => () => undefined });
  const writes: { machine: string; paneId: string; prompt: string }[] = [];
  let submission = Promise.withResolvers<void>();
  const working = new Set<(working: boolean, waiting?: boolean) => void>();
  // Each write occupies a full turn: a pane holds one write until its turn completes.
  const startWork = () => { for (const listener of working) { listener(true); listener(false, true); } };
  let afterWrite = startWork;
  const recordWrite: DaemonInputPort["submitPrompt"] = async (machine, paneId, prompt, admission) => {
    assert.equal(admission.admit().kind, "ok");
    admission.beforeDispatch?.();
    admission.onWriteSent?.();
    writes.push({ machine, paneId, prompt });
    await submission.promise;
    afterWrite();
  };
  let submitPrompt = recordWrite;
  let readRecent = () => Promise.resolve("");
  const input = new SessionInputHandler({ leases, locator: feed, occurrenceLocator: feed,
    observer: { readRecent: () => readRecent() }, deliveryTimeoutMs: ceiling, pollIntervalMs: ceiling, observationLines: 40,
    port: {
      sendText: () => assert.fail("Expected prompt delivery"), sendKeys: () => assert.fail("Expected prompt delivery"),
      submitPrompt: (...call) => submitPrompt(...call),
    },
    activity: {
      watchSession: (_nodeId, _sessionId, listener) => { listener(false); working.add(listener); return () => working.delete(listener); },
      watchAgent: () => () => undefined,
    },
  });
  let ownerCurrent = true;
  const currentOwner = (nodeId: string) => ownerCurrent
    ? askOwner(registry.snapshot.admitted.find(row => row.nodeId === nodeId)) : undefined;
  const sends: Promise<unknown>[] = [];
  const listedCrews = ["build"];
  const createAnswerDelivery = () =>
    askAnswerDelivery(feed, leases, input, currentOwner, error => assert.fail(error.message), () => asks.readDirectedCrews(),
      harnessSuccessors(() => asks.openDatabase()));
  let configuredCrews = listedCrews;
  const imageErrors: string[] = [];
  const switchErrors: string[] = [];
  const answerDelivery = createAnswerDelivery();
  let beforeSend = () => {};
  // The test awaits the promise the disposition awaits, so its settle has run by then.
  const delivery: AskDelivery = { ...answerDelivery, plan: (...args) => answerDelivery.plan(...args),
    onError: error => {
      if (error.message.startsWith("Answer image ")) imageErrors.push(error.message);
      else if (error.message === "Could not read harness switches") switchErrors.push(error.message);
      else answerDelivery.onError(error);
    },
    copiesCrew: crew => answerDelivery.copiesCrew(crew), send: (...args) => {
    beforeSend();
    const sent = answerDelivery.send(...args);
    sends.push(sent);
    return sent;
  } };
  let imageLimit: number | undefined;
  const open = () => operatorAskDisposition(file, origin, true, delivery, undefined, undefined, undefined,
    { configured: configuredCrews }, undefined, imageLimit === undefined ? {} : { limit: imageLimit });
  let asks = open();
  const reopen = () => { asks.close(); asks = open(); };
  // A write that ends in an unknown settlement keeps its pane held, so each subtest starts after that turn ends.
  context.beforeEach(() => startWork());
  context.after(async () => {
    asks.close();
    feed.close();
    await rm(directory, { recursive: true, force: true });
  });
  const railGroups = createRailGroupsDisposition(() => asks.openDatabase(), feed, true, error => assert.fail(error));
  const router = new MessageRouter({ nodeIdDefault: "host", onConnectionClose: caller => { railGroups.disconnect(caller); asks.disconnect(caller); }, dispositions: {
    "fleet.rail-groups.request": railGroups.disposition,
    "operator.ask.request": { kind: "handler", handle: (frame, caller) => asks.handle(frame, caller) },
  } as RouterDispositionTable });
  const sockets: WebSocket[] = [];
  const token = "synthetic-browser-token";
  const attach = (connection: SidecarConnection) => router.onConnection(connection);
  const browser = await startSidecar({ ...sidecarConfig({ authToken: token }), allowedOrigins: [`${origin}/`] }, {
    nodeId: "host", onConnection: attach, localSignIns: { path: join(directory, "sign-ins.json") },
  });
  const accessBrowser = await startSidecar({ ...sidecarConfig({ authToken: token }), allowedOrigins: [origin] }, {
    nodeId: "host", onConnection: connection => attach({ ...connection, inputOrigin: "operator",
      // No assertion, as a local sign-in has none.
      operatorAccess: { email: "operator@example.invalid", expiresAt: Date.now() + ceiling },
    }),
  });
  const automationBrowser = await startSidecar({ ...sidecarConfig({ authToken: token }), allowedOrigins: [origin] }, {
    nodeId: "host", onConnection: connection => attach({ ...connection, inputOrigin: "automation" }),
  });
  const originalSecret = "synthetic-machine-secret";
  const nextSecret = "synthetic-replacement-secret";
  const credential = (secret: string, credentialGeneration: number, nodeId = "member") => ({ nodeId, secretHash: machineSecretHash(secret), credentialGeneration });
  const registry = new RevocableMachineRegistry({ generation: 1, admitted: [credential(originalSecret, 1)], revokedHashes: [] });
  const uplink = await ConnectorUplinkServer.start({ bindHost: "127.0.0.1", port: 0, helloTimeoutMs: ceiling, verifier: registry,
    onLane: lane => serveBrowserSocket(lane.socket, { nodeId: "host", helloTimeoutMilliseconds: ceiling, onConnection: attach,
      inputOrigin: "automation", laneNodeId: lane.nodeId, laneAskOwner: askOwner(registry.snapshot.admitted.find(credential => credential.nodeId === lane.nodeId)), revoked: lane.revoked,
      laneCredentialCurrent: () => registry.admittedGenerations().get(lane.nodeId) === lane.credentialGeneration }),
  });
  context.after(async () => {
    for (const socket of sockets) socket.terminate();
    router.close();
    asks.close();
    await Promise.all([browser.close(), accessBrowser.close(), automationBrowser.close(), uplink.close()]);
  });
  async function hello(socket: WebSocket, wireVersion: number) {
    sockets.push(socket);
    await runClientHello(socket, { requestId: "hello", protocolVersions: { min: wireVersion, max: wireVersion }, capabilities: [], timeoutMilliseconds: ceiling });
    return socket;
  }
  async function connect(port: number, path: string, protocols: readonly string[], wireVersion = PROTOCOL_VERSION_MAX) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, [...protocols], { origin });
    await once(socket, "open");
    return hello(socket, wireVersion);
  }
  const operatorProtocols = [SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX + Buffer.from(token).toString("base64url")];
  const operator = await hello(await openLocalPage(browser.address.port, token), version);
  const access = await connect(accessBrowser.address.port, "/ws", operatorProtocols);
  const automation = await connect(automationBrowser.address.port, "/ws", operatorProtocols);
  const member = await connect(uplink.address().port, "/lane", machineSubprotocols(originalSecret), version);
  const watcher = await hello(await openLocalPage(browser.address.port, token), PROTOCOL_VERSION_MAX);
  async function groupRequest(socket: WebSocket, operation: FleetRailGroupsRequestMessage["operation"]) {
    const next = once(socket, "message");
    socket.send(JSON.stringify({ type: "fleet.rail-groups.request", requestId: randomUUID(), operation }));
    const [data] = await next as [WebSocket.RawData];
    const reply = parseServerMessage(JSON.parse(decodeSocketText(data)));
    assert.equal(reply.type, "fleet.rail-groups.snapshot");
    return reply.groups;
  }
  assert.deepEqual(await groupRequest(watcher, { action: "read" }), []);
  const legacy = { id: "legacy", name: "Original", expanded: true, memberIds: [] };
  const changed = once(watcher, "message");
  assert.deepEqual(await groupRequest(operator, { action: "import", groups: [legacy] }), [legacy]);
  const [frame] = await changed as [WebSocket.RawData];
  assert.deepEqual(fleetRailGroupsSnapshotSchema.parse(JSON.parse(decodeSocketText(frame))).groups, [legacy]);
  const renamed = { ...legacy, name: "Renamed", expanded: false };
  const renamePush = once(watcher, "message");
  assert.deepEqual(await groupRequest(operator, { action: "replace", groups: [renamed] }), [renamed]);
  await renamePush;
  asks.close();
  asks = operatorAskDisposition(file, origin, true, delivery, undefined, undefined, undefined, { configured: configuredCrews });
  assert.deepEqual(await groupRequest(watcher, { action: "read" }), [renamed]);
  const deletePush = once(operator, "message");
  assert.deepEqual(await groupRequest(watcher, { action: "replace", groups: [] }), []);
  await deletePush;
  assert.deepEqual(await groupRequest(operator, { action: "import", groups: [legacy] }), []);
  await context.test("the host rejects rail group names longer than 40 characters", async () => {
    for (const action of ["replace", "import"] as const) {
      const requestId = randomUUID();
      const next = once(operator, "message");
      operator.send(JSON.stringify({
        type: "fleet.rail-groups.request", requestId,
        operation: { action, groups: [{ ...legacy, id: "too-long", name: "x".repeat(41) }] },
      }));
      const [data] = await next as [WebSocket.RawData];
      const reply = parseServerMessage(JSON.parse(decodeSocketText(data)));
      assert.equal(reply.type, "error", action);
      assert.equal(reply.code, "validation-failed");
      assert.equal(reply.requestId, requestId);
      assert.deepEqual(await groupRequest(operator, { action: "read" }), []);
    }
    const limit = { ...legacy, id: "at-limit", name: "x".repeat(40) };
    assert.deepEqual(await groupRequest(operator, { action: "replace", groups: [limit] }), [limit]);
  });
  const post = { action: "post", id: randomUUID(), title: "Use the new plan?", crew: "build", body: "**Recommendation:** yes", options: ["Yes"] } as const;
  const first = await detail(member, { ...post, options: ["Yes"] });
  assert.equal(first.link, `${origin}/operator-asks/${post.id}`);
  const id = new URL(first.link).pathname.split("/").at(-1)!;
  assert.deepEqual((await detail(member, { ...post, options: ["Yes"] })).ask, first.ask);
  assert.equal((await detail(operator, { action: "get", id })).ask.body, post.body);
  const updated = await detail(member, { action: "update", id, body: "**Recommendation:** wait" });
  const answer = { action: "answer", id, answer: "Wait for CI", updatedAt: updated.ask.updatedAt } as const;
  const stale = await request(operator, { ...answer, updatedAt: first.ask.updatedAt });
  assert.equal(stale.type === "error" && stale.code, "validation-failed");
  const denied = await request(member, answer);
  assert.equal(denied.type === "error" && denied.code, "unauthorized");
  assert.equal((await detail(operator, answer)).ask.status, "answered");

  asks.close();
  const stopped = await request(member, { ...post, id: randomUUID(), options: [] });
  assert.equal(stopped.type === "error" && stopped.code, "unauthorized");
  asks = open();
  const afterRestart = await detail(member, { action: "get", id });
  assert.deepEqual([afterRestart.ask.status, afterRestart.ask.answer], ["answered", answer.answer]);
  const second = await detail(member, { ...post, id: randomUUID(), options: [] });
  assert.equal((await detail(member, { action: "withdraw", id: second.ask.id })).ask.status, "withdrawn");
  const list = await request(operator, { action: "list", offset: 0 });
  assert.equal(list.type, "operator.ask.result");
  assert.equal(list.result.kind, "list");
  assert.equal(list.result.openCount, 0);
  assert.deepEqual(list.result.asks.map(ask => [ask.id, ask.status]), [[second.ask.id, "withdrawn"], [id, "answered"]]);
  for (let count = 2; count <= 256; count += 1) {
    const settledId = randomUUID();
    await detail(member, { ...post, id: settledId, options: [] });
    await detail(member, { action: "withdraw", id: settledId });
  }
  const archive = await request(operator, { action: "list", offset: 250 });
  assert.equal(archive.type, "operator.ask.result");
  assert.equal(archive.result.kind, "list");
  assert.equal(archive.result.nextOffset, null);
  assert.equal(archive.result.asks.at(-1)?.id, id);
  assert.equal((await detail(member, { action: "get", id })).ask.answer, answer.answer);
  const refusal = async (socket: WebSocket, operation: AskOperation) => {
    const reply = await request(socket, operation);
    return reply.type === "error" ? [reply.code, reply.message] : reply.type;
  };
  async function answerAsk(pane: string, answer = "Use the selected plan") {
    const posted = await detail(member, { ...post, id: randomUUID(), pane, options: [] });
    return (await detail(operator, { action: "answer", id: posted.ask.id, answer, updatedAt: posted.ask.updatedAt })).ask;
  }
  const delivered = async (askId: string) => (await detail(operator, { action: "get", id: askId })).ask.delivery;

  await context.test("a pane-less ask records why the saved answer was not sent", async () => {
    const before = sends.length;
    const posted = await detail(member, { ...post, id: randomUUID(), options: [] });
    const result = await detail(operator, { action: "answer", id: posted.ask.id, updatedAt: posted.ask.updatedAt, answer: "Seen" });
    assert.deepEqual([result.ask.status, result.ask.answer, result.ask.delivery, result.ask.deliveryReason, sends.length], ["answered", "Seen", "not-delivered", "No posting agent", before]);
  });

  const directorMachine = "director-host";
  const directorId = randomUUID();
  const designated = rawAgent("other", { name: "cairn-director", cairn_agent_id: directorId, cairn_agent_id_status: "bound" });
  const directorRef = { kind: "cairn" as const, node: directorMachine, value: directorId };
  const getDirector = { action: "get-director" } as const;
  const designation = () => result(access, getDirector, "director");
  async function setDirector(ref = directorRef) {
    const expected = (await designation()).designation?.updatedAt ?? null;
    const occurrenceId = feed.locateSession(ref.node, "session-other")?.occurrenceId ?? "missing";
    return result(access, { action: "set-director", ref, occurrenceId, expected }, "director");
  }
  async function directorAnswer(role: "orchestrator" | "lane", removePoster = false, crew: string = post.crew) {
    submission.resolve();
    const before = writes.length;
    const pending = sends.length;
    source.emit(agentList([rawAgent("poster", { role })]));
    const { ask } = await detail(member, { ...post, crew, id: randomUUID(), pane: "pane-poster", options: [] });
    if (removePoster) source.emit(agentList([]));
    await detail(operator, { action: "answer", id: ask.id, updatedAt: ask.updatedAt, answer: "Proceed" });
    await Promise.all(sends.slice(pending));
    source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
    return { ask: (await detail(operator, { action: "get", id: ask.id })).ask, writes: writes.slice(before) };
  }

  let noDirectorAskId: string;
  await context.test("a same-name agent receives no copy before designation", async () => {
    directorSource.emit(agentList([designated]));
    const outcome = await directorAnswer("orchestrator");
    noDirectorAskId = outcome.ask.id;
    assert.equal(outcome.ask.directorDelivery?.deliveryReason, "No director set");
    assert.equal(outcome.ask.directorDelivery?.retryableDelivery, false);
    assert.deepEqual(outcome.writes.map(write => write.machine), ["member"]);
    assert.equal((await designation()).state, "Not set");
  });

  await context.test("only a signed-in person can designate and stale tabs cannot overwrite", async () => {
    const operation = { action: "set-director", ref: directorRef, expected: null,
      occurrenceId: feed.locateSession(directorMachine, "session-other")!.occurrenceId } as const;
    const legacyWatcher = await connect(browser.address.port, "/ws", operatorProtocols);
    assert.equal((await refusal(legacyWatcher, getDirector))[0], "unauthorized");
    assert.equal((await result(watcher, getDirector, "director")).canSet, true);
    const modernLane = await connect(uplink.address().port, "/lane", machineSubprotocols(originalSecret));
    for (const socket of [legacyWatcher, modernLane, automation]) {
      assert.equal((await refusal(socket, operation))[0], "unauthorized");
      assert.equal((await refusal(socket, { action: "set-directed", crew: "intruder", directed: true }))[0], "unauthorized");
    }
    const legacyOperator = await connect(browser.address.port, "/ws", operatorProtocols, version);
    assert.equal((await refusal(legacyOperator, operation))[0], "unauthorized");
    assert.equal((await refusal(legacyOperator, { action: "set-directed", crew: "intruder", directed: true }))[0], "unauthorized");
    assert.equal((await designation()).designation, null);
    assert.deepEqual((await designation()).directed, listedCrews);
    const push = once(watcher, "message");
    assert.equal((await refusal(access, { ...operation, occurrenceId: "older-launch" }))[0], "not-found");
    const set = await setDirector();
    assert.equal(set.state, "Live");
    assert.deepEqual(set.designation?.ref, directorRef);
    const [frame] = await push as [WebSocket.RawData];
    assert.ok(set.knownRepositories);
    assert.deepEqual(parseServerMessage(JSON.parse(decodeSocketText(frame))), {
      type: "operator.ask.result", result: set,
    });
    assert.deepEqual(await refusal(access, operation), ["validation-failed", "Director changed, reload"]);
    reopen();
    assert.deepEqual((await designation()).designation, set.designation);
    assert.equal((await detail(operator, { action: "get", id: noDirectorAskId })).ask.directorDelivery?.deliveryReason, "No director set");
    assert.deepEqual(await refusal(operator, { action: "retry", id: noDirectorAskId }), ["validation-failed", "Answer cannot be retried"]);
  });

  await context.test("only listed crews produce director copies", async () => {
    const unlisted = await directorAnswer("lane", false, "other-crew");
    assert.equal(unlisted.ask.directorDelivery, undefined);
    assert.deepEqual(unlisted.writes.map(write => write.machine), ["member"]);
    const listed = await directorAnswer("lane");
    assert.equal(listed.ask.directorDelivery?.delivery, "delivered");
    assert.deepEqual(listed.writes.map(write => write.machine).sort(), [directorMachine, "member"]);
  });

  const setDirected = (crew: string, directed: boolean) => result(access, { action: "set-directed", crew, directed }, "director");

  await context.test("a crew ticked or unticked counts for the next answer without a reopen", async () => {
    await setDirected("other-crew", true);
    assert.equal((await directorAnswer("lane", false, "other-crew")).ask.directorDelivery?.delivery, "delivered");
    await setDirected("other-crew", false);
    const unticked = await directorAnswer("lane", false, "other-crew");
    assert.equal(unticked.ask.directorDelivery, undefined);
    assert.deepEqual(unticked.writes.map(write => write.machine), ["member"]);
  });

  await context.test("the config list is taken over once and not read again after a change", async () => {
    const stored = new DatabaseSync(file);
    try { stored.exec("DELETE FROM directed_crews"); } finally { stored.close(); }
    configuredCrews = ["build", "added-later"];
    reopen();
    assert.deepEqual((await designation()).directed, ["build", "added-later"]);
    await setDirected("added-later", false);
    await setDirected("build", false);
    configuredCrews = ["added-later"];
    reopen();
    assert.deepEqual((await designation()).directed, []);
    await setDirected("x".repeat(200), true);
    assert.deepEqual((await designation()).directed, ["x".repeat(200)]);
    await setDirected("x".repeat(200), false);
    await setDirected("build", true);
    configuredCrews = listedCrews;
  });

  await context.test("orchestrator and lane answers reach the director even if the poster is gone", async () => {
    for (const [role, gone] of [["orchestrator", false], ["lane", false], ["lane", true]] as const) {
      const outcome = await directorAnswer(role, gone);
      assert.equal(outcome.ask.directorDelivery?.delivery, "delivered");
      assert.deepEqual(outcome.writes.map(write => write.machine).sort(), gone ? [directorMachine] : [directorMachine, "member"]);
    }
  });

  await context.test("a director copy names the ask crew and machine after the asker resumes", async () => {
    const identity = { cairn_agent_id: randomUUID(), cairn_agent_id_status: "bound" } as const;
    const resumed = rawAgent("resumed", identity);
    reader.screens.set(resumed.pane_id, CLAUDE_EMPTY_PROMPT_SCREEN);
    const before = writes.length;
    const pending = sends.length;
    source.emit(agentList([rawAgent("poster", identity)]));
    try {
      const { ask } = await detail(member, { ...post, id: randomUUID(), pane: "pane-poster" });
      source.emit(agentList([resumed]));
      await detail(operator, { action: "answer", id: ask.id, updatedAt: ask.updatedAt, answer: "Proceed" });
      await Promise.all(sends.slice(pending));
      const deliveredWrites = writes.slice(before);
      assert.equal(deliveredWrites.find(write => write.machine === "member")?.paneId, resumed.pane_id);
      const prompt = deliveredWrites.find(write => write.machine === directorMachine)?.prompt;
      assert.ok(prompt);
      assert.doesNotMatch(prompt, /agent-resumed|pane-resumed/u);
      assert.equal(prompt, `Director copy of operator answer to "${ask.title}" (ask ${ask.id}) for crew "${ask.crew}" on ${ask.machine}\n\nProceed`);
    } finally {
      source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
    }
  });

  await context.test("a director copy to a mid-turn director is sent at once and omits delivery state", async () => {
    const before = writes.length;
    const pending = sends.length;
    directorSource.emit(agentList([{ ...designated, agent_status: "working" }]));
    try {
      const { id } = await answerAsk("pane-poster");
      await sends[pending];
      assert.equal(await delivered(id), "delivered");
      await Promise.all(sends.slice(pending));
      assert.deepEqual(writes.slice(before).map(write => write.machine).sort(), [directorMachine, "member"].sort());
    } finally {
      directorSource.emit(agentList([designated]));
      await Promise.all(sends.slice(pending));
    }
    const prompt = writes.slice(before).find(write => write.machine === directorMachine)?.prompt;
    assert.ok(prompt);
    assert.doesNotMatch(prompt, /Asker delivery/u);
  });

  await context.test("an ask posted by the designated session gets one copy", async () => {
    const own = rawAgent("other", { cairn_agent_id: directorId, cairn_agent_id_status: "bound" });
    source.emit(agentList([own]));
    try {
      await setDirector({ ...directorRef, node: "member" });
      const before = writes.length;
      const { id } = await answerAsk(own.pane_id);
      await sends.at(-1);
      const { ask } = await detail(operator, { action: "get", id });
      assert.equal(ask.directorDelivery, undefined);
      assert.deepEqual(writes.slice(before).map(write => write.machine), ["member"]);
    } finally {
      await setDirector();
      source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
    }
  });

  await context.test("a director in a new terminal keeps its copy without a switch", async () => {
    const former = rawAgent("other");
    const ref = { kind: "session", node: "member", value: '["claude","session-other"]' } as const;
    source.emit(agentList([former]));
    try {
      await setDirector(ref);
      const { ask } = await detail(member, { ...post, id: randomUUID(), pane: former.pane_id });
      source.emit(agentList([{ ...former, pane_id: "pane-poster", terminal_id: "new-director-terminal" }]));
      const before = writes.length;
      await detail(operator, { action: "answer", id: ask.id, updatedAt: ask.updatedAt, answer: "Proceed" });
      await sends.at(-1);
      assert.deepEqual(writes.slice(before).map(write => write.paneId), ["pane-poster"]);
      assert.equal((await detail(operator, { action: "get", id: ask.id })).ask.directorDelivery?.delivery, "delivered");
    } finally {
      await setDirector();
      source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
    }
  });

  await context.test("a refused director copy is retried without replaying the posting delivery", async () => {
    const { authority } = recordingAuthority({ requestId: "uplink", action: "agent.prompt", outcome: "refused",
      cause: "reply", reason: { code: "daemon-refused" } });
    const remote = new RemoteInputPort({ callDeadlineMs: ceiling, capabilitiesFor: () => ["agent.prompt"], authority });
    submitPrompt = (...call) => call[0] === directorMachine ? remote.submitPrompt(...call) : recordWrite(...call);
    let outcome: Awaited<ReturnType<typeof directorAnswer>>;
    try { outcome = await directorAnswer("orchestrator"); }
    finally { submitPrompt = recordWrite; }
    assert.equal(outcome.ask.directorDelivery?.delivery, "not-delivered");
    assert.equal(outcome.ask.delivery, "delivered");
    assert.deepEqual(outcome.writes.map(write => write.machine), ["member"]);
    const before = writes.length;
    await setDirected("build", false);
    reopen();
    try {
      assert.deepEqual(await refusal(operator, { action: "retry", id: outcome.ask.id }), ["validation-failed", "Answer cannot be retried"]);
      assert.equal(writes.length, before);
      const { ask } = await detail(operator, { action: "get", id: outcome.ask.id });
      assert.deepEqual(ask.directorDelivery, { ...outcome.ask.directorDelivery, retryableDelivery: false });
    } finally {
      await setDirected("build", true);
    }
    await detail(operator, { action: "retry", id: outcome.ask.id });
    await sends.at(-1);
    assert.deepEqual(writes.slice(before).map(write => write.machine), [directorMachine]);
  });

  await context.test("a replacement needs a click while the same Cairn ID resumes automatically", async () => {
    directorSource.emit(agentList([]));
    const restarted = rawAgent("restarted", { name: "cairn-director", cairn_agent_id: directorId, cairn_agent_id_status: "bound" });
    reader.screens.set(restarted.pane_id, CLAUDE_EMPTY_PROMPT_SCREEN);
    directorSource.emit(agentList([restarted]));
    assert.equal((await directorAnswer("lane")).writes.find(write => write.machine === directorMachine)?.paneId, restarted.pane_id);
    directorSource.emit(agentList([]));
    const nextId = randomUUID();
    directorSource.emit(agentList([{ ...designated, cairn_agent_id: nextId }]));
    const gone = await designation();
    assert.equal(gone.state, "Gone");
    const missing = await directorAnswer("lane");
    assert.equal(missing.ask.directorDelivery?.deliveryReason, "Director is gone");
    assert.deepEqual(missing.writes.map(write => write.machine), ["member"]);
    assert.equal((await setDirector({ ...directorRef, value: nextId })).state, "Live");
    const next = await directorAnswer("lane");
    assert.deepEqual(next.writes.filter(write => write.machine === directorMachine).map(write => write.paneId), [designated.pane_id]);
    directorSource.emit(agentList([designated]));
    await setDirector();
    directorSource.close("offline");
    assert.equal((await designation()).state, "Machine unavailable");
    assert.equal((await directorAnswer("lane")).ask.directorDelivery?.deliveryReason, "Director machine unavailable");
    directorSource.open(2);
    directorSource.emit(agentList([designated]));
  });

  await context.test("a retained handoff row cannot be designated or receive a director copy", async () => {
    directorSource.emit(agentList([designated]));
    const occurrenceId = feed.locateSession(directorMachine, "session-other")!.occurrenceId;
    const expected = (await designation()).designation!.updatedAt;
    feed.evictSessionlessRecords(directorMachine);
    directorSource.emit(agentList([]));
    assert.ok(feed.getRoster().some(({ message }) => message.occurrenceId === occurrenceId));
    const snapshot = await designation();
    assert.deepEqual([snapshot.state, snapshot.candidates.some(candidate => candidate.occurrenceId === occurrenceId)], ["Gone", false]);
    feed.evictSessionlessRecords(directorMachine);
    assert.equal((await refusal(access, { action: "set-director", ref: directorRef, expected, occurrenceId }))[0], "not-found");
    assert.equal((await directorAnswer("lane")).ask.directorDelivery?.deliveryReason, "Director is gone");
    directorSource.emit(agentList([designated]));
  });

  await context.test("a designated agent without a pane reports pane unavailable", async () => {
    directorSource.emit(agentList([{ ...designated, agent_session: null }]));
    try {
      const modern = await hello(await openLocalPage(browser.address.port, token), DIRECTOR_PANE_STATE_PROTOCOL_VERSION_MIN);
      assert.equal((await result(modern, getDirector, "director")).state, "Pane unavailable");
    } finally {
      directorSource.emit(agentList([designated]));
    }
  });

  await context.test("an older browser receives Live for a designated agent without a pane", async () => {
    directorSource.emit(agentList([{ ...designated, agent_session: null }]));
    try {
      const legacy = await hello(await openLocalPage(browser.address.port, token), DIRECTOR_PANE_STATE_PROTOCOL_VERSION_MIN - 1);
      assert.equal((await result(legacy, getDirector, "director")).state, "Live");
    } finally {
      directorSource.emit(agentList([designated]));
    }
  });

  await context.test("the director picker omits agents without answer delivery", async () => {
    const unsupportedId = randomUUID();
    const unsupported = rawAgent("unsupported", { agent: "opencode",
      cairn_agent_id: unsupportedId, cairn_agent_id_status: "bound",
      agent_session: { source: "herdr:opencode", agent: "opencode", kind: "id", value: "session-unsupported" } });
    directorSource.emit(agentList([designated, unsupported]));
    try {
      const snapshot = await designation();
      const occurrenceId = feed.locateSession(directorMachine, "session-unsupported")!.occurrenceId;
      const ref = { ...directorRef, value: unsupportedId };
      const selection = await refusal(access, { action: "set-director", ref, occurrenceId, expected: snapshot.designation!.updatedAt });
      assert.deepEqual([
        snapshot.candidates.some(candidate => candidate.occurrenceId === occurrenceId), selection,
      ], [false, ["not-found", "Director candidate unavailable"]]);
    } finally {
      directorSource.emit(agentList([designated]));
      if ((await designation()).designation?.ref.value !== directorId) await setDirector();
    }
  });

  await context.test("the director picker omits ambiguous stable references", async () => {
    const duplicate = rawAgent("duplicate", { cairn_agent_id: directorId, cairn_agent_id_status: "bound" });
    directorSource.emit(agentList([designated, duplicate]));
    assert.equal((await designation()).candidates.some(candidate => candidate.ref.node === directorMachine), false);
    directorSource.emit(agentList([designated]));
  });

  await context.test("an ambiguous or missing reference cannot be set or receive a copy", async () => {
    const duplicate = rawAgent("duplicate", { cairn_agent_id: directorId, cairn_agent_id_status: "bound" });
    const expected = (await designation()).designation?.updatedAt ?? null;
    for (const rows of [[designated, duplicate], []]) {
      directorSource.emit(agentList(rows));
      assert.equal((await refusal(access, { action: "set-director", ref: directorRef, expected, occurrenceId: "invalid" }))[0], "not-found");
      assert.equal((await designation()).designation?.updatedAt, expected);
      assert.equal((await directorAnswer("lane")).ask.directorDelivery?.deliveryReason, "Director is gone");
    }
    directorSource.emit(agentList([]));
  });

  await context.test("first sends and manual retries retain the planned launch", async () => {
    directorSource.emit(agentList([designated]));
    const before = writes.length;
    const pending = sends.length;
    beforeSend = () => {
      beforeSend = () => {};
      source.emit(agentList([]));
      source.emit(agentList([rawAgent("poster")]));
      directorSource.emit(agentList([]));
      directorSource.emit(agentList([designated]));
    };
    try {
      const { id } = await answerAsk("pane-poster");
      await Promise.all(sends.slice(pending));
      const { ask } = await detail(operator, { action: "get", id });
      assert.deepEqual([ask.deliveryReason, ask.directorDelivery?.deliveryReason, writes.length - before],
        ["Posting agent is gone", "Director is gone", 0]);
      assert.deepEqual([ask.retryableDelivery, ask.directorDelivery?.retryableDelivery], [false, false]);
      assert.deepEqual(await refusal(operator, { action: "retry", id }), ["validation-failed", "Answer cannot be retried"]);
    } finally {
      directorSource.emit(agentList([]));
      source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
    }
  });

  await context.test("an answer reaches its posting pane once after the agent starts on it", async () => {
    const before = writes.length;
    submission = Promise.withResolvers<void>();
    assert.equal((await refusal(member, { ...post, id: randomUUID(), pane: " ", options: [] }))[0], "validation-failed");
    assert.deepEqual(await refusal(member, { ...post, id: randomUUID(), pane: "missing", options: [] }), ["not-found", "Posting pane unavailable"]);
    const posted = await detail(member, { ...post, id: randomUUID(), pane: "agent-poster", options: [] });
    const answer = { action: "answer", id: posted.ask.id, answer: "Use the selected plan", updatedAt: posted.ask.updatedAt } as const;
    assert.equal((await detail(operator, answer)).ask.delivery, "sending");
    assert.deepEqual(await refusal(operator, answer), ["validation-failed", "Ask is closed"]);
    assert.deepEqual(await refusal(operator, { action: "retry", id: answer.id }), ["validation-failed", "Answer cannot be retried"]);
    assert.equal(await delivered(answer.id), "sending");
    submission.resolve();
    await sends.at(-1);
    assert.equal(await delivered(answer.id), "delivered");
    assert.deepEqual(await refusal(operator, { action: "retry", id: answer.id }), ["validation-failed", "Answer cannot be retried"]);
    assert.deepEqual(writes.slice(before), [{ machine: "member", paneId: "pane-poster",
      prompt: `Operator answer to "${post.title}" (ask ${answer.id}):\n\n${answer.answer}` }]);
  });

  await context.test("a write receipt marks the answer sent without a fresh working edge", async () => {
    const before = writes.length;
    submission = Promise.withResolvers<void>();
    submission.resolve();
    // The chat tab taking the pane ends the start watch with the write landed and no start seen.
    afterWrite = () => { leases.claim({ nodeId: "member", sessionId: "session-poster" }, "chat-tab", "chat", { takeover: true }); };
    const { id } = await answerAsk("pane-poster");
    await sends.at(-1);
    afterWrite = startWork;
    assert.equal(await delivered(id), "delivered");
    assert.deepEqual(await refusal(operator, { action: "retry", id }), ["validation-failed", "Answer cannot be retried"]);
    assert.equal(writes.length, before + 1);
  });

  await context.test("the first answer reaches the posting agent after a feed restart", async () => {
    const { ask } = await detail(member, { ...post, id: randomUUID(), pane: "pane-poster", options: [] });
    const original = feed.locateSession("member", "session-poster")?.occurrenceId;
    source.close("restart");
    source.open(1);
    source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
    assert.ok(original);
    assert.notEqual(feed.locateSession("member", "session-poster")?.occurrenceId, original);
    await detail(operator, { action: "answer", id: ask.id, updatedAt: ask.updatedAt, answer: "Proceed" });
    await sends.at(-1);
    assert.equal(await delivered(ask.id), "delivered");
  });

  await context.test("the first answer reaches the posting agent of a legacy ask", async () => {
    const { ask } = await detail(member, { ...post, id: randomUUID(), pane: "pane-poster", options: [] });
    const legacy = new DatabaseSync(file);
    try {
      legacy.prepare("UPDATE asks SET record = json_remove(record, '$.target.occurrenceId') WHERE id = ?").run(ask.id);
    } finally {
      legacy.close();
    }
    await detail(operator, { action: "answer", id: ask.id, updatedAt: ask.updatedAt, answer: "Proceed" });
    await sends.at(-1);
    assert.equal(await delivered(ask.id), "delivered");
  });

  for (const timing of ["before planning", "before dispatch", "during a refused send", "before a safe retry", "for a legacy ask", "after the former pane is gone"] as const) {
    await context.test(`an answer follows the successor once when the switch happens ${timing}`, async () => {
      const first = { kind: "cairn", node: "member", value: randomUUID() } as const;
      const originalSession = { kind: "session", node: first.node, value: JSON.stringify(["claude", "session-poster"]) };
      const directorSession = { kind: "session", node: directorRef.node, value: JSON.stringify(["claude", "session-other"]) };
      const after = { ref: directorRef, sessionRef: directorSession, agentId: designated.terminal_id, name: designated.name };
      const saveSwitch = (handedOver = true) => asks.openDatabase()!.prepare(`INSERT INTO harness_switches VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET successor_link = excluded.successor_link`)
        .run(first.value, first.value, JSON.stringify({ predecessor: { ref: first, sessionRef: originalSession }, children: [], replacement: after }),
          handedOver ? JSON.stringify(after) : null);
      const previousDirector = asks.openDatabase()!.prepare("SELECT record FROM director_designation WHERE id = 1").get()?.record;
      source.emit(agentList([rawAgent("poster", { cairn_agent_id: first.value, cairn_agent_id_status: "bound" })]));
      directorSource.emit(agentList([designated]));
      await setDirector();
      const safeRetry = timing === "before a safe retry" || timing === "after the former pane is gone";
      const { ask } = await detail(member, { ...post, crew: safeRetry || timing === "during a refused send" ? "solo" : "build", id: randomUUID(), pane: "pane-poster", options: [] });
      const before = writes.length;
      const pending = sends.length;
      if (timing === "for a legacy ask") {
        asks.openDatabase()!.prepare(`UPDATE asks SET record = json_remove(record, '$.target.cairnAgentId', '$.target.agentKind') WHERE id = ?`).run(ask.id);
        source.emit(agentList([]));
        saveSwitch();
      }
      if (timing === "after the former pane is gone") {
        saveSwitch(false);
        beforeSend = () => { beforeSend = () => {}; source.emit(agentList([])); };
      }
      if (timing === "before planning") saveSwitch();
      if (timing === "before dispatch") beforeSend = () => { beforeSend = () => {}; saveSwitch(); };
      if (timing === "during a refused send") submitPrompt = (_machine, paneId, _prompt, admission) => {
        assert.equal(paneId, "pane-poster");
        assert.equal(admission.admit().kind, "ok");
        admission.beforeDispatch?.();
        admission.onWriteSent?.();
        submitPrompt = recordWrite;
        saveSwitch();
        return Promise.reject(Object.assign(new Error("Pane gone before typing"), { nothingTyped: true }));
      };
      if (timing === "before a safe retry") source.close("unavailable");
      try {
        await detail(operator, { action: "answer", id: ask.id, updatedAt: ask.updatedAt, answer: "Proceed" });
        await Promise.all(sends.slice(pending));
        if (safeRetry) {
          const previous = writes.slice(before);
          assert.equal(previous.some(write => write.machine === first.node), false);
          saveSwitch();
          reopen();
          await detail(operator, { action: "retry", id: ask.id });
          await sends.at(-1);
        }
        assert.deepEqual(writes.slice(before).map(({ machine, paneId }) => ({ machine, paneId })),
          [{ machine: directorRef.node, paneId: "pane-other" }]);
        assert.equal(await delivered(ask.id), "delivered");
      } finally {
        submitPrompt = recordWrite;
        beforeSend = () => {};
        const database = asks.openDatabase()!;
        database.prepare("DELETE FROM harness_switches WHERE id = ?").run(first.value);
        if (previousDirector === undefined) database.prepare("DELETE FROM director_designation WHERE id = 1").run();
        else database.prepare("UPDATE director_designation SET record = ? WHERE id = 1").run(previousDirector);
        if (timing === "before a safe retry") source.open(1);
        directorSource.emit(agentList([]));
        source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
      }
    });
  }

  await context.test("the named director follows only a completed harness handover", async () => {
    directorSource.emit(agentList([designated]));
    await setDirector();
    const database = asks.openDatabase()!;
    const session = { kind: "session", node: directorRef.node, value: JSON.stringify(["claude", "session-other"]) };
    const successor = { ref: { ...directorRef, value: randomUUID() }, name: "Replacement director",
      sessionRef: { ...session, value: JSON.stringify(["codex", "replacement-session"]) } };
    database.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, NULL)").run("director-handover", directorRef.value,
      JSON.stringify({ predecessor: { ref: directorRef, sessionRef: session }, children: [], replacement: successor }));
    try {
      assert.deepEqual((await designation()).designation?.ref, directorRef);
      database.exec("ALTER TABLE harness_switches RENAME TO hidden_switches");
      try {
        assert.deepEqual((await designation()).designation?.ref, directorRef);
        assert.deepEqual((await designation()).designation?.ref, directorRef);
        assert.deepEqual(switchErrors, ["Could not read harness switches"]);
      } finally { database.exec("ALTER TABLE hidden_switches RENAME TO harness_switches"); }
      database.prepare("UPDATE harness_switches SET successor_link = ? WHERE id = ?").run(JSON.stringify(successor), "director-handover");
      assert.deepEqual((await designation()).designation?.ref, successor.ref);
    } finally {
      database.prepare("DELETE FROM harness_switches WHERE id = ?").run("director-handover");
      directorSource.emit(agentList([]));
    }
  });

  for (const destination of ["posting agent", "director copy"] as const) {
    await context.test(`an in-between handover preserves the retry for the ${destination}`, async () => {
      const posting = destination === "posting agent";
      const first = { kind: "cairn", node: "member", value: randomUUID() } as const;
      const firstSession = { kind: "session", node: first.node, value: '["claude","session-poster"]' } as const;
      const middleSession = { kind: "session", node: directorRef.node, value: '["claude","session-other"]' } as const;
      const nextRef = { ...directorRef, value: randomUUID() };
      const middle = { ref: directorRef, sessionRef: middleSession, agentId: designated.terminal_id, name: "Middle" };
      const next = { ...middle, ref: nextRef, name: "Successor" };
      const database = asks.openDatabase()!;
      const insert = database.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)");
      source.emit(agentList([rawAgent("poster", { cairn_agent_id: first.value, cairn_agent_id_status: "bound" })]));
      directorSource.emit(agentList([designated]));
      await setDirector();
      const { ask } = await detail(member, { ...post, crew: posting ? "solo" : "build", id: randomUUID(), pane: "pane-poster" });
      if (posting) insert.run("first-switch", first.value, JSON.stringify({ predecessor: { ref: first, sessionRef: firstSession }, children: [] }), JSON.stringify(middle));
      insert.run("middle-switch", directorRef.value, JSON.stringify({ predecessor: middle, children: [] }), null);
      if (posting) submitPrompt = () => {
        directorSource.emit(agentList([]));
        return Promise.reject(Object.assign(new Error("Pane gone"), { nothingTyped: true }));
      };
      else directorSource.emit(agentList([]));
      try {
        await detail(operator, { action: "answer", id: ask.id, updatedAt: ask.updatedAt, answer: "Proceed" });
        await sends.at(-1);
        const saved = (await detail(operator, { action: "get", id: ask.id })).ask;
        assert.notEqual((posting ? saved : saved.directorDelivery)?.retryableDelivery, false);
        database.prepare("UPDATE harness_switches SET successor_link = ? WHERE id = 'middle-switch'").run(JSON.stringify(next));
        directorSource.emit(agentList([{ ...designated, cairn_agent_id: nextRef.value }]));
        submitPrompt = recordWrite;
        const before = writes.length;
        await detail(operator, { action: "retry", id: ask.id });
        await sends.at(-1);
        assert.deepEqual(writes.slice(before).map(write => write.machine), [directorRef.node]);
      } finally {
        submitPrompt = recordWrite;
        database.prepare("DELETE FROM harness_switches WHERE id IN ('first-switch', 'middle-switch')").run();
        directorSource.emit(agentList([]));
        source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
      }
    });
  }

  await context.test("a reused name cannot receive an answer for the original agent", async () => {
    const before = writes.length;
    const pending = sends.length;
    source.emit(agentList([rawAgent("poster", { role: "orchestrator" }), rawAgent("other")]));
    reader.screens.set("pane-moved", CLAUDE_EMPTY_PROMPT_SCREEN);
    const { ask } = await detail(member, { ...post, id: randomUUID(), pane: "pane-poster", options: [] });
    source.emit(agentList([rawAgent("moved", { name: "agent-poster", role: "orchestrator" }), rawAgent("other")]));
    await detail(operator, { action: "answer", id: ask.id, updatedAt: ask.updatedAt, answer: "Proceed" });
    await Promise.all(sends.slice(pending));
    source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
    const failed = (await detail(operator, { action: "get", id: ask.id })).ask;
    assert.deepEqual([failed.delivery, failed.deliveryReason], ["not-delivered", "No posting agent identity"]);
    assert.equal(writes.length, before);
  });

  await context.test("a mid-turn pane receives the answer at once", async () => {
    const before = writes.length;
    source.emit(agentList([rawAgent("poster", { agent_status: "working" }), rawAgent("other")]));
    const { id } = await answerAsk("pane-poster");
    await sends.at(-1);
    source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
    assert.equal(await delivered(id), "delivered");
    assert.equal(writes.length, before + 1);
  });

  const attachments = [{ data: "iVBORw0KGgo=" }, { data: "/9j/4A==" }];
  const paths = ["/state/first.png", "/state/second.jpg"];
  async function imageAnswer() {
    const { ask } = await detail(member, { ...post, id: randomUUID(), pane: "pane-poster" });
    return { action: "answer", id: ask.id, answer: "See both", updatedAt: ask.updatedAt, attachments } as const;
  }
  function imageConnector(settlement: Record<string, unknown>) {
    const { authority, calls } = recordingAuthority(settlement);
    const remote = new RemoteInputPort({ callDeadlineMs: ceiling, clock: () => 0,
      capabilitiesFor: () => ["agent.prompt"], promptAttachmentsFor: () => true, authority });
    submitPrompt = (...args) => remote.submitPrompt(...args);
    return calls;
  }

  await context.test("an answer can save images after the folder becomes available", async () => {
    const folder = join(`${file}.sent-images`, "ask-answers");
    await mkdir(join(folder, ".."), { recursive: true });
    await writeFile(folder, "");
    const operation = await imageAnswer();
    try {
      assert.deepEqual(await refusal(operator, operation), ["internal", "Answer images unavailable"]);
    } finally { await rm(folder); }
    assert.match(imageErrors.at(-1) ?? "", /^Answer image store unavailable/u);
    const calls = imageConnector({ outcome: "ok", result: { accepted: true, submission: "confirmed", attachmentPaths: paths } });
    try {
      await detail(operator, operation);
      await sends.at(-1);
      assert.equal(calls.length, 1);
    } finally { submitPrompt = recordWrite; }
  });

  await context.test("an answer can save images after a failed save", async () => {
    const operation = await imageAnswer();
    const folder = join(`${file}.sent-images`, "ask-answers");
    const before = (await readdir(folder)).sort();
    const database = asks.openDatabase()!;
    database.exec("CREATE TEMP TRIGGER refuse_image BEFORE INSERT ON ask_images BEGIN SELECT RAISE(ABORT, 'fixture save failure'); END");
    try {
      assert.deepEqual(await refusal(operator, operation), ["internal", "Answer images unavailable"]);
    } finally { database.exec("DROP TRIGGER refuse_image"); }
    assert.deepEqual((await readdir(folder)).sort(), before);
    assert.match(imageErrors.at(-1) ?? "", /^Answer image store unavailable/u);
    const calls = imageConnector({ outcome: "ok", result: { accepted: true, submission: "confirmed", attachmentPaths: paths } });
    try {
      await detail(operator, operation);
      await sends.at(-1);
      assert.equal(calls.length, 1);
    } finally { submitPrompt = recordWrite; }
  });

  await context.test("an answer held back for text in the input line keeps its rows until a retry delivers it", async () => {
    const inputLine = { rows: ["half a draft"] };
    const refusing = recordingAuthority({ outcome: "refused", reason: { code: "prompt-draft-present", inputLine } });
    const remote = new RemoteInputPort({ callDeadlineMs: ceiling, clock: () => 0, capabilitiesFor: () => ["agent.prompt"],
      clearLineFor: () => true, authority: refusing.authority });
    source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
    submitPrompt = (...args) => remote.submitPrompt(...args);
    try {
      const { id } = await answerAsk("pane-poster", "Wait for CI");
      await sends.at(-1);
      const { ask } = await detail(operator, { action: "get", id });
      assert.deepEqual([ask.delivery, ask.deliveryReason, ask.deliveryInputLine, ask.deliveryAgent, ask.answer],
        ["not-delivered", "Input line has text", { ...inputLine, sessionId: "session-poster", occurrenceId: ask.deliveryInputLine?.occurrenceId }, "agent-poster", "Wait for CI"]);
      assert.ok(ask.deliveryInputLine?.occurrenceId);
      const asLane = (await detail(member, { action: "get", id })).ask;
      assert.deepEqual([asLane.deliveryReason, asLane.deliveryInputLine, asLane.directorDelivery?.deliveryInputLine],
        ["Input line has text", undefined, undefined]);
      submitPrompt = recordWrite;
      await detail(operator, { action: "retry", id });
      await sends.at(-1);
      const retried = (await detail(operator, { action: "get", id })).ask;
      assert.deepEqual([retried.delivery, retried.deliveryInputLine], ["delivered", undefined]);
      assert.match(JSON.stringify(writes.at(-1)), /Wait for CI/u);
    } finally { submitPrompt = recordWrite; }
  });

  await context.test("a failed text answer retry keeps the usual error", async () => {
    imageConnector({ outcome: "refused", reason: { code: "prompt-pane-unread" } });
    const { id } = await answerAsk("pane-poster");
    await sends.at(-1);
    const database = asks.openDatabase()!;
    database.exec("CREATE TEMP TRIGGER refuse_retry BEFORE UPDATE ON asks BEGIN SELECT RAISE(ABORT, 'fixture retry failure'); END");
    try {
      assert.deepEqual(await refusal(operator, { action: "retry", id }), ["internal", "The sidecar could not process the message."]);
    } finally { database.exec("DROP TRIGGER refuse_retry"); submitPrompt = recordWrite; }
  });

  await context.test("both answer images reach the asker and director in order", async () => {
    directorSource.emit(agentList([designated]));
    const calls = imageConnector({ outcome: "ok", result: { accepted: true, submission: "confirmed", attachmentPaths: paths } });
    try {
      const operation = await imageAnswer();
      await detail(operator, operation);
      await Promise.all(sends.slice(-2));
      const { ask } = await detail(operator, { action: "get", id: operation.id });
      assert.deepEqual([ask.delivery, ask.directorDelivery?.delivery], ["delivered", "delivered"]);
      assert.deepEqual(calls.map(call => [call[0], call[3].attachments]).sort(), [[directorMachine, attachments], ["member", attachments]]);
      reopen();
      assert.deepEqual((await detail(operator, { action: "get", id: operation.id })).ask.answerImages, ask.answerImages);
    } finally { submitPrompt = recordWrite; directorSource.emit(agentList([])); }
  });

  await context.test("an image retry stays with the asking conversation and uses its current occurrence", async () => {
    const identity = { cairn_agent_id: randomUUID(), cairn_agent_id_status: "bound" } as const;
    const posting = rawAgent("poster", identity);
    const calls = imageConnector({ outcome: "refused", reason: { code: "prompt-menu-open" } });
    source.emit(agentList([posting]));
    try {
      const operation = await imageAnswer();
      await detail(operator, operation);
      await sends.at(-1);
      const before = feed.locateSession("member", "session-poster")?.occurrenceId;
      source.emit(agentList([]));
      source.emit(agentList([rawAgent("moved", { ...identity, agent_session: posting.agent_session })]));
      assert.notEqual(feed.locateSession("member", "session-poster")?.occurrenceId, before);
      await detail(operator, { action: "retry", id: operation.id });
      await sends.at(-1);
      const read = async () => (await detail(operator, { action: "get", id: operation.id })).ask;
      assert.match((await read()).deliveryReason ?? "", /menu/u);
      assert.notEqual((await read()).retryableDelivery, false);
      source.emit(agentList([rawAgent("moved", identity)]));
      await detail(operator, { action: "retry", id: operation.id });
      await sends.at(-1);
      assert.equal((await read()).deliveryReason, "Asking conversation changed");
      assert.equal(calls.length, 2);
    } finally { submitPrompt = recordWrite; source.emit(agentList([rawAgent("poster"), rawAgent("other")])); }
  });

  await context.test("the stored image answer follows the connector's submission result", async () => {
    for (const scenario of [
      { kind: "claude", submission: "confirmed", delivery: "delivered" },
      { kind: "codex", submission: "confirmed", delivery: "delivered" },
      { kind: "agy", submission: "held", delivery: "unconfirmed" },
      { kind: "muse", submission: "unconfirmed", delivery: "unconfirmed" },
      { kind: "claude", submission: undefined, delivery: "unconfirmed" },
    ]) {
      const agent = rawAgent("poster");
      source.emit(agentList([rawAgent("poster", { agent: scenario.kind,
        agent_session: { ...agent.agent_session!, agent: scenario.kind, source: `herdr:${scenario.kind}` } })]));
      const calls = imageConnector({ outcome: "ok", result: { accepted: true, attachmentPaths: paths,
        ...(scenario.submission === undefined ? {} : { submission: scenario.submission }) } });
      try {
        const operation = await imageAnswer();
        await detail(operator, operation);
        await sends.at(-1);
        const { ask } = await detail(operator, { action: "get", id: operation.id });
        assert.equal(calls[0]?.[3].verifySubmission, true, scenario.kind);
        assert.equal(ask.delivery, scenario.delivery, scenario.kind);
        if (scenario.delivery === "unconfirmed") {
          assert.equal(ask.deliveryReason, "Image submission unconfirmed", scenario.kind);
          assert.deepEqual(await refusal(operator, { action: "retry", id: operation.id }),
            ["validation-failed", "Answer cannot be retried"], scenario.kind);
        }
      } finally { submitPrompt = recordWrite; source.emit(agentList([rawAgent("poster"), rawAgent("other")])); }
    }
  });

  await context.test("a late image refusal makes the stored answer retryable", async () => {
    const calls = imageConnector({ outcome: "unknown", cause: "deadline" });
    try {
      const operation = await imageAnswer();
      await detail(operator, operation);
      await sends.at(-1);
      assert.equal(await delivered(operation.id), "unconfirmed");
      const late = (calls[0]?.[4] as { onLateOk?: (settlement: UplinkActionSettlement<"agent.prompt">) => void } | undefined)?.onLateOk;
      assert.ok(late);
      late({ requestId: "late", action: "agent.prompt", outcome: "refused", cause: "reply", reason: { code: "prompt-menu-open" } });
      assert.equal(await delivered(operation.id), "not-delivered");
      imageConnector({ outcome: "ok", result: { accepted: true, submission: "confirmed", attachmentPaths: paths } });
      await detail(operator, { action: "retry", id: operation.id });
      await sends.at(-1);
      assert.equal(await delivered(operation.id), "delivered");
    } finally { submitPrompt = recordWrite; }
  });

  await context.test("after image proof is refused a retry reloads the same ordered bytes", async () => {
    const refused = imageConnector({ outcome: "refused", reason: { code: "prompt-image-proof-unavailable" } });
    try {
      const operation = await imageAnswer();
      await detail(operator, operation);
      await sends.at(-1);
      const { ask } = await detail(operator, { action: "get", id: operation.id });
      assert.deepEqual([ask.delivery, ask.deliveryReason], ["not-delivered", "Image submission proof unavailable"]);
      reopen();
      const retried = imageConnector({ outcome: "ok", result: { accepted: true, submission: "confirmed", attachmentPaths: paths } });
      await detail(operator, { action: "retry", id: operation.id });
      await sends.at(-1);
      assert.deepEqual([refused[0]?.[3].attachments, retried[0]?.[3].attachments], [attachments, attachments]);
      assert.equal(await delivered(operation.id), "delivered");
    } finally { submitPrompt = recordWrite; }
  });

  await context.test("an unreadable input line refuses a non-Claude image answer in plain words", async () => {
    for (const kind of ["codex", "agy"]) {
      const agent = rawAgent("poster");
      source.emit(agentList([rawAgent("poster", { agent: kind,
        agent_session: { ...agent.agent_session!, agent: kind, source: `herdr:${kind}` } })]));
      imageConnector({ outcome: "refused", reason: { code: "prompt-composer-unconfirmed" } });
      try {
        const operation = await imageAnswer();
        await detail(operator, operation);
        await sends.at(-1);
        const { ask } = await detail(operator, { action: "get", id: operation.id });
        assert.deepEqual([ask.delivery, ask.deliveryReason], ["not-delivered", "no ready composer was recognised"], kind);
      } finally { submitPrompt = recordWrite; source.emit(agentList([rawAgent("poster"), rawAgent("other")])); }
    }
  });

  await context.test("a missing saved image prevents the whole retry", async () => {
    imageConnector({ outcome: "refused", reason: { code: "prompt-pane-unread" } });
    try {
      const operation = await imageAnswer();
      const { ask } = await detail(operator, operation);
      await sends.at(-1);
      const imageFolder = join(`${file}.sent-images`, "ask-answers");
      const saved = await readdir(imageFolder);
      const imageId = ask.answerImages?.[0]?.id;
      assert.ok(imageId && saved.includes(imageId));
      await rm(join(imageFolder, imageId));
      const calls = imageConnector({ outcome: "ok", result: { accepted: true, submission: "confirmed", attachmentPaths: paths } });
      assert.deepEqual(await refusal(operator, { action: "retry", id: operation.id }), ["validation-failed", "Answer images are missing"]);
      assert.equal(calls.length, 0);
    } finally { submitPrompt = recordWrite; }
  });

  await context.test("a full image store leaves the ask open without dispatching", async () => {
    imageLimit = 1;
    reopen();
    try {
      const operation = await imageAnswer();
      const sent = sends.length;
      assert.deepEqual(await refusal(operator, operation), ["validation-failed", "Answer image store is full"]);
      assert.equal((await detail(operator, { action: "get", id: operation.id })).ask.status, "open");
      assert.equal(sends.length, sent);
    } finally { imageLimit = undefined; reopen(); }
  });

  await context.test("an unacknowledged connector fence settles by the connector call deadline", async () => {
    let expire: (() => void) | undefined;
    let now = 0;
    let due = Infinity;
    const stepClockTo = (next: number) => { now = next; if (now >= due) expire?.(); };
    const pendingFence = Promise.withResolvers<number>();
    const fenceEntered = Promise.withResolvers<void>();
    const { authority, calls } = recordingAuthority({ outcome: "ok", result: { accepted: true } });
    let fenceCancelled = false;
    authority.waitForCurrentFenceAcknowledgement = () => {
      fenceEntered.resolve();
      return { acknowledged: pendingFence.promise, currentFence: () => 1, cancel: () => { fenceCancelled = true; } };
    };
    const remote = new RemoteInputPort({ callDeadlineMs: 120_000, clock: () => now,
      timer: (callback, delay) => { due = now + delay; expire = callback; return () => { expire = undefined; }; },
      capabilitiesFor: () => ["agent.prompt"], authority });
    submitPrompt = (...args) => remote.submitPrompt(...args);
    const { id } = await answerAsk("pane-poster");
    await fenceEntered.promise;
    stepClockTo(119_999);
    const beforeLimit = await delivered(id);
    stepClockTo(120_000);
    await sends.at(-1);
    const afterLimit = await delivered(id);
    const cancelledAtLimit = fenceCancelled;
    pendingFence.resolve(1);
    submitPrompt = recordWrite;
    assert.equal(beforeLimit, "sending");
    assert.equal(afterLimit, "not-delivered");
    assert.equal(cancelledAtLimit, true);
    assert.equal(calls.length, 0);
    await detail(operator, { action: "retry", id });
    await sends.at(-1);
    assert.equal(await delivered(id), "delivered");
  });

  await context.test("a late write receipt updates an unconfirmed answer", async () => {
    let lateReceipt: (() => void) | undefined;
    submitPrompt = (_machine, _paneId, _prompt, admission, receipt) => {
      admission.beforeDispatch?.();
      lateReceipt = receipt;
      return Promise.reject(new Error("reply deadline passed"));
    };
    const { id } = await answerAsk("pane-poster");
    await sends.at(-1);
    assert.equal(await delivered(id), "unconfirmed");
    assert.ok(lateReceipt);
    lateReceipt();
    assert.equal(await delivered(id), "delivered");
    submitPrompt = recordWrite;
  });

  await context.test("a late no-write refusal makes the original answer retryable", async clock => {
    clock.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { authority } = recordingAuthority({});
    const dispatched = Promise.withResolvers<void>();
    const refusal = Promise.withResolvers<void>();
    authority.dispatch = (_node, _caller, action) => {
      dispatched.resolve();
      return { kind: "dispatched", settled: refusal.promise.then(() => ({
        provenance: "bound", settlement: { requestId: "uplink", action, outcome: "refused", cause: "reply",
          reason: { code: "prompt-menu-open" } },
      })) };
    };
    const remote = new RemoteInputPort({ callDeadlineMs: ceiling, capabilitiesFor: () => ["agent.prompt"], authority });
    submitPrompt = (...args) => remote.submitPrompt(...args);
    const { id } = await answerAsk("pane-poster");
    await dispatched.promise;
    reopen();
    await sends.at(-1);
    submitPrompt = recordWrite;
    assert.equal(await delivered(id), "unconfirmed");
    clock.mock.timers.tick(20_000);
    refusal.resolve();
    assert.equal(await delivered(id), "not-delivered");
    await detail(operator, { action: "retry", id });
    await sends.at(-1);
    assert.equal(await delivered(id), "delivered");
  });

  await context.test("an answer whose write fails after it was issued stays unconfirmed", async () => {
    const before = writes.length;
    submitPrompt = (machine, paneId, prompt, admission) => {
      admission.beforeDispatch?.();
      writes.push({ machine, paneId, prompt });
      return Promise.reject(new Error("connection dropped"));
    };
    const { id } = await answerAsk("pane-poster");
    await sends.at(-1);
    submitPrompt = recordWrite;
    assert.equal(await delivered(id), "unconfirmed");
    assert.deepEqual(await refusal(operator, { action: "retry", id }), ["validation-failed", "Answer cannot be retried"]);
    assert.equal(writes.length, before + 1);
  });

  await context.test("an answer the machine refused before typing can be retried, and an unknown settlement cannot", async () => {
    const refusedBeforeTyping = [
      { outcome: "refused", cause: "reply", reason: { code: "daemon-refused" } },
      { outcome: "refused", cause: "local", reason: { code: "pending-set-full" } },
      { outcome: "refused", cause: "local", reason: { code: "deadline" } },
      { outcome: "refused", cause: "reply", reason: { code: "budget-expired" } },
      { outcome: "refused", cause: "reply", reason: { code: "a-code-this-host-has-never-seen" } },
      { outcome: "unsupported", cause: "local", reason: { code: "unsupported" } },
      { outcome: "ok", result: { accepted: false } },
    ];
    for (const settlement of [...refusedBeforeTyping, { outcome: "unknown", cause: "the action deadline passed" }]) {
      const before = writes.length;
      const { authority, calls } = recordingAuthority({ requestId: "uplink", action: "agent.prompt", ...settlement });
      const machine = new RemoteInputPort({ callDeadlineMs: ceiling, clock: () => 0, capabilitiesFor: () => ["agent.prompt"], authority });
      submitPrompt = (...call) => {
        if (settlement.outcome === "unknown") call[3].onWriteSent?.();
        return machine.submitPrompt(...call);
      };
      const { id } = await answerAsk("pane-poster");
      await sends.at(-1);
      submitPrompt = recordWrite;
      assert.equal(calls.length, 1);
      if (settlement.outcome === "unknown") {
        assert.equal(await delivered(id), "unconfirmed");
        assert.deepEqual(await refusal(operator, { action: "retry", id }), ["validation-failed", "Answer cannot be retried"]);
        assert.equal(writes.length, before);
        continue;
      }
      assert.equal(await delivered(id), "not-delivered", JSON.stringify(settlement));
      submission = Promise.withResolvers<void>();
      submission.resolve();
      assert.equal((await detail(operator, { action: "retry", id })).ask.delivery, "sending");
      await sends.at(-1);
      assert.equal(await delivered(id), "delivered");
      assert.equal(writes.length, before + 1);
    }
  });

  await context.test("an answer for a revoked owner is not written", async () => {
    const before = writes.length;
    ownerCurrent = false;
    const { id } = await answerAsk("pane-poster");
    await sends.at(-1);
    ownerCurrent = true;
    assert.equal(await delivered(id), "not-delivered");
    assert.equal(writes.length, before);
  });

  await context.test("a failed answer stays in history and a retry preserves its launch", async () => {
    const before = writes.length;
    const other = rawAgent("other", { cairn_agent_id: randomUUID(), cairn_agent_id_status: "bound" });
    source.emit(agentList([rawAgent("poster"), other]));
    const posted = await detail(member, { ...post, id: randomUUID(), pane: "pane-other", options: [] });
    const id = posted.ask.id;
    source.emit(agentList([rawAgent("poster")]));
    await detail(operator, { action: "answer", id, updatedAt: posted.ask.updatedAt, answer: "Wait for CI" });
    await sends.at(-1);
    const failed = await detail(operator, { action: "get", id });
    assert.deepEqual([failed.ask.status, failed.ask.delivery, failed.ask.answer], ["answered", "not-delivered", "Wait for CI"]);
    assert.equal(failed.ask.deliveryReason, "Posting agent is gone");
    assert.equal(writes.length, before);
    reopen();
    assert.equal(await delivered(id), "not-delivered");
    source.emit(agentList([rawAgent("poster"), other]));
    submission = Promise.withResolvers<void>();
    assert.equal((await detail(operator, { action: "retry", id })).ask.delivery, "sending");
    submission.resolve();
    await sends.at(-1);
    assert.equal(await delivered(id), "not-delivered");
    assert.equal(writes.length, before);
    const settled = await detail(operator, { action: "get", id });
    assert.equal(settled.ask.retryableDelivery, false);
    assert.deepEqual(await refusal(operator, { action: "retry", id }), ["validation-failed", "Answer cannot be retried"]);
    const history = await request(operator, { action: "list", offset: 0 });
    assert.equal(history.type, "operator.ask.result");
    assert.equal(history.result.kind, "list");
    assert.equal(history.result.asks.filter(ask => ask.id === id).length, 1);
    assert.equal(failed.ask.directorDelivery?.deliveryReason, "Director is gone");
    source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
  });

  await context.test("a retry reports the asking agent is gone after its pane changes sessions", async () => {
    const before = writes.length;
    const posted = await detail(member, { ...post, id: randomUUID(), pane: "pane-other", options: [] });
    source.emit(agentList([rawAgent("poster")]));
    await detail(operator, { action: "answer", id: posted.ask.id, updatedAt: posted.ask.updatedAt, answer: "Wait for CI" });
    await sends.at(-1);
    const restarted = rawAgent("other");
    source.emit(agentList([rawAgent("poster"), { ...restarted, agent_session: { ...restarted.agent_session!, value: "session-restarted" } }]));
    await detail(operator, { action: "retry", id: posted.ask.id });
    await sends.at(-1);
    const { ask } = await detail(operator, { action: "get", id: posted.ask.id });
    assert.equal(ask.deliveryReason, "Posting agent is gone");
    assert.equal(writes.length, before);
    source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
  });

  await context.test("a post from an agent with no session yet says to post again", async () => {
    source.emit(agentList([rawAgent("poster"), rawAgent("other"), rawAgent("fresh", { agent_session: undefined })]));
    assert.deepEqual(await refusal(member, { ...post, id: randomUUID(), pane: "pane-fresh", options: [] }),
      ["not-found", "Agent not started yet. Post again once it starts."]);
    source.emit(agentList([rawAgent("poster"), rawAgent("other")]));
  });

  await context.test("an unconfirmed write is never replayed after restart", async () => {
    const before = writes.length;
    submission = Promise.withResolvers<void>();
    const { id } = await answerAsk("pane-poster", "Proceed");
    assert.equal(await delivered(id), "sending");
    assert.equal(writes.length, before + 1);
    asks.close();
    submission.reject(new Error("connection dropped after write"));
    await sends.at(-1);
    asks = open();
    assert.equal(await delivered(id), "unconfirmed");
    assert.deepEqual(await refusal(operator, { action: "retry", id }), ["validation-failed", "Answer cannot be retried"]);
    assert.equal(writes.length, before + 1);
  });

  await context.test("an answer still queued at shutdown is saved as not delivered", async () => {
    const before = writes.length;
    submission = Promise.withResolvers<void>();
    await answerAsk("pane-poster", "First");
    const queued = await answerAsk("pane-poster", "Second");
    const queuedSend = sends.at(-1);
    asks.close();
    submission.resolve();
    await queuedSend;
    asks = open();
    assert.equal(await delivered(queued.id), "not-delivered");
    assert.equal(writes.length, before + 1);
  });

  await context.test("an answer whose pane read is cut off by shutdown is not written", async () => {
    const before = writes.length;
    const reading = Promise.withResolvers<void>();
    const paneText = Promise.withResolvers<string>();
    readRecent = () => { reading.resolve(); return paneText.promise; };
    const { id } = await answerAsk("pane-poster", "Hold");
    await reading.promise;
    asks.close();
    paneText.resolve("");
    await sends.at(-1);
    readRecent = () => Promise.resolve("");
    asks = open();
    assert.equal(await delivered(id), "not-delivered");
    assert.equal(writes.length, before);
  });
  const lane = await connect(uplink.address().port, "/lane", machineSubprotocols(originalSecret), version), answerId = randomUUID();
  await context.test("an operator answer reads back, stays unread until opened, and a second answer to its question keeps both, newest first", async () => {
    const desk = await hello(await openLocalPage(browser.address.port, token), version);
    const unread = async () => (await result(desk, { action: "list", offset: 0 }, "list")).unreadAnswers;
    const question = "Where is the test diet?";
    const status = { action: "post-answer", crew: "build", title: "Test diet status", question } as const;
    const first = await result(lane, { ...status, id: answerId, body: "Two packages left" }, "answer");
    assert.equal(first.link, `${origin}/operator-answers/${first.answer.id}`);
    assert.deepEqual(await result(lane, { action: "get-answer", id: first.answer.id }, "answer"), first);
    const second = await result(lane, { ...status, id: randomUUID(), body: "One package left" }, "answer");
    assert.equal(await unread(), 2);
    const listed = await result(desk, { action: "list-answers", offset: 0 }, "answers");
    assert.deepEqual(listed.answers.map(answer => [answer.id, answer.question, answer.readAt]),
      [[second.answer.id, question, null], [first.answer.id, question, null]]);
    const opened = await result(desk, { action: "open-answer", id: second.answer.id }, "answer");
    assert.deepEqual([opened.answer.body, typeof opened.answer.readAt], ["One package left", "string"]);
    reopen();
    assert.equal(await unread(), 1);
    assert.deepEqual((await result(desk, { action: "list-answers", offset: 0 }, "answers")).answers.map(answer => [answer.id, answer.readAt]),
      [[second.answer.id, opened.answer.readAt], [first.answer.id, null]]);
    assert.deepEqual(await refusal(lane, { action: "open-answer", id: first.answer.id }), ["unauthorized", "Answer access denied"]);
  });
  const forRead = await detail(member, { ...post, id: randomUUID() });
  const forDelivery = await detail(member, { ...post, id: randomUUID(), pane: "pane-poster" });
  const otherSecret = "synthetic-other-machine";
  const revokedHashes = [machineSecretHash(originalSecret)];
  registry.applySnapshot({ generation: 2, admitted: [], revokedHashes });
  const staleMember = await request(member, { action: "get", id });
  assert.equal(staleMember.type === "error" && staleMember.code, "unauthorized");
  assert.deepEqual(await refusal(lane, { action: "get-answer", id: answerId }), ["unauthorized", "Answer access denied"]);
  registry.applySnapshot({ generation: 3, admitted: [credential(nextSecret, 2), credential(otherSecret, 1, "other")], revokedHashes });
  const replacement = await connect(uplink.address().port, "/lane", machineSubprotocols(nextSecret));
  const otherMachine = await connect(uplink.address().port, "/lane", machineSubprotocols(otherSecret));
  const storedOwner = (table: "asks" | "answers", id: string) => asks.openDatabase()!
    .prepare(`SELECT json_extract(record, '$.owner') AS owner FROM ${table} WHERE id = ?`).get(id)?.owner;
  const replacementOwner = askOwner(credential(nextSecret, 2));
  await context.test("a read rebinds an ask after the machine is readmitted", async () => {
    const id = forRead.ask.id;
    assert.deepEqual(await detail(otherMachine, { action: "get", id }), forRead);
    assert.equal(storedOwner("asks", id), askOwner(credential(originalSecret, 1)));
    assert.deepEqual(await detail(replacement, { action: "get", id }), forRead);
    assert.equal(storedOwner("asks", id), replacementOwner);
    assert.deepEqual(await refusal(member, { action: "get", id }), ["unauthorized", "Ask access denied"]);
    await detail(operator, { action: "answer", id, updatedAt: forRead.ask.updatedAt, answer: "Proceed" });
    assert.equal((await detail(replacement, { action: "get", id })).ask.answer, "Proceed");
  });
  await context.test("reading a stored answer rebinds its owner after rotation", async () => {
    assert.deepEqual(await refusal(otherMachine, { action: "get-answer", id: answerId }), ["not-found", "Answer not found"]);
    const read = await result(replacement, { action: "get-answer", id: answerId }, "answer");
    assert.deepEqual([read.answer.body, read.answer.readAt], ["Two packages left", null]);
    assert.equal(storedOwner("answers", answerId), replacementOwner);
  });
  await context.test("answer delivery rebinds an ask before the lane reads it", async () => {
    const id = forDelivery.ask.id;
    const before = writes.length;
    submission.resolve();
    await detail(operator, { action: "answer", id, updatedAt: forDelivery.ask.updatedAt, answer: "Proceed" });
    await sends.at(-1);
    assert.equal(await delivered(id), "delivered");
    assert.equal(writes.length, before + 1);
    assert.deepEqual([writes.at(-1)?.machine, writes.at(-1)?.paneId], ["member", "pane-poster"]);
    assert.equal(storedOwner("asks", id), replacementOwner);
  });
});

void test("ask links preserve the accepted HTTPS origin port", () => {
  assert.equal(configuredPublicBrowserOrigin(["http://127.0.0.1", "https://localhost:8443/"], "localhost"), "https://localhost:8443");
  assert.equal(configuredPublicBrowserOrigin(["https://localhost:443/"], "localhost"), "https://localhost");
  assert.equal(configuredPublicBrowserOrigin(["https://127.0.0.1:8443"], "localhost"), undefined);
});

void test("review asks pin a checkpoint and only option approval queues one durable receipt", { timeout: ceiling }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "review-asks-"));
  const path = join(directory, "asks.sqlite");
  const scope = { repository: "example/repo", pr: 17, round: 4, checkpoint: Date.now() - 60_000 };
  const target = { nodeId: "member", destinationDigest: "a".repeat(64) };
  let pending = Promise.withResolvers<ReviewRoundWrite>();
  const firstDispatch = Promise.withResolvers<"pending">();
  let writeState: "saved" | "unavailable" | "queued" = "saved";
  let memberOnline = true;
  let writes = 0;
  const checkpointOwners: string[] = [];
  const receiptOwners: string[] = [];
  const markers: unknown[] = [];
  let inspected = Promise.withResolvers<void>();
  const { authority } = recordingAuthority({ outcome: "ok", result: { state: "saved" } });
  const hostReviews: HostReviewRead = (operation) => {
    assert.equal(operation.name, "host_reviews");
    return Promise.resolve({
      outcome: "tool-result",
      result: {
        content: [{
          type: "text",
          text: JSON.stringify({
            pullRequests: operation.arguments.pullRequests.map(({ repository, number }) => ({
              repository,
              number,
              round: (number === scope.pr || number === 19) && [scope.repository, "example/renamed"].includes(repository.toLowerCase())
                ? { number: scope.round - 1, result: "HOLD", commit: "a".repeat(40), at: new Date(scope.checkpoint).toISOString(), worst: "medium", touches: [] }
                : null,
            })),
            tickets: [],
          }),
        }],
      },
    });
  };
  const memberQuery = memberReviewRoundPort(authority, () => ({ owner: "owner", generation: 1 }), (nodeId, caller, request) => {
    assert.equal(caller.sessionKey.nodeId, nodeId);
    assert.equal(caller.ownerId, "owner");
    if (request.receipt !== undefined) {
      inspected.resolve();
      if (memberOnline) return Promise.resolve({ ...target, ...scope, scope, receiptState: "saved" });
    }
    if (nodeId === "second-member") return Promise.resolve({ ...target, nodeId, scope: request, round: 1, checkpoint: 0 });
    if (!memberOnline || nodeId !== target.nodeId) return Promise.resolve({ refused: "not-review-member", detail: "No review member" });
    if (request.pr === 18 || request.repository === "example/other") {
      return Promise.resolve({ ...target, round: scope.round, checkpoint: scope.checkpoint, scope });
    }
    return Promise.resolve({ ...target, scope: request, ...((request.pr === scope.pr || request.pr === 19) && [scope.repository, "example/renamed"].includes(request.repository)
      ? { checkpoint: scope.checkpoint, round: scope.round }
      : { checkpoint: 0, round: 1 }) });
  }, ceiling, () => undefined, { readHostReview: hostReviews });
  const open = () => operatorAskDisposition(path, "https://127.0.0.1", true, undefined, {
    ...memberQuery,
    checkpoint(member, request, options) {
      checkpointOwners.push(member.owner);
      return memberQuery.checkpoint(member, request, options);
    },
    write: async (member, payload) => {
      const { owner, hostCounters: _hostCounters, ...destination } = member;
      void _hostCounters;
      assert.deepEqual(destination, target);
      receiptOwners.push(owner);
      const observer = new DatabaseSync(path, { readOnly: true });
      try {
        markers.push(observer.prepare("SELECT json_extract(record, '$.reviewWriteStarted') AS started FROM asks WHERE id = ?").get(payload.receipt.askId)?.started);
      } finally { observer.close(); }
      pending.resolve(payload);
      return ++writes === 1 ? firstDispatch.promise : writeState;
    },
  }, () => false, `${path}.output`, { repositoryNames: () => repositoryNames([{ githubId: 7, present: "example/renamed", first: scope.repository, names: [scope.repository, "example/renamed"] }]) });
  let asks = open();
  context.after(async () => { asks.close(); await rm(directory, { recursive: true, force: true }); });
  const send = async (operation: AskOperation, nodeId = "member", laneOwner?: string) => {
    const reply = Promise.withResolvers<ServerMessage>();
    const lane = { laneNodeId: nodeId, laneAskOwner: laneOwner ?? "owner", revoked: new AbortController().signal, laneCredentialCurrent: () => true };
    const caller: RouterHandlerContext = {
      ownerId: "owner", nodeIdDefault: "host", version: PROTOCOL_VERSION_MAX, peerCapabilities: [],
      ...(operation.action === "post" || laneOwner !== undefined ? lane : { operatorAccess: TEST_OPERATOR_ACCESS }),
      send: reply.resolve, sendWithCompletion: message => Promise.resolve(reply.resolve(message)), terminate: () => assert.fail("Unexpected termination"),
    };
    await asks.handle({ type: "operator.ask.request", requestId: randomUUID(), operation }, caller);
    return parseServerMessage(JSON.parse(JSON.stringify(await reply.promise)));
  };
  const reviewAnswers = ["No", "Different causes", "Ran the current head"];
  const post = (reviewRound = scope, nodeId?: string, id = randomUUID()) => send({
    action: "post", id, crew: "review", title: "Review round", body: "Review notes", options: ["Defer"], reviewRound, reviewAnswers,
  }, nodeId);
  const accepted = (reply: ServerMessage) => {
    assert.ok(reply.type === "operator.ask.result" && reply.result.kind === "detail");
    return reply.result.ask;
  };
  const refuse = (reply: ServerMessage, message: string) => {
    assert.equal(reply.type, "error");
    assert.equal(reply.message, message);
  };
  refuse(await post({ ...scope, pr: 18 }), "Review member scope changed");
  refuse(await post({ ...scope, repository: "example/other" }), "Review member scope changed");
  refuse(await post({ ...scope, round: 3 }), "Review round or checkpoint changed");
  refuse(await post({ ...scope, checkpoint: scope.checkpoint - 1 }), "Review round or checkpoint changed");
  refuse(await post(scope, "unknown-member"), "Review member unavailable");
  const [decline, freeText, approve, compete, defer] = await Promise.all(Array.from({ length: 5 }, async () => accepted(await post())));
  assert.deepEqual(approve?.reviewRound, scope);
  assert.deepEqual(approve?.reviewAnswers, reviewAnswers);
  assert.deepEqual(approve?.options, [APPROVE_REVIEW_ROUND, DECLINE_REVIEW_ROUND, "Defer"]);
  memberOnline = false;
  assert.deepEqual(accepted(await post(scope, target.nodeId, approve.id)), approve);
  memberOnline = true;
  const answer = (ask: NonNullable<typeof approve>, answer: string, option?: string) => send({
    action: "answer", id: ask.id, updatedAt: ask.updatedAt, answer, ...(option === undefined ? {} : { option }),
  });
  assert.equal(accepted(await answer(decline!, DECLINE_REVIEW_ROUND, DECLINE_REVIEW_ROUND)).reviewReceipt, undefined);
  assert.equal(accepted(await answer(freeText!, APPROVE_REVIEW_ROUND)).reviewReceipt, undefined);
  assert.equal(accepted(await answer(defer!, "Defer", "Defer")).reviewReceipt, undefined);
  assert.equal(writes, 0);

  const rebound = accepted(await send({ action: "get", id: approve.id }, target.nodeId, "replacement"));
  assert.deepEqual(rebound, approve);
  const approved = accepted(await answer(rebound, `${APPROVE_REVIEW_ROUND}: Why again?`, APPROVE_REVIEW_ROUND));
  assert.equal(approved.reviewReceipt, "pending");
  assert.equal(checkpointOwners.at(-1), "owner");
  const receipt = await pending.promise;
  assert.deepEqual(receiptOwners, ["owner"]);
  assert.deepEqual(markers, [1]);
  assert.deepEqual(receipt, { destination: target.destinationDigest,
    receipt: { ...scope, version: 1, askId: approved.id, answeredAt: Date.parse(approved.updatedAt) } });
  assert.equal(accepted(await answer(compete!, APPROVE_REVIEW_ROUND, APPROVE_REVIEW_ROUND)).reviewReceipt, "already-approved");
  const secondMember = accepted(await post(scope, "second-member"));
  assert.equal(accepted(await answer(secondMember, APPROVE_REVIEW_ROUND, APPROVE_REVIEW_ROUND)).reviewReceipt, "already-approved");
  // The same round asked under the repository's other name is the approved one, and keeps the name the member gave.
  const otherName = accepted(await answer(accepted(await post({ ...scope, repository: "example/renamed" })), APPROVE_REVIEW_ROUND, APPROVE_REVIEW_ROUND));
  assert.deepEqual([otherName.reviewReceipt, otherName.reviewRound?.repository], ["already-approved", "example/renamed"]);
  refuse(await answer(approve, APPROVE_REVIEW_ROUND, APPROVE_REVIEW_ROUND), "Ask is closed");
  assert.equal(writes, 1);
  asks.close();
  firstDispatch.resolve("pending");
  memberOnline = false;
  asks = open();
  await inspected.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(accepted(await send({ action: "get", id: approve.id })).reviewReceipt, "pending");
  asks.close();
  memberOnline = true;
  inspected = Promise.withResolvers<void>();
  asks = open();
  await inspected.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(accepted(await send({ action: "get", id: approve.id })).reviewReceipt, "saved");
  assert.equal(writes, 1);

  const retryScope = { ...scope, pr: 19 };
  const failed = accepted(await post(retryScope));
  const retry = accepted(await post(retryScope));
  writeState = "queued";
  pending = Promise.withResolvers<ReviewRoundWrite>();
  await answer(failed, APPROVE_REVIEW_ROUND, APPROVE_REVIEW_ROUND);
  await pending.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(accepted(await send({ action: "get", id: failed.id })).reviewReceipt, "pending");
  assert.equal(asks.openDatabase()?.prepare("SELECT json_extract(record, '$.reviewWriteStarted') AS started FROM asks WHERE id = ?").get(failed.id)?.started, 0);
  asks.close();
  writeState = "unavailable";
  pending = Promise.withResolvers<ReviewRoundWrite>();
  asks = open();
  assert.equal((await pending.promise).receipt.askId, failed.id);
  assert.deepEqual(markers, [1, 1, 1]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(accepted(await send({ action: "get", id: failed.id })).reviewReceipt, "unavailable");
  asks.close();
  const legacy = new DatabaseSync(path);
  legacy.exec("DROP INDEX review_round_claims");
  legacy.prepare("UPDATE asks SET record = json_set(record, '$.reviewReceipt', 'pending', '$.reviewRound.repository', 'EXAMPLE/Repo') WHERE id = ?")
    .run(secondMember.id);
  legacy.exec("CREATE UNIQUE INDEX IF NOT EXISTS review_approvals ON asks (" +
    "json_extract(record, '$.reviewRound.repository'), json_extract(record, '$.reviewRound.pr'), " +
    "json_extract(record, '$.reviewRound.round'), json_extract(record, '$.reviewRound.checkpoint')) " +
    "WHERE json_extract(record, '$.reviewReceipt') IN ('pending','saved','unavailable')");
  legacy.close();
  asks = open();
  assert.equal(asks.openDatabase()?.prepare("SELECT count(*) AS conflicts FROM asks WHERE json_extract(record, '$.reviewClaimConflict') IS NOT NULL").get()?.conflicts, 2);
  writeState = "saved";
  assert.equal(accepted(await answer(retry, APPROVE_REVIEW_ROUND, APPROVE_REVIEW_ROUND)).reviewReceipt, "pending");
});

void test("a definitive writer refusal releases the claim", async () => {
  const member = { owner: "owner", nodeId: "member", destinationDigest: "ab".repeat(32) };
  for (const [settlement, expected] of [
    [{ outcome: "unsupported", cause: "unsupported" }, "unavailable"],
    [{ outcome: "refused", reason: { code: "not-authorized" } }, "unavailable"],
    [{ outcome: "refused", reason: "pending-set-full" }, "queued"],
    [{ outcome: "unknown", cause: "leg-closed" }, "pending"],
  ] as const) {
    const { authority } = recordingAuthority(settlement);
    const port = memberReviewRoundPort(authority, () => ({ owner: member.owner, generation: 1 }), undefined, ceiling, error => assert.fail(String(error)));
    assert.equal(await port.write(member, { destination: member.destinationDigest, receipt: {
      version: 1, askId: "approval", repository: "example/repo", pr: 17, round: 2, checkpoint: 1, answeredAt: 2,
    } }), expected, JSON.stringify(settlement));
  }
});

void test("an uncertain receipt keeps its claim offline and reconciles without another write", async () => {
  const { authority, calls } = recordingAuthority({ outcome: "ok", result: { state: "saved" } });
  const member = { owner: "owner", nodeId: "member", destinationDigest: "ab".repeat(32) };
  const scope = { repository: "example/repo", pr: 17, round: 4, checkpoint: 1 };
  const ask = { id: "approval", reviewRound: scope };
  const outcomes = [];
  for (const receiptState of ["offline", "saved", "absent"] as const) {
    const port = memberReviewRoundPort(authority, () => ({ owner: member.owner, generation: 1 }), (_nodeId, _caller, request) => Promise.resolve(
      receiptState === "offline" ? { refused: "not-review-member", detail: "Disconnected" }
        : { ...member, ...scope, scope, ...(request.receipt === undefined ? {} : { receiptState }) },
    ), ceiling, () => undefined);
    outcomes.push(await sendReviewReceipt(port, member, ask, Date.now(), new AbortController().signal, true, () => undefined));
  }
  assert.deepEqual(outcomes, ["pending", "saved", "unavailable"]);
  assert.equal(calls.length, 0);
});

void test("a missing review member settles an undispatched receipt", async () => {
  const { authority } = recordingAuthority({ outcome: "ok", result: { state: "saved" } });
  const member = { owner: "owner", nodeId: "member", destinationDigest: "ab".repeat(32) };
  const port = memberReviewRoundPort(authority, () => ({ owner: member.owner, generation: 1 }), () => Promise.resolve({
    refused: "gate-missing", detail: "No gate",
  }), ceiling, error => assert.fail(String(error)));
  assert.equal(await sendReviewReceipt(port, member, {
    id: randomUUID(), reviewRound: { repository: "example/repo", pr: 17, round: 1, checkpoint: 0 },
  }, Date.now(), new AbortController().signal, false, () => assert.fail("Unexpected write")), "unavailable");
});

void test("a review claim distinguishes credential removal from unavailable evidence", async () => {
  const { authority } = recordingAuthority({ outcome: "ok", result: { state: "saved" } });
  const member = { owner: "owner", nodeId: "member", destinationDigest: "ab".repeat(32) };
  const scope = { repository: "example/repo", pr: 17, round: 4, checkpoint: 1 };
  let admission: { owner: string; generation: number } | null | undefined = { owner: member.owner, generation: 1 };
  let lookups = 0;
  const reasons: string[] = [];
  const port = memberReviewRoundPort(authority, () => admission, (_nodeId, _caller, request) => {
    lookups++;
    admission = { owner: "replacement", generation: 2 };
    return Promise.resolve({ ...member, ...scope, scope, ...(request.receipt === undefined ? {} : { receiptState: "saved" }) });
  }, ceiling, error => reasons.push(String(error)));
  const settle = (started: boolean) => sendReviewReceipt(port, member, { id: "original", reviewRound: scope }, Date.now(),
    new AbortController().signal, started, () => assert.fail("Unexpected send"));
  const rotationDuringLookup = await settle(true);
  const replacement = await settle(true);
  admission = null;
  const removed = await settle(false);
  admission = undefined;
  const registryUnavailable = await settle(false);
  assert.deepEqual({ rotationDuringLookup, replacement, removed, registryUnavailable, lookups },
    { rotationDuringLookup: "pending", replacement: "pending", removed: "unavailable", registryUnavailable: "pending", lookups: 1 });
  assert.ok(reasons.length >= 2);
});

void test("CAI-7973: review-round checkpoint reads global round count from host review store even when local machine has 0 runs", async () => {
  const { authority, calls } = recordingAuthority({ outcome: "ok", result: { state: "saved" } });
  const digest = "b".repeat(64);
  const hostCheckpoint = Date.now() - 120_000;
  const scope = { repository: "example/repo", pr: 42 };
  const readHostReview: HostReviewRead = (operation) => {
    assert.equal(operation.name, "host_reviews");
    return Promise.resolve({
      outcome: "tool-result",
      result: {
        content: [{
          type: "text",
          text: JSON.stringify({
            pullRequests: [{
              repository: scope.repository,
              number: scope.pr,
              round: { number: 3, result: "HOLD", commit: "c".repeat(40), at: new Date(hostCheckpoint).toISOString(), worst: "high", touches: ["security"] },
            }],
            tickets: [],
          }),
        }],
      },
    });
  };
  // Posting machine has 0 local runs (gate reports round 1, checkpoint 0), while host store has 3 prior rounds.
  const port = memberReviewRoundPort(
    authority,
    () => ({ owner: "member-owner", generation: 1 }),
    (nodeId, _caller, request) => Promise.resolve({ nodeId, round: 1, checkpoint: 0, destinationDigest: digest, scope: { repository: request.repository, pr: request.pr } }),
    ceiling,
    error => assert.fail(String(error)),
    { readHostReview },
  );
  const verified = await reviewRoundTarget(port, { nodeId: "member-a", owner: "member-owner" }, { ...scope, round: 4 });
  assert.deepEqual(verified, {
    reviewRound: { ...scope, round: 4, checkpoint: hostCheckpoint },
    destinationDigest: digest,
    reviewMachine: "member-a",
    reviewOwner: "member-owner",
    hostCounters: true,
  });
  assert.deepEqual(
    await reviewRoundTarget(port, { nodeId: "member-a", owner: "member-owner" }, { ...scope, round: 2 }),
    { error: "Review round or checkpoint changed" },
  );
  const outcome = await sendReviewReceipt(
    port,
    { nodeId: "member-a", owner: "member-owner", destinationDigest: digest },
    { id: "ask-global-round", reviewRound: { ...scope, round: 4, checkpoint: hostCheckpoint } },
    hostCheckpoint + 5_000,
    new AbortController().signal,
    false,
    () => undefined,
  );
  assert.equal(outcome, "saved");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[0], "member-a");
});

void test("CAI-7973: win32 director post resolves host store checkpoint and delivers approval receipt to review runner", { timeout: ceiling }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "review-asks-director-"));
  const path = join(directory, "asks.sqlite");
  const hostCheckpoint = Date.now() - 90_000;
  const runnerDigest = "d".repeat(64);
  const scope = { repository: "example/repo", pr: 55, round: 4 };
  const admissions = new Map<string, { owner: string; generation: number }>([
    ["win-director", { owner: "director-owner", generation: 1 }],
    ["headless-host", { owner: "headless-owner", generation: 1 }],
    ["review-runner", { owner: "runner-owner", generation: 2 }],
  ]);
  const readHostReview: HostReviewRead = () => Promise.resolve({
    outcome: "tool-result",
    result: {
      content: [{
        type: "text",
        text: JSON.stringify({
          pullRequests: [{
            repository: scope.repository,
            number: scope.pr,
            round: { number: 3, result: "HOLD", commit: "e".repeat(40), at: new Date(hostCheckpoint).toISOString(), worst: "medium", touches: [] },
          }],
          tickets: [],
        }),
      }],
    },
  });
  let candidatesAvailable = true;
  const writeDispatches: Array<{ nodeId: string; owner: string; payload: ReviewRoundWrite }> = [];
  const { authority } = recordingAuthority({ outcome: "ok", result: { state: "saved" } });
  const basePort = memberReviewRoundPort(
    authority,
    nodeId => admissions.get(nodeId) ?? null,
    (nodeId, _caller, request) => {
      if (nodeId === "headless-host") return Promise.resolve({ refused: "gate-missing", detail: "Review round gate is not installed" });
      if (nodeId === "review-runner") {
        return Promise.resolve({
          nodeId,
          round: 1,
          checkpoint: 0,
          destinationDigest: runnerDigest,
          scope: { repository: request.repository, pr: request.pr },
        });
      }
      return Promise.resolve({ refused: "not-supported", detail: "Windows review member unsupported" });
    },
    ceiling,
    error => assert.fail(String(error)),
    {
      readHostReview,
      reviewMembers: posting => posting.nodeId === "review-runner"
        ? [posting]
        : candidatesAvailable
          ? [{ nodeId: "headless-host", owner: "headless-owner" }, { nodeId: "review-runner", owner: "runner-owner" }]
          : [],
    },
  );
  const receiptDelivered = Promise.withResolvers<void>();
  const asks = operatorAskDisposition(path, "https://127.0.0.1", true, undefined, {
    ...basePort,
    async write(member, payload) {
      writeDispatches.push({ nodeId: member.nodeId, owner: member.owner, payload });
      const result = await basePort.write(member, payload);
      receiptDelivered.resolve();
      return result;
    },
  });
  context.after(async () => { asks.close(); await rm(directory, { recursive: true, force: true }); });
  const send = async (operation: AskOperation, nodeId = "win-director", laneOwner = "director-owner") => {
    const reply = Promise.withResolvers<ServerMessage>();
    const lane = { laneNodeId: nodeId, laneAskOwner: laneOwner, revoked: new AbortController().signal, laneCredentialCurrent: () => true };
    const caller: RouterHandlerContext = {
      ownerId: laneOwner, nodeIdDefault: "host", version: PROTOCOL_VERSION_MAX, peerCapabilities: [],
      ...(operation.action === "answer" ? { operatorAccess: TEST_OPERATOR_ACCESS } : lane),
      send: reply.resolve, sendWithCompletion: message => Promise.resolve(reply.resolve(message)), terminate: () => assert.fail("Unexpected termination"),
    };
    await asks.handle({ type: "operator.ask.request", requestId: randomUUID(), operation }, caller);
    return parseServerMessage(JSON.parse(JSON.stringify(await reply.promise)));
  };
  const postReply = await send({
    action: "post", id: randomUUID(), crew: "director", title: "Approve round 4", body: "Need round 4",
    options: [], reviewRound: scope, reviewAnswers: ["No", "Different root cause", "Verified head"],
  });
  assert.ok(postReply.type === "operator.ask.result" && postReply.result.kind === "detail");
  const posted = postReply.result.ask;
  assert.equal(posted.machine, "win-director");
  assert.deepEqual(posted.reviewRound, { ...scope, checkpoint: hostCheckpoint });

  // Rebinding the posting director's credential must not overwrite the review runner's owner.
  const reboundReply = await send({ action: "get", id: posted.id }, "win-director", "director-owner-rotated");
  assert.ok(reboundReply.type === "operator.ask.result" && reboundReply.result.kind === "detail");

  const answerReply = await send({
    action: "answer", id: posted.id, updatedAt: posted.updatedAt, answer: APPROVE_REVIEW_ROUND, option: APPROVE_REVIEW_ROUND,
  });
  assert.ok(answerReply.type === "operator.ask.result" && answerReply.result.kind === "detail");
  await receiptDelivered.promise;
  await waitForTestCondition(() => {
    const row = asks.openDatabase()?.prepare("SELECT json_extract(record, '$.reviewReceipt') AS state FROM asks WHERE id = ?").get(posted.id);
    return row?.state === "saved";
  }, "review receipt saved");
  assert.equal(writeDispatches.length, 1);
  assert.equal(writeDispatches[0]?.nodeId, "review-runner");
  assert.equal(writeDispatches[0]?.owner, "runner-owner");
  assert.equal(writeDispatches[0]?.payload.destination, runnerDigest);
  assert.deepEqual(writeDispatches[0]?.payload.receipt, {
    version: 1, repository: scope.repository, pr: scope.pr, round: 4, checkpoint: hostCheckpoint,
    askId: posted.id, answeredAt: Date.parse(answerReply.result.ask.updatedAt),
  });

  // Fail closed when no review member is available for a win32 director post.
  candidatesAvailable = false;
  const noMemberReply = await send({
    action: "post", id: randomUUID(), crew: "director", title: "Approve round 4", body: "No runner",
    options: [], reviewRound: scope, reviewAnswers: ["No", "Different root cause", "Verified head"],
  });
  assert.equal(noMemberReply.type, "error");
  assert.equal(noMemberReply.message, "Review member unavailable");
});

void test("CAI-7973: review-round checkpoint and receipt fail closed on unreadable store, stale checkpoint, and tampered scope or digest", async () => {
  const { authority, calls } = recordingAuthority({ outcome: "ok", result: { state: "saved" } });
  const digest = "f".repeat(64);
  const scope = { repository: "example/repo", pr: 77 };
  const checkpoint = Date.now() - 60_000;
  let hostStoreMode: "ok" | "unavailable" | "wrong-pr" | "advanced" = "ok";
  let memberMode: "ok" | "bad-scope" | "bad-digest" | "bad-node" = "ok";
  let admission: { owner: string; generation: number } | null = { owner: "owner", generation: 1 };
  const readHostReview: HostReviewRead = () => {
    if (hostStoreMode === "unavailable") return Promise.resolve({ outcome: "unavailable", reason: "data-host-unavailable" });
    if (hostStoreMode === "wrong-pr") {
      return Promise.resolve({
        outcome: "tool-result",
        result: { content: [{ type: "text", text: JSON.stringify({ pullRequests: [{ repository: "example/other", number: 99, round: null }], tickets: [] }) }] },
      });
    }
    const priorRounds = hostStoreMode === "advanced" ? 4 : 3;
    const at = new Date(hostStoreMode === "advanced" ? checkpoint + 10_000 : checkpoint).toISOString();
    return Promise.resolve({
      outcome: "tool-result",
      result: {
        content: [{
          type: "text",
          text: JSON.stringify({
            pullRequests: [{ repository: scope.repository, number: scope.pr, round: { number: priorRounds, result: "HOLD", commit: "1".repeat(40), at, worst: "low", touches: [] } }],
            tickets: [],
          }),
        }],
      },
    });
  };
  const makePort = (store: HostReviewRead | undefined) => memberReviewRoundPort(
    authority,
    () => admission,
    (nodeId, _caller, request) => Promise.resolve({
      nodeId: memberMode === "bad-node" ? "other-node" : nodeId,
      round: 1,
      checkpoint: 0,
      destinationDigest: memberMode === "bad-digest" ? "not-a-digest" : digest,
      scope: memberMode === "bad-scope" ? { repository: "example/other", pr: request.pr } : { repository: request.repository, pr: request.pr },
    }),
    ceiling,
    () => undefined,
    { readHostReview: store },
  );

  // Without a configured host review store, checkpoint falls back to the member's own counters.
  assert.deepEqual(
    await reviewRoundTarget(makePort(undefined), { nodeId: "member", owner: "owner" }, { ...scope, round: 1, checkpoint: 0 }),
    { reviewRound: { ...scope, round: 1, checkpoint: 0 }, destinationDigest: digest, reviewMachine: "member", reviewOwner: "owner", hostCounters: false },
  );

  const port = makePort(readHostReview);
  hostStoreMode = "unavailable";
  assert.deepEqual(
    await reviewRoundTarget(port, { nodeId: "member", owner: "owner" }, { ...scope, round: 4 }),
    { error: "Review store unavailable" },
  );
  hostStoreMode = "wrong-pr";
  assert.deepEqual(
    await reviewRoundTarget(port, { nodeId: "member", owner: "owner" }, { ...scope, round: 4 }),
    { error: "Review store did not identify this pull request" },
  );
  hostStoreMode = "ok";
  for (const mode of ["bad-scope", "bad-digest", "bad-node"] as const) {
    memberMode = mode;
    assert.deepEqual(
      await reviewRoundTarget(port, { nodeId: "member", owner: "owner" }, { ...scope, round: 4 }),
      { error: "Review member scope changed" },
      mode,
    );
  }
  memberMode = "ok";

  // Receipt verification fails closed when host store is temporarily unavailable (stays pending, 0 writes)
  // or when the host store advanced to a newer round (becomes unavailable, 0 writes)
  // or when the review member credential was removed (becomes unavailable, 0 writes).
  const ask = { id: "ask-fail-closed", reviewRound: { ...scope, round: 4, checkpoint } };
  const member = { nodeId: "member", owner: "owner", destinationDigest: digest };
  hostStoreMode = "unavailable";
  assert.equal(await sendReviewReceipt(port, member, ask, checkpoint + 5_000, new AbortController().signal, false, () => assert.fail("Unexpected write")), "pending");
  hostStoreMode = "advanced";
  assert.equal(await sendReviewReceipt(port, member, ask, checkpoint + 5_000, new AbortController().signal, false, () => assert.fail("Unexpected write")), "unavailable");
  hostStoreMode = "ok";
  admission = null;
  assert.equal(await sendReviewReceipt(port, member, ask, checkpoint + 5_000, new AbortController().signal, false, () => assert.fail("Unexpected write")), "unavailable");
  assert.equal(calls.length, 0);
});

void test("CAI-7973: selectReviewMembers keeps fenced or disconnected posters pinned and falls back only for connected non-review posters", () => {
  const reviewCaps = ["review-round.checkpoint", "review-round.write"] as const;
  const checkpointOnlyCaps = ["review-round.checkpoint"] as const;
  const winCaps = ["terminal.run"] as const;
  const admitted = [
    { nodeId: "win-director", owner: "win-owner" },
    { nodeId: "mac-b", owner: "b-owner" },
    { nodeId: "mac-a", owner: "a-owner" },
    { nodeId: "checkpoint-only-mac", owner: "ckpt-owner" },
    { nodeId: "data-host", owner: "data-owner" },
    { nodeId: "offline-mac", owner: "offline-owner" },
  ];
  const connected = new Map<string, readonly string[]>([
    ["win-director", winCaps],
    ["mac-b", reviewCaps],
    ["mac-a", reviewCaps],
    ["checkpoint-only-mac", checkpointOnlyCaps],
    ["data-host", reviewCaps],
  ]);
  const fleet = {
    hasConnection: (nodeId: string) => connected.has(nodeId),
    offeredCapabilitiesFor: (nodeId: string) => connected.get(nodeId) ?? [],
    admittedMembers: () => admitted,
    hostStoreConfigured: true,
    preferredNodeId: "data-host",
  };

  // A connected review-capable poster (even while fenced, where actionCapabilitiesFor would strip review-round.write)
  // stays pinned to itself based on offeredCapabilitiesFor.
  assert.deepEqual(
    selectReviewMembers({ nodeId: "mac-a", owner: "a-owner" }, fleet),
    [{ nodeId: "mac-a", owner: "a-owner" }],
  );

  // A macOS/Linux poster that advertises checkpoint while write is temporarily withheld on reconnect stays pinned.
  assert.deepEqual(
    selectReviewMembers({ nodeId: "checkpoint-only-mac", owner: "ckpt-owner" }, fleet),
    [{ nodeId: "checkpoint-only-mac", owner: "ckpt-owner" }],
  );

  // A briefly disconnected poster (no live connector leg) stays pinned to itself rather than redirecting.
  assert.deepEqual(
    selectReviewMembers({ nodeId: "offline-mac", owner: "offline-owner" }, fleet),
    [{ nodeId: "offline-mac", owner: "offline-owner" }],
  );

  // A connected non-review poster (e.g. win32 director) falls back only to connected admitted members offering
  // BOTH checkpoint and write (excluding checkpoint-only-mac), preferring preferredNodeId and sorting the rest by nodeId.
  assert.deepEqual(
    selectReviewMembers({ nodeId: "win-director", owner: "win-owner" }, fleet),
    [
      { nodeId: "data-host", owner: "data-owner" },
      { nodeId: "mac-a", owner: "a-owner" },
      { nodeId: "mac-b", owner: "b-owner" },
    ],
  );

  // Unavailable admission gate or unconfigured host store returns no cross-machine fallback candidates.
  assert.deepEqual(
    selectReviewMembers({ nodeId: "win-director", owner: "win-owner" }, { ...fleet, admittedMembers: () => undefined }),
    [],
  );
  assert.deepEqual(
    selectReviewMembers({ nodeId: "win-director", owner: "win-owner" }, { ...fleet, hostStoreConfigured: false }),
    [],
  );
  assert.deepEqual(
    selectReviewMembers({ nodeId: "mac-a", owner: "a-owner" }, { ...fleet, hostStoreConfigured: false }),
    [{ nodeId: "mac-a", owner: "a-owner" }],
  );
});

void test("CAI-7973: receipt reconciliation confirms saved after pending write when host-store counters differ from local counters", { timeout: ceiling }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "review-asks-reconcile-"));
  const path = join(directory, "asks.sqlite");
  const hostCheckpoint = Date.now() - 80_000;
  const digest = "c".repeat(64);
  const scope = { repository: "example/repo", pr: 61, round: 4 };
  let priorRounds = 3;
  let latestAt = hostCheckpoint;
  const readHostReview: HostReviewRead = () => Promise.resolve({
    outcome: "tool-result",
    result: {
      content: [{
        type: "text",
        text: JSON.stringify({
          pullRequests: [{
            repository: scope.repository,
            number: scope.pr,
            round: { number: priorRounds, result: "HOLD", commit: "2".repeat(40), at: new Date(latestAt).toISOString(), worst: "medium", touches: [] },
          }],
          tickets: [],
        }),
      }],
    },
  });
  let writes = 0;
  let lookups = 0;
  const { authority } = recordingAuthority({ outcome: "unknown", cause: "leg-closed" });
  const makePort = () => {
    const base = memberReviewRoundPort(
      authority,
      () => ({ owner: "owner", generation: 1 }),
      (nodeId, _caller, request) => {
        if (request.receipt !== undefined) {
          lookups++;
          // Real review-round-checkpoint.ts echoes request.receipt's counters and destinationDigest on receipt lookup.
          return Promise.resolve({
            nodeId,
            round: request.receipt.round,
            checkpoint: request.receipt.checkpoint,
            destinationDigest: request.receipt.destinationDigest,
            scope: { repository: request.repository, pr: request.pr },
            receiptState: "saved" as const,
          });
        }
        // Local member has 0 local runs (round 1, checkpoint 0), differing from host store (round 4).
        return Promise.resolve({
          nodeId,
          round: 1,
          checkpoint: 0,
          destinationDigest: digest,
          scope: { repository: request.repository, pr: request.pr },
        });
      },
      ceiling,
      error => assert.fail(String(error)),
      { readHostReview },
    );
    return {
      ...base,
      write: (member: Parameters<typeof base.write>[0], payload: Parameters<typeof base.write>[1]) => {
        writes++;
        return base.write(member, payload);
      },
    };
  };
  let asks = operatorAskDisposition(path, "https://127.0.0.1", true, undefined, makePort());
  context.after(async () => { asks.close(); await rm(directory, { recursive: true, force: true }); });
  const send = async (operation: AskOperation) => {
    const reply = Promise.withResolvers<ServerMessage>();
    const lane = { laneNodeId: "member", laneAskOwner: "owner", revoked: new AbortController().signal, laneCredentialCurrent: () => true };
    const caller: RouterHandlerContext = {
      ownerId: "owner", nodeIdDefault: "host", version: PROTOCOL_VERSION_MAX, peerCapabilities: [],
      ...(operation.action === "answer" || operation.action === "get" ? { operatorAccess: TEST_OPERATOR_ACCESS } : lane),
      send: reply.resolve, sendWithCompletion: message => Promise.resolve(reply.resolve(message)), terminate: () => assert.fail("Unexpected termination"),
    };
    await asks.handle({ type: "operator.ask.request", requestId: randomUUID(), operation }, caller);
    return parseServerMessage(JSON.parse(JSON.stringify(await reply.promise)));
  };
  const postReply = await send({
    action: "post", id: randomUUID(), crew: "review", title: "Round 4", body: "Need round 4",
    options: [], reviewRound: scope, reviewAnswers: ["No", "Different cause", "Checked head"],
  });
  assert.ok(postReply.type === "operator.ask.result" && postReply.result.kind === "detail");
  assert.equal("reviewHostCounters" in postReply.result.ask, false);
  const posted = postReply.result.ask;
  const answerReply = await send({
    action: "answer", id: posted.id, updatedAt: posted.updatedAt, answer: APPROVE_REVIEW_ROUND, option: APPROVE_REVIEW_ROUND,
  });
  assert.ok(answerReply.type === "operator.ask.result" && answerReply.result.kind === "detail");
  await waitForTestCondition(() => writes === 1, "initial pending review write");
  assert.equal(asks.openDatabase()?.prepare("SELECT json_extract(record, '$.reviewReceipt') AS state FROM asks WHERE id = ?").get(posted.id)?.state, "pending");
  asks.close();

  // Even after the approved round N is recorded in the host store (advancing it to N+1),
  // receipt reconciliation must still confirm saved without wedging.
  priorRounds = 4;
  latestAt = hostCheckpoint + 10_000;
  asks = operatorAskDisposition(path, "https://127.0.0.1", true, undefined, makePort());
  await waitForTestCondition(() => {
    const row = asks.openDatabase()?.prepare("SELECT json_extract(record, '$.reviewReceipt') AS state FROM asks WHERE id = ?").get(posted.id);
    return row?.state === "saved";
  }, "reconciled review receipt saved");
  assert.equal(writes, 1);
  assert.equal(lookups, 1);
});

void test("CAI-7973: pre-upgrade pending ask without reviewHostCounters uses local counters and rotation during host-store read fails closed", { timeout: ceiling }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "review-asks-legacy-"));
  const path = join(directory, "asks.sqlite");
  const localCheckpoint = Date.now() - 120_000;
  const hostCheckpoint = Date.now() - 60_000;
  const digest = "e".repeat(64);
  const scope = { repository: "example/repo", pr: 62, round: 2, checkpoint: localCheckpoint };
  const askId = randomUUID();
  const createdAt = new Date(localCheckpoint + 1_000).toISOString();
  const answeredAt = localCheckpoint + 5_000;
  const updatedAt = new Date(answeredAt).toISOString();

  // Seed a pre-upgrade pending ask row (no reviewHostCounters field) whose pinned counters came from local gate.
  const db = openAsks(path);
  db.prepare("INSERT INTO asks VALUES (?, 1, ?)").run(askId, JSON.stringify({
    id: askId, machine: "member", owner: "owner", postHash: "0".repeat(64), crew: "review",
    title: "Legacy review round", body: "Pre-upgrade pending approval",
    options: [APPROVE_REVIEW_ROUND, DECLINE_REVIEW_ROUND],
    reviewRound: scope, reviewAnswers: ["No", "Different cause", "Checked head"],
    reviewDestination: digest, reviewReceipt: "pending", reviewWriteStarted: false, reviewAnsweredAt: answeredAt,
    status: "answered", createdAt, updatedAt, answer: APPROVE_REVIEW_ROUND, answeredOption: APPROVE_REVIEW_ROUND, answeredAt: updatedAt,
  }));
  db.close();

  // Host review store reports a different round/checkpoint (round 5), while local gate matches the legacy ask (round 2).
  let hostStoreCalls = 0;
  const readHostReview: HostReviewRead = () => {
    hostStoreCalls++;
    return Promise.resolve({
      outcome: "tool-result",
      result: {
        content: [{
          type: "text",
          text: JSON.stringify({
            pullRequests: [{
              repository: scope.repository,
              number: scope.pr,
              round: { number: 4, result: "HOLD", commit: "3".repeat(40), at: new Date(hostCheckpoint).toISOString(), worst: "low", touches: [] },
            }],
            tickets: [],
          }),
        }],
      },
    });
  };
  const { authority, calls } = recordingAuthority({ outcome: "ok", result: { state: "saved" } });
  const port = memberReviewRoundPort(
    authority,
    () => ({ owner: "owner", generation: 1 }),
    (nodeId, _caller, request) => Promise.resolve({
      nodeId, round: scope.round, checkpoint: scope.checkpoint, destinationDigest: digest,
      scope: { repository: request.repository, pr: request.pr },
    }),
    ceiling,
    error => assert.fail(String(error)),
    { readHostReview },
  );
  const asks = operatorAskDisposition(path, "https://127.0.0.1", true, undefined, port);
  context.after(async () => { asks.close(); await rm(directory, { recursive: true, force: true }); });
  await waitForTestCondition(() => {
    const row = asks.openDatabase()?.prepare("SELECT json_extract(record, '$.reviewReceipt') AS state FROM asks WHERE id = ?").get(askId);
    return row?.state === "saved";
  }, "legacy pending review receipt saved");
  assert.equal(hostStoreCalls, 0);
  assert.equal(calls.length, 1);

  // Credential rotation during the async host-store read must fail closed.
  let admission = { owner: "owner", generation: 1 };
  const rotatingPort = memberReviewRoundPort(
    authority,
    () => admission,
    (nodeId, _caller, request) => Promise.resolve({
      nodeId, round: 1, checkpoint: 0, destinationDigest: digest,
      scope: { repository: request.repository, pr: request.pr },
    }),
    ceiling,
    error => assert.fail(String(error)),
    {
      readHostReview: () => {
        admission = { owner: "rotated-owner", generation: 2 };
        return readHostReview({ name: "host_reviews", arguments: { pullRequests: [{ repository: scope.repository, number: scope.pr }], tickets: [] } });
      },
    },
  );
  assert.deepEqual(
    await reviewRoundTarget(rotatingPort, { nodeId: "member", owner: "owner" }, { repository: scope.repository, pr: scope.pr, round: 5 }),
    { error: "Original review credential could not be verified" },
  );
});

void test("CAI-8028: host review checkpoint collapses disjoint split halves on the same headSha and advances on overlap, new headSha, or in-progress split", { timeout: ceiling }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "review-asks-split-"));
  const options = { databasePath: join(directory, "review.sqlite"), environment: {} };
  createReviewHistory(options.databasePath);
  provisionReviewReceipts(options);
  const writer = openReviewRoundWriter(options);
  context.after(async () => { writer.close(); await rm(directory, { recursive: true, force: true }); });
  let opSeq = 0;
  const invokeStore = (operation: ReviewHistoryServeOperation, recordedAt?: string) => {
    const reader = openReviewHistory(options);
    try {
      const operationId = "operationId" in operation && typeof operation.operationId === "string" ? operation.operationId : `op-${++opSeq}`;
      return dispatchReviewHistoryTool(operation, { ...reader, write: request => writer.writeWithReceipt({ callerNodeId: "member-a", operationId }, request) }, recordedAt);
    } finally { reader.close(); }
  };
  const scope = { repository: "example/repo", pr: 88 };
  const baseTime = Date.now() - 300_000;
  const isoAt = (offsetMs: number) => new Date(baseTime + offsetMs).toISOString();
  const briefSha = createHash("sha256").update("Review split slice").digest("hex");
  const recordSplit = (runId: string, commit: string, filesNotInPatch: readonly string[], startedOffsetMs: number, recordedOffsetMs = startedOffsetMs + 1_000, recordFindings = true) => {
    const startedAt = isoAt(startedOffsetMs), recordedAt = isoAt(recordedOffsetMs);
    const seat = (seatId: string, askedModel: string) => ({ seatId, askedModel, cannotRunHere: false, votes: true, status: "reviewed", verdict: "SHIP", text: "VERDICT: SHIP", startedAt, durationMs: 1_000, durationSource: "measured", timedOut: false });
    const runReply = invokeStore({ name: "review_run_record", operationId: `run-${runId}`, arguments: {
      version: 1, runId, repository: scope.repository, commit, tree: "a".repeat(40), targetBranch: "main", targetCommit: "0".repeat(40), mergeBase: "0".repeat(40),
      changedFiles: ["src/a.ts", "src/b.ts"], filesNotInPatch: [...filesNotInPatch], cleanBefore: true, cleanAfter: true, complete: true, stopCode: null,
      pullRequest: { repository: scope.repository, number: scope.pr }, brief: { text: "Review split slice", bytes: 18, sha256: briefSha },
      seats: [seat("codex-gpt-6.2-sol", "gpt-6.2-sol"), seat("sonnet", "sonnet")],
      setUp: [{ seatId: "codex-gpt-6.2-sol", state: "set-up" }, { seatId: "sonnet", state: "set-up" }],
    } }, recordedAt);
    assert.equal(runReply.outcome === "tool-result" && runReply.result.isError === undefined, true);
    if (!recordFindings) return;
    const findingsReply = invokeStore({ name: "review_findings_record", operationId: `findings-${runId}`, arguments: { runId, pr: scope.pr, findings: [] } }, recordedAt);
    assert.equal(findingsReply.outcome === "tool-result" && findingsReply.result.isError === undefined, true);
  };

  const digest = "b".repeat(64);
  const member = { nodeId: "member-a", owner: "member-owner" };
  const { authority, calls } = recordingAuthority({ outcome: "ok", result: { state: "saved" } });
  const port = memberReviewRoundPort(authority, () => ({ owner: "member-owner", generation: 1 }),
    (nodeId, _caller, request) => Promise.resolve({ nodeId, round: 1, checkpoint: 0, destinationDigest: digest, scope: { repository: request.repository, pr: request.pr } }),
    ceiling, error => assert.fail(String(error)), { readHostReview: op => Promise.resolve(invokeStore(op)) });
  const expected = (round: number, offsetMs: number) => ({
    reviewRound: { ...scope, round, checkpoint: baseTime + offsetMs }, destinationDigest: digest, reviewMachine: "member-a", reviewOwner: "member-owner", hostCounters: true,
  });

  // Split R1A+R1B on sha1 and R2A+R2B on sha2 count as 2 logical rounds (next round is 3, NOT 5).
  recordSplit("r1a", "1".repeat(40), ["src/b.ts"], 10_000, 11_000);
  recordSplit("r1b", "1".repeat(40), ["src/a.ts"], 20_000, 21_000);
  recordSplit("r2a", "2".repeat(40), ["src/b.ts"], 30_000, 31_000);
  recordSplit("r2b", "2".repeat(40), ["src/a.ts"], 40_000, 41_000);
  assert.deepEqual(await reviewRoundTarget(port, member, { ...scope, round: 3 }), expected(3, 41_000));

  // Out-of-order recording on sha3: later-started R3B records first (+56s); earlier-started R3A records later (+60s).
  // Checkpoint advances to +60s and invalidates a stale R4 ask pinned to R3B (+55s).
  recordSplit("r3b", "3".repeat(40), ["src/a.ts"], 55_000, 56_000);
  assert.deepEqual(await reviewRoundTarget(port, member, { ...scope, round: 4 }), expected(4, 55_000));
  recordSplit("r3a", "3".repeat(40), ["src/b.ts"], 50_000, 60_000);
  const reviewMember = { ...member, destinationDigest: digest, hostCounters: true };
  assert.equal(await sendReviewReceipt(port, reviewMember, { id: "ask-stale-mid-split", reviewRound: { ...scope, round: 4, checkpoint: baseTime + 55_000 } },
    baseTime + 65_000, new AbortController().signal, false, () => assert.fail("Unexpected write for stale mid-split checkpoint")), "unavailable");
  assert.equal(calls.length, 0);

  // After R3A completes, R3A+R3B still counts as 3 logical rounds (next round is 4, checkpoint at +60s), and approval saves.
  assert.deepEqual(await reviewRoundTarget(port, member, { ...scope, round: 4 }), expected(4, 60_000));
  assert.equal(await sendReviewReceipt(port, reviewMember, { id: "ask-r4", reviewRound: { ...scope, round: 4, checkpoint: baseTime + 60_000 } },
    baseTime + 65_000, new AbortController().signal, false, () => undefined), "saved");
  assert.equal(calls.length, 1);

  // Overlapping slice on sha3 advances to round 5; new headSha (sha4) advances to round 6.
  recordSplit("r3-overlap", "3".repeat(40), ["src/b.ts"], 70_000, 71_000);
  assert.deepEqual(await reviewRoundTarget(port, member, { ...scope, round: 4 }), { error: "Review round or checkpoint changed" });
  assert.deepEqual(await reviewRoundTarget(port, member, { ...scope, round: 5 }), expected(5, 70_000));
  recordSplit("r4a", "4".repeat(40), ["src/b.ts"], 80_000, 81_000);
  assert.deepEqual(await reviewRoundTarget(port, member, { ...scope, round: 6 }), expected(6, 80_000));
});

void test("CAI-5714: a ticketed post keeps untagged hashes, never hashes like a pane, and lists only while open", async context => {
  const directory = await mkdtemp(join(tmpdir(), "operator-asks-ticket-"));
  const disposition = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1");
  context.after(() => { disposition.close(); return rm(directory, { recursive: true, force: true }); });
  const lane = (protocol: number) => ({ version: protocol, laneNodeId: "m5", laneAskOwner: "owner", revoked: { aborted: false }, laneCredentialCurrent: () => true });
  const send = async (operation: AskOperation, connection: object) => {
    const sent: ServerMessage[] = [];
    await disposition.handle({ type: operatorAskRequestSchema.shape.type.value, requestId: "r", operation }, { ...connection, send: (message: ServerMessage) => sent.push(message) } as unknown as RouterHandlerContext);
    const [reply] = sent;
    return reply?.type === "operator.ask.result" && reply.result.kind === "detail" ? reply.result.ask.ticket ?? "untagged" : reply?.type === "error" ? reply.message : assert.fail();
  };
  const post = (id: string, extra: object = {}) => ({ action: "post" as const, id, crew: "build", title: "Plan?", body: "Which plan?", options: [], ...extra });
  const [tagged, untagged] = [randomUUID(), randomUUID()];
  const steps: readonly [string, AskOperation, object, string][] = [
    ["an untagged post works", post(untagged), lane(version), "untagged"],
    ["a tagged post stores the ticket", post(tagged, { ticket: "CAI-7" }), lane(version), "CAI-7"],
    ["the same post replays", post(tagged, { ticket: "CAI-7" }), lane(version), "CAI-7"],
    ["the ticket as a pane is another post", post(tagged, { pane: "CAI-7" }), lane(version), "Ask ID already used"],
  ];
  const outcomes = [];
  for (const [name, operation, connection, expected] of steps) outcomes.push([name, await send(operation, connection), expected]);
  assert.deepEqual(outcomes.map(([name, actual]) => [name, actual]), outcomes.map(([name, , expected]) => [name, expected]));
  const database = disposition.openDatabase()!;
  const hashOf = (id: string) => (JSON.parse(String(database.prepare("SELECT record FROM asks WHERE id = ?").get(id)?.record)) as { postHash: string }).postHash;
  assert.equal(hashOf(untagged), createHash("sha256").update(JSON.stringify(["build", "Plan?", "Which plan?", []])).digest("hex"), "an untagged post hashes as before");
  assert.deepEqual(openTicketAsks(database).map(({ id, ticket }) => [id, ticket]), [[tagged, "CAI-7"]], "a stored ask without a ticket is skipped");
  assert.equal(await send({ action: "withdraw", id: tagged }, lane(version)), "CAI-7");
  assert.deepEqual(openTicketAsks(database), [], "a withdrawn ask is not open");
  const settledAt = String(database.prepare("SELECT json_extract(record, '$.updatedAt') AS time FROM asks WHERE id = ?").get(tagged)?.time);
  assert.deepEqual(ticketAskStates(database, "2020-01-01T00:00:00.000Z"), [{ ticket: "CAI-7", settledAt }], "a settled ask has its time");
  assert.deepEqual(ticketAskStates(database, settledAt), [], "one settled before the time asked for is left out");
  await send(post(randomUUID(), { ticket: "CAI-8" }), lane(version));
  assert.deepEqual(ticketAskStates(database, "9999-01-01T00:00:00.000Z"), [{ ticket: "CAI-8", settledAt: null }], "an open ask is always there");
});

void test("a repeated post without its pane is the same ask and keeps the stored pane", async context => {
  const directory = await mkdtemp(join(tmpdir(), "operator-asks-repeat-"));
  const delivery: AskDelivery = { copiesCrew: () => false, plan: () => assert.fail("Nothing is answered"), directorState: () => "unavailable",
    directorCandidates: () => [], selectDirector: () => undefined, send: () => assert.fail("Nothing is sent"), onError: error => assert.fail(error.message),
    resolve: (machine, pane) => ({ target: { paneId: pane, machine, sessionId: "session" } as never }) };
  const disposition = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1", true, delivery);
  context.after(() => { disposition.close(); return rm(directory, { recursive: true, force: true }); });
  const send = async (operation: AskOperation) => {
    const sent: ServerMessage[] = [];
    await disposition.handle({ type: operatorAskRequestSchema.shape.type.value, requestId: "r", operation },
      { version, laneNodeId: "m5", laneAskOwner: "owner", revoked: { aborted: false }, laneCredentialCurrent: () => true, send: (message: ServerMessage) => sent.push(message) } as unknown as RouterHandlerContext);
    const [reply] = sent;
    return reply?.type === "operator.ask.result" && reply.result.kind === "detail" ? [reply.result.link, reply.result.ask.deliveryPane] : reply?.type === "error" ? reply.message : assert.fail();
  };
  const post = { action: "post" as const, id: randomUUID(), crew: "build", title: "Plan?", body: "Which plan?", options: [] };
  const first = await send({ ...post, pane: "pane-poster" });
  assert.deepEqual(first, [`https://127.0.0.1/operator-asks/${post.id}`, "pane-poster"]);
  assert.deepEqual(await send(post), first);
  assert.equal(await send({ ...post, body: "Another plan?" }), "Ask ID already used");
});

void test("CAI-5886/CAI-8424: every machine reads any ask, cannot change another machine's ask, and never sees Ask not found for an existing ask", async context => {
  const directory = await mkdtemp(join(tmpdir(), "operator-asks-host-read-"));
  const disposition = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1");
  context.after(() => { disposition.close(); return rm(directory, { recursive: true, force: true }); });
  const lane = (nodeId: string) => ({ nodeIdDefault: "host", version: PROTOCOL_VERSION_MAX, laneNodeId: nodeId, laneAskOwner: `${nodeId}-owner`,
    revoked: { aborted: false }, laneCredentialCurrent: () => true });
  const send = async (operation: AskOperation, nodeId: string) => {
    const sent: ServerMessage[] = [];
    await disposition.handle({ type: operatorAskRequestSchema.shape.type.value, requestId: "r", operation },
      { ...lane(nodeId), send: (message: ServerMessage) => sent.push(message) } as unknown as RouterHandlerContext);
    const [reply] = sent.map(message => parseServerMessage(JSON.parse(JSON.stringify(message))));
    return reply?.type === "operator.ask.result" && reply.result.kind === "detail" ? reply.result.ask
      : reply?.type === "error" ? [reply.code, reply.message] as const : assert.fail();
  };
  const post = (id: string, body = "Which plan?") => ({ action: "post" as const, id, crew: "build", title: "Plan?", body, options: [] });
  const [hostAsk, memberAsk] = [randomUUID(), randomUUID()];
  const posted = await send(post(hostAsk), "host");
  const postedMember = await send(post(memberAsk), "m5");
  assert.equal(!Array.isArray(posted) && posted.machine, "host");
  assert.equal(!Array.isArray(postedMember) && postedMember.machine, "m5");
  const storedOwner = (id: string) => disposition.openDatabase()!.prepare("SELECT json_extract(record, '$.owner') AS owner FROM asks WHERE id = ?").get(id)?.owner;

  assert.deepEqual(await send({ action: "get", id: hostAsk }, "m1"), posted, "a member reads the host ask");
  assert.equal(storedOwner(hostAsk), "host-owner", "a member read leaves the host ask's owner alone");
  assert.deepEqual(await send({ action: "get", id: memberAsk }, "host"), postedMember, "the host reads a member ask");
  assert.deepEqual(await send({ action: "get", id: memberAsk }, "m1"), postedMember, "another member reads a member ask");
  assert.equal(storedOwner(memberAsk), "m5-owner", "cross-machine reads leave the member ask's owner alone");
  const refusals: readonly [string, AskOperation, string, readonly [string, string]][] = [
    ["an unknown id is not found", { action: "get", id: randomUUID() }, "m1", ["not-found", "Ask not found"]],
    ["a member cannot withdraw a host ask", { action: "withdraw", id: hostAsk }, "m1", ["unauthorized", "Ask access denied"]],
    ["a member cannot withdraw another member's ask", { action: "withdraw", id: memberAsk }, "m1", ["unauthorized", "Ask access denied"]],
    ["the host cannot withdraw a member ask", { action: "withdraw", id: memberAsk }, "host", ["unauthorized", "Ask access denied"]],
    ["a member cannot update another member's ask", { action: "update", id: memberAsk, body: "Changed?" }, "m1", ["unauthorized", "Ask access denied"]],
    ["a member cannot collide with another member's ask id", post(memberAsk, "Different body"), "m1", ["unauthorized", "Ask access denied"]],
  ];
  const outcomes = [];
  for (const [name, operation, caller] of refusals) outcomes.push([name, await send(operation, caller)]);
  assert.deepEqual(outcomes, refusals.map(([name, , , expected]) => [name, expected]));
  assert.equal((await send({ action: "get", id: hostAsk }, "host") as { status: string }).status, "open", "the host ask stays open");
  assert.equal((await send({ action: "get", id: memberAsk }, "m5") as { status: string }).status, "open", "the member ask stays open");
});

void test("CAI-8424: an answer holding a key is withheld from other machines and shown to the poster and operator", async context => {
  const directory = await mkdtemp(join(tmpdir(), "operator-asks-key-read-"));
  const disposition = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1");
  context.after(() => { disposition.close(); return rm(directory, { recursive: true, force: true }); });
  const sendAs = async (operation: AskOperation, caller: Record<string, unknown>) => {
    const sent: ServerMessage[] = [];
    await disposition.handle({ type: operatorAskRequestSchema.shape.type.value, requestId: "request-1", operation },
      { nodeIdDefault: "host", version: PROTOCOL_VERSION_MAX, ...caller, send: (message: ServerMessage) => sent.push(message) } as unknown as RouterHandlerContext);
    const [reply] = sent.map(message => parseServerMessage(JSON.parse(JSON.stringify(message))));
    return reply?.type === "operator.ask.result" && reply.result.kind === "detail" ? reply.result.ask : assert.fail(JSON.stringify(reply));
  };
  const lane = (nodeId: string) => ({ laneNodeId: nodeId, laneAskOwner: `${nodeId}-owner`, revoked: { aborted: false }, laneCredentialCurrent: () => true });
  const askId = randomUUID();
  const fakeKey = ["ghp", "a".repeat(36)].join("_");
  const answerText = `Use ${fakeKey}`;
  const posted = await sendAs({ action: "post", id: askId, crew: "build", title: "Token?", body: "Which token?", options: [] }, lane("m5"));
  const answered = await sendAs({ action: "answer", id: askId, updatedAt: posted.updatedAt, answer: answerText }, operatorCaller);

  assert.equal(answered.answer, answerText, "the operator sees the full answer");
  const fromPoster = await sendAs({ action: "get", id: askId }, lane("m5"));
  assert.equal(fromPoster.answer, answerText, "the posting machine sees the full answer");
  const fromOther = await sendAs({ action: "get", id: askId }, lane("m1"));
  assert.equal(fromOther.answer, "Answer withheld, it holds a key", "another member gets the note instead of the answer");
  assert.equal(fromOther.answer?.includes(fakeKey), false, "another member never receives the key");
  assert.equal(fromOther.body, "Which token?", "only the answer is withheld");
});

void test("CAI-6450: a failure part way through schema creation leaves no new table and no lock", async context => {
  const directory = await mkdtemp(join(tmpdir(), "operator-asks-schema-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "asks.sqlite");
  const other = new DatabaseSync(path);
  try {
    // An index with a later table's name makes that CREATE TABLE fail.
    other.exec("CREATE TABLE blocker (value TEXT); CREATE INDEX director_designation ON blocker (value)");
    assert.throws(() => openAsks(path), /already an index named director_designation/u);
    assert.deepEqual(other.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name), ["blocker"]);
    other.exec("BEGIN EXCLUSIVE; COMMIT");
  } finally {
    other.close();
  }
});

void test("CAI-6450: an existing ask store opens while another connection holds the write lock", async context => {
  const directory = await mkdtemp(join(tmpdir(), "operator-asks-locked-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "asks.sqlite");
  openAsks(path).close();
  const writer = new DatabaseSync(path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    assert.doesNotThrow(() => openAsks(path).close());
  } finally {
    writer.close();
  }
});

void test("CAI-6545: an ask stores one command as posted, and a command it could not run is refused", async context => {
  const directory = await mkdtemp(join(tmpdir(), "operator-asks-command-"));
  const disposition = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1", true,
    { resolve: () => ({ target: { paneId: "pane", sessionId: "session" }, githubRepo: "owner/name" }) } as unknown as AskDelivery, undefined,
    nodeId => nodeId === "m5");
  context.after(() => { disposition.close(); return rm(directory, { recursive: true, force: true }); });
  const lane = { version: PROTOCOL_VERSION_MAX, laneNodeId: "m5", laneAskOwner: "owner", revoked: { aborted: false }, laneCredentialCurrent: () => true };
  const send = async (operation: AskOperation) => {
    const sent: ServerMessage[] = [];
    await disposition.handle({ type: operatorAskRequestSchema.shape.type.value, requestId: "r", operation },
      { ...lane, send: (message: ServerMessage) => sent.push(message) } as unknown as RouterHandlerContext);
    const [reply] = sent.map(message => parseServerMessage(JSON.parse(JSON.stringify(message))));
    return reply?.type === "operator.ask.result" && reply.result.kind === "detail" ? reply.result.ask.command ?? "no command"
      : reply?.type === "error" ? reply.message : assert.fail();
  };
  const command = { nodeId: "m5", folder: "/repo/work tree", text: "  git  push -u origin 'agent/x y'  " };
  const post = (id: string, extra: object = {}) => ({ action: "post" as const, id, crew: "build", title: "Push?", body: "Run it.", options: [], ...extra });
  const [id, plain] = [randomUUID(), randomUUID()];
  assert.deepEqual(await send(post(id, { command })), command);
  assert.deepEqual(await send({ action: "get", id }), command);
  assert.deepEqual(await send(post(id, { command })), command, "the same post replays");
  for (const changed of [{ nodeId: "m1" }, { folder: "/repo" }, { text: "git push" }]) {
    assert.equal(await send(post(id, { command: { ...command, ...changed } })), "Ask ID already used");
  }
  assert.equal(await send(post(id)), "Ask ID already used");
  assert.equal(await send(post(plain)), "no command");
  const paned = post(randomUUID(), { command, pane: "pane" });
  assert.deepEqual([await send(paned), await send(paned), await send({ ...paned, command: { ...command, text: "git push" } })],
    [command, command, "Ask ID already used"], "a command beside a posted repository");
  assert.equal(disposition.openDatabase()!.prepare("SELECT json_extract(record, '$.githubRepo') AS repo FROM asks WHERE id = ?").get(paned.id)?.repo, "owner/name");
  for (const folder of ["C:\\repo", "D:/repo", "\\\\server\\share"]) {
    assert.deepEqual(await send(post(randomUUID(), { command: { ...command, folder } })), { ...command, folder });
  }
  const longest = "x".repeat(4_000);
  assert.deepEqual(await send(post(randomUUID(), { command: { ...command, text: longest } })), { ...command, text: longest });

  const refused: readonly [object, string][] = [
    [{ command: { ...command, nodeId: "m9" } }, "Command machine is not known"],
    [{ command: { ...command, folder: "repo" } }, "Command folder must be an absolute path"],
    [{ command: { ...command, folder: "C:repo" } }, "Command folder must be an absolute path"],
    [{ command: { ...command, text: `${longest}x` } }, "Command must be at most 4,000 characters"],
    // 2001 characters to a reader, 4002 as the connector counts them.
    [{ command: { ...command, text: "😀".repeat(2_001) } }, "Command must be at most 4,000 characters"],
    [{ command, reviewRound: { repository: "a/b", pr: 1, round: 2 }, reviewAnswers: ["a", "b", "c"] }, "A review round ask cannot hold a command"],
  ];
  const fresh = randomUUID();
  for (const [extra, message] of refused) assert.equal(await send(post(fresh, extra)), message);
  assert.equal(await send({ action: "get", id: fresh }), "Ask not found", "a refused post stores nothing");

  const parses = (extra: object) => operatorAskRequestSchema.safeParse({ type: "operator.ask.request", requestId: "r", operation: post(id, extra) }).success;
  assert.equal(parses({ command }), true);
  for (const field of ["nodeId", "folder", "text"] as const) {
    for (const bad of ["", "   ", "/a\nb", "/a\u0007b", "/a\u202eb", "/a\u200bb", "/a\u2028b", "/a\u2029b",
      // Each looks like nothing or like a space, so the operator would not see what runs.
      "/a\u034fb", "\u3164", "/a\u3164b", "/a\u115fb", "/a\u2800b", "/a\u00a0b", "/a\u3000b", "/a\u202fb", "/a\ufe0fb", "/a\u{e0041}b", "/a\ud800b",
      "/a\ufffcb", "/a\ue000b", "/a\u0378b", "/a\ufeffb", "/a\u200db"]) {
      assert.equal(parses({ command: { ...command, [field]: bad } }), false, `${field} ${JSON.stringify(bad)}`);
    }
    for (const good of ["/srv/m/\u00dcbung", "/srv/m/U\u0308bung", "/\u4ed3\u5e93", "/a \u{1f680} b", "/a \u201cb\u201d",
      "/\u0645\u0644\u0641", "/\u0e44\u0e1f\u0e25\u0e4c", "/\u092b\u093c\u093e\u0907\u0932", "/ !\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"]) {
      assert.equal(parses({ command: { ...command, [field]: good } }), true, `${field} ${JSON.stringify(good)}`);
    }
  }
  for (const [field, longestField] of [["nodeId", 120], ["folder", 1_024]] as const) {
    assert.equal(parses({ command: { ...command, [field]: "x".repeat(longestField) } }), true, field);
    assert.equal(parses({ command: { ...command, [field]: "x".repeat(longestField + 1) } }), false, field);
  }
});

void test("CAI-6822: an ask post is refused for a folder its machine does not resolve, and says when the folder was not checked", async context => {
  const directory = await mkdtemp(join(tmpdir(), "operator-asks-folder-"));
  let answer: Promise<"resolved" | "invalid" | "unchecked"> = Promise.resolve("invalid");
  const checked: string[] = [];
  const disposition = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1", true, undefined, undefined,
    () => true, undefined, {}, (nodeId, folder) => { checked.push(`${nodeId} ${folder}`); return answer; });
  context.after(() => { disposition.close(); return rm(directory, { recursive: true, force: true }); });
  const lane = { version: PROTOCOL_VERSION_MAX, laneNodeId: "member-a", laneAskOwner: "owner", revoked: { aborted: false }, laneCredentialCurrent: () => true };
  const send = async (operation: AskOperation) => {
    const sent: ServerMessage[] = [];
    await disposition.handle({ type: operatorAskRequestSchema.shape.type.value, requestId: "r", operation },
      { ...lane, send: (message: ServerMessage) => sent.push(message) } as unknown as RouterHandlerContext);
    const [reply] = sent.map(message => parseServerMessage(JSON.parse(JSON.stringify(message))));
    if (reply?.type === "error") return reply.message;
    assert.ok(reply?.type === "operator.ask.result" && reply.result.kind === "detail");
    return reply.result.folderUnchecked === true ? "stored, unchecked" : "stored";
  };
  const command = { nodeId: "member-b", folder: "C:/Program Files/Git/srv/repo", text: "git push" };
  const post = (id: string, extra: object = { command }) => ({ action: "post" as const, id, crew: "build", title: "Push?", body: "Run it.", options: [], ...extra });
  const id = randomUUID();
  assert.equal(await send(post(id)), "Folder is invalid: C:/Program Files/Git/srv/repo");
  assert.equal(await send({ action: "get", id }), "Ask not found");
  answer = Promise.resolve("unchecked");
  assert.equal(await send(post(id)), "stored, unchecked");
  answer = Promise.resolve("invalid");
  assert.equal(await send(post(id)), "stored", "the same post gives the same ask");
  assert.equal(await send(post(randomUUID(), {})), "stored", "an ask without a command");
  assert.deepEqual(checked, ["member-b C:/Program Files/Git/srv/repo", "member-b C:/Program Files/Git/srv/repo"]);

  const asked = checked.length;
  assert.equal(await send(post(randomUUID(), { command: { ...command, folder: "repo" } })), "Command folder must be an absolute path");
  assert.equal(checked.length, asked, "a command refused anyway asks no machine");

  const waited = Promise.withResolvers<"resolved">();
  answer = waited.promise;
  const revoked = post(randomUUID());
  const late = send(revoked);
  lane.revoked.aborted = true;
  waited.resolve("resolved");
  assert.equal(await late, "Ask access denied");
  lane.revoked.aborted = false;
  assert.equal(await send({ action: "get", id: revoked.id }), "Ask not found");

  // The same post can be stored while this one still waits for the machine.
  const held = Promise.withResolvers<"invalid">();
  const raced = post(randomUUID());
  answer = held.promise;
  const first = send(raced);
  answer = Promise.resolve("resolved");
  assert.equal(await send(raced), "stored");
  held.resolve("invalid");
  assert.equal(await first, "stored");
});

async function repositoryHost(context: TestContext, agents: Parameters<typeof agentList>[0],
  sendResult: Awaited<ReturnType<AskDelivery["send"]>> = { delivery: "delivered" }) {
  const directory = await mkdtemp(join(tmpdir(), "operator-asks-repository-"));
  const source = new ScriptedFeedSource("member");
  const feed = new FeedConsumer([source], { heartbeatSilenceMs: ceiling });
  source.open(1);
  source.emit(agentList(agents));
  const leases = new LeaseRegistry({ ttlMs: ceiling, schedule: () => () => undefined });
  const real = askAnswerDelivery(feed, leases, {} as SessionInputHandler, () => "owner", error => assert.fail(error.message), () => []);
  const disposition = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1", true,
    { ...real, send: () => Promise.resolve(sendResult) });
  context.after(() => { disposition.close(); feed.close(); return rm(directory, { recursive: true, force: true }); });
  async function send(operation: AskOperation, caller: object = { laneNodeId: "member", laneAskOwner: "owner",
    revoked: { aborted: false }, laneCredentialCurrent: () => true }) {
    const sent: ServerMessage[] = [];
    await disposition.handle({ type: operatorAskRequestSchema.shape.type.value, requestId: "r", operation },
      { nodeIdDefault: "host", version: PROTOCOL_VERSION_MAX, ...caller, send: (message: ServerMessage) => sent.push(message) } as unknown as RouterHandlerContext);
    const [reply] = sent.map(message => parseServerMessage(JSON.parse(JSON.stringify(message))));
    if (reply?.type !== "operator.ask.result") assert.fail(JSON.stringify(reply));
    if (reply.result.kind === "detail") return reply.result.ask;
    if (reply.result.kind === "answer") return reply.result.answer;
    assert.fail(reply.result.kind);
  }
  return { source, disposition, send };
}
const operatorCaller = { operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: Number.MAX_SAFE_INTEGER } };
const askPost = (pane?: string) => ({ action: "post" as const, id: randomUUID(), crew: "build", title: "Plan?", body: "See #157", options: [],
  ...(pane === undefined ? {} : { pane }) });
const answerPost = (pane?: string) => ({ action: "post-answer" as const, id: randomUUID(), crew: "build", title: "Status", question: "Where?", body: "See #157",
  ...(pane === undefined ? {} : { pane }) });

void test("ask and answer links use localhost only for the host lane", async context => {
  const directory = await mkdtemp(join(tmpdir(), "operator-asks-address-"));
  const path = join(directory, "asks.sqlite");
  const localOrigin = "http://localhost:5186";
  const publicOrigin = "https://127.0.0.1";
  let disposition = operatorAskDisposition(path, { origin: publicOrigin, hostNodeId: "host" });
  context.after(() => { disposition.close(); return rm(directory, { recursive: true, force: true }); });
  const send = async (nodeId: string | undefined, operation: AskOperation, access?: RouterHandlerContext["operatorAccess"]) => {
    const sent: ServerMessage[] = [];
    await disposition.handle({ type: operatorAskRequestSchema.shape.type.value, requestId: "r", operation },
      { nodeIdDefault: "host", version, laneNodeId: nodeId, laneAskOwner: `${nodeId}-owner`, operatorAccess: access,
        revoked: { aborted: false }, laneCredentialCurrent: () => true, send: (reply: ServerMessage) => sent.push(reply) } as unknown as RouterHandlerContext);
    const [reply] = sent;
    if (reply?.type !== "operator.ask.result" || (reply.result.kind !== "detail" && reply.result.kind !== "answer")) return assert.fail(JSON.stringify(reply));
    return reply.result.link;
  };
  const ask = askPost();
  const hostAnswer = answerPost();
  const memberAnswer = answerPost();
  assert.equal(await send("host", ask), `${publicOrigin}${OPERATOR_ASKS_PATH}/${ask.id}`);
  assert.equal(await send("member", memberAnswer), `${publicOrigin}${OPERATOR_ANSWERS_PATH}/${memberAnswer.id}`);
  disposition.close();
  disposition = operatorAskDisposition(path, { origin: localOrigin, hostNodeId: "host" });

  assert.equal(await send("host", { action: "get", id: ask.id }), `${localOrigin}${OPERATOR_ASKS_PATH}/${ask.id}`);
  assert.equal(await send("member", { action: "get", id: ask.id }), null);
  assert.equal(await send("host", hostAnswer), `${localOrigin}${OPERATOR_ANSWERS_PATH}/${hostAnswer.id}`);
  assert.equal(await send("member", { action: "get-answer", id: memberAnswer.id }), null);
  const localAccess = { email: "local operator", expiresAt: Number.MAX_SAFE_INTEGER };
  assert.equal(await send(undefined, { action: "get", id: ask.id }, localAccess), `${localOrigin}${OPERATOR_ASKS_PATH}/${ask.id}`);
  assert.equal(await send(undefined, { action: "get-answer", id: hostAnswer.id }, localAccess), `${localOrigin}${OPERATOR_ANSWERS_PATH}/${hostAnswer.id}`);
  assert.equal(await send(undefined, { action: "get", id: ask.id }, operatorCaller.operatorAccess), null);
});

void test("an ask and an answer keep the repository of the posting agent after it moves", async context => {
  const { source, disposition, send } = await repositoryHost(context, [rawAgent("poster", { github_repo: "Owner/Name" })]);
  const [ask, answer] = [askPost("pane-poster"), answerPost("pane-poster")];
  const inbox = askPost();
  const posted = [await send(ask), await send(answer)];
  assert.equal(disposition.postInboxAsk("member", "owner", "pane-poster", inbox), undefined);
  assert.deepEqual([...posted, await send({ action: "get", id: inbox.id })].map(record => record.githubRepo), ["Owner/Name", "Owner/Name", undefined]);
  const { pane, ...paneless } = answer;
  assert.equal(pane, "pane-poster");
  assert.deepEqual(await send(paneless), posted[1], "a repeat without the pane returns the saved answer");
  source.emit(agentList([rawAgent("poster", { github_repo: "other/repo" })]));
  assert.deepEqual([await send(ask), await send(answer)], posted, "a replay after the move is the same post");
  const updated = await send({ action: "update", id: ask.id, body: "Still #157" });
  assert.ok("updatedAt" in updated);
  const answered = await send({ action: "answer", id: ask.id, updatedAt: updated.updatedAt, answer: "Yes" }, operatorCaller);
  assert.deepEqual([updated, answered, await send({ action: "get-answer", id: answer.id })].map(record => record.githubRepo),
    ["Owner/Name", "Owner/Name", "Owner/Name"]);
});

void test("an answer keeps the option that was clicked, as sent, or that none was", async context => {
  const { disposition, send } = await repositoryHost(context, []);
  const cases = [["Yes", "Yes"], ["Yes: after CI", "Prepared, not in the list"], ["Only words", undefined]] as const;
  const kept: unknown[] = [];
  for (const [answer, option] of cases) {
    const ask = await send(askPost());
    assert.ok("updatedAt" in ask);
    await send({ action: "answer", id: ask.id, updatedAt: ask.updatedAt, answer, ...(option === undefined ? {} : { option }) }, operatorCaller);
    const row = disposition.openDatabase()!.prepare("SELECT record FROM asks WHERE id = ?").get(ask.id);
    kept.push((JSON.parse(String(row?.record)) as { answeredOption?: string | null }).answeredOption);
  }
  assert.deepEqual(kept, ["Yes", "Prepared, not in the list", null]);
  const open = await send(askPost());
  const record = String(disposition.openDatabase()!.prepare("SELECT record FROM asks WHERE id = ?").get(open.id)?.record);
  assert.equal(Object.hasOwn(JSON.parse(record) as object, "answeredOption"), false, "not known until answered");
});

void test("the time of an answer stays when the answer is delivered again", async context => {
  const { disposition, send } = await repositoryHost(context, [rawAgent("poster")], { delivery: "not-delivered", retryableDelivery: true });
  const ask = await send(askPost("pane-poster"));
  const stored = () => JSON.parse(String(disposition.openDatabase()!.prepare("SELECT record FROM asks WHERE id = ?").get(ask.id)?.record)) as
    { answeredAt?: string; updatedAt: string; delivery?: string };
  assert.ok("updatedAt" in ask);
  assert.equal(stored().answeredAt, undefined);
  await send({ action: "answer", id: ask.id, updatedAt: ask.updatedAt, answer: "Yes" }, operatorCaller);
  await waitForTestCondition(() => stored().delivery === "not-delivered", "the first delivery to fail");
  const answered = stored();
  assert.equal(answered.answeredAt, answered.updatedAt);
  await send({ action: "retry", id: ask.id }, operatorCaller);
  assert.notEqual(stored().updatedAt, answered.updatedAt);
  assert.equal(stored().answeredAt, answered.answeredAt);
});

void test("an agent relaunched without a checked repository posts none", async context => {
  const { source, send } = await repositoryHost(context, [rawAgent("poster", { github_repo: "owner/name" })]);
  const posted = async () => [await send(askPost("pane-poster")), await send(answerPost("pane-poster"))].map(record => record.githubRepo);
  assert.deepEqual(await posted(), ["owner/name", "owner/name"]);
  source.emit(agentList([rawAgent("poster")]));
  assert.deepEqual(await posted(), [undefined, undefined]);
});

void test("an ask and an answer have no repository unless a live posting agent had a checked one", async context => {
  const { disposition, send } = await repositoryHost(context, [rawAgent("unchecked"), rawAgent("odd", { github_repo: "not a repository" }),
    rawAgent("fresh", { agent_session: undefined, github_repo: "owner/name" }), rawAgent("poster", { github_repo: "owner/name" })]);
  const without: readonly [string, AskOperation][] = [
    ["an ask from an agent with no checked repository", askPost("pane-unchecked")],
    ["an ask with no posting agent", askPost()],
    ["an answer from an agent with no checked repository", answerPost("pane-unchecked")],
    ["an answer whose repository is not owner/repo", answerPost("pane-odd")],
    ["an answer with no pane", answerPost()],
    ["an answer from an unknown pane", answerPost("pane-missing")],
    ["an answer from an agent still starting", answerPost("pane-fresh")],
  ];
  const outcomes = [];
  for (const [name, operation] of without) outcomes.push([name, Object.hasOwn(await send(operation), "githubRepo")]);
  assert.deepEqual(outcomes, without.map(([name]) => [name, false]));
  const elsewhere = { laneNodeId: "other", laneAskOwner: "owner", revoked: { aborted: false }, laneCredentialCurrent: () => true };
  assert.equal(Object.hasOwn(await send(answerPost("pane-poster"), elsewhere), "githubRepo"), false, "a pane on another machine");
  const [ask, answer] = [askPost("pane-poster"), answerPost("pane-poster")];
  await send(ask);
  await send(answer);
  for (const table of ["asks", "answers"]) disposition.openDatabase()!.exec(`UPDATE ${table} SET record = json_remove(record, '$.githubRepo')`);
  assert.deepEqual([await send({ action: "get", id: ask.id }), await send({ action: "get-answer", id: answer.id })]
    .map(record => [record.body, record.githubRepo]), [["See #157", undefined], ["See #157", undefined]], "stored before the field existed");
});

const [first, second, third, lane, fifth] = [1, 2, 3, 4, 5].map(digit => `00000000-0000-4000-8000-00000000000${digit}`) as [string, string, string, string, string];
const bound = (id: string, name: string, extra: Parameters<typeof agentSnapshot>[1] = {}) =>
  rawAgent(id, { name, cairn_agent_id: id, cairn_agent_id_status: "bound", ...extra });

async function railHost(context: TestContext, agents: Parameters<typeof agentList>[0]) {
  const directory = await mkdtemp(join(tmpdir(), "rail-groups-"));
  const file = join(directory, "asks.sqlite");
  const open = () => {
    const [source, other] = [new ScriptedFeedSource("member"), new ScriptedFeedSource("other")];
    const feed = new FeedConsumer([source, other], { heartbeatSilenceMs: ceiling });
    source.open(1);
    other.open(1);
    const db = openAsks(file);
    const { disposition } = createRailGroupsDisposition(() => db, feed, true, error => assert.fail(error));
    const close = () => { feed.close(); db.close(); };
    return { source, other, feed, db, disposition, close };
  };
  let rail = open();
  rail.source.emit(agentList(agents));
  context.after(() => { rail.close(); return rm(directory, { recursive: true, force: true }); });
  function groups(operation: FleetRailGroupsRequestMessage["operation"] = { action: "read" }) {
    let reply: ServerMessage | undefined;
    void rail.disposition.handle({ type: "fleet.rail-groups.request", requestId: "r", operation },
      { ...operatorCaller, send: (message: ServerMessage) => { reply = message; } } as unknown as RouterHandlerContext);
    assert.equal(reply?.type, "fleet.rail-groups.snapshot");
    return reply.groups;
  }
  function watch() {
    const seen: (readonly (readonly string[])[])[] = [];
    void rail.disposition.handle({ type: "fleet.rail-groups.request", requestId: "w", operation: { action: "read" } },
      { ...operatorCaller, send: (message: ServerMessage) => {
        if (message.type === "fleet.rail-groups.snapshot") seen.push(message.groups.map(group => group.memberIds));
      } } as unknown as RouterHandlerContext);
    return seen;
  }
  const store = (record: unknown) => rail.db.prepare("INSERT INTO rail_groups VALUES (1, ?)").run(JSON.stringify(record));
  const handOver = () => rail.feed.evictSessionlessRecords("member");
  const members = () => groups().map(group => group.memberIds);
  const list = (...next: Parameters<typeof agentList>[0]) => rail.source.emit(agentList(next));
  const listOther = (...next: Parameters<typeof agentList>[0]) => rail.other.emit(agentList(next));
  const restartHost = () => { rail.close(); rail = open(); };
  const group = (id: string, ...memberIds: string[]) => ({ id, name: id, expanded: true, memberIds });
  return { groups, members, list, listOther, restartHost, group, watch, store, handOver };
}

void test("a new agent under a member's name on that machine takes its place", async context => {
  const rail = await railHost(context, [bound(first, "boss"), bound(third, "peer")]);
  rail.groups({ action: "replace", groups: [rail.group("build", first, third)] });
  rail.list(bound(third, "peer"));
  rail.listOther(bound(lane, "boss"));
  assert.deepEqual(rail.members(), [[first, third]], "another machine");
  const page = rail.watch();
  rail.list(bound(third, "peer"), bound(second, "boss"));
  assert.deepEqual(page.at(-1), [[second, third]], "a subscribed page is told");
  assert.deepEqual(rail.members(), [[second, third]]);
});

void test("a restart without a gap moves the place from the renamed member, across a host restart", async context => {
  const rail = await railHost(context, [bound(first, "boss")]);
  rail.groups({ action: "replace", groups: [rail.group("build", first)] });
  rail.list(bound(first, "boss-old"));
  rail.restartHost();
  rail.list(bound(first, "boss-old"), bound(second, "boss"));
  assert.deepEqual(rail.members(), [[second]]);
  rail.list(bound(second, "boss"));
  assert.deepEqual(rail.members(), [[second]]);
});

void test("a member renamed for good is followed under its new name", async context => {
  const rail = await railHost(context, [bound(first, "boss")]);
  rail.groups({ action: "replace", groups: [rail.group("build", first)] });
  rail.list(bound(first, "chief"));
  rail.list();
  rail.list(bound(second, "chief"));
  assert.deepEqual(rail.members(), [[second]]);
});

void test("only a single top-level newcomer takes a free place", async context => {
  const rail = await railHost(context, [bound(first, "boss")]);
  rail.groups({ action: "replace", groups: [rail.group("build", first)] });
  rail.list(bound(first, "boss"), bound(second, "boss"));
  assert.deepEqual(rail.members(), [[first]], "the member still holds the name");
  rail.list(bound(lane, "boss", { parent_node: "member", parent_name: "lead" }));
  assert.deepEqual(rail.members(), [[first]], "a lane");
  rail.list(bound(second, "boss"), bound(third, "boss"));
  assert.deepEqual(rail.members(), [[first]], "two candidates");
});

void test("a stale page keeps the successor, and a removal stays", async context => {
  const rail = await railHost(context, [bound(first, "boss")]);
  const stale = [rail.group("build", first), rail.group("spare")];
  rail.groups({ action: "replace", groups: stale });
  rail.list(bound(second, "boss"));
  rail.groups({ action: "replace", groups: stale });
  assert.deepEqual(rail.members(), [[second], []]);
  rail.groups({ action: "replace", groups: [rail.group("build"), rail.group("spare", first)] });
  assert.deepEqual(rail.members(), [[], [second]], "a stale move carries the successor");
  rail.groups({ action: "replace", groups: [rail.group("build"), rail.group("spare")] });
  rail.list(bound(third, "boss"));
  assert.deepEqual(rail.members(), [[], []]);
});

void test("a reopened member added beside its successor is left as the operator put it", async context => {
  const rail = await railHost(context, [bound(first, "boss")]);
  rail.groups({ action: "replace", groups: [rail.group("build", first)] });
  rail.list(bound(second, "boss"));
  rail.list(bound(second, "boss"), bound(first, "back"));
  rail.groups({ action: "replace", groups: [rail.group("build", second, first)] });
  assert.deepEqual(rail.members(), [[second, first]]);
  rail.groups({ action: "replace", groups: [rail.group("build", first)] });
  assert.deepEqual(rail.members(), [[first]]);
});

void test("a group stored without names learns them from the list", async context => {
  const rail = await railHost(context, []);
  rail.store([rail.group("build", first, third)]);
  rail.list(bound(first, "boss"));
  rail.list(bound(second, "boss"));
  assert.deepEqual(rail.members(), [[second, third]]);
});

void test("a member missing only while its connector is replaced keeps its place", async context => {
  const rail = await railHost(context, [bound(first, "boss", { agent_session: undefined }), bound(third, "peer")]);
  rail.groups({ action: "replace", groups: [rail.group("build", first)] });
  rail.handOver();
  rail.list(bound(second, "boss"));
  assert.deepEqual(rail.members(), [[first]]);
});

void test("a member removed from its group stays out when it holds a missing member's name", async context => {
  const rail = await railHost(context, [bound(first, "boss"), bound(second, "helper")]);
  rail.groups({ action: "replace", groups: [rail.group("build", first, second)] });
  rail.list(bound(second, "boss"));
  assert.deepEqual(rail.groups({ action: "replace", groups: [rail.group("build", first)] }).map(group => group.memberIds), [[first]]);
  rail.list(bound(second, "boss"));
  assert.deepEqual(rail.members(), [[first]]);
});

void test("a name belongs to the member that held it last", async context => {
  const rail = await railHost(context, [bound(first, "boss"), bound(second, "helper")]);
  rail.listOther(bound(lane, "boss"));
  rail.groups({ action: "replace", groups: [rail.group("build", first, second, lane)] });
  rail.list(bound(first, "chief"), bound(second, "helper"));
  rail.list(bound(first, "chief"), bound(second, "boss"));
  rail.list(bound(first, "chief"), bound(third, "boss"));
  assert.deepEqual(rail.members(), [[first, third, lane]], "a former name is given up too");
  rail.listOther(bound(fifth, "boss"));
  assert.deepEqual(rail.members(), [[first, third, fifth]], "another machine keeps its own claim");
});

void test("two renames in one list give the same result in either member order", async context => {
  for (const order of [[first, second], [second, first]]) {
    const rail = await railHost(context, [bound(first, "helper"), bound(second, "chief")]);
    rail.groups({ action: "replace", groups: [rail.group("build", ...order)] });
    rail.list(bound(first, "helper"), bound(second, "boss"));
    rail.list(bound(first, "boss"), bound(second, "other"));
    rail.list(bound(first, "boss"), bound(second, "other"), bound(third, "chief"));
    assert.deepEqual(rail.members(), [order]);
  }
});

void test("the agent under a member's latest name takes its place in either row order", async context => {
  const rows = [bound(second, "chief"), bound(third, "boss")];
  for (const listed of [rows, [...rows].reverse()]) {
    const rail = await railHost(context, [bound(first, "boss")]);
    rail.groups({ action: "replace", groups: [rail.group("build", first)] });
    rail.list(bound(first, "chief"));
    rail.list(...listed);
    assert.deepEqual(rail.members(), [[second]]);
  }
});

async function directorCacheStore(context: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), "director-cache-"));
  const path = join(folder, "asks.sqlite");
  const asks = operatorAskDisposition(path, "https://127.0.0.1");
  context.after(async () => {
    asks.close();
    await rm(folder, { recursive: true, force: true });
  });
  const firstRef = { kind: "cairn" as const, node: "host", value: "director-one" };
  const secondRef = { kind: "cairn" as const, node: "host", value: "director-two" };
  const thirdRef = { kind: "cairn" as const, node: "host", value: "director-three" };
  const database = asks.openDatabase()!;
  database.prepare("INSERT INTO director_designation VALUES (1, ?)").run(
    JSON.stringify({ ref: firstRef, label: "first", updatedAt: "2027-01-01T00:00:00.000Z" }),
  );
  const counts = { designation: 0, version: 0, failSwitchOnce: false };
  const originalPrepare = database.prepare.bind(database);
  database.prepare = (sql: string) => {
    const statement = originalPrepare(sql);
    if (sql.includes("FROM director_designation") || sql.includes("pragma_data_version")) {
      const key = sql.includes("FROM director_designation") ? "designation" : "version";
      const originalGet = statement.get.bind(statement);
      statement.get = (...args: Parameters<typeof originalGet>) => {
        counts[key] += 1;
        return originalGet(...args);
      };
    }
    if (sql.includes("FROM harness_switches")) {
      const originalAll = statement.all.bind(statement);
      statement.all = (...args: Parameters<typeof originalAll>) => {
        if (counts.failSwitchOnce) {
          counts.failSwitchOnce = false;
          throw new Error("database is locked");
        }
        return originalAll(...args);
      };
    }
    return statement;
  };
  const saveSwitch = (conn: DatabaseSync, from: typeof firstRef, to: typeof firstRef, fromName: string, toName: string) => {
    const identity = (ref: typeof firstRef, name: string) => ({
      ref, name, agentId: `term-${name}`,
      sessionRef: { kind: "session" as const, node: ref.node, value: JSON.stringify(["claude", `session-${name}`]) },
    });
    const predecessor = { ...identity(from, fromName), folder, role: "director", roleSetter: "operator", parent: null, ticket: null, operatorOnly: false };
    conn.prepare("INSERT INTO harness_switches VALUES (?, ?, ?, ?)").run(
      "director-switch", `${from.node}\u0000cairn\u0000${from.value}`,
      JSON.stringify({ predecessor, children: [] }), JSON.stringify(identity(to, toName)),
    );
  };
  return { path, asks, database, firstRef, secondRef, thirdRef, counts, saveSwitch };
}

void test("readDirectorDesignation reuses cached value across 50 unchanged calls and sees a second connection's write", async context => {
  const { path, asks, firstRef, secondRef, thirdRef, counts, saveSwitch } = await directorCacheStore(context);
  assert.deepEqual(asks.readDirectorDesignation()?.ref, firstRef);
  counts.designation = 0;
  counts.version = 0;
  for (let index = 0; index < 50; index += 1) {
    assert.deepEqual(asks.readDirectorDesignation()?.ref, firstRef);
  }
  assert.equal(counts.designation, 0, "unchanged designation calls skip re-reading director_designation");
  assert.equal(counts.version, 50, "each call checks the SQLite version stamp once, without a second pragma check inside harnessSuccessors");

  const writer = openAsks(path);
  try {
    writer.prepare("UPDATE director_designation SET record = ? WHERE id = 1").run(
      JSON.stringify({ ref: secondRef, label: "second", updatedAt: "2027-01-01T00:01:00.000Z" }),
    );
  } finally {
    writer.close();
  }
  assert.deepEqual(asks.readDirectorDesignation()?.ref, secondRef);
  assert.equal(counts.designation, 1, "a second connection's designation write is read on the next call");

  const switchWriter = openAsks(path);
  try {
    saveSwitch(switchWriter, secondRef, thirdRef, "second", "third");
  } finally {
    switchWriter.close();
  }
  assert.deepEqual(asks.readDirectorDesignation()?.ref, thirdRef);
  assert.equal(counts.designation, 2, "a second connection's switch write invalidates the cached designation");
});

void test("readDirectorDesignation retries under the same stamp after a failed harness_switches read and reports without a callback", async context => {
  const { asks, database, firstRef, secondRef, counts, saveSwitch } = await directorCacheStore(context);
  saveSwitch(database, firstRef, secondRef, "first", "second");
  counts.failSwitchOnce = true;

  const logged: unknown[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    assert.deepEqual(asks.readDirectorDesignation()?.ref, firstRef);
  } finally {
    console.error = originalConsoleError;
  }
  assert.deepEqual(asks.readDirectorDesignation()?.ref, secondRef, "next call under the same stamp retries and returns the successor director");
  assert.equal(logged.length, 1, "unreadable harness_switches logs via console.error when no report callback is set");
});
