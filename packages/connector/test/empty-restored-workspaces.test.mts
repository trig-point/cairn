import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseConnectorFrame, serializeFrame } from "@cairn/contract/fleet";
import { HerdrDaemonResponseError, type DaemonRequestOptions } from "@cairn/herdr-client";

import { FleetGatewayFollower } from "../src/fleet-gateway-follower.ts";
import { LocalResumeRefusal } from "../src/local-resume.ts";
import type { AgentIdentityRecord, SavedSwitch } from "../src/agent-identities.ts";
import type { ProcessTableRead, ProcessTableRow } from "../src/process-table.ts";
import { connectorLists } from "./support/connector-lists.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const label = `cairn-spawn ${"7".repeat(32)}`;
const pane = { paneId: "w1:p1", terminalId: "terminal", workspaceId: "w1" };
const other = { paneId: "w2:p1", terminalId: "second", workspaceId: "w2" };
const wirePane = { pane_id: pane.paneId, terminal_id: pane.terminalId, workspace_id: pane.workspaceId, focused: false };
const shell = { shell_pid: 71, foreground_process_group_id: 71, foreground_processes: [{ pid: 71, name: "zsh" }] };
const recordId = "baa6859c-ff4a-4aa3-9fc7-6161243bff1e";
const savedSwitch = {
  id: "switch", sessionId: "conversation", state: "waiting", permissionMode: "default",
  home: { paneId: "previous-pane", terminalId: pane.terminalId, cwd: "/work" },
  process: { pid: 99999, startedAtMs: 1000 }, deadlineAtMs: 4_000_000_000_000,
} satisfies SavedSwitch;

