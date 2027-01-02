import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ClaudeSessionStatusReader, createPaneReaders, StartAttempts } from "@cairn/connector";
import type {
  DaemonFeedSource,
  FeedEventListener,
  FeedSourceLifecycle,
  RawAgentSnapshot,
} from "@cairn/contract/fleet";

import { hearingEffortKeys, LocalMetadataFeedSource, claudeSessionStatusCapability } from "../src/compose.ts";
import type { DaemonInputPort } from "../src/input/index.ts";
import { FeedConsumer, type AgentFeedMessage } from "../src/feed/index.ts";
import { waitForTestCondition } from "./helpers.mts";

const HOST_NODE_ID = "host-node";
const SESSION_ID = "88da7fb0-deae-48f4-b825-84330a299c75";
const PID = 69223;
const PROC_START = "Wed Oct  7 15:07:03 2026";

class ScriptedHostDaemon implements DaemonFeedSource {
  public readonly nodeId = HOST_NODE_ID;
  public readonly heartbeatIntervalMs = 2_000;
  #listener: FeedEventListener | undefined;

  public subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): () => void {
    this.#listener = listener;
    lifecycle.open(1);
    return () => {
      this.#listener = undefined;
    };
  }

  public list(status: "working" | "done"): void {
    const agent: RawAgentSnapshot = {
      terminal_id: "term-1",
      agent_status: status,
      agent: "claude",
      pane_id: "w1:p1",
      workspace_id: "w1",
      name: "host-lane",
      agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: SESSION_ID },
    };
    this.#listener?.({ event: "agent.list", agents: [agent] });
  }
}

function readerWithStatus(status: string): ClaudeSessionStatusReader {
  return new ClaudeSessionStatusReader({
    source: {
      listFileNames: () => Promise.resolve([`${String(PID)}.json`]),
      readFile: () => Promise.resolve(JSON.stringify({
        pid: PID, sessionId: SESSION_ID, procStart: PROC_START, status, statusUpdatedAt: 1,
      })),
      readProcessStartTimes: () => Promise.resolve(new Map([[PID, Date.UTC(2026, 9, 7, 15, 7, 3)]])),
      isAlive: (pid) => pid === PID,
    },
  });
}

void test("the sidecar's own machine stamps its Claude agents, so a local shell reads running in the background", async () => {
  const daemon = new ScriptedHostDaemon();
  const reader = readerWithStatus("shell");
  const source = new LocalMetadataFeedSource({ source: daemon, claudeSessionStatus: reader, diagnostics: () => undefined });
  const consumer = new FeedConsumer([source], {
    heartbeatSilenceMs: 60_000,
    readsClaudeSessionStatusFor: claudeSessionStatusCapability(HOST_NODE_ID, true, () => false),
  });
  const seen: AgentFeedMessage[] = [];
  consumer.subscribe((feedMessage) => seen.push(feedMessage));
  try {
    daemon.list("working");
    daemon.list("done");
    await reader.settled();
    daemon.list("done");
    const states = seen.flatMap(({ message }) => message.type === "agent.state"
      ? [`${message.state}${message.background === true ? "+background" : ""}`]
      : []);
    assert.equal(states.at(-1), "running+background", states.join(", "));
  } finally {
    consumer.close();
  }
});

void test("the sidecar's own machine stamps its Claude agents with their launch and live mode", async () => {
  const daemon = new ScriptedHostDaemon();
  const paneReaders = createPaneReaders({
    transcript: { claudeHome: "/no-claude-home", inlineClipBytes: 1_024 },
    stateRoot: "/no-state-root",
    nodeId: HOST_NODE_ID,
    spawnRoot: undefined,
    agentRoutes: undefined,
    claudeReader: { readLive: () => Promise.resolve({ permissionMode: "auto" }) }, openMask: undefined,
    claudeProcesses: undefined,
    codexServer: undefined,
    readProcessInfo: () => Promise.resolve({
      foreground_process_group_id: PID,
      foreground_processes: [{ pid: PID, argv: ["claude", "--model", "claude-opus-4-1", "--effort", "high"] }],
    }),
    onDiagnostic: () => undefined,
    readMuse: false,
  });
  const source = new LocalMetadataFeedSource({
    source: daemon, paneReaders, diagnostics: () => undefined,
  });
  let latest: RawAgentSnapshot | undefined;
  const unsubscribe = source.subscribe((event) => {
    if (event.event === "agent.list") latest = event.agents[0];
  }, { open: () => undefined, closed: () => undefined, error: () => undefined });
  try {
    await waitForTestCondition(() => {
      daemon.list("working");
      return latest?.observed_launch !== undefined && latest.live_permission_mode !== undefined;
    }, "the host row's launch and live mode");
    assert.deepEqual(latest?.observed_launch, { source: "observed", model: "claude-opus-4-1", effort: "high", otherFlags: [] });
    assert.equal(latest?.live_permission_mode, "auto");
  } finally {
    unsubscribe();
  }
});

