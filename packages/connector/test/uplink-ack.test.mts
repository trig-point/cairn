import { createAppAgentRelay } from "../src/app-agent/relay.ts";
import { APP_SURFACE_SCHEMAS } from "@cairn/contract/app-surface";
import { answerCodexVersionProbe, answerWindowsCodexVersionProbe } from "../../../test-support/codex-version-probe.mts";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readGatewayWritesPaused, recordOpenMove, resolveHostRecordPaths } from "@cairn/contract/host-record";
import test from "node:test";
import { GITHUB_FINE_GRAINED_TOKEN_PREFIX } from "@cairn/contract/config";
import {
  CONNECTOR_PROTOCOL_VERSION,
  MANAGED_CODEX_VERSION,
  parseConnectorFrame,
  serializeFrame,
  UPLINK_ACTION_NAMES,
  type MachineCredential,
} from "@cairn/contract/fleet";
import {
  ConnectorDirectoryListing,
  FleetConnector,
  type FleetConnectorOptions,
} from "../src/index.ts";
import { AgentParentLinks } from "../src/agent-parent-links.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { waitUntil } from "./support/settle.mts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket, type FakeSocket } from "./support/fake-socket.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };

function connectorOn(
  socket: FakeSocket,
  diagnostics: string[],
  directoryListing: FleetConnectorOptions["directoryListing"] = undefined,
  daemonClient: FleetConnectorOptions["daemonClient"] = undefined,
  fleetSettings: FleetConnectorOptions["fleetSettings"] = undefined,
  diagnosticError?: (error: unknown) => void,
  socketFactory?: FleetConnectorOptions["socketFactory"],
  presence?: FleetConnectorOptions["agentCliPresence"],
  probePresence?: FleetConnectorOptions["probeAgentCliPresence"],
  neverOpened?: FleetConnectorOptions["probeClaudeNeverOpened"],
  extra: Partial<FleetConnectorOptions> = {},
): FleetConnector {
  return new FleetConnector({
    nodeLock: { path: "/fixture/node.lock", release: () => Promise.resolve() },
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: CREDENTIAL,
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
    feedSource: { nodeId: CREDENTIAL.nodeId, subscribe: (_event, lifecycle) => { lifecycle?.open?.(1); return () => undefined; } },
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    corpusRelay: {readinessWaitMs: CONNECTOR_TEST_HANG_CEILING_MS, replyTimeoutMs: CONNECTOR_TEST_HANG_CEILING_MS},
    onDiagnostic: (message, error) => { diagnostics.push(message); diagnosticError?.(error); },
    socketFactory: socketFactory ?? (() => socket),
    observationFactory: fakeObservations().factory,
    ...(presence === undefined ? {} : { agentCliPresence: presence }),
    ...(probePresence === undefined ? {} : { probeAgentCliPresence: probePresence }),
    probeClaudeNeverOpened: neverOpened ?? (() => Promise.resolve(false)),
    ...(directoryListing === undefined ? {} : { directoryListing }),
    ...(daemonClient === undefined ? {} : { daemonClient }),
    ...(fleetSettings === undefined ? {} : { fleetSettings }),
    ...extra,
  });
}

// Offered only by the canonical machine's connector, which these connectors are not.
const CANONICAL_ONLY_ACTIONS: readonly string[] = ["corpus.write", "corpus.inbox", "corpus.promote", "corpus.discard"];
// Test contract corrected because: CAI-2039's two kill-report reads are offered only by a connector
// with a process-table reader, which these connectors are not.
const PROCESS_TABLE_ACTIONS: readonly string[] = ["pane.processes", "process.status"];
// Neither transcript read is served in this build, so neither is offered (CAI-2173).
const TRANSCRIPT_ACTIONS: readonly string[] = ["transcript.read", "transcript.item.read"];
// Hello flags let older sidecars continue to parse the capability list.
const FLAG_OFFERED_ACTIONS: readonly string[] = [
  "agent.rename", "agent.parent.set", "agent.ticket.set", "agent.start.attempt", "bulk-move.hold", "review-round.write",
  "corpus.approval.read", "corpus.approval.save", "review-round.checkpoint", "terminal.open", "terminal.list", "terminal.close",
  // Test contract corrected because: CAI-6525 offers the two run actions by the terminalRun hello flag.
  "terminal.run", "terminal.run.read", "agent.restarts", "agent.command.proof", "agent.compact.proof", "agent.settings.read",
  "agent.sessions.tokens",
];
// Test contract corrected because: the past-conversation list is offered only by a connector with a
// session lister, which these connectors are not (CAI-2459).
const SESSION_LIST_ACTIONS: readonly string[] = ["agent.sessions.list"];
// Test contract corrected because: the gateway key actions are offered only by a connector with a
// model gateway configured, which these connectors are not (CAI-2412).
const GATEWAY_KEY_ACTIONS: readonly string[] = ["gateway.key.issue", "gateway.key.store", "gateway.keys.reconcile"];
// Test contract corrected because: no connector offers file.read since file reads were archived
// (CAI-3396).
const FILE_READ_ACTIONS: readonly string[] = ["file.read"];
// Offered only by a connector with a model gateway, which these connectors are not (CAI-7029).
const NOT_OFFERED_HERE: readonly string[] = [
  "app-agent.turn.start", "app-agent.tool.result", "app-agent.question.answer", "app-agent.stop", "app-agent.purge",
  "agent.switch", "agent.harness.end",
  "agent.paid-model.read",
  "balancer.accounts",
  "balancer.gatewayEndpoints",
  "balancer.providerKeys",
  "lane.copy",
  "lane.copies",
  ...CANONICAL_ONLY_ACTIONS,
  ...PROCESS_TABLE_ACTIONS,
  ...TRANSCRIPT_ACTIONS,
  ...FLAG_OFFERED_ACTIONS,
  ...SESSION_LIST_ACTIONS,
  ...GATEWAY_KEY_ACTIONS,
  ...FILE_READ_ACTIONS,
];

void test("a sidecar hello ack without knowledge capability leaves the knowledge request unsent", async () => {
  const socket = fakeSocket();
  const connector = connectorOn({...socket, send: text => {
    socket.send(text);
    if (parseConnectorFrame(text).type === "connector.corpus.write") socket.remoteClose("unsupported frame", 1002);
  }}, []);
  try {
    connector.start();
    socket.open();
    assert.partialDeepStrictEqual(parseConnectorFrame(socket.sent[0] ?? ""), {type: "connector.hello", knowledgeRecord: true});
    socket.receive(serializeFrame({type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      nodeId: CREDENTIAL.nodeId, fence: 0}));
    const result = await connector.relayCorpusWrite({relay: 1, operationId: "knowledge:older-sidecar", canonicalNodeId: "canonical", payload: {
      kind: "knowledge-record", statement: {subject: {kind: "topic", topic: {name: "Consensus"}}, event: "attested",
        level: "follows", evidence: "I can follow it.", context: {kind: "conversation-session", reference: "codex:session-id"}},
    }});
    assert.partialDeepStrictEqual(result, {sent: false, result: {outcome: "error", code: "knowledge-record-upgrade-required",
      message: "Upgrade the sidecar to record knowledge. Nothing was sent."}});
    assert.deepEqual(socket.sent.map(text => parseConnectorFrame(text)).filter(frame => frame.type === "connector.corpus.write"), []);
  } finally { await connector.stop(); }
});

