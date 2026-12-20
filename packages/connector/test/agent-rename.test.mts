import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { HerdrDaemonClient, type DaemonSocket } from "@cairn/herdr-client";
import {
  parseConnectorFrame,
  parseRawFeedEvent,
  CONNECTOR_PROTOCOL_VERSION,
  serializeFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
  type FeedEventListener,
} from "@cairn/contract/fleet";
import { ActionExecutor, type ActionControlLink } from "../src/actions/executor.ts";
import { FleetConnector, type FleetConnectorOptions } from "../src/index.ts";
import { AgentParentLinks } from "../src/agent-parent-links.ts";
import { acquireRosterKernelLock } from "../src/dispatch-roster-kernel-lock.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";

type CapturedReply = Readonly<{ id: string; result?: unknown; error?: unknown }>;
type CapturedExchange = Readonly<{
  request: Readonly<{ method: string; params: Readonly<Record<string, unknown>> }>;
  reply: CapturedReply;
}>;

const NODE_ID = "node-rename";
const forgetFrames = JSON.parse(
  await readFile(new URL("./fixtures/agent-forget-daemon-frames.json", import.meta.url), "utf8"),
) as Readonly<{ ping: Readonly<{ reply: CapturedReply }> }>;
const renameFrames = JSON.parse(
  await readFile(new URL("./fixtures/agent-rename-daemon-frames.json", import.meta.url), "utf8"),
) as Readonly<{ renamed: CapturedExchange; taken: CapturedExchange; invalid: CapturedExchange }>;

/** Answers each daemon method from captured replies in order, recording what was written. */
class ReplaySocket implements DaemonSocket {
  private readonly emitter = new EventEmitter();
  private readonly replies: Map<string, CapturedReply[]>;
  private readonly writes: Array<Readonly<{ method: string; params: unknown }>>;
  private readonly listing: (() => CapturedReply) | undefined;

  public constructor(
    replies: Map<string, CapturedReply[]>,
    writes: Array<Readonly<{ method: string; params: unknown }>>,
    listing?: () => CapturedReply,
  ) {
    this.replies = replies;
    this.writes = writes;
    this.listing = listing;
    queueMicrotask(() => this.emitter.emit("connect"));
  }

  public setEncoding(): this {
    return this;
  }

  public write(text: string): boolean {
    const frame = JSON.parse(text) as Readonly<{ id: string; method: string; params: unknown }>;
    this.writes.push({ method: frame.method, params: frame.params });
    const reply = frame.method === "agent.list" && this.listing !== undefined ? this.listing() : this.replies.get(frame.method)?.shift();
    if (reply === undefined) {
      throw new Error(`no captured reply left for ${frame.method}`);
    }
    queueMicrotask(() => this.emitter.emit("data", `${JSON.stringify({ ...reply, id: frame.id })}\n`));
    return true;
  }

