import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import WebSocket from "ws";
import type { AgentSessionsListMessage } from "@cairn/contract";
import type { UplinkActionName } from "@cairn/contract/fleet";
import type { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { ActionExecutor } from "@cairn/connector";
import { DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS } from "@cairn/contract/config";
import { FeedConsumer } from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { FeedLeaseRouterController, MessageRouter } from "../src/router/index.ts";
import { SessionListReader } from "../src/session-list/index.ts";

const NODE_ID = "node-remote";
const REQUEST: AgentSessionsListMessage = {
  type: "agent.sessions.list",
  requestId: "list-1",
  nodeId: NODE_ID,
  kind: "codex",
  workingDirectory: "/srv/work/project",
};
const RESULT = {
  entries: [{ sessionId: "thread-1", title: "Review", lastActiveAt: "2026-10-06T05:35:37.000Z" }],
  olderCount: 2,
  complete: false,
  unreadable: 1,
};

type Dispatch = MachineAuthorityRegistry["dispatch"];

type SettlementShape =
  | Readonly<{ outcome: "ok"; result: typeof RESULT }>
  | Readonly<{ outcome: "refused"; reason: unknown }>;

function authoritySettling(settlement: SettlementShape) {
  const dispatched: Array<Readonly<{ action: UplinkActionName; payload: unknown; mutation: boolean }>> = [];
  const dispatch = ((nodeId: string, _caller: unknown, action: UplinkActionName, payload: unknown, options: { mutation: boolean }) => {
    assert.equal(nodeId, NODE_ID);
    dispatched.push({ action, payload, mutation: options.mutation });
    return {
      kind: "dispatched",
      settled: Promise.resolve({
        settlement: { requestId: "wire-1", action, cause: "reply", ...settlement },
        provenance: "not-applicable",
      }),
    };
  }) as unknown as Dispatch;
  return { authority: { dispatch }, dispatched };
}

function readerWith(
  authority: Pick<MachineAuthorityRegistry, "dispatch">,
  capabilities: readonly UplinkActionName[] = ["agent.sessions.list"],
  connected = true,
): SessionListReader {
  return new SessionListReader({
    authority,
    capabilitiesFor: () => capabilities,
    isConnectedFor: () => connected,
    callDeadlineMs: 10_000,
    freshCliDeadlineMs: 30_000,
  });
}

void test("a list is sent to the chosen machine as a read and answered with its list fields", async () => {
  const { authority, dispatched } = authoritySettling({ outcome: "ok", result: RESULT });
  const response = await readerWith(authority).list(REQUEST);
  assert.deepEqual(response, {
    type: "agent.sessions.listed",
    requestId: "list-1",
    nodeId: NODE_ID,
    kind: "codex",
    workingDirectory: "/srv/work/project",
    ...RESULT,
  });
  assert.deepEqual(dispatched, [{
    action: "agent.sessions.list",
    payload: { kind: "codex", workingDirectory: "/srv/work/project" },
    mutation: false,
  }]);
});

void test("a Gemini or Muse list gets the longer limit and is named when it cannot be read", async () => {
  const left: number[] = [];
  let now = 0;
  const dispatch = ((_nodeId: string, _caller: unknown, action: UplinkActionName, _payload: unknown, options: { deadline: { remainingMs: () => number } }) => {
    // Stands for agy's usual seconds on a slow machine.
    now += 8_000;
    left.push(options.deadline.remainingMs());
    return { kind: "dispatched", settled: Promise.resolve({ provenance: "not-applicable",
      settlement: { requestId: "wire-1", action, cause: "reply", outcome: "refused", reason: { code: "reader-unavailable" } } }) };
  }) as unknown as Dispatch;
  const reader = new SessionListReader({ authority: { dispatch }, capabilitiesFor: () => ["agent.sessions.list"], isConnectedFor: () => true,
    callDeadlineMs: 10_000, freshCliDeadlineMs: 30_000, clock: () => now });
  const gemini = await reader.list({ ...REQUEST, kind: "gemini" });
  await reader.list(REQUEST);
  assert.equal(gemini.type === "error" ? gemini.message : "", "Gemini conversations could not be read on this machine");
  const muse = await reader.list({ ...REQUEST, kind: "muse" });
  assert.equal(muse.type === "error" ? muse.message : "", "Muse conversations could not be read on this machine");
  assert.deepEqual(left, [22_000, 2_000, 22_000]);
});

void test("the installed readiness limit is one the connector accepts for a Gemini list", async () => {
  const replies: string[] = [];
  const link = { send: (text: string) => { replies.push(text); } };
  const executor = new ActionExecutor({ nodeId: NODE_ID, client: { request: () => Promise.reject(new Error("a list asks no daemon")) },
    maxBudgetMilliseconds: DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS, maxOutstandingActions: 4, isCurrentLink: () => true,
    sessionLister: { list: () => Promise.resolve(RESULT), find: () => Promise.resolve(false) },
    directoryResolver: { hasConfiguredRoot: () => true, resolve: (message) => Promise.resolve({ type: "directory.resolved", requestId: message.requestId, nodeId: NODE_ID, relativePath: "project", absolutePath: "/srv/work/project" }) } });
  let settle: (text: string) => void = () => undefined;
  const answered = new Promise<string>((resolve) => { settle = resolve; });
  link.send = (text) => { replies.push(text); settle(text); };
  const dispatch = ((nodeId: string, _caller: unknown, action: UplinkActionName, payload: unknown, options: { deadline: { remainingMs: () => number } }) => {
    executor.receive({ type: "connector.action.request", requestId: "wire-1", nodeId, budgetMs: Math.floor(options.deadline.remainingMs()), fence: 1, daemonGeneration: 1, action, payload } as never, link);
    return { kind: "dispatched", settled: answered.then((text) => ({ provenance: "not-applicable", settlement: { ...JSON.parse(text) as object, cause: "reply" } })) };
  }) as unknown as Dispatch;
  // 120 seconds is what an install writes as the readiness limit.
  const reader = new SessionListReader({ authority: { dispatch }, capabilitiesFor: () => ["agent.sessions.list"], isConnectedFor: () => true,
    callDeadlineMs: 10_000, freshCliDeadlineMs: 120_000, clock: () => 0 });
  const response = await reader.list({ ...REQUEST, kind: "gemini" });
  assert.equal(response.type, "agent.sessions.listed", `${JSON.stringify(response)} ${replies.join(" ")}`);
});

void test("an older connector that does not advertise the list is refused by capability before anything is sent", async () => {
  const { authority, dispatched } = authoritySettling({ outcome: "ok", result: RESULT });
  const response = await readerWith(authority, ["directory.list", "agent.start"]).list(REQUEST);
  assert.deepEqual(response, {
    type: "error",
    requestId: "list-1",
    code: "not-implemented",
    message: "Update Harborwall on this machine to see past conversations",
  });
  assert.equal(dispatched.length, 0);
});

class PageSocket extends EventEmitter {
  public readyState: number = WebSocket.OPEN;
  public bufferedAmount = 0;
  public readonly replies: Array<Readonly<{ requestId?: string; type: string; message?: string }>> = [];
  public send(data: string, callback?: (error?: Error) => void): void {
    this.replies.push(JSON.parse(data) as PageSocket["replies"][number]);
    callback?.();
  }
  public close(): void { this.readyState = WebSocket.CLOSED; }
  public terminate(): void { this.close(); }
}

function pageOn(sessionListReader: Pick<SessionListReader, "list">) {
  const controller = new FeedLeaseRouterController(new FeedConsumer([], { heartbeatSilenceMs: 20_000 }),
    new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined }), () => undefined, { sessionListReader });
  const router = new MessageRouter({
    dispositions: controller.createDispositionTable(),
    nodeIdDefault: NODE_ID,
    onConnectionOpen: (context) => controller.openConnection(context),
    onConnectionClose: (context) => controller.closeConnection(context),
  });
  const socket = new PageSocket();
  router.onConnection({ socket: socket as unknown as WebSocket, version: 33, peerCapabilities: [], ownerId: "page",
    inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS });
  const ask = async (message: AgentSessionsListMessage) => {
    socket.emit("message", Buffer.from(JSON.stringify(message)), false);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  return { ask, replies: socket.replies };
}