void test("a knowledge read leaves only for a sidecar that acknowledged it", async () => {
  for (const acknowledged of [false, true]) {
    const socket = fakeSocket();
    const sentReads = () => socket.sent.map(text => parseConnectorFrame(text)).filter(frame => frame.type === "connector.corpus.read");
    const connector = connectorOn(socket, []);
    try {
      connector.start();
      socket.open();
      assert.partialDeepStrictEqual(parseConnectorFrame(socket.sent[0] ?? ""), {type: "connector.hello", knowledgeRead: true});
      socket.receive(serializeFrame({type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        nodeId: CREDENTIAL.nodeId, fence: 0, ...(acknowledged ? {knowledgeRead: true as const} : {})}));
      const pending = connector.relayCorpusRead({relay: 1,
        type: "connector.corpus.read", requestId: "read-knowledge",
        canonicalNodeId: "canonical", tool: "knowledge_read", arguments: {topic: {name: "Consensus"}}});
      if (acknowledged) {
        assert.ok(await waitUntil(() => sentReads().length === 1, CONNECTOR_TEST_HANG_CEILING_MS), "the knowledge read was not sent");
        await connector.stop();
        await pending;
      } else {
        assert.partialDeepStrictEqual((await pending).result, {refusal: "knowledge-read-upgrade-required",
          message: "Upgrade the sidecar to read knowledge. Nothing was sent."});
        assert.deepEqual(sentReads(), []);
      }
    } finally { await connector.stop(); }
  }
});

void test("a topic naming leaves only for a sidecar that acknowledged it", async () => {
  for (const acknowledged of [false, true]) {
    const socket = fakeSocket();
    const sentWrites = () => socket.sent.map(text => parseConnectorFrame(text)).filter(frame => frame.type === "connector.corpus.write");
    const connector = connectorOn(socket, []);
    try {
      connector.start();
      socket.open();
      assert.partialDeepStrictEqual(parseConnectorFrame(socket.sent[0] ?? ""), {type: "connector.hello", knowledgeNameTopic: true});
      socket.receive(serializeFrame({type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        nodeId: CREDENTIAL.nodeId, fence: 0, knowledgeRecord: true, ...(acknowledged ? {knowledgeNameTopic: true as const} : {})}));
      const pending = connector.relayCorpusWrite({relay: 1, operationId: "knowledge:name", canonicalNodeId: "canonical", payload: {
        kind: "knowledge-record", statement: {name: "Raft", operator_confirmed: true, new_topic_confirmed: true}}});
      if (acknowledged) {
        assert.ok(await waitUntil(() => sentWrites().length === 1, CONNECTOR_TEST_HANG_CEILING_MS), "the naming was not sent");
        await connector.stop();
        await pending;
      } else {
        assert.partialDeepStrictEqual(await pending, {sent: false, result: {code: "knowledge-record-upgrade-required",
          message: "Upgrade the sidecar to record knowledge. Nothing was sent."}});
        assert.deepEqual(sentWrites(), []);
      }
    } finally { await connector.stop(); }
  }
});

void test("a topic list leaves only for a sidecar that acknowledged it", async () => {
  for (const acknowledged of [false, true]) {
    const socket = fakeSocket();
    const sentReads = () => socket.sent.map(text => parseConnectorFrame(text)).filter(frame => frame.type === "connector.corpus.read");
    const connector = connectorOn(socket, []);
    try {
      connector.start();
      socket.open();
      assert.partialDeepStrictEqual(parseConnectorFrame(socket.sent[0] ?? ""), {type: "connector.hello", knowledgeTopicList: true});
      socket.receive(serializeFrame({type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        nodeId: CREDENTIAL.nodeId, fence: 0, knowledgeRead: true, ...(acknowledged ? {knowledgeTopicList: true as const} : {})}));
      const pending = connector.relayCorpusRead({relay: 1,
        type: "connector.corpus.read", requestId: "read-topics", canonicalNodeId: "canonical", tool: "knowledge_read",
        arguments: {topic: {name: "Consensus"}, list_topics: true}});
      if (acknowledged) {
        assert.ok(await waitUntil(() => sentReads().length === 1, CONNECTOR_TEST_HANG_CEILING_MS), "the topic list was not sent");
        await connector.stop();
        await pending;
      } else {
        assert.partialDeepStrictEqual((await pending).result, {refusal: "knowledge-read-upgrade-required",
          message: "Upgrade the sidecar to list topics. Nothing was sent."});
        assert.deepEqual(sentReads(), []);
      }
    } finally { await connector.stop(); }
  }
});

void test("start-only checks the host capability before sending the caller request ID", async () => {
  const socket = fakeSocket();
  const request = { relay: 1, startOnly: true, requestId: "caller-canary", nodeId: CREDENTIAL.nodeId,
    name: "cairn-lane-canary", kind: "claude", workingDirectory: "/work/.cairn-lane-canary", oneShot: false } as const;
  const frames: unknown[] = [];
  const reply = { relay: 1, outcome: "start-only", ok: true, closed: true, stage: "complete", dispatch: "request=start", paneId: "pane", occurrenceId: "new" } as const;
  const connector = connectorOn({ ...socket, send: (text: string) => {
    socket.send(text);
    const frame = parseConnectorFrame(text);
    if (frame.type !== "connector.agent.spawn") return;
    frames.push(frame);
    socket.receive(serializeFrame({ type: "connector.agent.spawn.reply", requestId: frame.requestId, result: reply }));
  } }, []);
  const ack = { type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 };
  try {
    connector.start();
    socket.open();
    socket.receive(JSON.stringify(ack));
    assert.partialDeepStrictEqual(await connector.relaySpawn(request), { outcome: "start-only", code: "start-only-unsupported",
      message: "Upgrade Cairn on the host", dispatch: "not dispatched", closed: true });
    assert.deepEqual(frames, []);
    socket.receive(JSON.stringify({ ...ack, startOnlyRelay: true }));
    assert.deepEqual(await connector.relaySpawn(request), reply);
    const { relay, ...fields } = request;
    void relay;
    assert.deepEqual(frames, [{ ...fields, type: "connector.agent.spawn" }]);
  } finally { await connector.stop(); }
});

