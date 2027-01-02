import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import { AgentTestJournal, agentTestLabel, removeAgentTestRunDir } from "../src/agent-test/journal.ts";

const deadline = () => Deadline.after(5_000, monotonicNowMs);
const emptyDaemon = { request: () => Promise.resolve({ workspaces: [], panes: [] }) };

function tempDir(context: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

void test("journal writes before open, refuses a workspace with a foreign pane, and deletes only inside runs root", async (context) => {
  const stateRoot = tempDir(context, "cairn-agent-journal-");
  const outsideDir = tempDir(context, "cairn-agent-outside-");
  const journal = new AgentTestJournal({ stateRoot });
  const foreignRunDir = join(journal.runsRoot, "run-foreign");
  const swappedRunDir = join(journal.runsRoot, "run-swapped");
  const cleanRunDir = join(journal.runsRoot, "run-clean");
  const symlinkRunDir = join(journal.runsRoot, "run-link");
  for (const folder of [foreignRunDir, swappedRunDir, cleanRunDir]) mkdirSync(folder, { recursive: true });
  symlinkSync(outsideDir, symlinkRunDir);

  let recordedBeforeCreate = false;
  const closedWorkspaces: string[] = [];
  const workspaces = [
    { workspace_id: "ws-foreign", label: agentTestLabel("run-foreign"), pane_count: 2 },
    { workspace_id: "ws-swapped", label: agentTestLabel("run-swapped"), pane_count: 1 },
    { workspace_id: "ws-clean", label: agentTestLabel("run-clean"), pane_count: 1 },
  ];
  const panes = [
    { workspace_id: "ws-foreign", pane_id: "pane-test-1", terminal_id: "term-test-1" },
    { workspace_id: "ws-foreign", pane_id: "pane-user", terminal_id: "term-user" },
    { workspace_id: "ws-swapped", pane_id: "pane-other", terminal_id: "term-other" },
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

  const recordOpenedRun = (runId: string, dir: string, workspaceId: string, paneId: string, terminalId: string) => {
    journal.recordBeforeOpen(runId, dir);
    journal.recordOpened(runId, { workspaceId, paneId, terminalId });
  };
  recordOpenedRun("run-foreign", foreignRunDir, "ws-foreign", "pane-test-1", "term-test-1");
  recordOpenedRun("run-swapped", swappedRunDir, "ws-swapped", "pane-test-swapped", "term-test-swapped");
  recordOpenedRun("run-clean", cleanRunDir, "ws-clean", "pane-test-2", "term-test-2");

  // A fresh journal instance models a restarted connector recovering runs left by an earlier process.
  await new AgentTestJournal({ stateRoot }).recover(daemon, 1, deadline());
  assert.deepEqual(closedWorkspaces, ["ws-clean"]);
  assert.equal(existsSync(cleanRunDir), false);
  assert.equal(removeAgentTestRunDir(journal.runsRoot, outsideDir), "refused");
  assert.equal(removeAgentTestRunDir(journal.runsRoot, journal.runsRoot), "refused");
  assert.equal(removeAgentTestRunDir(journal.runsRoot, symlinkRunDir), "refused");
  assert.equal(existsSync(outsideDir), true);

  const newRunDir = join(journal.runsRoot, "run-new");
  mkdirSync(newRunDir, { recursive: true });
  const opened = await journal.openTerminal(daemon, { runId: "run-new", runDir: newRunDir, cwd: newRunDir, generation: 1, deadline: deadline() });
  assert.equal(recordedBeforeCreate, true);
  assert.deepEqual(opened, { workspaceId: "ws-new", paneId: "pane-new", terminalId: "term-new" });
});

void test("sweep skips a live run before and after open while the run cleans itself up by id", async (context) => {
  const stateRoot = tempDir(context, "cairn-agent-live-sweep-");
  const journal = new AgentTestJournal({ stateRoot });
  const liveRunDir = join(journal.runsRoot, "run-live");
  mkdirSync(liveRunDir, { recursive: true });
  const closedWorkspaces: string[] = [];
  let createdWorkspace = false;
  const daemon = {
    request: (method: string, params: Readonly<Record<string, unknown>>) => {
      if (method === "workspace.list") return Promise.resolve({ workspaces: createdWorkspace ? [{ workspace_id: "ws-live", label: agentTestLabel("run-live"), pane_count: 1 }] : [] });
      if (method === "pane.list") return Promise.resolve({ panes: createdWorkspace ? [{ workspace_id: "ws-live", pane_id: "pane-live", terminal_id: "term-live" }] : [] });
      if (method === "workspace.close") {
        closedWorkspaces.push(String(params.workspace_id));
        return Promise.resolve({ type: "ok" });
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    },
  };

  journal.recordBeforeOpen("run-live", liveRunDir);
  await journal.recover(daemon, 1, deadline());
  assert.equal(existsSync(liveRunDir), true);
  assert.equal(journal.read().length, 1);

  createdWorkspace = true;
  journal.recordOpened("run-live", { workspaceId: "ws-live", paneId: "pane-live", terminalId: "term-live" });
  await journal.recover(daemon, 1, deadline());
  assert.deepEqual(closedWorkspaces, []);
  assert.equal(existsSync(liveRunDir), true);

  await journal.recover(daemon, 1, deadline(), "run-live");
  assert.deepEqual(closedWorkspaces, ["ws-live"]);
  assert.equal(existsSync(liveRunDir), false);
  assert.equal(journal.read().length, 0);
});

void test("folder deletion error keeps the record until the retry limit while refused paths drop", async (context) => {
  const stateRoot = tempDir(context, "cairn-agent-folder-retry-");
  const diagnostics: string[] = [];
  const busyDir = join(stateRoot, "agent-tests", "runs", "run-busy");
  const journalPath = join(stateRoot, "agent-tests", "journal.json");
  mkdirSync(dirname(journalPath), { recursive: true });
  writeFileSync(journalPath, JSON.stringify({ runs: [{ runId: "run-busy", runDir: busyDir, closeFailures: 0 }, { runId: "run-refused", runDir: join(stateRoot, "outside"), closeFailures: 0 }] }));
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
