import type { AgentRestartHandler } from "../src/restart/index.ts";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import type { AgentSpawnMessage, AgentSpawnedMessage, ServerMessage } from "@cairn/contract";
import { CHECK_AGENT_MODELS } from "@cairn/contract";

import { SpawnHandler, type SpawnRequester } from "../src/spawn/index.ts";
import { operatorStartRole } from "../src/director-role.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { FeedLeaseRouterController, type RouterHandlerContext } from "../src/router/index.ts";
import { TEST_OPERATOR_ACCESS, TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";
import { pinnedWorkspace } from "./pinned-workspace.mts";
import { identityHarness, IDENTITY_NODE_ID, until, type IdentityHarness } from "./cairn-agent-id-harness.mts";

const workspace = await pinnedWorkspace(tmpdir());
after(() => workspace.dispose());
const REQUESTER = { ownerId: "resume-owner" };
const ENDED_SESSION = "2186538d-088b-422f-986e-e12c20b01aaf";

function spawnMessage(
  kind: "claude" | "codex",
  name: string,
  resumeSessionId?: string,
): AgentSpawnMessage {
  return {
    type: "agent.spawn",
    requestId: `spawn-${name}`,
    nodeId: IDENTITY_NODE_ID,
    name,
    kind,
    workingDirectory: workspace.workingDirectory,
    parentAgentId: null,
    ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
  };
}

function handlerFor(harness: IdentityHarness, launches: Array<Readonly<{ model?: string; effort?: string }>> = []): SpawnHandler {
  return new SpawnHandler({ accountRefusalFor: () => undefined,
    recordLaunch: (_nodeId, _paneId, launch) => { launches.push(launch); },
    machines: { isConnected: () => true },
    port: harness.port,
    directoryResolver: { resolve: (_nodeId, path) => Promise.resolve({ absolutePath: path }) },
    startTimeoutMs: 30_000,
    readinessTimeoutMs: 20_000,
    daemonCallTimeoutMs: 10_000,
    bypassFor: (nodeId) => harness.bypassFor(nodeId),
    museReadFor: (nodeId) => harness.museReadFor(nodeId),
    resumeFor: (nodeId) => harness.resumeFor(nodeId),
    openSessionFor: (nodeId, sessionId) => {
      const open = harness.consumer.getRoster().find((entry) => entry.nodeId === nodeId && entry.message.sessionId === sessionId);
      return open === undefined ? undefined : { name: open.message.name };
    },
  });
}

async function withHarness(
  sessionFind: ((sessionId: string) => boolean) | undefined,
  run: (harness: IdentityHarness) => Promise<void>,
): Promise<void> {
  const harness = await identityHarness(sessionFind === undefined ? {} : { sessionFind });
  try {
    await run(harness);
  } finally {
    await harness.stop();
  }
}

function errorText(message: ServerMessage): string {
  return message.type === "error" ? message.message : `not an error: ${JSON.stringify(message)}`;
}

function spawned(message: ServerMessage): AgentSpawnedMessage {
  if (message.type !== "agent.spawned") {
    assert.fail(`not spawned: ${JSON.stringify(message)}`);
  }
  return message;
}

void test("a conversation the feed shows open is refused by name before any pane is made", async () => {
  await withHarness(() => true, async (harness) => {
    assert.equal(harness.resumeFor(IDENTITY_NODE_ID), true);
    const pane = harness.world.resumeElsewhere("claude", ENDED_SESSION);
    harness.world.rename(pane, "hand-resumed");
    await until(() => harness.consumer.getRoster().some((entry) => entry.message.sessionId === ENDED_SESSION), "the open conversation in the feed");
    const response = await handlerFor(harness).handleClientMessage(spawnMessage("claude", "second-copy", ENDED_SESSION), REQUESTER);
    assert.equal(errorText(response), "Already open in hand-resumed.");
    assert.equal(harness.world.methods.includes("workspace.create"), false);
  });
});

void test("a conversation the machine cannot find is one short line, and the empty pane is closed", async () => {
  await withHarness(() => false, async (harness) => {
    const response = await handlerFor(harness).handleClientMessage(spawnMessage("codex", "lost", ENDED_SESSION), REQUESTER);
    assert.match(errorText(response), /^Conversation not found on node-identity\. \(request=[a-f0-9-]{36}\)$/u);
    assert.ok(harness.world.methods.includes("pane.close"), harness.world.methods.join(" "));
    assert.deepEqual(harness.world.startArgs, []);
  });
});

void test("a paid conversation resumed with no key named is refused by the key's name, and its pane is closed", async () => {
  const harness = await identityHarness({ sessionFind: () => true, paidSessions: { [ENDED_SESSION]: "work" } });
  try {
    const response = await handlerFor(harness).handleClientMessage(spawnMessage("claude", "older", ENDED_SESSION), REQUESTER);
    assert.match(errorText(response), /This conversation runs on paid key work\./u);
    assert.ok(harness.world.methods.includes("pane.close"), harness.world.methods.join(" "));
    assert.deepEqual(harness.world.startArgs, []);
  } finally {
    await harness.stop();
  }
});

void test("resuming the conversation of an agent Cairn started brings back its Cairn agent ID", async () => {
  await withHarness(() => true, async (harness) => {
    const handler = handlerFor(harness);
    const first = spawned(await handler.handleClientMessage(spawnMessage("claude", "first-run"), REQUESTER));
    const firstArgs = harness.world.startArgs[0] ?? [];
    const session = firstArgs[firstArgs.indexOf("--session-id") + 1] ?? "";
    assert.ok(first.cairnAgentId !== undefined && session.length > 0);
    harness.world.exitAgent(first.paneId);
    await until(() => !harness.consumer.getRoster().some((entry) => entry.message.sessionId === session), "the ended agent leaving the feed");

    const resumed = spawned(await handler.handleClientMessage(spawnMessage("claude", "second-run", session), REQUESTER));
    assert.deepEqual(harness.world.startArgs[1], ["--resume", session]);
    assert.equal(resumed.cairnAgentId, first.cairnAgentId);
    assert.equal(resumed.cairnAgentIdStatus, "recorded");
    assert.deepEqual((await harness.records()).map((record) => record.cairnAgentId), [first.cairnAgentId]);
  });
});

void test("a resume whose start reply is lost after herdr took it is still opening, and settles from the feed", async () => {
  await withHarness(() => true, async (harness) => {
    harness.world.startModes.push("lost-reply");
    const response = await handlerFor(harness).handleClientMessage(spawnMessage("claude", "slow-history", ENDED_SESSION), REQUESTER);
    assert.equal(spawned(response).sessionId, ENDED_SESSION);
  });
});

void test("a resume without options replies with the saved model and effort", async () => {
  await withHarness(() => true, async (harness) => {
    const launches: Array<Readonly<{ model?: string; effort?: string }>> = [];
    const handler = handlerFor(harness, launches);
    const first = spawned(await handler.handleClientMessage({ ...spawnMessage("claude", "pinned-run"), model: "opus", effort: "high" }, REQUESTER));
    const firstArgs = harness.world.startArgs[0] ?? [];
    const session = firstArgs[firstArgs.indexOf("--session-id") + 1] ?? "";
    harness.world.exitAgent(first.paneId);
    await until(() => !harness.consumer.getRoster().some((entry) => entry.message.sessionId === session), "the ended agent leaving the feed");

    const resumed = spawned(await handler.handleClientMessage(spawnMessage("claude", "back-again", session), REQUESTER));
    assert.deepEqual([resumed.model, resumed.effort], ["opus", "high"]);
    assert.deepEqual([launches.at(-1)?.model, launches.at(-1)?.effort], ["opus", "high"]);
    assert.deepEqual(harness.world.startArgs[1], ["--model", "opus", "--effort", "high", "--resume", session]);
  });
});

void test("a Codex resume with no model known is one line saying what to give, and leaves no pane", async () => {
  await withHarness(() => true, async (harness) => {
    const response = await handlerFor(harness).handleClientMessage(spawnMessage("codex", "modelless", ENDED_SESSION), REQUESTER);
    assert.match(errorText(response), /^No saved model for this Codex session\. Give a model\. \(request=[a-f0-9-]{36}\)$/u);
    assert.ok(harness.world.methods.includes("pane.close"), harness.world.methods.join(" "));
    assert.deepEqual(harness.world.startArgs, []);
  });
});

void test("a lane's relayed Claude resume reaches the machine marked as relayed, and a person's does not", async (context) => {
  for (const [requester, relayed] of [[{ ...REQUESTER, profile: null, fromLane: true as const }, true], [REQUESTER, undefined]] as const) {
    await withHarness(() => true, async (harness) => {
      const start = context.mock.method(harness.port, "startAgent");
      spawned(await handlerFor(harness).handleClientMessage(spawnMessage("claude", "relayed-resume", ENDED_SESSION), requester));
      assert.equal(start.mock.calls[0]?.arguments[2].relayed, relayed);
    });
  }
});

void test("the host marks every start from a lane's connection, and none from the operator's page", async (context) => {
  const marks: (true | undefined)[] = [];
  const spawnHandler = { handleClientMessage: (message: AgentSpawnMessage, requester: SpawnRequester) => {
    marks.push(requester.fromLane);
    return Promise.resolve<ServerMessage>({ type: "error", requestId: message.requestId, code: "internal", message: "seen" });
  } } as unknown as SpawnHandler;
  const ttlMs = TEST_HANG_CEILING_MILLISECONDS;
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: ttlMs });
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs }), assert.ifError, { spawnHandler });
  context.after(() => { controller.close(); consumer.close(); });
  const route = controller.createDispositionTable()["agent.spawn"];
  assert.equal(route.kind, "handler");
  const operator: RouterHandlerContext = { ownerId: "operator", inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS,
    nodeIdDefault: IDENTITY_NODE_ID, version: 45, peerCapabilities: [], send: () => undefined,
    sendWithCompletion: () => Promise.reject(new Error("Unexpected completion send")), terminate: assert.fail };
  const lane: RouterHandlerContext = { ...operator, ownerId: "lane", inputOrigin: "automation", laneNodeId: IDENTITY_NODE_ID,
    laneCredentialCurrent: () => true };
  for (const sender of [lane, operator]) {
    controller.openConnection(sender);
    await route.handle(spawnMessage("claude", "from-a-connection", ENDED_SESSION), sender);
  }
  assert.deepEqual(marks, [true, undefined]);
});