async function world(context: test.TestContext, dead = false, two = false, gatewayMove?: FleetGatewayFollower) {
  const root = await mkdtemp(join(tmpdir(), "restored-workspaces-"));
  const path = join(root, "identities.json");
  const changes = { text: "hello$ ", children: false, tableUnread: false, processMissing: dead, finalPane: wirePane, lastPane: undefined as typeof wirePane | undefined,
    shellOffset: 1000, parentName: "herdr", finalWorkspace: { workspace_id: pane.workspaceId, label, pane_count: 1 }, finalAgent: false };
  const wallStart = Date.now();
  let wallNow = wallStart;
  context.mock.method(Date, "now", () => wallNow);
  const close: string[] = [];
  const diagnostics: string[] = [];
  let firstTexts = 0;
  let tables = 0;
  let processReads = 0;
  let textReplyAt: number | undefined;
  let startGate: { entered: () => void; release: Promise<void> } | undefined;
  let finalChecks = 0;
  let finalFinished = 0;
  let checkedPanes = 0;
  let inFinalCheck = false;
  let readGate: { final: boolean; entered: () => void; release: Promise<void> } | undefined;
  const decided = Promise.withResolvers<string>();
  const closed = Promise.withResolvers<void>();
  const source = { ...pane, ...(dead ? { restoreError: "Saved directory is unavailable" } : {}) };
  async function readPane(paneId: unknown) {
    if (readGate?.final === inFinalCheck) { readGate.entered(); await readGate.release; }
    if (paneId === other.paneId) return { pane: { pane_id: other.paneId, terminal_id: other.terminalId,
      workspace_id: other.workspaceId, focused: false } };
    if (inFinalCheck && ++checkedPanes > 1 && changes.lastPane !== undefined) return { pane: changes.lastPane };
    return { pane: { ...changes.finalPane, ...(dead ? { restore_error: source.restoreError, focused: true } : {}) } };
  }
  async function closePane(paneId: unknown, options: DaemonRequestOptions | undefined) {
    finalChecks += 1;
    checkedPanes = 0;
    inFinalCheck = true;
    try { await options?.beforeWrite?.(); } finally { inFinalCheck = false; finalFinished += 1; }
    assert.equal(options?.admission?.admit().kind, "ok");
    close.push(String(paneId));
    return {};
  }
  const work = connectorLists(path, {
    ...(gatewayMove === undefined ? {} : { gatewayMove }),
    startAttemptStateRoot: root,
    githubLaneReady: () => true,
    agentCliPresence: () => ({ claude: "present" }),
    corpusMcpFlags: async () => {
      if (startGate !== undefined) { startGate.entered(); await startGate.release; }
      return { accepted: false, reason: "Fixture stops before writing the launch" };
    },
    processTable: { platform: "posix", identityPlatform: "mac", maxBufferBytes: 100_000,
      read: (): Promise<ProcessTableRead> => {
        tables += 1;
        if (changes.tableUnread) return Promise.resolve({ kind: "failed", reason: "spawn", detail: "unread", durationMs: 0 });
        const row = (pid: number, parentPid: number, offset: number, basename: string): ProcessTableRow =>
          ({ kind: "valid", pid, parentPid, startedAtMs: wallStart + offset, state: "S", basename });
        return Promise.resolve({ kind: "ok", durationMs: 0, rows: [row(70, 60, 0, changes.parentName), row(71, 70, changes.shellOffset, "zsh"),
          ...(two ? [row(81, 70, 1000, "zsh")] : []),
          ...(changes.children ? [row(72, 71, 2000, "sleep")] : [])] });
      } },
    onDiagnostic: (message) => {
      if (!message.startsWith("restored workspace ")) return;
      diagnostics.push(message);
      decided.resolve(message);
      if (message.includes(" closed (")) closed.resolve();
    },
    daemonClient: { request: async (_node, method, params, _expected, options) => {
      switch (method) {
        case "workspace.create":
          assert.equal(options?.admission?.admit().kind, "ok");
          return { workspace: changes.finalWorkspace, root_pane: wirePane };
        case "workspace.list": return { workspaces: [
          inFinalCheck ? changes.finalWorkspace : { workspace_id: pane.workspaceId, label, pane_count: 1 },
          ...(two ? [{ workspace_id: other.workspaceId, label, pane_count: 1 }] : []),
        ] };
        case "pane.get": return await readPane(params.pane_id);
        case "agent.list": return { agents: changes.finalAgent ? [{ ...wirePane, agent: "claude", agent_status: "working" }] : [] };
        case "pane.process_info":
          processReads += 1;
          if (changes.processMissing) throw new HerdrDaemonResponseError("pane_not_found", "gone");
          return { process_info: params.pane_id === other.paneId
            ? { shell_pid: 81, foreground_process_group_id: 81, foreground_processes: [{ pid: 81, name: "zsh" }] } : shell };
        case "pane.read":
          assert.equal(params.source, "recent_unwrapped");
          if (!inFinalCheck) firstTexts += 1;
          if (textReplyAt !== undefined) wallNow = wallStart + textReplyAt;
          return { read: { text: changes.text } };
        case "pane.close": return await closePane(params.pane_id, options);
        default: throw new Error(`Unexpected request ${method}`);
      }
    } },
  });
  work.sockets.latest().receive(serializeFrame({ type: "connector.fence", nodeId: "gateway", fence: 0 }));
  context.after(async () => { await work.connector.stop(); await rm(root, { recursive: true, force: true }); });
  async function tick(age: number, visible = true) {
    work.state.now = age;
    wallNow = wallStart + age;
    await work.list([], visible ? two ? [source, other] : [source] : []);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  async function baseline() {
    await tick(32_000);
    await tick(34_000);
    assert.equal(firstTexts, two ? 4 : 2, "two separate lists read the same first text");
  }
  async function saveRecord(fields: Partial<AgentIdentityRecord>) {
    await writeFile(path, JSON.stringify({ version: 1, records: { [recordId]: { herdrSession: "default",
      agentKind: "claude", tuple: { agent: "claude", source: "herdr:claude", kind: "id", value: "conversation" }, ...fields } } }));
  }
  async function resume(withFolder = true) {
    return await work.connector.resumeInPane({ type: "session.resume", kind: "claude", name: "worker",
      paneId: pane.paneId, terminalId: pane.terminalId, ...(withFolder ? { cwd: "/work" } : {}), sessionId: "conversation" });
  }
  async function action(action: "workspace.create" | "agent.start" | "agent.start.attempt", payload: object) {
    const socket = work.sockets.latest();
    const requestId = `cleanup-test-${action}`;
    socket.receive(serializeFrame({ type: "connector.action.request", requestId, nodeId: "gateway", fence: 0, daemonGeneration: 1,
      budgetMs: 10_000, action, payload } as Parameters<typeof serializeFrame>[0]));
    while (!context.signal.aborted) {
      const reply = socket.sent.map(frame => parseConnectorFrame(frame)).find(frame => frame.type === "connector.action.reply" && frame.requestId === requestId);
      if (reply?.type === "connector.action.reply") return reply;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    throw new Error(`No reply to ${action}`);
  }
  function pausePaneRead(final = true) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    readGate = { final, entered: entered.resolve, release: release.promise };
    return { entered: entered.promise, release: release.resolve };
  }
  function pauseStart() {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    startGate = { entered: entered.resolve, release: release.promise };
    return { entered: entered.promise, release: release.resolve };
  }
  async function waitForFinal(count: number) {
    while (finalFinished < count) {
      context.signal.throwIfAborted();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return { changes, close, diagnostics, waitForFinal, get tables() { return tables; }, get processReads() { return processReads; },
    get firstTexts() { return firstTexts; }, set textReplyAt(age: number) { textReplyAt = age; }, pauseStart,
    get finalChecks() { return finalChecks; }, decided: decided.promise, closed: closed.promise, path, tick, baseline, saveRecord, action, resume, pausePaneRead };
}

void test("a fresh connector list closes an unchanged restored shell once", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  await run.baseline();
  await run.tick(9 * 60_000);
  assert.deepEqual(run.close, []);
  await run.tick(11 * 60_000);
  assert.match(await run.decided, /closed \(unchanged restored shell\)/u);
  await run.tick(12 * 60_000);
  assert.deepEqual(run.close, [pane.paneId]);
  assert.equal(run.diagnostics.length, 1);
});

const holds = [
  ["a draft typed after the reference", "text changed", (run) => { run.changes.text += "typed"; }],
  ["missing text", "text unreadable", (run) => { run.changes.text = ""; }],
  ["a child", "shell has a child", (run) => { run.changes.children = true; }],
  ["an unreadable process table", "process table unreadable", (run) => { run.changes.tableUnread = true; }],
  ["a replaced terminal", "pane changed", (run) => { run.changes.finalPane = { ...wirePane, terminal_id: "replaced" }; }],
  ["a changed workspace label", "workspace changed", (run) => { run.changes.finalWorkspace.label = `cairn-spawn ${"8".repeat(32)}`; }],
  ["focus acquired during the check", "pane focused", (run) => { run.changes.lastPane = { ...wirePane, focused: true }; }],
  ["a split workspace", "workspace changed", (run) => { run.changes.finalWorkspace.pane_count = 2; }],
  ["a live agent", "agent present", (run) => { run.changes.finalAgent = true; }],
  ["a saved switch home", "saved permission switch", (run) => run.saveRecord({ switch: savedSwitch })],
  ["a saved switch pane ID and a new terminal", "saved permission switch", (run) => run.saveRecord({
    switch: { ...savedSwitch, home: { ...savedSwitch.home, paneId: pane.paneId, terminalId: "old-terminal" } },
  })],
  ["a shell born over ten seconds after Herdr", "shell not restored", (run) => { run.changes.shellOffset = 10_001; }],
  ["a shell whose parent is another program", "shell not restored", (run) => { run.changes.parentName = "other"; }],
  ["a restore mark", "restore mark", (run) => run.saveRecord({ lastBoundPaneId: pane.paneId, attached: { cwd: "/work" } })],
  ["a Muse launch pane", "Muse launch pane", (run) => run.saveRecord({ agentKind: "muse", launchPaneId: pane.paneId })],
  ["an unreadable identity store", "identity store unreadable", async (run) => { await writeFile(run.path, "{"); }],
] satisfies readonly (readonly [string, string, (run: Awaited<ReturnType<typeof world>>) => unknown])[];

for (const [state, reason, change] of holds) {
  void test(`the final connector check keeps a restored pane with ${state}`, { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
    const run = await world(context);
    await run.baseline();
    await Promise.resolve(change(run));
    await run.tick(11 * 60_000);
    assert.ok((await run.decided).endsWith(`kept (${reason})`));
    assert.deepEqual(run.close, []);
  });
}

void test("a focused pane keeps a draft that was typed before the reference", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  run.changes.text += "draft before first list";
  run.changes.finalPane = { ...wirePane, focused: true };
  await run.baseline();
  const tables = run.tables;
  await run.tick(11 * 60_000);
  assert.ok((await run.decided).endsWith("kept (pane focused)"));
  assert.equal(run.tables, tables, "focused pane does not read a process table");
  assert.deepEqual(run.close, []);
  await new Promise<void>((resolve) => setImmediate(resolve));
  run.changes.finalPane = wirePane;
  await run.tick(12 * 60_000);
  await run.closed;
  assert.deepEqual(run.close, [pane.paneId]);
  assert.equal(run.diagnostics.length, 2);
});

void test("the connector closes a dead restore only after its generation has been seen for ten minutes", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context, true);
  await run.tick(1_000);
  await run.tick(9 * 60_000);
  assert.deepEqual(run.close, []);
  await run.tick(11 * 60_000);
  assert.equal(run.finalChecks, 1, "dead pane reached the final check");
  assert.match(await run.decided, /closed \(dead restored pane\)/u);
  assert.deepEqual(run.close, [pane.paneId]);
});

