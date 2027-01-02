import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import { AgentTestJournal, removeAgentTestRunDir } from "../src/agent-test/journal.ts";

const deadline = () => Deadline.after(5_000, monotonicNowMs);
const emptyDaemon = { request: () => Promise.resolve({ workspaces: [], panes: [] }) };

function tempDir(context: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeDaemon(state: {
  workspaces: Array<Record<string, unknown>>;
  panes: Array<Record<string, unknown>>;
  onCreate?: (params: Readonly<Record<string, unknown>>) => Promise<Record<string, unknown>>;
  onClose?: (workspaceId: string) => Promise<Record<string, unknown>>;
}) {
  const closed: string[] = [];
  const daemon = {
    request: (method: string, params: Readonly<Record<string, unknown>>) => {
      if (method === "workspace.list") {
        return Promise.resolve({ workspaces: state.workspaces });
      }
      if (method === "pane.list") {
        return Promise.resolve({ panes: state.panes });
      }
      if (method === "workspace.create" && state.onCreate !== undefined) {
        return state.onCreate(params);
      }
      if (method === "workspace.close") {
        const workspaceId = String(params.workspace_id);
        if (state.onClose !== undefined) {
          return state.onClose(workspaceId);
        }
        closed.push(workspaceId);
        return Promise.resolve({ type: "ok" });
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  };
  return { daemon, closed };
}

void test("journal writes before open, refuses a workspace with a foreign pane, and deletes only inside runs root", async (context) => {
  const stateRoot = tempDir(context, "cairn-agent-journal-");
  const outsideDir = tempDir(context, "cairn-agent-outside-");
  const journal = new AgentTestJournal({ stateRoot });
  const foreignRunDir = join(journal.runsRoot, "run-foreign");
  const swappedRunDir = join(journal.runsRoot, "run-swapped");
  const cleanRunDir = join(journal.runsRoot, "run-clean");
  const symlinkRunDir = join(journal.runsRoot, "run-link");
  for (const folder of [foreignRunDir, swappedRunDir, cleanRunDir]) {
    mkdirSync(folder, { recursive: true });
  }
  symlinkSync(outsideDir, symlinkRunDir);

  const foreignLabel = journal.recordBeforeOpen("run-foreign", foreignRunDir);
  journal.recordOpened("run-foreign", { workspaceId: "ws-foreign", paneId: "pane-test-1", terminalId: "term-test-1" });
  const swappedLabel = journal.recordBeforeOpen("run-swapped", swappedRunDir);
  journal.recordOpened("run-swapped", { workspaceId: "ws-swapped", paneId: "pane-test-swapped", terminalId: "term-test-swapped" });
  const cleanLabel = journal.recordBeforeOpen("run-clean", cleanRunDir);
  journal.recordOpened("run-clean", { workspaceId: "ws-clean", paneId: "pane-test-2", terminalId: "term-test-2" });

  let recordedBeforeCreate = false;
  const { daemon, closed } = fakeDaemon({
    workspaces: [
      { workspace_id: "ws-foreign", label: foreignLabel, pane_count: 2 },
      { workspace_id: "ws-swapped", label: swappedLabel, pane_count: 1 },
      { workspace_id: "ws-clean", label: cleanLabel, pane_count: 1 },
    ],
    panes: [
      { workspace_id: "ws-foreign", pane_id: "pane-test-1", terminal_id: "term-test-1" },
      { workspace_id: "ws-foreign", pane_id: "pane-user", terminal_id: "term-user" },
      { workspace_id: "ws-swapped", pane_id: "pane-other", terminal_id: "term-other" },
      { workspace_id: "ws-clean", pane_id: "pane-test-2", terminal_id: "term-test-2" },
    ],
    onCreate: () => {
      recordedBeforeCreate = journal.read().some((entry) => entry.runId === "run-new");
      return Promise.resolve({ workspace: { workspace_id: "ws-new" }, root_pane: { pane_id: "pane-new", terminal_id: "term-new" } });
    },
  });

  // A fresh journal instance models a restarted connector recovering runs left by an earlier process.
  await new AgentTestJournal({ stateRoot }).recover(daemon, 1, deadline());
  assert.deepEqual(closed, ["ws-clean"]);
  assert.equal(existsSync(cleanRunDir), false);
  assert.equal(existsSync(foreignRunDir), true);
  assert.equal(existsSync(swappedRunDir), true);
  assert.equal(removeAgentTestRunDir(journal.runsRoot, outsideDir), "refused");
  assert.equal(removeAgentTestRunDir(journal.runsRoot, journal.runsRoot), "refused");
  assert.equal(removeAgentTestRunDir(journal.runsRoot, symlinkRunDir), "refused");
  assert.equal(existsSync(outsideDir), true);

  const newRunDir = join(journal.runsRoot, "run-new");
  const opened = await journal.openTerminal(daemon, { runId: "run-new", runDir: newRunDir, cwd: newRunDir, generation: 1, deadline: deadline() });
  assert.equal(recordedBeforeCreate, true);
  assert.equal(existsSync(newRunDir), true);
  assert.deepEqual(opened, { workspaceId: "ws-new", paneId: "pane-new", terminalId: "term-new" });
});

void test("sweep skips a live run before and after open while the run cleans itself up by id", async (context) => {
  const stateRoot = tempDir(context, "cairn-agent-live-sweep-");
  const journal = new AgentTestJournal({ stateRoot });
  const liveRunDir = join(journal.runsRoot, "run-live");
  mkdirSync(liveRunDir, { recursive: true });
  const liveLabel = journal.recordBeforeOpen("run-live", liveRunDir);
  const state = { workspaces: [] as Array<Record<string, unknown>>, panes: [] as Array<Record<string, unknown>> };
  const { daemon, closed } = fakeDaemon(state);

  await journal.recover(daemon, 1, deadline());
  assert.equal(existsSync(liveRunDir), true);
  assert.equal(journal.read().length, 1);

  state.workspaces.push({ workspace_id: "ws-live", label: liveLabel, pane_count: 1 });
  state.panes.push({ workspace_id: "ws-live", pane_id: "pane-live", terminal_id: "term-live" });
  journal.recordOpened("run-live", { workspaceId: "ws-live", paneId: "pane-live", terminalId: "term-live" });
  await journal.recover(daemon, 1, deadline());
  assert.deepEqual(closed, []);
  assert.equal(existsSync(liveRunDir), true);

  await journal.recover(daemon, 1, deadline(), "run-live");
  assert.deepEqual(closed, ["ws-live"]);
  assert.equal(existsSync(liveRunDir), false);
  assert.equal(journal.read().length, 0);
});

void test("folder deletion error keeps the record until the retry limit while refused paths drop", async (context) => {
  const stateRoot = tempDir(context, "cairn-agent-folder-retry-");
  const diagnostics: string[] = [];
  const busyDir = join(stateRoot, "agent-tests", "runs", "run-busy");
  const journalPath = join(stateRoot, "agent-tests", "journal.json");
  mkdirSync(dirname(journalPath), { recursive: true });
  writeFileSync(journalPath, JSON.stringify({
    runs: [
      { runId: "run-busy", label: "cairn-agent-test-run-busy-1", runDir: busyDir, workspaceId: "ws-gone-1", closeFailures: 0, missingSweeps: 0 },
      { runId: "run-refused", label: "cairn-agent-test-run-refused-2", runDir: join(stateRoot, "outside"), workspaceId: "ws-gone-2", closeFailures: 0, missingSweeps: 0 },
    ],
  }));
  const journal = new AgentTestJournal({
    stateRoot,
    onDiagnostic: (message) => diagnostics.push(message),
    removeDir: (root, target) => target === busyDir ? "failed" : removeAgentTestRunDir(root, target),
  });

  await journal.recover(emptyDaemon, 1, deadline());
  assert.deepEqual(journal.read().map((entry) => [entry.runId, entry.closeFailures]), [["run-busy", 1]]);
  await journal.recover(emptyDaemon, 1, deadline());
  assert.deepEqual(journal.read().map((entry) => [entry.runId, entry.closeFailures]), [["run-busy", 2]]);
  await journal.recover(emptyDaemon, 1, deadline());
  assert.deepEqual(journal.read(), []);
  assert.ok(diagnostics.some((line) => line.includes("gave up") && line.includes(busyDir)));
});

void test("unreadable journal is set aside before writing and a failed save never throws out of recover", async (context) => {
  const stateRoot = tempDir(context, "cairn-agent-corrupt-");
  const diagnostics: string[] = [];
  const journal = new AgentTestJournal({ stateRoot, onDiagnostic: (message) => diagnostics.push(message) });
  mkdirSync(dirname(journal.journalPath), { recursive: true });
  writeFileSync(journal.journalPath, "{not-valid-json");

  await journal.recover(emptyDaemon, 1, deadline());
  assert.equal(readFileSync(journal.journalPath, "utf8"), "{not-valid-json");

  const freshDir = join(journal.runsRoot, "run-fresh");
  mkdirSync(freshDir, { recursive: true });
  journal.recordBeforeOpen("run-fresh", freshDir);
  const backups = readdirSync(dirname(journal.journalPath)).filter((name) => name.startsWith("journal.json.corrupt-"));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(dirname(journal.journalPath), backups[0]!), "utf8"), "{not-valid-json");

  // A directory at the temp save path forces writeFileSync to fail with EISDIR on every platform.
  mkdirSync(`${journal.journalPath}.${process.pid}.tmp`, { recursive: true });
  await assert.doesNotReject(() => new AgentTestJournal({ stateRoot, onDiagnostic: (message) => diagnostics.push(message) }).recover(emptyDaemon, 1, deadline()));
  assert.ok(diagnostics.some((line) => line.includes("could not write")));
});

void test("record and folder stay on foreign pane, rename, and repeated close failures until the terminal is gone", async (context) => {
  const stateRoot = tempDir(context, "cairn-agent-keep-open-");
  const diagnostics: string[] = [];
  const seed = new AgentTestJournal({ stateRoot });
  const foreignDir = join(seed.runsRoot, "run-foreign");
  const renamedDir = join(seed.runsRoot, "run-renamed");
  const stuckDir = join(seed.runsRoot, "run-stuck");
  for (const folder of [foreignDir, renamedDir, stuckDir]) {
    mkdirSync(folder, { recursive: true });
  }
  const foreignLabel = seed.recordBeforeOpen("run-foreign", foreignDir);
  seed.recordOpened("run-foreign", { workspaceId: "ws-foreign", paneId: "ws-foreign:p1", terminalId: "term-f1" });
  seed.recordBeforeOpen("run-renamed", renamedDir);
  seed.recordOpened("run-renamed", { workspaceId: "ws-renamed", paneId: "ws-renamed:p1", terminalId: "term-r1" });
  const stuckLabel = seed.recordBeforeOpen("run-stuck", stuckDir);
  seed.recordOpened("run-stuck", { workspaceId: "ws-stuck", paneId: "ws-stuck:p1", terminalId: "term-s1" });

  let allowStuckClose = false;
  const state = {
    workspaces: [
      { workspace_id: "ws-foreign", label: foreignLabel, pane_count: 2 },
      { workspace_id: "ws-renamed", label: "person renamed workspace", pane_count: 1 },
      { workspace_id: "ws-stuck", label: stuckLabel, pane_count: 1 },
    ],
    panes: [
      { workspace_id: "ws-foreign", pane_id: "ws-foreign:p1", terminal_id: "term-f1" },
      { workspace_id: "ws-foreign", pane_id: "ws-foreign:p2", terminal_id: "term-person" },
      { workspace_id: "ws-renamed", pane_id: "ws-renamed:p1", terminal_id: "term-r1" },
      { workspace_id: "ws-stuck", pane_id: "ws-stuck:p1", terminal_id: "term-s1" },
    ],
    onClose: (workspaceId: string) => {
      if (workspaceId !== "ws-stuck" || !allowStuckClose) {
        return Promise.reject(new Error("busy"));
      }
      state.workspaces = state.workspaces.filter((ws) => ws.workspace_id !== "ws-stuck");
      state.panes = state.panes.filter((pane) => pane.workspace_id !== "ws-stuck");
      return Promise.resolve({ type: "ok" });
    },
  };
  const { daemon } = fakeDaemon(state);

  const sweeper = new AgentTestJournal({ stateRoot, onDiagnostic: (message) => diagnostics.push(message) });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await sweeper.recover(daemon, 1, deadline());
  }
  assert.deepEqual(sweeper.read().map((entry) => entry.runId), ["run-foreign", "run-renamed", "run-stuck"]);
  assert.equal(existsSync(foreignDir), true);
  assert.equal(existsSync(renamedDir), true);
  assert.equal(existsSync(stuckDir), true);
  assert.ok(diagnostics.some((line) => line.includes("foreign pane")));
  assert.ok(diagnostics.some((line) => line.includes("was renamed")));
  assert.ok(diagnostics.some((line) => line.includes("failed")));

  allowStuckClose = true;
  await sweeper.recover(daemon, 1, deadline());
  assert.deepEqual(sweeper.read().map((entry) => entry.runId), ["run-foreign", "run-renamed"]);
  assert.equal(existsSync(stuckDir), false);
});