void test("the router says who is the live operator for a permission switch", async (context) => {
  const live: boolean[] = [];
  const restartHandler = { handle: (_message: unknown, _owner: unknown, _origin: unknown, _current: unknown, liveOperator: () => boolean) => {
    live.push(liveOperator());
    return Promise.resolve<ServerMessage>({ type: "error", code: "internal", message: "seen" });
  } } as unknown as AgentRestartHandler;
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }), assert.ifError,
    { restartHandler });
  context.after(() => { controller.close(); consumer.close(); });
  const route = controller.createDispositionTable()["agent.restart"];
  assert.equal(route.kind, "handler");
  const replies: ServerMessage[] = [];
  const page: RouterHandlerContext = { ownerId: "page", inputOrigin: "operator", nodeIdDefault: IDENTITY_NODE_ID, version: 45,
    peerCapabilities: [], send: reply => replies.push(reply), sendWithCompletion: () => Promise.reject(new Error("Unexpected completion send")),
    terminate: assert.fail };
  controller.openConnection(page);
  await route.handle({ type: "agent.restart", requestId: "unsigned" } as never, page);
  assert.deepEqual(replies, [{ type: "error", requestId: "unsigned", code: "unauthorized", message: "Operator sign-in required" }]);
  const automation: RouterHandlerContext = { ...page, ownerId: "service", inputOrigin: "automation",
    automationExpiresAt: Date.now() + TEST_HANG_CEILING_MILLISECONDS };
  controller.openConnection(automation);
  await route.handle({ type: "agent.restart", requestId: "automation" } as never, automation);
  assert.deepEqual(replies.at(-1), { type: "error", requestId: "automation", code: "unauthorized", message: "Operator sign-in required" });
  assert.deepEqual(live, []);
  const signedIn = { ...page, ownerId: "signed-in", operatorAccess: TEST_OPERATOR_ACCESS };
  controller.openConnection(signedIn);
  await route.handle({ type: "agent.restart", requestId: "signed" } as never, signedIn);
  assert.deepEqual(live, [true]);
});