void test("a list that hangs holds up no other message on its connection, and one that fails still answers", async () => {
  const page = pageOn({ list: (request) => request.requestId === "hangs"
    ? new Promise<never>(() => undefined)
    : Promise.reject(new Error("list failed")) });
  await page.ask({ ...REQUEST, requestId: "hangs" });
  await page.ask({ ...REQUEST, requestId: "fails" });
  assert.deepEqual(page.replies.map(({ requestId, type, message }) => [requestId, type, message]),
    [["fails", "error", "Past conversations could not be listed"]]);
});

void test("a second ask for a folder still being read shares that reading", async () => {
  let settle: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { settle = resolve; });
  let dispatched = 0;
  const dispatch = ((_nodeId: string, _caller: unknown, action: UplinkActionName) => {
    dispatched += 1;
    return { kind: "dispatched", settled: held.then(() => ({ provenance: "not-applicable",
      settlement: { requestId: "wire-1", action, cause: "reply", outcome: "ok", result: RESULT } })) };
  }) as unknown as Dispatch;
  const reader = readerWith({ dispatch });
  const first = reader.list(REQUEST);
  const second = reader.list({ ...REQUEST, requestId: "list-2" });
  assert.equal(dispatched, 1);
  settle();
  assert.deepEqual([(await first).requestId, (await second).requestId], ["list-1", "list-2"]);
  await reader.list(REQUEST);
  assert.equal(dispatched, 2);
});
