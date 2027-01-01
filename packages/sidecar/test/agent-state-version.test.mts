import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { PROTOCOL_VERSION_MAX, type AgentStateMessage, type ServerMessage } from "@cairn/contract";
import WebSocket from "ws";
import { CONNECTOR_PROTOCOL_VERSION, rawFeedEventForPeer, type ConnectorActionRequestFrame } from "@cairn/contract/fleet";
import { sendActionOnLeg, uplinkLegFromWebSocket } from "../src/connector-uplink/server.ts";
import { QuestionAnswerHandler } from "../src/answer/index.ts";
import { QUESTION_TRACKING_INTERVAL_MS } from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { FeedLeaseRouterController } from "../src/router/feed-lease.ts";
import { serverMessageForPeer } from "../src/router/agent-state-version.ts";
import { MessageRouter } from "../src/router/router.ts";
import {
  CLAUDE_APPROVAL_SCREEN,
  CLAUDE_EMPTY_PROMPT_SCREEN,
  agentList,
  createQuestionHarness,
  rawAgent,
  withFakeClock,
} from "./feed-question-harness.mts";

void test("agent kind follows the receiving peer on each outbound path", () => {
  const paneId = "pane", capture = { agentKind: "gemini", maxProcesses: 10 } as const;
  const base = { type: "connector.action.request", requestId: "test", nodeId: "node", budgetMs: 100, fence: 1, daemonGeneration: 1 } as const;
  for (const [geminiKind, browser, snapshotKind, killKind] of [[undefined, undefined, "unknown", "unknown"], [true, "gemini", "agy", "gemini"]] as const) {
    const seen: unknown[] = [];
    const socket = Object.assign(new FrameSocket(), { OPEN: WebSocket.OPEN, send: (text: string) => seen.push((JSON.parse(text) as { payload: unknown }).payload) });
    const leg = { socket: uplinkLegFromWebSocket(socket as unknown as WebSocket), nodeId: base.nodeId, credentialGeneration: 1, geminiKind };
    sendActionOnLeg(leg, { ...base, action: "pane.processes", payload: { paneId, ...capture } });
    sendActionOnLeg(leg, { ...base, action: "pane.close", payload: { paneId, processCapture: capture } });
    const snapshot = rawFeedEventForPeer({ event: "agent.list", agents: [rawAgent("a", { agent: "agy" })] }, geminiKind === true);
    const stateMessage = {
      type: "agent.state",
      agentKind: "gemini",
    } as AgentStateMessage;
    const state = serverMessageForPeer(stateMessage, false, geminiKind);
    assert.deepEqual([Object.hasOwn(state, "agentKind"), (state as AgentStateMessage).agentKind,
      snapshot.event === "agent.list" && snapshot.agents[0]?.agent], [geminiKind === true, browser, snapshotKind]);
    assert.deepEqual(seen, [{ paneId, ...capture, agentKind: killKind }, { paneId, processCapture: { ...capture, agentKind: killKind } }]);
  }
});

class FrameSocket extends EventEmitter {
  public readyState: number = WebSocket.OPEN;
  public readonly frames: ServerMessage[] = [];

  public send(data: string, callback?: (error?: Error) => void): void {
    this.frames.push(JSON.parse(data) as ServerMessage);
    callback?.();
  }

  public close(): void {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }

  public terminate(): void {
    this.close();
  }

  public deliver(message: object): void {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }

  public agentStates(agentId: string): AgentStateMessage[] {
    return this.frames.filter(
      (frame): frame is AgentStateMessage => frame.type === "agent.state" && frame.agentId === agentId,
    );
  }
}