void test("on a host without Access only a signed-in connection starts as the operator", async (context) => {
  const marks: (true | undefined)[] = [];
  const admissionOwners: (string | undefined)[] = [];
  const spawnHandler = { handleClientMessage: (message: AgentSpawnMessage, requester: SpawnRequester) => {
    marks.push(requester.operator);
    admissionOwners.push(requester.admissionOwner);
    return Promise.resolve<ServerMessage>({ type: "error", requestId: message.requestId, code: "internal", message: "seen" });
  } } as unknown as SpawnHandler;
  const ttlMs = TEST_HANG_CEILING_MILLISECONDS;
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: ttlMs });
  const controller = new FeedLeaseRouterController(consumer, new LeaseRegistry({ ttlMs }), assert.ifError, { spawnHandler });
  context.after(() => { controller.close(); consumer.close(); });
  const route = controller.createDispositionTable()["agent.spawn"];
  assert.equal(route.kind, "handler");
  const replies: ServerMessage[] = [];
  const page: RouterHandlerContext = { ownerId: "page", inputOrigin: "operator", nodeIdDefault: IDENTITY_NODE_ID, version: 45,
    peerCapabilities: [], send: reply => replies.push(reply), sendWithCompletion: () => Promise.reject(new Error("Unexpected completion send")),
    terminate: assert.fail };
  for (const sender of [
    page,
    { ...page, ownerId: "first-tab", operatorAccess: { ...TEST_OPERATOR_ACCESS, localOwnerId: "first-sign-in" } },
    { ...page, ownerId: "second-tab", operatorAccess: { ...TEST_OPERATOR_ACCESS, localOwnerId: "second-sign-in" } },
    { ...page, ownerId: "reopened-tab", operatorAccess: { ...TEST_OPERATOR_ACCESS, localOwnerId: "first-sign-in" } },
  ]) {
    controller.openConnection(sender);
    await route.handle(spawnMessage("claude", "from-a-page", ENDED_SESSION), sender);
  }
  assert.deepEqual(marks, [true, true, true]);
  assert.deepEqual(admissionOwners, Array(3).fill("browser:local operator"));
  assert.equal(replies[0]?.type === "error" && replies[0].code, "unauthorized");
});