void test("a pending start attempt holds the pane of this generation", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  const attemptId = "4db883db-99ec-420f-a991-2f96d64aa807";
  await run.baseline();
  const created = await run.action("workspace.create", { workingDirectory: "/work", label, attemptId, profile: null });
  assert.equal(created.outcome, "ok", JSON.stringify(created));
  await run.tick(11 * 60_000);
  assert.ok((await run.decided).endsWith("kept (start attempt)"));
  assert.deepEqual(run.close, []);
});

void test("a start or resume cannot enter a pane during the final cleanup check", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  await run.baseline();
  const check = run.pausePaneRead();
  await run.tick(11 * 60_000);
  await check.entered;
  try {
    const start = await run.action("agent.start", { kind: "claude", name: "worker", paneId: pane.paneId, args: [] });
    assert.equal(start.outcome, "refused");
    assert.equal("reason" in start && start.reason.code, "busy");
    await assert.rejects(run.resume(), (error: unknown) => error instanceof LocalResumeRefusal && error.code === "busy");
    assert.deepEqual(run.close, []);
  } finally {
    check.release();
  }
  assert.match(await run.decided, /closed \(unchanged restored shell\)/u);
});

void test("later matching readings cannot replace the first text after a command", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  await run.tick(35_000);
  assert.equal(run.firstTexts, 1);
  run.changes.text += "\ncommand\nhello$ ";
  await run.tick(40_000);
  await run.tick(42_000);
  await run.tick(44_000);
  await run.tick(11 * 60_000);
  assert.equal(run.finalChecks, 0);
  assert.ok(run.diagnostics.some(line => line.endsWith("kept (text changed)")));
  assert.deepEqual(run.close, []);
});

