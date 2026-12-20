import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { PROTOCOL_VERSION_MAX, type AgentStateMessage, type ServerMessage } from "@cairn/contract";
import { webV1WorstCasePage } from "@cairn/contract/tracked-work-page/testing";
import WebSocket from "ws";
import { rawFeedEventForPeer } from "@cairn/contract/fleet";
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

void test("a browser receives the unknown state on replay and on update", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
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

      router.onConnection({ socket: current as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], ownerId: "current" });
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

      assert.deepEqual(current.agentStates("terminal-a").map((frame) => [frame.state, frame.unknownReason]), [
        ["unknown", "screen-unreadable"],
        ["waiting", undefined],
        ["unknown", "screen-unreadable"],
      ]);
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

      router.onConnection({ socket: operator as unknown as WebSocket, version: PROTOCOL_VERSION_MAX, peerCapabilities: [], ownerId: "operator" });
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

void test("CAI-5430: tracked work page and summary keep keel notes", () => {
  const detail = webV1WorstCasePage.selection.kind === "project" ? webV1WorstCasePage.selection.detail : assert.fail("the sample selects a project");
  const subject = { connectionId: "linear", externalId: "issue-1" };
  const notes = [
    { code: "linked-pr-missing", subject: { connectionId: "github", externalId: "trig-point/cairn#1" } },
    { code: "keel-check-unavailable", read: "keel", reason: "failed", failure: "keel-rejected:duplicate-ticket" },
    { code: "ticket-not-in-keel", subject },
    { code: "task-without-ticket", task: "1.3" },
    { code: "keel-ticket-not-member", task: "1.4", ticket: "CAI-9" },
    { code: "task-state-disagrees", task: "1.2", subject, checked: true },
    { code: "dependency-disagrees", task: "1.2", subject, blocker: "CAI-1", edgeIn: "linear" },
  ];
  const list = { rows: 0, revision: "A".repeat(22) };
  const replies = {
    page: JSON.stringify({ ...webV1WorstCasePage, selection: { kind: "project", detail: { ...detail, notes } } }),
    summary: JSON.stringify({ ...webV1WorstCasePage, selection: { kind: "project", detail: {
      ...detail, completed: { count: 0, list, latest: null }, pullRequests: { distinct: 0, list }, keelNotes: { notInKeel: 0 }, notes,
    } } }),
  };
  for (const field of ["page", "summary"] as const) {
    const reply = { type: `tracked-work.${field}.snapshot`, requestId: "read", [field]: replies[field] } as unknown as ServerMessage;
    const body = (projected: ServerMessage) => ("page" in projected ? projected.page : "summary" in projected ? projected.summary : assert.fail(projected.type));
    assert.equal(body(serverMessageForPeer(reply)), replies[field], `${field} reaches a current client unchanged`);
  }
});

void test("CAI-5779: tracked work page and summary keep free lanes and parts", () => {
  const detail = webV1WorstCasePage.selection.kind === "project" ? webV1WorstCasePage.selection.detail : assert.fail("the sample selects a project");
  const keel = detail.keel ?? assert.fail("the sample has a keel");
  const page = JSON.stringify({ ...webV1WorstCasePage, freeLanes: { kind: "known", count: 2 },
    selection: { kind: "project", detail: { ...detail, keel: { ...keel, tasks: keel.tasks.map((task, index) => (index < 3 ? { ...task, part: "A" } : task)) } } } });
  for (const field of ["page", "summary"] as const) {
    const type = `tracked-work.${field}.snapshot` as const;
    const reply = { type, requestId: "read", [field]: page } as unknown as ServerMessage;
    const body = (projected: ServerMessage) => ("page" in projected ? projected.page : "summary" in projected ? projected.summary : assert.fail(projected.type));
    assert.equal(body(serverMessageForPeer(reply)), page, `${type} reaches a current tab unchanged`);
  }
});