void test("a quiz answer leaves only for a sidecar that acknowledged it", async () => {
  for (const acknowledged of [false, true]) {
    const socket = fakeSocket();
    const sentWrites = () => socket.sent.map(text => parseConnectorFrame(text)).filter(frame => frame.type === "connector.corpus.write");
    const connector = connectorOn(socket, []);
    try {
      connector.start();
      socket.open();
      assert.partialDeepStrictEqual(parseConnectorFrame(socket.sent[0] ?? ""), {type: "connector.hello", knowledgeQuiz: true});
      socket.receive(serializeFrame({type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        nodeId: CREDENTIAL.nodeId, fence: 0, knowledgeRecord: true, ...(acknowledged ? {knowledgeQuiz: true as const} : {})}));
      const pending = connector.relayCorpusWrite({relay: 1, operationId: "knowledge:quiz", canonicalNodeId: "canonical", payload: {
        kind: "knowledge-record", statement: {subject: {kind: "topic", topic: {name: "Consensus"}}, event: "answered-question",
          level: "new", evidence: {question: "What is a quorum?", answer: "I do not know.", reason: "No answer."},
          context: {kind: "calibration-run", reference: "codex:session-id"}},
      }});
      if (acknowledged) {
        assert.ok(await waitUntil(() => sentWrites().length === 1, CONNECTOR_TEST_HANG_CEILING_MS), "the quiz answer was not sent");
        await connector.stop();
        await pending;
      } else {
        assert.partialDeepStrictEqual(await pending, {sent: false, result: {code: "knowledge-record-upgrade-required",
          message: "Upgrade the sidecar to record knowledge. Nothing was sent."}});
        assert.deepEqual(sentWrites(), []);
      }
    } finally { await connector.stop(); }
  }
});

void test("Muse and Gemini report missing relay support only after hello acknowledgement", async () => {
  const socket = fakeSocket();
  const connector = connectorOn(socket, []);
  const muse = { relay: 1, kind: "muse", profile: null, nodeId: "target", name: "lane", workingDirectory: "/work", oneShot: false, firstPrompt: "Start" } as const;
  const gemini = { relay: 1, kind: "gemini", profile: null, nodeId: "target", name: "lane", workingDirectory: "/work", oneShot: false, firstPrompt: "Start" } as const;
  try {
    connector.start();
    socket.open();
    assert.partialDeepStrictEqual(await connector.relaySpawn(muse), { outcome: "refused", code: "machine-not-connected" });
    assert.partialDeepStrictEqual(await connector.relaySpawn(gemini), { outcome: "refused", code: "machine-not-connected" });
    socket.receive(JSON.stringify({ type: ["connector", "hello", "ack"].join("."), protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "node-a", fence: 0 }));
    assert.partialDeepStrictEqual(await connector.relaySpawn(muse), { outcome: "refused", code: "muse-relay-unsupported" });
    assert.partialDeepStrictEqual(await connector.relaySpawn(gemini), { outcome: "refused", code: "gemini-relay-unsupported" });
  } finally { await connector.stop(); }
});

void test("Claude resume keeps an older host connected and sends only to a supporting host", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const request = { relay: 1, kind: "claude", nodeId: "target", name: "lane", workingDirectory: "/work", oneShot: false,
    firstPrompt: "Resume", resumeSessionId: "11111111-1111-4111-8111-111111111111" } as const;
  for (const supported of [true, false]) {
    const socket = fakeSocket();
    const reply = { relay: 1, outcome: "refused", code: "fixture-received" } as const;
    const spawnFrames: unknown[] = [];
    const connector = connectorOn({ ...socket, send: (text: string) => {
      socket.send(text);
      const frame = parseConnectorFrame(text);
      if (frame.type !== "connector.agent.spawn" || frame.startOnly === true) return;
      spawnFrames.push(frame);
      if (!supported && frame.kind === "claude" && frame.resumeSessionId !== undefined) {
        socket.closedWith = "invalid spawn frame";
        socket.remoteClose(socket.closedWith, 1008);
      } else socket.receive(serializeFrame({ type: "connector.agent.spawn.reply", requestId: frame.requestId, result: reply }));
    } }, []);
    try {
      connector.start(); socket.open();
      socket.receive(JSON.stringify({ type: ["connector", "hello", "ack"].join("."), protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        nodeId: CREDENTIAL.nodeId, fence: 0, ...(supported ? { claudeResumeRelay: true } : {}) }));
      const result = await connector.relaySpawn(request);
      assert.equal(socket.closedWith, undefined, "host dropped the control link");
      if (supported) {
        assert.deepEqual(result, reply);
        assert.partialDeepStrictEqual(spawnFrames, [{ kind: "claude", resumeSessionId: request.resumeSessionId }]);
      } else {
        assert.deepEqual(result, { relay: 1, outcome: "refused", code: "claude-resume-relay-unsupported",
          message: "Host does not support Claude resume yet; upgrade the host first" });
        assert.deepEqual(spawnFrames, []);
        assert.deepEqual(await connector.relaySpawn({ ...request, kind: "codex" }), reply);
      }
    } finally { await connector.stop(); }
  }
});

void test("qualified resume keeps an older host connected and sends only to a supporting host", async () => {
  const request = { relay: 1, kind: "codex", nodeId: "target", name: "lane", workingDirectory: "/work",
    oneShot: false, firstPrompt: "Resume", resumeSessionId: "11111111-1111-4111-8111-111111111111",
    parentName: "crew-orch", parentNode: "third-machine" } as const;
  for (const supported of [false, true]) {
    const socket = fakeSocket();
    const reply = { relay: 1, outcome: "refused", code: "fixture-received" } as const;
    const frames: unknown[] = [];
    const connector = connectorOn({ ...socket, send: (text: string) => {
      socket.send(text);
      const frame = parseConnectorFrame(text);
      if (frame.type !== "connector.agent.spawn" || frame.startOnly === true) return;
      frames.push(frame);
      if (!supported && frame.parentNode !== undefined) {
        socket.closedWith = "malformed connector frame";
        socket.remoteClose(socket.closedWith, 1008);
        return;
      }
      socket.receive(serializeFrame({ type: "connector.agent.spawn.reply", requestId: frame.requestId, result: reply }));
    } }, []);
    try {
      connector.start();
      socket.open();
      socket.receive(JSON.stringify({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        nodeId: CREDENTIAL.nodeId, fence: 0, ...(supported ? { resumeParentMachine: true } : {}) }));
      const result = await connector.relaySpawn(request);
      assert.equal(socket.closedWith, undefined);
      if (supported) {
        assert.deepEqual(result, reply);
        assert.partialDeepStrictEqual(frames, [{ parentName: request.parentName, parentNode: request.parentNode }]);
      } else {
        assert.partialDeepStrictEqual(result, { outcome: "refused", code: "resume-parent-machine-unsupported" });
        assert.deepEqual(frames, []);
        const { parentNode, ...unqualified } = request;
        void parentNode;
        assert.deepEqual(await connector.relaySpawn(unqualified), reply);
      }
    } finally { await connector.stop(); }
  }
});
void test("lane history leaves an older sidecar connected and settles on disconnect", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const socket = fakeSocket();
  const connector = connectorOn(socket, []);
  const hello = { type: ["connector", "hello", "ack"].join("."), protocolVersion: CONNECTOR_PROTOCOL_VERSION,
    nodeId: CREDENTIAL.nodeId, fence: 0 };
  const signal = new AbortController().signal;
  try {
    connector.start();
    socket.open();
    socket.receive(JSON.stringify(hello));
    const beforeRead = socket.sent.length;
    assert.deepEqual(await connector.readLaneAttempts(0, signal), { kind: "unsupported" });
    assert.equal(socket.sent.length, beforeRead);
    assert.equal(socket.closedWith, undefined);

    socket.receive(JSON.stringify({ ...hello, laneAttemptsRead: true }));
    const pending = connector.readLaneAttempts(7, signal);
    assert.partialDeepStrictEqual(parseConnectorFrame(socket.sent.at(-1) ?? ""), { type: "connector.lane-attempts.read", after: 7 });
    socket.remoteClose("host stopped", 1001);
    assert.deepEqual(await pending, { kind: "sidecar-unreachable" });
  } finally { await connector.stop(); }
});