  public on(event: string, listener: (...args: never[]) => void): this {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public once(event: string, listener: (...args: never[]) => void): this {
    this.emitter.once(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public removeAllListeners(): this {
    this.emitter.removeAllListeners();
    return this;
  }

  public end(): this {
    return this;
  }

  public destroy(): this {
    return this;
  }
}

type ListedAgent = Readonly<Record<string, unknown>>;

/** The scratch agent as herdr reported it in the captured rename, under its prior name. */
const capturedAgent = (renameFrames.renamed.reply.result as Readonly<{ agent: ListedAgent }>).agent;
const scratchAgent: ListedAgent = { ...capturedAgent, name: "cai2352-scratch" };
const scratchOccupant = {
  terminalId: String(capturedAgent.terminal_id),
  sessionId: String((capturedAgent.agent_session as ListedAgent).value),
} as const;

function listingOf(agents: readonly ListedAgent[]): CapturedReply {
  return { id: "rename-list", result: { type: "agent_list", agents } };
}

function daemonClientReplaying(
  exchange: CapturedExchange,
  writes: Array<Readonly<{ method: string; params: unknown }>>,
  listed: readonly ListedAgent[] | (() => readonly ListedAgent[]) = [scratchAgent],
): HerdrDaemonClient {
  const replies = new Map<string, CapturedReply[]>([
    ["ping", [forgetFrames.ping.reply]],
    [exchange.request.method, [exchange.reply]],
  ]);
  const client = new HerdrDaemonClient({
    nodeId: NODE_ID,
    stateFeedUrl: "unix:///rename-test",
    callDeadlineMs: 5_000,
    maxReplyFrameBytes: 1_048_576,
    clock: () => 1_000,
    socketFactory: () => new ReplaySocket(replies, writes, () => listingOf(typeof listed === "function" ? listed() : listed)),
  });
  client.setFeedGeneration(7);
  return client;
}

function renameRequest(
  exchange: CapturedExchange,
  occupant: Readonly<{ terminalId: string; sessionId: string | null }> = scratchOccupant,
): ConnectorActionRequestFrame {
  return {
    type: "connector.action.request",
    requestId: "rename-1",
    nodeId: NODE_ID,
    budgetMs: 30_000,
    fence: 1,
    daemonGeneration: 7,
    action: "agent.rename",
    payload: {
      paneId: String(exchange.request.params.target),
      name: String(exchange.request.params.name),
      occupant,
    },
  };
}

async function runRename(
  exchange: CapturedExchange,
  options: Readonly<{ listed?: readonly ListedAgent[]; request?: ConnectorActionRequestFrame }> = {},
): Promise<Readonly<{
  reply: ConnectorActionReplyFrame;
  writes: ReadonlyArray<Readonly<{ method: string; params: unknown }>>;
}>> {
  const writes: Array<Readonly<{ method: string; params: unknown }>> = [];
  const replyArrived = new EventEmitter();
  const link: ActionControlLink = {
    send: (text) => {
      const frame = parseConnectorFrame(text);
      if (frame.type === "connector.action.reply") {
        replyArrived.emit("reply", frame);
      }
    },
  };
  const executor = new ActionExecutor({
    nodeId: NODE_ID,
    client: daemonClientReplaying(exchange, writes, options.listed),
    maxBudgetMilliseconds: 60_000,
    maxOutstandingActions: 8,
    clock: () => 1_000,
    isCurrentLink: (candidate) => candidate === link,
  });
  const replied = once(replyArrived, "reply");
  executor.receive(options.request ?? renameRequest(exchange), link);
  const [reply] = await replied as [ConnectorActionReplyFrame];
  return { reply, writes };
}

void test("a name another agent holds is refused as name-taken", async () => {
  const { reply } = await runRename(renameFrames.taken);
  assert.equal(reply.outcome, "refused", JSON.stringify(reply));
  assert.deepEqual(reply.outcome === "refused" ? reply.reason : undefined, { code: "name-taken" });
});

void test("a name outside herdr's rule is refused as invalid-name before any daemon request", async () => {
  for (const name of ["Not Valid", "", "-leading", "tab\there", `a${"b".repeat(32)}`]) {
    const request = renameRequest(renameFrames.invalid);
    const { reply, writes } = await runRename(renameFrames.invalid, {
      request: { ...request, payload: { ...request.payload, name } } as ConnectorActionRequestFrame,
    });
    assert.equal(reply.outcome, "refused", `${name}: ${JSON.stringify(reply)}`);
    assert.deepEqual(reply.outcome === "refused" ? reply.reason : undefined, { code: "invalid-name" });
    assert.deepEqual(
      writes.filter((write) => write.method !== "ping").map((write) => write.method),
      [],
      `${name} reached the daemon`,
    );
  }
});

void test("a pane now holding another agent is refused as not-found and is not renamed", async () => {
  const replacement: ListedAgent = {
    ...scratchAgent,
    terminal_id: "term_replacement",
    agent_session: { ...(scratchAgent.agent_session as ListedAgent), value: "replacement-session" },
  };
  const { reply, writes } = await runRename(renameFrames.renamed, { listed: [replacement] });
  assert.equal(reply.outcome, "refused", JSON.stringify(reply));
  assert.deepEqual(reply.outcome === "refused" ? reply.reason : undefined, { code: "not-found" });
  assert.equal(writes.some((write) => write.method === "agent.rename"), false);
  assert.equal(writes.some((write) => write.method === "agent.list"), true);
});

void test("the same terminal under a new session is another agent and is not renamed", async () => {
  const resumed: ListedAgent = {
    ...scratchAgent,
    agent_session: { ...(scratchAgent.agent_session as ListedAgent), value: "a-later-session" },
  };
  const { reply, writes } = await runRename(renameFrames.renamed, { listed: [resumed] });
  assert.deepEqual(reply.outcome === "refused" ? reply.reason : undefined, { code: "not-found" });
  assert.equal(writes.some((write) => write.method === "agent.rename"), false);
});

void test("a different terminal under the same session is another agent and is not renamed", async () => {
  const moved: ListedAgent = { ...scratchAgent, terminal_id: "term_other" };
  const { reply, writes } = await runRename(renameFrames.renamed, { listed: [moved] });
  assert.deepEqual(reply.outcome === "refused" ? reply.reason : undefined, { code: "not-found" });
  assert.equal(writes.some((write) => write.method === "agent.rename"), false);
});

void test("an empty pane is refused as not-found and is not renamed", async () => {
  const { reply, writes } = await runRename(renameFrames.renamed, { listed: [] });
  assert.deepEqual(reply.outcome === "refused" ? reply.reason : undefined, { code: "not-found" });
  assert.equal(writes.some((write) => write.method === "agent.rename"), false);
});

function connectorFor(socket: ReturnType<typeof fakeSocket>, overrides: Partial<FleetConnectorOptions> = {}): FleetConnector {
  return new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: { nodeId: NODE_ID, secret: "rename-secret-value-here" },
    daemon: {
      clientSocketPath: "/unused",
      protocolVersion: 20,
      forkCommit: "8504e5cf",
      helloTimeoutMs: 1_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource: { nodeId: NODE_ID, subscribe: () => () => undefined },
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => socket,
    observationFactory: fakeObservations().factory,
    daemonClient: daemonClientReplaying(renameFrames.renamed, []),
    ...overrides,
  });
}

async function startParentConnector(connector: FleetConnector, socket: ReturnType<typeof fakeSocket>, context: TestContext): Promise<void> {
  connector.start(); socket.open(); connector.daemonGenerationChanged(7);
  socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: NODE_ID, incarnation: "parent-test", fence: 1 }));
  socket.receive(serializeFrame({ type: "connector.fence", nodeId: NODE_ID, fence: 1 }));
  while (!socket.sent.some((text) => parseConnectorFrame(text).type === "connector.fence.ack")) { context.signal.throwIfAborted(); await new Promise((done) => setImmediate(done)); }
}