async function flushDispatch(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

void test("harness end stays off every connector leg while the close is staged", () => {
  const socket = Object.assign(new FrameSocket(), { OPEN: WebSocket.OPEN });
  const leg = { socket: uplinkLegFromWebSocket(socket as unknown as WebSocket), nodeId: "node", credentialGeneration: 1 };
  const request = {
    type: "connector.action.request", requestId: "close", nodeId: leg.nodeId, budgetMs: 100, fence: 1, daemonGeneration: 1,
    action: "agent.harness.end", payload: { step: "close", cairnAgentId: "ca4e860d-b5d9-4a8d-a9ca-a40768eeab82",
      switchId: "be2b7f37-fa79-441c-b942-148bd1c14adc", paneId: "pane", terminalId: "terminal", sessionId: "session", process: { pid: 10, startedAtMs: 100 } },
  } satisfies ConnectorActionRequestFrame;
  for (const protocolVersion of [undefined, CONNECTOR_PROTOCOL_VERSION - 1, CONNECTOR_PROTOCOL_VERSION]) {
    const peer = { ...leg, protocolVersion };
    assert.equal(sendActionOnLeg(peer, request).sent, false);
  }
  assert.deepEqual(socket.frames, []);
});

void test("a browser receives the unknown state on replay and on update", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness({ now: () => clock.now() });
    const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
    const controller = new FeedLeaseRouterController(harness.consumer, leases, () => undefined, {});
    const router = new MessageRouter({
      dispositions: controller.createDispositionTable(),
      nodeIdDefault: "machine-a",
      onConnectionOpen: (context) => controller.openConnection(context),
      onConnectionClose: (context) => controller.closeConnection(context),
    });
    const current = new FrameSocket();
    try {
      harness.source.open(1);
      harness.reader.unreadablePanes.add("pane-a");
      harness.source.emit(agentList([rawAgent("a", { agent_status: "idle" })]));
      await clock.flush();

      router.onConnection({ socket: current as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], ownerId: "current", browserSocket: true });
      current.deliver({ type: "agent.feed.subscribe", requestId: "current-feed" });
      await flushDispatch();

      const [currentReplay] = current.agentStates("terminal-a");
      assert.equal(currentReplay?.state, "unknown");
      assert.equal(currentReplay?.unknownReason, "screen-unreadable");

      // A later frame for the same record: the read recovers to an empty prompt, then fails again.
      harness.reader.unreadablePanes.delete("pane-a");
      harness.reader.screens.set("pane-a", CLAUDE_EMPTY_PROMPT_SCREEN);
      harness.source.emit(agentList([rawAgent("a", { agent_status: "idle", state_change_seq: 2 })]));
      await clock.flush();
      harness.reader.unreadablePanes.add("pane-a");
      harness.source.emit(agentList([rawAgent("a", { agent_status: "idle", state_change_seq: 3 })]));
      await clock.flush();
      assert.equal(current.agentStates("terminal-a").at(-1)?.state, "waiting", "one unreadable screen keeps the confirmed idle display");
      await clock.advance(QUESTION_TRACKING_INTERVAL_MS);

      assert.deepEqual(current.agentStates("terminal-a").map((frame) => [frame.state, frame.unknownReason]), [
        ["unknown", "screen-unreadable"],
        ["waiting", undefined],
        ["unknown", "screen-unreadable"],
      ]);

      const automation = new FrameSocket();
      router.onConnection({ socket: automation as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], ownerId: "automation", automationExpiresAt: 999 });
      automation.deliver({ type: "agent.feed.subscribe", requestId: "automation-feed" });
      await flushDispatch();
      harness.consumer.deliveryStarted("machine-a", "pane-a", "automation-check");
      harness.source.emit(agentList([rawAgent("a", { agent_status: "idle", state_change_seq: 4 })]));
      await clock.flush();
      assert.equal(current.agentStates("terminal-a").at(-1)?.state, "running", "the browser sees working while a delivery types");
      assert.equal(automation.agentStates("terminal-a").at(-1)?.state, "unknown", "an automation socket still sees unknown during the delivery");
      harness.consumer.deliverySettled("machine-a", "pane-a", "automation-check");
      await clock.flush();
      automation.close();
    } finally {
      current.close();
      router.close();
      controller.close();
      harness.close();
    }
  });
});