void test("the first text is read no earlier than thirty seconds", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  await run.tick(29_999);
  assert.equal(run.firstTexts, 0);
  await run.tick(30_000);
  assert.equal(run.firstTexts, 1);
});

void test("a startup child that exits before the reading window does not hold the workspace", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  run.changes.children = true;
  await run.tick(5_000);
  assert.deepEqual(run.diagnostics, []);
  run.changes.children = false;
  await run.tick(35_000);
  await run.tick(37_000);
  assert.equal(run.firstTexts, 2);
  await run.tick(11 * 60_000);
  assert.match(await run.decided, /closed \(unchanged restored shell\)/u);
  assert.deepEqual(run.close, [pane.paneId]);
});

void test("a child seen during the reading window keeps the workspace after the child exits", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  run.changes.children = true;
  await run.tick(5_000);
  run.changes.children = false;
  await run.tick(35_000);
  assert.equal(run.firstTexts, 1);
  run.changes.children = true;
  await run.tick(40_000);
  assert.equal(run.firstTexts, 1);
  assert.match(await run.decided, /kept \(shell has a child\)/u);
  run.changes.children = false;
  await run.tick(42_000);
  await run.tick(11 * 60_000);
  assert.equal(run.firstTexts, 1);
  assert.equal(run.finalChecks, 0);
});

void test("one process table tells the server age until the reading window opens", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  await run.tick(5_000);
  assert.equal(run.tables, 1);
  await run.tick(7_000);
  await run.tick(29_999);
  assert.equal(run.tables, 1);
  assert.equal(run.firstTexts, 0);
  await run.tick(30_000);
  assert.equal(run.tables, 2);
  assert.equal(run.firstTexts, 1);
});

for (const [title, alreadyConnected] of [
  ["a pane first seen at sixty seconds cannot establish a reference", true],
  ["a fresh connector at sixty seconds cannot establish a reference", false],
] as const) {
  void test(title, { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
    const run = await world(context);
    if (alreadyConnected) await run.tick(35_000, false);
    run.changes.text += "\ncommand ran\nhello$ ";
    await run.tick(60_000);
    await run.tick(62_000);
    await run.tick(11 * 60_000);
    assert.equal(run.finalChecks, 0);
    assert.equal(run.firstTexts, 0);
  });
}

