import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION,
  parseConnectorFrame,
  serializeFrame,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedUnsubscribe,
  type MachineCredential,
  type RawFeedEvent,
} from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import { AgentTestJournal, agentTestLabel, removeAgentTestRunDir } from "../src/agent-test/journal.ts";
import { isProcessAlive, runAgentTestStarter } from "../src/agent-test/starter.ts";
import { FleetConnector } from "../src/connector.ts";
import type { DispatchRosterReader } from "../src/dispatch-roster.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-test", secret: "node-test-secret-value" };

void test("starter ends a process that ignores SIGTERM at the time limit", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "cairn-starter-timeout-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidPath = join(dir, "pid");
  const script = `require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); process.on("SIGTERM", () => {}); setInterval(() => undefined, 60000);`;
  const result = await runAgentTestStarter({
    command: process.execPath,
    args: ["-e", script],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs: 120,
    graceMs: 50,
    ownerPid: process.pid,
    ownerPollMs: 500,
    resultPath: join(dir, "result.json"),
  }, { stdio: "ignore" });
  assert.equal(result.reason, "timeout");
  assert.equal((JSON.parse(readFileSync(join(dir, "result.json"), "utf8")) as { reason: string }).reason, "timeout");
  if (existsSync(pidPath)) {
    const childPid = Number(readFileSync(pidPath, "utf8"));
    assert.equal(isProcessAlive(childPid), false);
  }
});

void test("starter ends its program when the owner is gone on POSIX and Windows", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "cairn-starter-owner-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidPath = join(dir, "pid");
  const script = `require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); setInterval(() => undefined, 60000);`;
  const posixResult = await runAgentTestStarter({
    command: process.execPath,
    args: ["-e", script],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "" },
    timeoutMs: 5_000,
    graceMs: 50,
    ownerPid: process.pid,
    ownerPollMs: 25,
  }, { stdio: "ignore", isAlive: () => !existsSync(pidPath) });
  assert.equal(posixResult.reason, "owner-gone");
  const childPid = Number(readFileSync(pidPath, "utf8"));
  assert.equal(isProcessAlive(childPid), false);

  let aborted = false;
  let ownerAlive = true;
  const winResult = await runAgentTestStarter({
    command: "node.exe",
    args: ["-v"],
    cwd: dir,
    env: {},
    timeoutMs: 5_000,
    ownerPid: 42,
    ownerPollMs: 10,
  }, {
    platform: "win32",
    pipeStdio: false,
    isAlive: () => ownerAlive,
    startWindowsJob: (options) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdin = new Writable({ write(_chunk, _enc, done) { done(); } });
      const exited = new Promise<never>(() => undefined);
      const stopped = new Promise<{ workerExit: undefined; cleanup: true; receipt: undefined; failure: undefined }>((resolve) => {
        options.signal.addEventListener("abort", () => {
          aborted = true;
          stdout.end();
          stderr.end();
          resolve({ workerExit: undefined, cleanup: true, receipt: undefined, failure: undefined });
        }, { once: true });
      });
      ownerAlive = false;
      void exited;
      return { stdin, stdout, stderr, started: new Promise(() => undefined), channel: undefined, exited: stopped, stop: () => undefined };
    },
  });
  assert.equal(aborted, true);
  assert.equal(winResult.reason, "owner-gone");
});