// The readable run is the control: there the operator's answer does type, so an empty write list in
// the unreadable run is the veto working rather than a path that never writes.
for (const screenUnreadable of [false, true]) {
void test(`a non-browser connection naming the operator is refused; the operator's own answer ${screenUnreadable ? "is refused while the agent is unknown" : "types while the feed shows the question"}`, async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
    const writes: string[] = [];
    const answerHandler = new QuestionAnswerHandler({
      reader: harness.consumer,
      leases,
      port: {
        readPane: async () => await Promise.resolve(CLAUDE_APPROVAL_SCREEN),
        sendKeys: async () => {
          writes.push("keys");
          return await Promise.resolve({ kind: "written" as const });
        },
        sendText: async () => {
          writes.push("text");
          return await Promise.resolve({ kind: "written" as const });
        },
      },
      identityTracker: harness.observer.tracker,
    });
    const controller = new FeedLeaseRouterController(harness.consumer, leases, () => undefined, { answerHandler });
    const router = new MessageRouter({
      dispositions: controller.createDispositionTable(),
      nodeIdDefault: "machine-a",
      onConnectionOpen: (context) => controller.openConnection(context),
      onConnectionClose: (context) => controller.closeConnection(context),
    });
    const operator = new FrameSocket();
    const forwarder = new FrameSocket();
    try {
      harness.source.open(1);
      harness.reader.screens.set("pane-a", CLAUDE_APPROVAL_SCREEN);
      harness.source.emit(agentList([rawAgent("a", { agent_status: "blocked" })]));
      await clock.flush();
      const questionId = harness.consumer.getRoster()[0]?.message.questionId;
      assert.ok(questionId !== null && questionId !== undefined, "the question was parsed first");
      const granted = leases.claim({ nodeId: "machine-a", sessionId: "session-a" }, "operator", "operator-claim");
      assert.equal(granted.type, "lease.granted");
      const epoch = granted.type === "lease.granted" ? granted.epoch : 0;

      if (screenUnreadable) {
        // The screen becomes unreadable on the next tracking read: the feed now says unknown.
        harness.reader.unreadablePanes.add("pane-a");
        await clock.advance(QUESTION_TRACKING_INTERVAL_MS);
        assert.equal(harness.consumer.current("machine-a", "terminal-a")?.inputState, "unknown");
      }

      router.onConnection({ socket: operator as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], ownerId: "operator", operatorAccess: TEST_OPERATOR_ACCESS });
      // The sidecar knows this connection as the MCP forwarder it accepted; what its frame claims is ignored.
      router.onConnection({ socket: forwarder as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], ownerId: "mcp-forwarder" });
      const answer = {
        type: "agent.question.answer",
        nodeId: "machine-a",
        sessionId: "session-a",
        agentId: "terminal-a",
        questionId,
        epoch,
        answer: "1",
      };
      forwarder.deliver({ ...answer, requestId: "forged", ownerId: "operator", origin: "browser", human: true });
      operator.deliver({ ...answer, requestId: "operator-answer" });
      await clock.flush();
      await flushDispatch();

      const replyTo = (socket: FrameSocket, requestId: string): ServerMessage | undefined => socket.frames.find(
        (frame) => "requestId" in frame && frame.requestId === requestId,
      );
      assert.equal(replyTo(forwarder, "forged")?.type, "error");
      if (screenUnreadable) {
        assert.equal(replyTo(operator, "operator-answer")?.type, "error");
        assert.deepEqual(writes, [], "nothing typed into an unknown input state, by either connection");
      } else {
        assert.equal(replyTo(operator, "operator-answer")?.type, "question.answer.accepted");
        assert.deepEqual(writes, ["keys"], "only the operator's answer typed");
      }
    } finally {
      operator.close();
      forwarder.close();
      router.close();
      controller.close();
      harness.close();
    }
  });
});
}

void test("the approval epoch is visible only to current operator connections", () => {
  const status = { type: "agent.feed.status", status: "feed-available", nodeId: "canonical", corpusApprovalEpoch: "current" } as const;
  assert.deepEqual(serverMessageForPeer(status, true), status);
  assert.equal("corpusApprovalEpoch" in serverMessageForPeer(status, false), false);
});

void test("only a live Access or local sign-in gets the update command", () => {
  const status = { type: "agent.feed.status", status: "feed-available", nodeId: "member", updateCommand: "sh update", updateBuild: "new", updateBlocked: "updating" } as const;
  const operatorAccess = { email: "operator", expiresAt: Number.MAX_SAFE_INTEGER, assertion: "signed" };
  const passphrase = { operatorAuthenticated: true, inputOrigin: "operator" } as const;
  const connections = {
    access: { operatorAccess },
    local: { operatorAccess: { email: "local operator", expiresAt: Number.MAX_SAFE_INTEGER } }, passphrase,
    expired: { operatorAccess: { ...operatorAccess, expiresAt: 0 } },
    automation: { operatorAccess, inputOrigin: "automation" }, lane: { operatorAccess, laneNodeId: "member" }, unsigned: {},
  } as const;
  const router = new MessageRouter({ dispositions: {} as never, nodeIdDefault: "host", onConnectionOpen: (context) => { context.send(status); } });
  const received = Object.entries(connections).map(([name, connection]) => {
    const socket = new FrameSocket();
    router.onConnection({ socket: socket as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], ...connection });
    return [name, socket.frames.map((frame) => frame.type === "agent.feed.status" && [frame.updateCommand, frame.updateBuild, frame.updateBlocked])];
  });
  router.close();
  const [sent, none] = [["sh update", "new", "updating"], [undefined, undefined, undefined]];
  assert.deepEqual(Object.fromEntries(received), { access: [sent], local: [sent], passphrase: [none], expired: [none], automation: [none], lane: [none], unsigned: [none] });
});