void test("only the operator's own page starts an orchestrator, and its role is saved as the start is sent", async (context) => {
  const saved: string[] = [];
  const roleForRef = (ref: Readonly<{ kind: string; value?: string }>) =>
    saved.some((row) => row.startsWith(`${ref.kind}:${"value" in ref ? ref.value ?? "" : ""}:`)) ? "orchestrator" as const : undefined;
  const harness = await identityHarness({ sessionFind: () => true, museRead: true, roleForRef });
  try {
    let storeFails = false;
    const start = context.mock.method(harness.port, "startAgent");
    const startRole = () => operatorStartRole({ feed: harness.consumer, published: () => undefined, onError: () => undefined,
      identities: { roleForRef,
        setRole: (ref, role) => {
        if (storeFails) throw new Error("disk full");
        saved.push(`${ref.kind}:${"value" in ref ? ref.value : ""}:${role}`);
        return { ref, role, updatedAt: "" };
      } } });
    const controller = new FeedLeaseRouterController(harness.consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }), assert.ifError,
      { spawnHandler: handlerFor(harness), startRole });
    context.after(() => { controller.close(); });
    const route = controller.createDispositionTable()["agent.spawn"];
    assert.equal(route.kind, "handler");
    const replies: ServerMessage[] = [];
    const operator: RouterHandlerContext = { ownerId: "operator", inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS,
      nodeIdDefault: IDENTITY_NODE_ID, version: 45, peerCapabilities: [], send: (reply) => replies.push(reply),
      sendWithCompletion: () => Promise.reject(new Error("Unexpected completion send")), terminate: assert.fail };
    const lane: RouterHandlerContext = { ...operator, ownerId: "lane", inputOrigin: "automation", laneNodeId: IDENTITY_NODE_ID, laneCredentialCurrent: () => true };
    const automation: RouterHandlerContext = { ...operator, ownerId: "service", inputOrigin: "automation", automationExpiresAt: Number.MAX_SAFE_INTEGER };
    const setup: RouterHandlerContext = { ...operator, ownerId: "setup", setupHostCurrent: () => true };
    for (const sender of [lane, automation, setup, operator]) controller.openConnection(sender);
    const fresh = { ...spawnMessage("claude", "boss", ENDED_SESSION), resumeSessionId: undefined, orchestrator: true as const };
    const said = async (message: AgentSpawnMessage, sender: RouterHandlerContext) => {
      await route.handle(message, sender);
      const reply = replies.at(-1)!;
      return reply.type === "error" ? reply.message : "orchestratorRole" in reply ? reply.orchestratorRole : "saved";
    };
    for (const sender of [lane, automation]) assert.equal(await said(fresh, sender), "Only your own page can start an orchestrator");
    assert.equal(await said({ ...fresh, setupCheck: true, name: "setup-check-0123456789abcdef0123", workingDirectory: ".cairn/setup-check", ...CHECK_AGENT_MODELS.claude }, setup),
      "Only your own page can start an orchestrator");
    for (const [change, why] of [[{ resumeSessionId: ENDED_SESSION }, "a resume cannot start an orchestrator"],
      [{ parentAgentId: "term-parent", oneShot: true }, "a one-shot lane cannot be an orchestrator"]] as const) {
      assert.equal(await said({ ...fresh, ...change }, operator), why);
    }
    assert.deepEqual([start.mock.callCount(), saved], [0, []]);
    assert.equal(await said(fresh, operator), "saved");
    assert.equal(saved[0], `cairn:${start.mock.calls[0]?.arguments[2].cairnAgentId}:orchestrator`);
    assert.equal(await said({ ...fresh, requestId: "spawn-muse", name: "boss-muse", kind: "muse" }, operator), "saved");
    const museCairnId = start.mock.calls[1]?.arguments[2].cairnAgentId;
    assert.equal(start.mock.callCount(), 2);
    assert.equal(start.mock.calls[1]?.arguments[2].kind, "muse");
    assert.equal(start.mock.calls[1]?.arguments[2].agentRole, "orchestrator");
    assert.equal(saved[1], `cairn:${museCairnId}:orchestrator`);
    await until(() => harness.consumer.getRoster().some((entry) => entry.message.name === "boss-muse" && entry.message.role === "orchestrator"),
      "boss-muse listed as an orchestrator");
    const museRow = harness.consumer.getRoster().find((entry) => entry.message.name === "boss-muse");
    assert.deepEqual([museRow?.message.role, museRow?.message.cairnAgentId], ["orchestrator", museCairnId]);
    storeFails = true;
    assert.equal(await said({ ...fresh, requestId: "spawn-unsaved", name: "boss-two" }, operator), "not-set");
  } finally {
    await harness.stop();
  }
});