void test("journal writes before open, refuses a workspace with a foreign pane, and deletes only inside runs root", async (context) => {
  const stateRoot = mkdtempSync(join(tmpdir(), "cairn-agent-journal-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "cairn-agent-outside-"));
  context.after(() => {
    rmSync(stateRoot, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });
  const journal = new AgentTestJournal({ stateRoot });
  const foreignRunDir = join(journal.runsRoot, "run-foreign");
  const cleanRunDir = join(journal.runsRoot, "run-clean");
  const symlinkRunDir = join(journal.runsRoot, "run-link");
  mkdirSync(foreignRunDir, { recursive: true });
  mkdirSync(cleanRunDir, { recursive: true });
  symlinkSync(outsideDir, symlinkRunDir);

  let recordedBeforeCreate = false;
  const closedWorkspaces: string[] = [];
  const workspaces = [
    { workspace_id: "ws-foreign", label: agentTestLabel("run-foreign"), pane_count: 2 },
    { workspace_id: "ws-clean", label: agentTestLabel("run-clean"), pane_count: 1 },
  ];
  const panes = [
    { workspace_id: "ws-foreign", pane_id: "pane-test-1", terminal_id: "term-test-1" },
    { workspace_id: "ws-foreign", pane_id: "pane-user", terminal_id: "term-user" },
    { workspace_id: "ws-clean", pane_id: "pane-test-2", terminal_id: "term-test-2" },
  ];
  const daemon = {
    request: (method: string, params: Readonly<Record<string, unknown>>) => {
      if (method === "workspace.create") {
        recordedBeforeCreate = journal.read().some((entry) => entry.runId === "run-new");
        return Promise.resolve({ workspace: { workspace_id: "ws-new" }, root_pane: { pane_id: "pane-new", terminal_id: "term-new" } });
      }
      if (method === "workspace.list") return Promise.resolve({ workspaces });
      if (method === "pane.list") return Promise.resolve({ panes });
      if (method === "workspace.close") {
        closedWorkspaces.push(String(params.workspace_id));
        return Promise.resolve({ type: "ok" });
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  };

  journal.recordBeforeOpen("run-foreign", foreignRunDir);
  journal.recordOpened("run-foreign", { workspaceId: "ws-foreign", paneId: "pane-test-1", terminalId: "term-test-1" });
  journal.recordBeforeOpen("run-clean", cleanRunDir);
  journal.recordOpened("run-clean", { workspaceId: "ws-clean", paneId: "pane-test-2", terminalId: "term-test-2" });

  await journal.recover(daemon, 1, Deadline.after(5_000, monotonicNowMs));
  assert.deepEqual(closedWorkspaces, ["ws-clean"]);
  assert.equal(existsSync(cleanRunDir), false);
  assert.equal(removeAgentTestRunDir(journal.runsRoot, outsideDir), false);
  assert.equal(removeAgentTestRunDir(journal.runsRoot, journal.runsRoot), false);
  assert.equal(removeAgentTestRunDir(journal.runsRoot, symlinkRunDir), false);
  assert.equal(existsSync(outsideDir), true);

  const newRunDir = join(journal.runsRoot, "run-new");
  mkdirSync(newRunDir, { recursive: true });
  const opened = await journal.openTerminal(daemon, { runId: "run-new", runDir: newRunDir, cwd: newRunDir, generation: 1, deadline: Deadline.after(5_000, monotonicNowMs) });
  assert.equal(recordedBeforeCreate, true);
  assert.deepEqual(opened, { workspaceId: "ws-new", paneId: "pane-new", terminalId: "term-new" });
});

void test("connector feed drops test agents and single pane events before roster and uplink", (context) => {
  const stateRoot = mkdtempSync(join(tmpdir(), "cairn-conn-filter-"));
  context.after(() => rmSync(stateRoot, { recursive: true, force: true }));
  const journal = new AgentTestJournal({ stateRoot });
  const runDir = join(journal.runsRoot, "run-feed");
  mkdirSync(runDir, { recursive: true });
  journal.recordBeforeOpen("run-feed", runDir);
  journal.recordOpened("run-feed", { workspaceId: "ws-test", paneId: "pane-test", terminalId: "term-test" });

  let emitFeed: FeedEventListener | undefined;
  const feedSource: DaemonFeedSource = {
    nodeId: CREDENTIAL.nodeId,
    subscribe(listener: FeedEventListener): FeedUnsubscribe {
      emitFeed = listener;
      return () => { emitFeed = undefined; };
    },
  };
  const rosterSeen: RawFeedEvent[] = [];
  const fakeRoster = {
    start: () => undefined,
    stop: () => undefined,
    apply: (event: RawFeedEvent) => { rosterSeen.push(event); return event; },
  } as unknown as DispatchRosterReader;
  const socket = fakeSocket();
  const connector = new FleetConnector({
    uplinkUrl: "memory://connector",
    credential: CREDENTIAL,
    daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
    session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 65_536, reobserveBudget: 4, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
    feedSource,
    startAttemptStateRoot: stateRoot,
    dispatchRoster: fakeRoster,
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: () => socket,
    observationFactory: fakeObservations().factory,
  });
  context.after(async () => { await connector.stop(); });
  connector.start();
  socket.open();
  socket.receive(serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 }));

  emitFeed?.({
    event: "agent.list",
    agents: [
      { pane_id: "pane-test", terminal_id: "term-test", workspace_id: "ws-test", agent: "claude", agent_status: "working" },
      { pane_id: "pane-real", terminal_id: "term-real", workspace_id: "ws-real", agent: "claude", agent_status: "idle" },
    ],
  });
  emitFeed?.({ event: "pane.agent_status_changed", data: { pane_id: "pane-test", workspace_id: "ws-test", agent_status: "working", agent: "claude" } });
  emitFeed?.({ event: "pane.agent_detected", data: { pane_id: "pane-test", workspace_id: "ws-test", agent: "claude" } });
  emitFeed?.({ event: "pane.closed", data: { pane_id: "pane-test", workspace_id: "ws-test" } });
  emitFeed?.({ event: "pane.agent_status_changed", data: { pane_id: "pane-real", workspace_id: "ws-real", agent_status: "done" } });

  assert.equal(rosterSeen.length, 2);
  assert.equal(rosterSeen[0]?.event, "agent.list");
  assert.deepEqual(rosterSeen[0].agents.map((agent) => agent.pane_id), ["pane-real"]);
  assert.equal(rosterSeen[1]?.event, "pane.agent_status_changed");
  assert.equal(rosterSeen[1].data.pane_id, "pane-real");
  const feedFrames = socket.sent.map((text) => parseConnectorFrame(text)).filter((frame) => frame.type === "connector.feed");
  assert.equal(feedFrames.length, 2);
});