void test("a confirmation received after two minutes cannot make a pane due", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  await run.tick(45_000);
  assert.equal(run.firstTexts, 1);
  run.textReplyAt = 120_001;
  await run.tick(119_999);
  assert.equal(run.firstTexts, 2);
  await run.tick(11 * 60_000);
  assert.equal(run.finalChecks, 0);
});

void test("a connector discovering an old server reads just one process table", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context, false, true);
  await run.tick(130_000);
  await run.tick(132_000);
  await run.tick(11 * 60_000);
  assert.equal(run.tables, 1);
  assert.equal(run.processReads, 1);
  assert.equal(run.firstTexts, 0);
});

void test("an unchanged restored shell stays after the hour expires", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  await run.baseline();
  await run.tick(61 * 60_000);
  assert.ok((await run.decided).endsWith("kept (outside cleanup window)"));
  assert.deepEqual(run.close, []);
});

void test("one connector list can close only one restored workspace", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context, false, true);
  await run.baseline();
  await run.tick(11 * 60_000);
  await run.closed;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(run.finalChecks, 1);
  assert.deepEqual(run.close, [pane.paneId]);
});

void test("restore error alone cannot close a pane with readable process info", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context, true);
  await run.tick(1_000);
  run.changes.processMissing = false;
  await run.tick(11 * 60_000);
  assert.ok((await run.decided).endsWith("kept (process not confirmed dead)"));
  assert.deepEqual(run.close, []);
});

void test("a resume reading its folder holds the workspace before the cleanup check", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  await run.baseline();
  const preflight = run.pausePaneRead(false);
  const refused = assert.rejects(run.resume(false), LocalResumeRefusal);
  try {
    await preflight.entered;
    await run.tick(11 * 60_000);
    assert.ok((await run.decided).endsWith("kept (start or resume running)"));
    assert.deepEqual(run.close, []);
  } finally {
    preflight.release();
    await refused;
  }
});

void test("a running agent start holds a restored workspace before the cleanup check", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  await run.baseline();
  const start = run.pauseStart();
  const action = run.action("agent.start", { kind: "claude", name: "worker", paneId: pane.paneId, args: [] });
  try {
    await Promise.race([start.entered, action.then(reply => assert.fail(`Start refused before the gate: ${JSON.stringify(reply)}`))]);
    await run.tick(11 * 60_000);
    assert.ok((await run.decided).endsWith("kept (start or resume running)"));
    assert.deepEqual(run.close, []);
  } finally {
    start.release();
    await action;
  }
});

void test("an unreadable process table is retried only while the reference is under an hour old", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  await run.baseline();
  run.changes.tableUnread = true;
  await run.tick(11 * 60_000);
  assert.ok((await run.decided).endsWith("kept (process table unreadable)"));
  await new Promise<void>((resolve) => setImmediate(resolve));
  await run.tick(59 * 60_000);
  await run.waitForFinal(2);
  const tables = run.tables;
  await run.tick(61 * 60_000);
  assert.equal(run.finalChecks, 2);
  assert.equal(run.tables, tables);
  assert.deepEqual(run.close, []);
});

void test("one early reading alone cannot make a live pane due", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const run = await world(context);
  await run.tick(35_000);
  assert.equal(run.firstTexts, 1);
  const tables = run.tables;
  await run.tick(11 * 60_000);
  assert.equal(run.finalChecks, 0);
  assert.equal(run.tables, tables);
  assert.deepEqual(run.close, []);
});

void test("a running start or resume holds \"heard\" back until it settles", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  // No record file and no route: only the count of running starts is under test.
  const follower = new FleetGatewayFollower({ route: undefined, recordPath: join(tmpdir(), "cairn-no-fleet-mode"), onDiagnostic: () => undefined });
  type World = Awaited<ReturnType<typeof world>>;
  for (const begin of [
    (run: World) => ({ gate: run.pauseStart(), started: run.action("agent.start", { kind: "claude", name: "worker", paneId: pane.paneId, args: [] }) }),
    (run: World) => ({ gate: run.pausePaneRead(false), started: assert.rejects(run.resume(false), LocalResumeRefusal) }),
  ]) {
    const run = await world(context, false, false, follower);
    await run.baseline();
    const { gate, started } = begin(run);
    await gate.entered;
    follower.hostMove(true);
    assert.equal(follower.moveHeard(), false);
    gate.release();
    await started;
    assert.equal(follower.moveHeard(), true);
    follower.hostMove(false);
  }
});