void test("a machine without restart resume answers that its restart list is off", async () => {
  const socket = fakeSocket();
  const connector = connectorOn(socket, [], undefined, { request: () => Promise.reject(new Error("a restart list never asks the daemon")) });
  try {
    connector.start();
    socket.open();
    assert.partialDeepStrictEqual(parseConnectorFrame(socket.sent[0] ?? ""), { type: "connector.hello", agentRestarts: true });
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 }));
    socket.receive(serializeFrame({ type: "connector.action.request", requestId: "not-back", nodeId: "node-a", action: "agent.restarts", budgetMs: 1000, fence: 0, daemonGeneration: 0, payload: {} }));
    const replies = () => socket.sent.map((frame) => parseConnectorFrame(frame)).filter((frame) => frame.type === "connector.action.reply");
    assert.equal(await waitUntil(() => replies().length === 1, CONNECTOR_TEST_HANG_CEILING_MS), true);
    assert.partialDeepStrictEqual(replies()[0], { action: "agent.restarts", outcome: "ok", result: { state: "off" } });
  } finally { await connector.stop(); }
});

void test("the list of copies gets each pane's folders and whether an agent is in it, and nothing when the panes cannot be read", async () => {
  for (const readable of [true, false]) {
    const socket = fakeSocket();
    const given: unknown[] = [];
    const laneCopies = { list: (panes: unknown) => { given.push(panes); return Promise.resolve([]); } };
    const connector = connectorOn(socket, [], undefined, { request: () => readable
      ? Promise.resolve({ type: "pane_list", panes: [{ cwd: "/copy", foreground_cwd: "/copy/sub", agent: "claude" }, { cwd: "/else" }] })
      : Promise.reject(new Error("no daemon")) }, undefined, undefined, undefined, undefined, undefined, undefined,
    { laneCopies: laneCopies as unknown as NonNullable<FleetConnectorOptions["laneCopies"]> });
    try {
      connector.start();
      socket.open();
      socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 }));
      socket.receive(serializeFrame({ type: "connector.action.request", requestId: "copies", nodeId: "node-a", action: "lane.copies", budgetMs: 1000, fence: 0, daemonGeneration: 0, payload: {} }));
      const replies = () => socket.sent.map((frame) => parseConnectorFrame(frame)).filter((frame) => frame.type === "connector.action.reply");
      assert.equal(await waitUntil(() => replies().length === 1, CONNECTOR_TEST_HANG_CEILING_MS), true);
      assert.partialDeepStrictEqual(replies()[0], { action: "lane.copies", outcome: "ok", result: { copies: [] } });
      assert.deepEqual(given, [readable ? [{ folders: ["/copy", "/copy/sub"], agent: true }, { folders: ["/else"], agent: false }] : undefined]);
    } finally { await connector.stop(); }
  }
});

void test("the connector refuses harness end without its dependencies before reaching the daemon", async () => {
  const socket = fakeSocket();
  const connector = connectorOn(socket, [], undefined, { request: () => assert.fail("staged close reached the daemon") });
  try {
    connector.start();
    socket.open();
    const hello = parseConnectorFrame(socket.sent[0]!);
    assert.ok(hello.type === "connector.hello");
    assert.equal(hello.capabilities?.includes("agent.harness.end"), false);
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 }));
    socket.receive(serializeFrame({ type: "connector.action.request", requestId: "staged-end", nodeId: CREDENTIAL.nodeId,
      action: "agent.harness.end", budgetMs: 1_000, fence: 0, daemonGeneration: 0,
      payload: { step: "close", cairnAgentId: "ca4e860d-b5d9-4a8d-a9ca-a40768eeab82", switchId: "be2b7f37-fa79-441c-b942-148bd1c14adc",
        paneId: "pane", terminalId: "terminal", sessionId: "session", process: { pid: 10, startedAtMs: 100 } } }));
    const reply = () => socket.sent.map(frame => parseConnectorFrame(frame)).find(frame => frame.type === "connector.action.reply");
    assert.ok(await waitUntil(() => reply() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS));
    assert.partialDeepStrictEqual(reply(), { action: "agent.harness.end", outcome: "unsupported", reason: { code: "unsupported-action" } });
  } finally { await connector.stop(); }
});

void test("an installed executor omits directory.list without a configured root", () => {
  const socket = fakeSocket();
  const diagnostics: string[] = [];
  const connector = connectorOn(socket, diagnostics, undefined, {
    request: () => Promise.resolve({ type: "ok" }),
  });
  try {
    connector.start();
    socket.open();
    const hello = parseConnectorFrame(socket.sent[0] ?? "");
    assert.equal(hello.type, "connector.hello");
    if (hello.type === "connector.hello") {
      assert.equal(hello.capabilities?.includes("pane.read"), true);
      assert.deepEqual(
        hello.capabilities,
        UPLINK_ACTION_NAMES.filter((actionName) => actionName !== "directory.list"
          && actionName !== "directory.resolve"
          && !NOT_OFFERED_HERE.includes(actionName)),
      );
    }
  } finally {
    void connector.stop();
  }
});

void test("an installed executor advertises directory.list with a configured root", () => {
  const socket = fakeSocket();
  const diagnostics: string[] = [];
  const connector = connectorOn(
    socket,
    diagnostics,
    new ConnectorDirectoryListing(CREDENTIAL.nodeId, "/configured"),
    { request: () => Promise.resolve({ type: "ok" }) },
  );
  try {
    connector.start();
    socket.open();
    const hello = parseConnectorFrame(socket.sent[0] ?? "");
    assert.equal(hello.type, "connector.hello");
    if (hello.type === "connector.hello") {
      assert.equal(hello.terminals, true);
      assert.equal(hello.terminalClose, true);
      assert.equal(hello.terminalRun, process.platform === "win32" || existsSync("/bin/zsh") ? true : undefined);
      assert.deepEqual(
        hello.capabilities,
        UPLINK_ACTION_NAMES.filter((actionName) => !NOT_OFFERED_HERE.includes(actionName)),
      );
    }
  } finally {
    void connector.stop();
  }
});

void test("a rooted directory listing is advertised in the connector hello", () => {
  const socket = fakeSocket();
  const diagnostics: string[] = [];
  const connector = connectorOn(
    socket,
    diagnostics,
    new ConnectorDirectoryListing(CREDENTIAL.nodeId, "/configured"),
  );
  try {
    connector.start();
    socket.open();
    const hello = parseConnectorFrame(socket.sent[0] ?? "");
    assert.equal(hello.type, "connector.hello");
    if (hello.type === "connector.hello") {
      assert.deepEqual(hello.capabilities, ["directory.list", "directory.resolve"]);
    }
  } finally {
    void connector.stop();
  }
});