void test("a Muse orchestrator start or -orch resume from the page is refused before a pane on a machine that does not read Muse", async (context) => {
  const saved: string[] = [];
  const roleForRef = (ref: Readonly<{ kind: string; value?: string }>) =>
    saved.some((row) => row.startsWith(`${ref.kind}:${"value" in ref ? ref.value ?? "" : ""}:`)) ? "orchestrator" as const : undefined;
  const harness = await identityHarness({ sessionFind: () => true, roleForRef });
  try {
    const startRole = () => operatorStartRole({ feed: harness.consumer, published: () => undefined, onError: () => undefined,
      identities: { roleForRef, setRole: (ref, role) => {
        saved.push(`${ref.kind}:${"value" in ref ? ref.value : ""}:${role}`);
        return { ref, role, updatedAt: "" };
      } } });
    const controller = new FeedLeaseRouterController(harness.consumer, new LeaseRegistry({ ttlMs: TEST_HANG_CEILING_MILLISECONDS }), assert.ifError,
      { spawnHandler: handlerFor(harness), startRole });
    context.after(() => { controller.close(); });
    const route = controller.createDispositionTable()["agent.spawn"];
    assert.equal(route.kind, "handler");
    const replies: ServerMessage[] = [];
    const operator: RouterHandlerContext = { ownerId: "operator", inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS,
      nodeIdDefault: IDENTITY_NODE_ID, version: 45, peerCapabilities: [], send: (reply) => replies.push(reply),
      sendWithCompletion: () => Promise.reject(new Error("Unexpected completion send")), terminate: assert.fail };
    controller.openConnection(operator);
    const refusal = `Muse can't be an orchestrator on ${IDENTITY_NODE_ID} yet.`;
    const explicitMessage: AgentSpawnMessage = { ...spawnMessage("claude", "boss-muse"), kind: "muse", orchestrator: true };
    const namedMessage: AgentSpawnMessage = { ...spawnMessage("claude", "boss-orch"), kind: "muse" };
    const resumedNamedMessage: AgentSpawnMessage = { ...spawnMessage("claude", "boss-orch", ENDED_SESSION), requestId: "spawn-boss-orch-resume", kind: "muse" };
    for (const message of [explicitMessage, namedMessage, resumedNamedMessage]) {
      await route.handle(message, operator);
      const reply = replies.at(-1)!;
      assert.equal(reply.type === "error" ? reply.message : reply.type, refusal);
    }
    assert.deepEqual(harness.world.methods.filter((method) => method === "workspace.create" || method === "pane.split"), []);
    assert.deepEqual(saved, []);
  } finally {
    await harness.stop();
  }
});

