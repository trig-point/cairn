import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import { AgentTestJournal, agentTestLabel, removeAgentTestRunDir } from "../src/agent-test/journal.ts";

void test("journal writes before open, refuses a workspace with a foreign pane, and deletes only inside runs root", async (context) => {
  const stateRoot = mkdtempSync(join(tmpdir(), "cairn-agent-journal-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "cairn-agent-outside-"));
  context.after(() => {
    rmSync(stateRoot, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });
  const journal = new AgentTestJournal({ stateRoot });
  const foreignRunDir = join(journal.runsRoot, "run-foreign");
  const swappedRunDir = join(journal.runsRoot, "run-swapped");
  const cleanRunDir = join(journal.runsRoot, "run-clean");
  const symlinkRunDir = join(journal.runsRoot, "run-link");
  mkdirSync(foreignRunDir, { recursive: true });
  mkdirSync(swappedRunDir, { recursive: true });
  mkdirSync(cleanRunDir, { recursive: true });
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

  journal.recordBeforeOpen("run-foreign", foreignRunDir);
  journal.recordOpened("run-foreign", { workspaceId: "ws-foreign", paneId: "pane-test-1", terminalId: "term-test-1" });
  journal.recordBeforeOpen("run-swapped", swappedRunDir);
  journal.recordOpened("run-swapped", { workspaceId: "ws-swapped", paneId: "pane-test-swapped", terminalId: "term-test-swapped" });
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
  const opened = await journal.openTerminal(daemon, {
    runId: "run-new",
    runDir: newRunDir,
    cwd: newRunDir,
    generation: 1,
    deadline: Deadline.after(5_000, monotonicNowMs),
  });
  assert.equal(recordedBeforeCreate, true);
  assert.deepEqual(opened, { workspaceId: "ws-new", paneId: "pane-new", terminalId: "term-new" });
});