void test("openTerminal records before creating the folder and drops a workspace-less record only after two misses", async (context) => {
  const stateRoot = tempDir(context, "cairn-agent-preopen-");
  const journal = new AgentTestJournal({ stateRoot });
  const runDir = join(journal.runsRoot, "run-timed-out");
  let sawRecordAndFolderBeforeCreate = false;
  let createdLabel = "";

  const { daemon } = fakeDaemon({
    workspaces: [],
    panes: [],
    onCreate: (params) => {
      createdLabel = String(params.label);
      const record = journal.read().find((entry) => entry.runId === "run-timed-out");
      sawRecordAndFolderBeforeCreate = record !== undefined && record.label === createdLabel && existsSync(runDir);
      return Promise.reject(new Error("create timed out"));
    },
  });
  await assert.rejects(() => journal.openTerminal(daemon, { runId: "run-timed-out", runDir, cwd: runDir, generation: 1, deadline: deadline() }), /create timed out/u);
  assert.equal(sawRecordAndFolderBeforeCreate, true);
  assert.match(createdLabel, /^cairn-agent-test-run-timed-out-[0-9a-f]{32}$/u);

  const sweeper = new AgentTestJournal({ stateRoot });
  await sweeper.recover(emptyDaemon, 1, deadline());
  assert.equal(sweeper.read().length, 1);
  assert.equal(sweeper.read()[0]?.missingSweeps, 1);
  assert.equal(existsSync(runDir), true);

  await sweeper.recover(emptyDaemon, 1, deadline());
  assert.equal(sweeper.read().length, 0);
  assert.equal(existsSync(runDir), false);
});

void test("journal closes its own workspace after a Herdr restart changes terminalId", async (context) => {
  const stateRoot = tempDir(context, "cairn-agent-restart-");
  const seed = new AgentTestJournal({ stateRoot });
  const runDir = join(seed.runsRoot, "run-restarted");
  mkdirSync(runDir, { recursive: true });
  const label = seed.recordBeforeOpen("run-restarted", runDir);
  seed.recordOpened("run-restarted", { workspaceId: "ws-restart", paneId: "ws-restart:p1", terminalId: "term-before-restart" });

  const { daemon, closed } = fakeDaemon({
    workspaces: [{ workspace_id: "ws-restart", label, pane_count: 1 }],
    panes: [{ workspace_id: "ws-restart", pane_id: "ws-restart:p1", terminal_id: "term-after-restart" }],
  });
  const sweeper = new AgentTestJournal({ stateRoot });
  await sweeper.recover(daemon, 2, deadline());
  assert.deepEqual(closed, ["ws-restart"]);
  assert.equal(existsSync(runDir), false);
  assert.equal(sweeper.read().length, 0);
});