void test("a no-root listing refuses directory access and is omitted from hello", async () => {
  const listing = new ConnectorDirectoryListing(CREDENTIAL.nodeId, undefined);
  const refusal = await listing.list({
    type: "directory.list",
    requestId: "hello-capability",
    nodeId: CREDENTIAL.nodeId,
    relativePath: "",
  });
  assert.equal(refusal.type, "error");
  if (refusal.type === "error") {
    assert.equal(refusal.code, "not-found");
  }

  const socket = fakeSocket();
  const diagnostics: string[] = [];
  const connector = connectorOn(socket, diagnostics, listing, {
    request: () => Promise.resolve({ type: "ok" }),
  });
  try {
    connector.start();
    socket.open();
    const hello = parseConnectorFrame(socket.sent[0] ?? "");
    assert.equal(hello.type, "connector.hello");
    if (hello.type === "connector.hello") {
      assert.deepEqual(
        hello.capabilities,
        UPLINK_ACTION_NAMES.filter((actionName) => actionName !== "directory.list"
          && actionName !== "directory.resolve"
          && !NOT_OFFERED_HERE.includes(actionName)),
      );
    }
    assert.equal(
      diagnostics.includes("directory.list not advertised: connector.paths.spawnRoot is unset"),
      true,
    );
  } finally {
    await connector.stop();
  }
});

for (const omitted of [false, true]) for (const kind of ["claude", "codex"] as const) void test(`FleetConnector refuses ${omitted ? "omitted" : "missing"} ${kind} on the current version without a daemon call`, async () => {
  const socket = fakeSocket();
  const calls: string[] = [];
  const connector = connectorOn(socket, [], undefined, { request: (_node, method) => { calls.push(method); return Promise.resolve({ type: "ok" }); } }, undefined, undefined, undefined, () => omitted ? (kind === "claude" ? { codex: "present" } : { claude: "present" }) : ({ claude: kind === "claude" ? "missing" : "present", codex: kind === "codex" ? "missing" : "present" }));
  try {
    connector.start(); socket.open();
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "node-a", fence: 0 }));
    socket.receive(serializeFrame({ type: "connector.action.request", requestId: "missing-kind", nodeId: "node-a", action: "agent.start", budgetMs: 1000, fence: 0, daemonGeneration: 0, payload: { kind, paneId: "pane-a", name: "agent-a", args: [] } }));
    assert.equal(await waitUntil(() => socket.sent.some((frame) => parseConnectorFrame(frame).type === "connector.action.reply"), CONNECTOR_TEST_HANG_CEILING_MS), true);
    const reply = socket.sent.map((frame) => parseConnectorFrame(frame)).find((frame) => frame.type === "connector.action.reply");
    assert.deepEqual(reply, { type: "connector.action.reply", requestId: "missing-kind", action: "agent.start", outcome: "refused", reason: { code: `${kind}-cli-missing` } });
    assert.deepEqual(calls, []);
  } finally { await connector.stop(); }
});

void test("FleetConnector hands its first-start probe to agent.start", async () => {
  const socket = fakeSocket();
  const calls: string[] = [];
  const connector = connectorOn(socket, [], undefined, { request: (_node, method) => { calls.push(method); return Promise.resolve({ type: "ok" }); } }, undefined, undefined, undefined,
    () => ({ claude: "present" }), undefined, () => Promise.resolve(true));
  try {
    connector.start(); socket.open();
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "node-a", fence: 0 }));
    socket.receive(serializeFrame({ type: "connector.action.request", requestId: "unopened", nodeId: "node-a", action: "agent.start", budgetMs: 1000, fence: 0, daemonGeneration: 0, payload: { kind: "claude", paneId: "pane-a", name: "agent-a", args: [] } }));
    assert.equal(await waitUntil(() => socket.sent.some((frame) => parseConnectorFrame(frame).type === "connector.action.reply"), CONNECTOR_TEST_HANG_CEILING_MS), true);
    const reply = socket.sent.map((frame) => parseConnectorFrame(frame)).find((frame) => frame.type === "connector.action.reply");
    assert.partialDeepStrictEqual({ reply, calls }, { reply: { outcome: "refused", reason: { code: "claude-never-opened" } }, calls: [] });
  } finally { await connector.stop(); }
});

void test("a version-25 sidecar ack is refused by the current connector", () => {
  const socket = fakeSocket();
  const diagnostics: string[] = [];
  const connector = connectorOn(socket, diagnostics);
  try {
    connector.start(); socket.open();
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: 25, nodeId: "node-a", fence: 0 }));
    assert.equal(diagnostics.join("\n"), `sidecar answered on connector protocol version 25, not ${CONNECTOR_PROTOCOL_VERSION}`);
    assert.notEqual(socket.closedWith, undefined);
  } finally { void connector.stop(); }
});

for (const kind of ["claude", "codex"] as const) void test(`FleetConnector re-probes ${kind} when aggregate presence is unavailable`, async () => {
  const socket = fakeSocket();
  const calls: string[] = [];
  const probed: string[] = [];
  const pane = { terminal_id: "term-a", pane_id: "pane-a" };
  const windows = process.platform === "win32";
  // A Codex start reads the pane's Codex version before it launches.
  const codexVersionCheck = new Map<string, (params: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>>([
    ["pane.get", () => ({ type: "pane_info", pane })],
    ["pane.process_info", () => ({ type: "pane_process_info", process_info: { shell_pid: 42, foreground_process_group_id: 42, foreground_processes: [{ pid: 42, name: windows ? "cmd.exe" : "zsh" }] } })],
    ["pane.send_input", params => {
      const answer = windows ? answerWindowsCodexVersionProbe : answerCodexVersionProbe;
      assert.ok(answer(params.text, MANAGED_CODEX_VERSION), "Missing pane Codex version probe");
      return { type: "ok" };
    }],
  ]);
  const connector = connectorOn(socket, [], undefined, {
    request: (_node, method, params) => {
      calls.push(method);
      return Promise.resolve(codexVersionCheck.get(method)?.(params) ?? { type: "agent_started", agent: pane });
    },
  }, undefined, undefined, undefined, () => undefined, (requestedKind) => {
    probed.push(requestedKind);
    return Promise.resolve("present");
  });
  try {
    connector.start(); socket.open();
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "node-a", fence: 0 }));
    socket.receive(serializeFrame({ type: "connector.action.request", requestId: "recovered-kind", nodeId: "node-a", action: "agent.start", budgetMs: 10_000, fence: 0, daemonGeneration: 0, payload: { kind, paneId: "pane-a", name: "agent-a", args: [] } }));
    assert.equal(await waitUntil(() => socket.sent.some((frame) => parseConnectorFrame(frame).type === "connector.action.reply"), CONNECTOR_TEST_HANG_CEILING_MS), true);
    const reply = socket.sent.map((frame) => parseConnectorFrame(frame)).find((frame) => frame.type === "connector.action.reply");
    assert.equal(reply?.type === "connector.action.reply" ? reply.outcome : undefined, "ok");
    assert.deepEqual(probed, [kind]);
    assert.deepEqual([calls.at(-1), calls.filter(method => method === "pane.send_input").length], ["agent.start", kind === "codex" ? 1 : 0]);
  } finally { await connector.stop(); }
});

