import assert from "node:assert/strict";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION, parseConnectorFrame, serializeFrame,
  parseRawFeedEvent,
  type FeedEventListener,
  type RawFeedEvent,
} from "@cairn/contract/fleet";

import { ClaudeSessionStatusReader } from "../src/claude-session-status.ts";
import { LivePermissionModeReader } from "../src/live-permission-mode.ts";
import { FleetConnector } from "../src/index.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";

const NODE_ID = "connector-node";
const SESSION_ID = "88da7fb0-deae-48f4-b825-84330a299c75";

function connectorWith(reader: ClaudeSessionStatusReader | undefined, livePermissionMode?: LivePermissionModeReader): Readonly<{
  sent: string[];
  emit: (event: RawFeedEvent) => void;
  stop: () => void;
}> {
  const socket = fakeSocket();
  let listener: FeedEventListener | undefined;
  const connector = new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: { nodeId: NODE_ID, secret: "session-status-secret-value" },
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
    feedSource: {
      nodeId: NODE_ID,
      subscribe: (onEvent, lifecycle) => {
        listener = onEvent;
        lifecycle?.open?.(1);
        return () => undefined;
      },
    },
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => socket,
    observationFactory: fakeObservations().factory,
    ...(livePermissionMode === undefined
      ? { daemonClient: { request: async () => await Promise.reject(new Error("no daemon in this test")) } }
      : { livePermissionMode }),
    ...(reader === undefined ? {} : { claudeSessionStatus: reader }),
  });
  connector.start();
  socket.open();
  socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: NODE_ID, fence: 0 }));
  return {
    sent: socket.sent,
    emit: (event) => listener?.(event),
    stop: () => void connector.stop(),
  };
}

function helloOf(sent: readonly string[]): Extract<ReturnType<typeof parseConnectorFrame>, { type: "connector.hello" }> {
  const hello = parseConnectorFrame(sent[0] ?? "");
  assert.ok(hello.type === "connector.hello");
  return hello;
}

const shellReader = (): ClaudeSessionStatusReader => new ClaudeSessionStatusReader({
  source: {
    listFileNames: () => Promise.resolve(["69223.json"]),
    readFile: () => Promise.resolve(JSON.stringify({
      pid: 69223,
      sessionId: SESSION_ID,
      procStart: "Wed Oct  7 15:07:03 2026",
      status: "shell",
      statusUpdatedAt: 1791386245471,
    })),
    readProcessStartTimes: () => Promise.resolve(new Map([[69223, Date.UTC(2026, 9, 7, 15, 7, 3)]])),
    isAlive: (pid) => pid === 69223,
  },
});

void test("the hello says the machine reads Claude session files only when it does", () => {
  const reading = connectorWith(shellReader());
  const silent = connectorWith(undefined);
  try {
    assert.equal(helloOf(reading.sent).claudeSessionStatus, "read");
    assert.equal(helloOf(silent.sent).claudeSessionStatus, undefined);
  } finally {
    reading.stop();
    silent.stop();
  }
});

void test("a complete list leaves the connector stamped with the agent's session status", async () => {
  const reader = shellReader();
  const harness = connectorWith(reader);
  try {
    const list: RawFeedEvent = {
      event: "agent.list",
      agents: [{
        terminal_id: "term-1",
        agent_status: "done",
        agent: "claude",
        pane_id: "w1:p1",
        workspace_id: "w1",
        agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: SESSION_ID },
      }],
    };
    harness.emit(list);
    await reader.settled();
    harness.emit(list);
    const feedFrames = harness.sent.map((text) => parseConnectorFrame(text)).filter((frame) => frame.type === "connector.feed");
    const last = feedFrames.at(-1);
    assert.ok(last?.type === "connector.feed");
    const event = parseRawFeedEvent(last.event);
    assert.ok(event.event === "agent.list");
    assert.equal(event.agents[0]?.claude_session_status, "shell");
  } finally {
    harness.stop();
  }
});

void test("a connector with a Muse reader advertises it without action capabilities", () => {
  const reader = new LivePermissionModeReader({ codex: undefined, readClaude: () => Promise.resolve({}),
    readMuse: () => Promise.resolve("bypass"), onDiagnostic: () => undefined });
  const harness = connectorWith(undefined, reader);
  try {
    const hello = helloOf(harness.sent);
    assert.equal(hello.capabilities, undefined);
    assert.equal(hello.museRead, true);
  } finally {
    harness.stop();
  }
});

void test("only a prompt-capable connector advertises the idle-composer guard", () => {
  const capable = connectorWith(undefined);
  const reader = new LivePermissionModeReader({ codex: undefined, readClaude: () => Promise.resolve({}),
    onDiagnostic: () => undefined });
  const readOnly = connectorWith(undefined, reader);
  try {
    assert.ok(helloOf(capable.sent).capabilities?.includes("agent.prompt"));
    assert.equal(helloOf(capable.sent).requireIdleComposer, true);
    assert.equal(helloOf(readOnly.sent).requireIdleComposer, undefined);
  } finally {
    capable.stop();
    readOnly.stop();
  }
});