function parentRequest(requestId: string): ConnectorActionRequestFrame {
  return { type: "connector.action.request", requestId, nodeId: NODE_ID, action: "agent.parent.set", fence: 1, daemonGeneration: 7, budgetMs: 60000,
    payload: { paneId: String(renameFrames.renamed.request.params.target), occupant: scratchOccupant, parent: { ref: { kind: "session", node: "remote", value: '["codex","parent-session"]' }, label: "parent-orch" } } };
}

async function parentReply(socket: ReturnType<typeof fakeSocket>, requestId: string, context: TestContext): Promise<ConnectorActionReplyFrame> {
  for (;;) {
    const reply = socket.sent.map((text) => parseConnectorFrame(text)).find((frame) => frame.type === "connector.action.reply" && frame.requestId === requestId);
    if (reply?.type === "connector.action.reply") return reply;
    context.signal.throwIfAborted(); await new Promise((done) => setImmediate(done));
  }
}

void test("a malformed parent store returns a write refusal without changing its bytes", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "parent-write-failure-"));
  const path = join(folder, "agent-parent-links.json");
  const corrupt = '{"version":2,"agents":{"broken":{}}}';
  await writeFile(path, corrupt);
  const socket = fakeSocket();
  const connector = connectorFor(socket, { parentLinks: new AgentParentLinks({ path, nodeId: NODE_ID, onDiagnostic: () => undefined }),
    daemonClient: daemonClientReplaying(renameFrames.renamed, []),
    feedSource: { nodeId: NODE_ID, subscribe: (_listener, lifecycle) => { lifecycle.open(7); return () => undefined; }, refresh: () => undefined } });
  try {
    await startParentConnector(connector, socket, context);
    socket.receive(serializeFrame(parentRequest("failed-write")));
    const reply = await parentReply(socket, "failed-write", context);
    assert.ok(reply.outcome === "refused", JSON.stringify(reply));
    assert.deepEqual(reply.reason, { code: "parent-write-failed" });
    assert.equal(await readFile(path, "utf8"), corrupt);
  } finally { await connector.stop(); await rm(folder, { recursive: true, force: true }); }
});