void test("the sidecar's own machine marks its Gemini lane on the gateway, and not one on its own sign-in", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-host-gemini-"));
  const store = new StartAttempts(root, HOST_NODE_ID);
  const lanes = (["gateway", "own-login"] as const).map((route) => {
    const pane = { paneId: `pane-${route}`, terminalId: `terminal-${route}`, workspaceId: "w1" };
    const marker = { link: "/marker/link", script: "/marker/script", argvDigest: "digest", notBeforeMs: 1, leg: "leg" };
    assert.ok(store.consumeCreate(route, 1));
    store.bind(route, 1, pane);
    assert.ok(store.consumeStart(route, 1, pane.paneId, pane.terminalId, {
      result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: `session-${route}` },
      launch: route === "gateway" ? { ...marker, childEnv: {} as never } : marker }));
    return { terminal_id: pane.terminalId, pane_id: pane.paneId, workspace_id: "w1", agent_status: "idle" as const, agent: "agy",
      agent_session: { source: "herdr:antigravity_cli", agent: "agy", kind: "id" as const, value: `session-${route}` } };
  });
  let publish: FeedEventListener | undefined;
  const daemon: DaemonFeedSource = { nodeId: HOST_NODE_ID, heartbeatIntervalMs: 2_000,
    subscribe: (listener, lifecycle) => { publish = listener; lifecycle.open(1); return () => undefined; } };
  const source = new LocalMetadataFeedSource({ source: daemon, connectorStateRoot: root, diagnostics: () => undefined });
  let listed: readonly RawAgentSnapshot[] = [];
  const unsubscribe = source.subscribe((event) => { if (event.event === "agent.list") listed = event.agents; },
    { open: () => undefined, closed: () => undefined, error: () => undefined });
  context.after(async () => { unsubscribe(); store.close(); await rm(root, { recursive: true, force: true }); });

  publish?.({ event: "agent.list", agents: lanes });

  assert.deepEqual(listed.map((agent) => agent.gemini_route), ["gateway", "own-login"]);
});

void test("an effort key delivered to the host's own pane is told to the host's readings", async () => {
  class Port {
    readonly sent: string[] = [];
    sendKeys(nodeId: string, paneId: string): Promise<void> {
      this.sent.push(`${nodeId}/${paneId}`);
      return Promise.resolve();
    }
    submitPrompt(): Promise<void> {
      return Promise.resolve();
    }
  }
  const heard: string[] = [];
  const inner = new Port();
  const port = hearingEffortKeys("host", { effortKeySent: (paneId) => heard.push(paneId),
    modelSwitched: (paneId) => heard.push(`model ${paneId}`) }, inner as unknown as DaemonInputPort);
  const admission = {} as Parameters<DaemonInputPort["sendKeys"]>[3];
  await port.sendKeys("host", "pane-a", ["shift+up"], admission);
  await port.sendKeys("member", "pane-b", ["shift+up"], admission);
  await port.sendKeys("host", "pane-c", ["enter"], admission);
  const command = { requireIdleEmpty: { claudeSessionId: "session-a", sessionCommand: true as const } };
  for (const [nodeId, paneId, text] of [["host", "pane-d", "/session-model opus"], ["host", "pane-e", "/compact"],
    ["member", "pane-f", "/session-model opus"]] as const) {
    await port.submitPrompt(nodeId, paneId, text, admission, undefined, undefined, command);
  }
  assert.deepEqual(heard, ["pane-a", "model pane-d"]);
  assert.equal(inner.sent.length, 3);
});