void test("a Gemini key action is offered only over TLS or loopback and with transport debug off", async (context) => {
  const before = process.env.NODE_DEBUG;
  context.after(() => { if (before === undefined) delete process.env.NODE_DEBUG; else process.env.NODE_DEBUG = before; });
  const providerKeys = { gemini: { list: () => Promise.reject(new Error("unused")), add: () => Promise.reject(new Error("unused")) } };
  for (const [uplinkUrl, debug, offered] of [
    ["wss://host.example/connector", "", true], ["ws://127.0.0.1:1/connector", "", true], ["ws://host.example/connector", "", false],
    ["ws://10.0.0.2:1/connector", "", false], ["wss://host.example/connector", "stream", false],
  ] as const) {
    process.env.NODE_DEBUG = debug;
    const socket = fakeSocket();
    const connector = connectorOn(socket, [], undefined, { request: () => Promise.resolve({ type: "ok" }) }, undefined, undefined, undefined,
      undefined, undefined, undefined, { uplinkUrl, providerKeys });
    try {
      connector.start();
      socket.open();
      const hello = parseConnectorFrame(socket.sent[0] ?? "");
      assert.ok(hello.type === "connector.hello");
      assert.equal(hello.capabilities?.includes("balancer.providerKeys") === true, offered, `${uplinkUrl} ${debug}`);
    } finally { await connector.stop(); }
  }
});

void test("after a reconnect that no longer offers the key action, a key request on the new link reaches nothing", async (context) => {
  const before = process.env.NODE_DEBUG;
  context.after(() => { if (before === undefined) delete process.env.NODE_DEBUG; else process.env.NODE_DEBUG = before; });
  let listed = 0;
  const providerKeys = { gemini: { list: () => { listed += 1; return Promise.resolve({ status: "available" as const, fingerprints: [] }); },
    add: () => Promise.reject(new Error("unused")) } };
  const first = fakeSocket();
  const second = fakeSocket();
  const sockets = [first, second];
  let redial = (): void => assert.fail("no redial was scheduled");
  const diagnostics: string[] = [];
  const connector = connectorOn(first, diagnostics, undefined, { request: () => Promise.resolve({ type: "ok" }) }, undefined, undefined,
    () => sockets.shift()!, undefined, undefined, undefined, { providerKeys, reconnectDelayTimer: {
      setTimeout: (callback: () => void) => { redial = callback; return 0; }, clearTimeout: () => undefined,
    } });
  const ask = (socket: FakeSocket, requestId: string) => socket.receive(JSON.stringify({ type: "connector.action.request", requestId,
    nodeId: CREDENTIAL.nodeId, budgetMs: 30_000, fence: 0, daemonGeneration: 1, action: "balancer.providerKeys",
    payload: { balancer: "gemini", op: "list" } }));
  const ack = serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 });
  const replied = (socket: FakeSocket, requestId: string) => socket.sent.some((text) => text.includes(requestId));
  try {
    connector.start();
    first.open();
    first.receive(ack);
    ask(first, "offered-request");
    assert.ok(await waitUntil(() => replied(first, "offered-request"), CONNECTOR_TEST_HANG_CEILING_MS), "the offered request was not answered");
    assert.equal(listed, 1, "the offered link reaches the keys");
    process.env.NODE_DEBUG = "stream";
    first.remoteClose("gone", 1001);
    redial();
    second.open();
    second.receive(ack);
    ask(second, "unoffered-request");
    delete process.env.NODE_DEBUG;
    // An action this connector refuses, sent afterwards: its reply shows the earlier request has been handled.
    second.receive(JSON.stringify({ type: "connector.action.request", requestId: "later-request", nodeId: CREDENTIAL.nodeId, budgetMs: 30_000,
      fence: 0, daemonGeneration: 1, action: "balancer.accounts", payload: { balancer: "codex", op: "list" } }));
    assert.ok(await waitUntil(() => replied(second, "later-request"), CONNECTOR_TEST_HANG_CEILING_MS), "the later request was not answered");
    assert.equal(listed, 1);
    assert.equal(replied(second, "unoffered-request"), false);
    assert.equal(diagnostics.filter((line) => line === "connector ignored a key request on a link that did not offer the action").length, 1);
  } finally { await connector.stop(); }
});

void test("a paid key goes to the Claude store with its name, and never to the Gemini one", async () => {
  const taken: unknown[] = [];
  const refuse = () => Promise.reject(new Error("unused"));
  const providerKeys = {
    gemini: { list: refuse, add: refuse },
    claude: { list: refuse, add: (key: string, _signal: AbortSignal, name?: string) => { taken.push([key, name]); return Promise.resolve({ status: "unconfirmed" as const }); } },
  };
  const socket = fakeSocket();
  const connector = connectorOn(socket, [], undefined, { request: () => Promise.resolve({ type: "ok" }) }, undefined, undefined, undefined,
    undefined, undefined, undefined, { providerKeys });
  try {
    connector.start();
    socket.open();
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 }));
    socket.receive(JSON.stringify({ type: "connector.action.request", requestId: "paid-add", nodeId: CREDENTIAL.nodeId, budgetMs: 30_000,
      fence: 0, daemonGeneration: 1, action: "balancer.providerKeys",
      payload: { balancer: "claude", op: "add", name: "work", key: ["sk", "ant", "made", "up", "paid"].join("-") } }));
    assert.ok(await waitUntil(() => socket.sent.some((text) => text.includes("paid-add")), CONNECTOR_TEST_HANG_CEILING_MS), "the add was not answered");
    assert.deepEqual(taken, [[["sk", "ant", "made", "up", "paid"].join("-"), "work"]]);
  } finally { await connector.stop(); }
});

void test("a key of another provider reaches neither store", async () => {
  const refuse = () => Promise.reject(new Error("unused"));
  let added = 0;
  const store = { list: refuse, add: () => { added += 1; return Promise.resolve({ status: "unconfirmed" as const }); } };
  const socket = fakeSocket();
  const connector = connectorOn(socket, [], undefined, { request: () => Promise.resolve({ type: "ok" }) }, undefined, undefined, undefined,
    undefined, undefined, undefined, { providerKeys: { gemini: store, claude: store } });
  try {
    connector.start();
    socket.open();
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 }));
    const payloads = [{ balancer: "gemini", op: "add", key: ["sk", "ant", "made", "up", "0123456789"].join("-") },
      { balancer: "claude", op: "add", name: "work", key: "made-up-google-value-0123" }];
    for (const [index, payload] of payloads.entries()) {
      socket.receive(JSON.stringify({ type: "connector.action.request", requestId: `wrong-${String(index)}`, nodeId: CREDENTIAL.nodeId, budgetMs: 30_000,
        fence: 0, daemonGeneration: 1, action: "balancer.providerKeys", payload }));
    }
    for (const reason of ["not-google-key", "not-anthropic-key"]) {
      assert.ok(await waitUntil(() => socket.sent.some((text) => text.includes(reason)), CONNECTOR_TEST_HANG_CEILING_MS), reason);
    }
    assert.equal(added, 0);
  } finally { await connector.stop(); }
});