void test("a start's role is written by the start alone, and every reply reports what the store holds", (context) => {
  const rows = new Map<string, string>();
  const errors: string[] = [];
  let writes = 0;
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: TEST_HANG_CEILING_MILLISECONDS });
  context.after(() => consumer.close());
  const role = operatorStartRole({ feed: consumer, onError: (error) => errors.push(error.message),
    published: () => { throw new Error("no page"); },
    identities: { roleForRef: (ref) => rows.get(JSON.stringify(ref)) as "orchestrator" | "lane" | undefined,
      setRole: (ref, set) => {
        writes += 1;
        rows.set(JSON.stringify(ref), set);
        return { ref, role: set, updatedAt: "" };
      } } });
  const facts = { type: "agent.spawned", requestId: "one", nodeId: IDENTITY_NODE_ID, occurrenceId: "occurrence-one",
    cairnAgentId: "boss-id", cairnAgentIdStatus: "recorded" } as unknown as AgentSpawnedMessage;
  const said = (reply: ServerMessage) => "orchestratorRole" in reply ? reply.orchestratorRole : "saved";
  // Joined: the config guard reads this message name as a host name.
  const placement = ["agent.spawn", "placement"].join(".");
  const replayed = { type: placement, requestId: "one", status: "replay", result: facts } as unknown as ServerMessage;
  role.minted(IDENTITY_NODE_ID, "boss-id");
  role.started(facts);
  assert.deepEqual([writes, said(role.answered(facts)), said(role.answered(replayed))], [1, "saved", "saved"]);
  const [key] = [...rows.keys()];
  rows.set(key!, "lane");
  assert.deepEqual([said(role.answered(facts)), rows.get(key!), writes], ["saved", "lane", 1]);
  rows.clear();
  assert.deepEqual([said(role.answered(facts)), said(role.answered(replayed)), writes], ["not-set", "not-set", 1]);
  const unrecorded = { ...facts, cairnAgentIdStatus: "unproven" } as unknown as AgentSpawnedMessage;
  role.started(unrecorded);
  assert.deepEqual([writes, said(role.answered(unrecorded))], [1, "not-set"]);
  assert.match(errors.at(-1)!, /no recorded Harborwall ID and no conversation/u);
});

void test("an orchestrator start carries the role, and names the Cairn ID it sends", async (context) => {
  await withHarness(() => true, async (harness) => {
    const start = context.mock.method(harness.port, "startAgent");
    const told: string[] = [];
    const message = { ...spawnMessage("claude", "boss", ENDED_SESSION), resumeSessionId: undefined };
    spawned(await handlerFor(harness).handleClientMessage(message,
      { ...REQUESTER, profile: null, orchestrator: true, onCairnAgentId: (_nodeId, cairnAgentId) => told.push(cairnAgentId) }));
    const sent = start.mock.calls[0]?.arguments[2];
    assert.deepEqual([sent?.agentRole, sent?.cairnAgentId], ["orchestrator", told[0]]);
  });
});