void test("parent publication preserves a newer feed list during a blocked write", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "parent-feed-race-"));
  const path = join(folder, "agent-parent-links.json");
  const socket = fakeSocket();
  const extra = (terminalId: string) => ({ ...scratchAgent, terminal_id: terminalId, pane_id: terminalId, agent_session: { ...(scratchAgent.agent_session as object), value: terminalId } });
  let current: readonly ListedAgent[] = [scratchAgent, extra("departed")];
  let notifyRead!: () => void;
  const firstRead = new Promise<void>((resolve) => { notifyRead = resolve; });
  let listener: FeedEventListener | undefined;
  const publish = () => { assert.ok(listener); listener(parseRawFeedEvent({ event: "agent.list", agents: current })); };
  const lock = await acquireRosterKernelLock(`${path}.lock`);
  let released = false;
  const connector = connectorFor(socket, { parentLinks: new AgentParentLinks({ path, nodeId: NODE_ID, onDiagnostic: () => undefined }),
    daemonClient: daemonClientReplaying(renameFrames.renamed, [], () => { notifyRead(); return current; }),
    feedSource: { nodeId: NODE_ID, subscribe: (onEvent, lifecycle) => { listener = onEvent; lifecycle.open(7); return () => undefined; }, refresh: () => undefined } });
  try {
    await startParentConnector(connector, socket, context);
    socket.receive(serializeFrame(parentRequest("feed-race")));
    await firstRead;
    current = [{ ...scratchAgent, name: "renamed-during-write", native_rows: 41, native_columns: 109, agent_status: "working" }, extra("arrived"), extra("closed"), extra("exited")];
    publish();
    assert.ok(listener);
    listener(parseRawFeedEvent({ event: "pane.agent_status_changed", data: { pane_id: scratchAgent.pane_id, workspace_id: scratchAgent.workspace_id, agent_status: "idle" } }));
    for (const event of ["pane.closed", "pane.exited"] as const) listener(parseRawFeedEvent({ event, data: { pane_id: event === "pane.closed" ? "closed" : "exited", workspace_id: scratchAgent.workspace_id } }));
    current = current.slice(0, 2).map((agent, index) => index === 0 ? { ...agent, agent_status: "idle" } : agent);
    await lock.release(); released = true;
    assert.equal((await parentReply(socket, "feed-race", context)).outcome, "ok");
    const frame = socket.sent.map((text) => parseConnectorFrame(text)).filter((entry) => entry.type === "connector.feed").at(-1);
    assert.ok(frame?.type === "connector.feed");
    const event = parseRawFeedEvent(frame.event);
    assert.ok(event.event === "agent.list");
    assert.deepEqual(event.agents.map((agent) => [agent.terminal_id, agent.name, agent.native_rows, agent.native_columns, agent.agent_status]), current.map((agent) => [agent.terminal_id, agent.name, agent.native_rows, agent.native_columns, agent.agent_status]));
  } finally { if (!released) await lock.release(); await connector.stop(); await rm(folder, { recursive: true, force: true }); }
});