void test("a pasted Google address goes to the Gemini sign-in, never to Claude's", async () => {
  const taken: unknown[] = [];
  const refuse = () => Promise.reject(new Error("unused"));
  const port = (name: string) => ({ list: refuse, usage: refuse, write: refuse, signIn: (request: unknown) => { taken.push([name, request]); return Promise.resolve({ status: "unconfirmed" as const }); } });
  const socket = fakeSocket();
  const connector = connectorOn(socket, [], undefined, { request: () => Promise.resolve({ type: "ok" }) }, undefined, undefined, undefined,
    undefined, undefined, undefined, { providerAccounts: { claude: port("claude"), gemini: port("gemini") } });
  const payload = { balancer: "gemini", op: "sign-in-code", attemptId: "a".repeat(22), code: "made-up-pasted-address" };
  try {
    connector.start();
    socket.open();
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 }));
    socket.receive(JSON.stringify({ type: "connector.action.request", requestId: "google-paste", nodeId: CREDENTIAL.nodeId, budgetMs: 30_000,
      fence: 0, daemonGeneration: 1, action: "balancer.accounts", payload }));
    assert.ok(await waitUntil(() => socket.sent.some((text) => text.includes("google-paste")), CONNECTOR_TEST_HANG_CEILING_MS), "the paste was not answered");
    assert.deepEqual(taken, [["gemini", payload]]);
  } finally { await connector.stop(); }
});

void test("a Google sign-in is offered in the hello only over TLS or loopback with debug off, and an unsafe link refuses it", async (context) => {
  const before = process.env.NODE_DEBUG;
  context.after(() => { if (before === undefined) delete process.env.NODE_DEBUG; else process.env.NODE_DEBUG = before; });
  for (const [uplinkUrl, debug, offered, reached] of [
    ["wss://host.example/connector", "", true, true], ["ws://127.0.0.1:1/connector", "", true, true],
    ["ws://host.example/connector", "", false, false], ["wss://host.example/connector", "stream", false, true],
  ] as const) {
    process.env.NODE_DEBUG = debug;
    let taken = false;
    const refuse = () => Promise.reject(new Error("unused"));
    const gemini = { list: refuse, usage: refuse, write: refuse, signIn: () => { taken = true; return Promise.resolve({ status: "unconfirmed" as const }); } };
    const socket = fakeSocket();
    const connector = connectorOn(socket, [], undefined, { request: () => Promise.resolve({ type: "ok" }) }, undefined, undefined, undefined,
      undefined, undefined, undefined, { uplinkUrl, providerAccounts: { gemini } });
    try {
      connector.start();
      socket.open();
      const hello = parseConnectorFrame(socket.sent[0] ?? "");
      assert.ok(hello.type === "connector.hello");
      assert.equal(hello.googleSignIn === true, offered, `${uplinkUrl} ${debug}`);
      socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 }));
      socket.receive(JSON.stringify({ type: "connector.action.request", requestId: "google-add", nodeId: CREDENTIAL.nodeId, budgetMs: 30_000,
        fence: 0, daemonGeneration: 1, action: "balancer.accounts", payload: { balancer: "gemini", op: "add" } }));
      assert.ok(await waitUntil(() => socket.sent.some((text) => text.includes("google-add")), CONNECTOR_TEST_HANG_CEILING_MS), "the request was not answered");
      assert.equal(taken, reached, `${uplinkUrl} ${debug}`);
    } finally { await connector.stop(); }
  }
});

void test("with neither HOME nor XDG_STATE_HOME a key write goes through, and a move recorded in the system's home refuses it", async (context) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cairn-no-home-")));
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  context.after(async () => {
    for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  // Nothing may be written unless the record would land in the made-up home.
  const { recordPath } = resolveHostRecordPaths({});
  assert.ok(recordPath.startsWith(home), recordPath);
  let added = 0;
  const refuse = () => Promise.reject(new Error("unused"));
  const store = { list: refuse, add: () => { added += 1; return Promise.resolve({ status: "unconfirmed" as const }); } };
  const socket = fakeSocket();
  const connector = connectorOn(socket, [], undefined, { request: () => Promise.resolve({ type: "ok" }) }, undefined, undefined, undefined,
    undefined, undefined, undefined, { providerKeys: { gemini: store }, gatewaysMoving: () => readGatewayWritesPaused({}) });
  const add = async (requestId: string) => {
    socket.receive(JSON.stringify({ type: "connector.action.request", requestId, nodeId: CREDENTIAL.nodeId, budgetMs: 30_000, fence: 0,
      daemonGeneration: 1, action: "balancer.providerKeys", payload: { balancer: "gemini", op: "add", key: "made-up-google-value-0123" } }));
    assert.ok(await waitUntil(() => socket.sent.some((text) => text.includes(requestId)), CONNECTOR_TEST_HANG_CEILING_MS), requestId);
    return socket.sent.find((text) => text.includes(requestId))!;
  };
  try {
    connector.start();
    socket.open();
    socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 }));
    assert.match(await add("no-record"), /unconfirmed/u);
    await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
    await recordOpenMove({ role: "gateways", machine: "new", previousMachine: CREDENTIAL.nodeId, by: "test", how: "terminal" }, {});
    assert.match(await add("moving"), /"reason":"moving"/u);
    assert.equal(added, 1);
  } finally { await connector.stop(); }
});

const fixtureGitHubToken = GITHUB_FINE_GRAINED_TOKEN_PREFIX + "fixture_".repeat(5);

function githubTokenReconnectFixture(options: Partial<FleetConnectorOptions> = {}, next = fakeSocket()) {
  const first = fakeSocket();
  const sockets = [first, next];
  let redial = (): void => assert.fail("no redial was scheduled");
  const connector = connectorOn(first, [], undefined, undefined, undefined, undefined,
    () => sockets.shift()!, undefined, undefined, undefined, { ...options, reconnectDelayTimer: {
      setTimeout: callback => { redial = callback; return 0; }, clearTimeout: () => undefined,
    } });
  const admit = (socket: FakeSocket) => socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION,
    nodeId: CREDENTIAL.nodeId, incarnation: "token-test", fence: 0 }));
  connector.start();
  first.open();
  admit(first);
  return { connector, first, next, admit, redial: () => { redial(); next.open(); }, reconnect: () => { redial(); next.open(); admit(next); } };
}