void test("parent assignment publishes set and reset before success without waiting for a daemon refresh", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const folder = await mkdtemp(join(tmpdir(), "parent-action-"));
  const path = join(folder, "agent-parent-links.json");
  const socket = fakeSocket();
  const writes: Array<Readonly<{ method: string; params: unknown }>> = [];
  let listener: FeedEventListener | undefined;
  const connector = connectorFor(socket, { parentLinks: new AgentParentLinks({ path, nodeId: NODE_ID, onDiagnostic: () => undefined }),
    daemonClient: daemonClientReplaying(renameFrames.renamed, writes),
    feedSource: { nodeId: NODE_ID, subscribe: (onEvent, lifecycle) => { listener = onEvent; lifecycle.open(7); return () => undefined; },
      refresh: () => undefined } });
  const frames = () => socket.sent.map((text) => parseConnectorFrame(text));
  try {
    connector.start(); socket.open(); connector.daemonGenerationChanged(7);
    const hello = frames()[0];
    assert.ok(hello?.type === "connector.hello");
    assert.equal(hello.agentParentSet, true);
    assert.equal(hello.capabilities?.includes("agent.parent.set"), false);
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: NODE_ID, incarnation: "parent-test", fence: 1 }));
    socket.receive(serializeFrame({ type: "connector.fence", nodeId: NODE_ID, fence: 1 }));
    while (!frames().some((frame) => frame.type === "connector.fence.ack")) { context.signal.throwIfAborted(); await new Promise((done) => setImmediate(done)); }
    assert.ok(listener);
    listener(parseRawFeedEvent({ event: "agent.list", agents: [scratchAgent] }));
    const parent = { ref: { kind: "session", node: "remote", value: '["codex","parent-session"]' }, label: "parent-orch" } as const;
    for (const [index, selection] of [parent, null].entries()) {
      const requestId = `parent-${index}`;
      socket.receive(serializeFrame({ type: "connector.action.request", requestId, nodeId: NODE_ID, action: "agent.parent.set", fence: 1, daemonGeneration: 7, budgetMs: 60000,
        payload: { paneId: String(renameFrames.renamed.request.params.target), occupant: scratchOccupant, parent: selection } }));
      while (!frames().some((frame) => frame.type === "connector.action.reply" && frame.requestId === requestId)) { context.signal.throwIfAborted(); await new Promise((done) => setImmediate(done)); }
      const reply = frames().find((frame) => frame.type === "connector.action.reply" && frame.requestId === requestId);
      assert.ok(reply?.type === "connector.action.reply");
      assert.equal(reply.outcome, "ok", JSON.stringify(reply));
      const published = frames().filter((frame) => frame.type === "connector.feed").at(-1);
      assert.ok(published?.type === "connector.feed");
      const publishedEvent = parseRawFeedEvent(published.event);
      assert.ok(publishedEvent.event === "agent.list");
      assert.deepEqual(publishedEvent.agents[0]?.parent_link, selection);
      assert.ok(frames().findLastIndex((frame) => frame.type === "connector.feed") < frames().findIndex((frame) => frame.type === "connector.action.reply" && frame.requestId === requestId));
      assert.ok((await readFile(path, "utf8")).includes(selection === null ? "null" : "parent-session"));
    }
    const beforeStale = await readFile(path, "utf8");
    const feedCount = frames().filter((frame) => frame.type === "connector.feed").length;
    socket.receive(serializeFrame({ type: "connector.action.request", requestId: "stale-parent", nodeId: NODE_ID, action: "agent.parent.set", fence: 1, daemonGeneration: 7, budgetMs: 60000,
      payload: { paneId: String(renameFrames.renamed.request.params.target), occupant: { ...scratchOccupant, sessionId: "departed-session" }, parent } }));
    while (!frames().some((frame) => frame.type === "connector.action.reply" && frame.requestId === "stale-parent")) { context.signal.throwIfAborted(); await new Promise((done) => setImmediate(done)); }
    const stale = frames().find((frame) => frame.type === "connector.action.reply" && frame.requestId === "stale-parent");
    assert.ok(stale?.type === "connector.action.reply" && stale.outcome === "refused");
    assert.deepEqual(stale.reason, { code: "not-found" });
    assert.equal(await readFile(path, "utf8"), beforeStale);
    assert.equal(frames().filter((frame) => frame.type === "connector.feed").length, feedCount);
    assert.equal(writes.some((write) => write.method === "agent.rename"), false);
  } finally { await connector.stop(); await rm(folder, { recursive: true, force: true }); }
});