void test("app agent control rejects stale fences and only stops for a confirmed move", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const running = new Set<string>(), losses: string[][] = []; let expire = () => {}, restored = 0, stopped = 0;
  const appAgent = createAppAgentRelay(CREDENTIAL.nodeId, { config: { paths: { stateRoot: "/fixture" } } }, () => ({
    startTurn({ turnId }) { running.add(turnId); return Promise.resolve({ completed: new Promise(() => {}), submitToolResult: () => ({ code: "tool_call_closed" }),
      submitQuestionAnswer: () => ({ code: "question_closed" }) }); },
    uplinkLost(ids) { losses.push([...ids]); const retired = [...running]; expire = () => retired.forEach(id => running.delete(id)); },
    uplinkRestored() { restored++; expire(); }, stop: async () => {}, purge: async () => {},
    onHostMove() { stopped++; running.clear(); return Promise.resolve([]); }, onGatewayHold: () => Promise.resolve([]),
  }));
  const { connector, first, next, reconnect } = githubTokenReconnectFixture({ appAgent, daemonClient: { request: () => Promise.resolve({ type: "ok" }) } }); context.after(() => connector.stop());
  const ack = (socket: FakeSocket, gatewaysMoving: true | "move-unknown") => socket.receive(serializeFrame({ type: "connector.hello.ack",
    protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, gatewaysMoving, fence: 1 }));
  const fixtures = JSON.parse(await readFile(new URL("../../../docs/app-surface-v1/conformance-fixtures.json", import.meta.url), "utf8")) as { valid: { appDefinition: unknown[] } }, definition = APP_SURFACE_SCHEMAS.appDefinition.parse(fixtures.valid.appDefinition[0]);
  const start = async (socket: FakeSocket, turnId: string, fence: number) => {
    connector.daemonGenerationChanged(1); socket.receive(serializeFrame({ type: "connector.fence", nodeId: CREDENTIAL.nodeId, fence: 1 }));
    socket.receive(serializeFrame({ type: "connector.action.request", action: "app-agent.turn.start", requestId: turnId, nodeId: CREDENTIAL.nodeId,
      fence, daemonGeneration: 1, budgetMs: 5_000, payload: { conversationId: "chat", turnId, workerGeneration: 1, definition, text: "test", questions: false } }));
    const reply = () => socket.sent.map(text => parseConnectorFrame(text)).find(frame => frame.type === "connector.action.reply" && frame.requestId === turnId);
    assert.ok(await waitUntil(() => reply() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS)); return reply();
  };
  ack(first, "move-unknown"); assert.equal(stopped, 0);
  assert.partialDeepStrictEqual(await start(first, "stale", 0), { outcome: "refused", reason: { code: "stale-fence" } }); assert.equal(running.size, 0);
  assert.partialDeepStrictEqual(await start(first, "first", 1), { outcome: "ok" });
  first.remoteClose("disconnected", 1001); reconnect(); assert.deepEqual([restored, running.size], [1, 0]);
  assert.partialDeepStrictEqual(await start(next, "second", 1), { outcome: "ok" });
  expire(); assert.deepEqual([...running], ["second"]);
  ack(next, true); assert.deepEqual([stopped, running.size], [1, 0]); assert.partialDeepStrictEqual(await start(next, "third", 1), { outcome: "ok" });
  next.remoteClose("disconnected", 1001); expire(); assert.deepEqual([losses, [...running]], [[["chat"], ["chat"]], []]);
});

function githubTokenRequestOn(socket: FakeSocket) {
  const requests = socket.sent.map((frame) => parseConnectorFrame(frame)).filter(frame => frame.type === "connector.github-token.request");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.owner, "fixture");
  return requests[0];
}

void test("a GitHub token request made offline is sent when the host link returns", async context => {
  const { connector, first, next, reconnect } = githubTokenReconnectFixture();
  context.after(() => connector.stop());
  first.remoteClose("disconnected", 1001);
  const pending = connector.requestGitHubToken("fixture", context.signal);
  reconnect();
  const { requestId } = githubTokenRequestOn(next);
  const result = { kind: "available", token: fixtureGitHubToken } as const;
  next.receive(serializeFrame({ type: "connector.github-token.reply", requestId, result }));
  assert.deepEqual(await pending, result);
});

void test("an in-flight GitHub token request is resent when the host link returns", async context => {
  const { connector, first, next, reconnect } = githubTokenReconnectFixture();
  context.after(() => connector.stop());
  const pending = connector.requestGitHubToken("fixture", context.signal);
  githubTokenRequestOn(first);
  first.remoteClose("disconnected", 1001);
  reconnect();
  const { requestId } = githubTokenRequestOn(next);
  const result = { kind: "available", token: fixtureGitHubToken } as const;
  next.receive(serializeFrame({ type: "connector.github-token.reply", requestId, result }));
  assert.deepEqual(await pending, result);
});

void test("a token request drains on hello ack when a parent update already sent a feed frame", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async context => {
  const folder = await mkdtemp(join(tmpdir(), "token-feed-order-"));
  let committed = false;
  const publish = Promise.withResolvers<void>();
  class PausedParentWrite extends AgentParentLinks {
    public override async set(...args: Parameters<AgentParentLinks["set"]>): Promise<void> {
      await super.set(...args);
      committed = true;
      await publish.promise;
    }
  }
  const { renamed } = JSON.parse(await readFile(new URL("./fixtures/agent-rename-daemon-frames.json", import.meta.url), "utf8")) as {
    renamed: { reply: { result: { agent: { pane_id: string; terminal_id: string; agent_session: { value: string } } } } };
  };
  const agent = renamed.reply.result.agent;
  const next = fakeSocket();
  const feedSent = Promise.withResolvers<void>();
  const { connector, first, admit, redial } = githubTokenReconnectFixture({
    daemonClient: { request: () => Promise.resolve({ type: "agent_list", agents: [agent] }) },
    parentLinks: new PausedParentWrite({ path: join(folder, "parents.json"), nodeId: CREDENTIAL.nodeId, onDiagnostic: () => undefined }),
    feedSource: { nodeId: CREDENTIAL.nodeId, subscribe: (_event, lifecycle) => { lifecycle.open(7); return () => undefined; },
      refresh: () => undefined },
  }, { ...next, send: text => {
    next.send(text);
    if (parseConnectorFrame(text).type === "connector.feed") feedSent.resolve();
  } });
  context.after(async () => { publish.resolve(); await connector.stop(); await rm(folder, { recursive: true, force: true }); });
  connector.daemonGenerationChanged(7);
  first.receive(serializeFrame({ type: "connector.fence", nodeId: CREDENTIAL.nodeId, fence: 1 }));
  assert.ok(await waitUntil(() => first.sent.some(text => parseConnectorFrame(text).type === "connector.fence.ack"), CONNECTOR_TEST_HANG_CEILING_MS));
  first.receive(serializeFrame({ type: "connector.action.request", requestId: "parent-feed", nodeId: CREDENTIAL.nodeId,
    action: "agent.parent.set", fence: 1, daemonGeneration: 7, budgetMs: 60_000,
    payload: { paneId: agent.pane_id, occupant: { terminalId: agent.terminal_id, sessionId: agent.agent_session.value }, parent: null } }));
  assert.ok(await waitUntil(() => committed || first.sent.some(text => parseConnectorFrame(text).type === "connector.action.reply"),
    CONNECTOR_TEST_HANG_CEILING_MS));
  assert.ok(committed, first.sent.at(-1));
  first.remoteClose("disconnected", 1001);
  const pending = connector.requestGitHubToken("fixture", context.signal);
  redial();
  publish.resolve();
  await feedSent.promise;
  assert.equal(next.sent.some(text => parseConnectorFrame(text).type === "connector.github-token.request"), false);
  admit(next);
  const { requestId } = githubTokenRequestOn(next);
  const result = { kind: "available", token: fixtureGitHubToken } as const;
  next.receive(serializeFrame({ type: "connector.github-token.reply", requestId, result }));
  assert.deepEqual(await pending, result);
});
