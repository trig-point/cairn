import assert from "node:assert/strict";
import test from "node:test";
import { restartRun } from "../smoke/plain-terminal-herdr-restart.mts";
import { runLive } from "../smoke/plain-terminal-live.mts";

void test("the restart run refuses without its flag and a matching hostname", async () => {
  let loaded = 0;
  const load = (): Promise<never> => { loaded += 1; return Promise.reject(new Error("harness loaded")); };
  for (const argv of [[], ["--test-machine"], ["--test-machine", "other-machine"], ["this-machine"]]) {
    assert.equal(await restartRun(argv, "this-machine", "linux", load), 2, argv.join(" "));
  }
  const named = ["--test-machine", "this-machine"];
  // The loader rejects, so a run that reaches it is reported as -1 rather than a throw.
  assert.equal(await restartRun(named, "this-machine", "win32", load).catch(() => -1), 2, "Windows");
  assert.equal(loaded, 0);
  await assert.rejects(restartRun(named, "this-machine", "linux", load), /harness loaded/u);
});

void test("the live run closes its own workspace when a check fails", async () => {
  const closed: unknown[] = [];
  const printed: string[] = [];
  let stopped = false;
  const harness = {
    nodeId: "node-a",
    action: (name: string) => Promise.resolve(name === "terminal.open"
      ? { outcome: "ok", result: { workspaceId: "mine", paneId: "pane-t", terminalId: "term-a" } }
      : { outcome: "ok", result: { terminals: [], panes: [] } }),
    observe: () => Promise.reject(new Error("stream lost")),
    daemonClient: { request: (_node: string, method: string, params: { workspace_id?: string }) => {
      if (method === "workspace.close") closed.push(params.workspace_id);
      return Promise.resolve({ workspaces: [{ workspace_id: "mine" }, { workspace_id: "someone-else" }] });
    } },
    stop: () => { stopped = true; return Promise.resolve(); },
  } as unknown as Parameters<typeof runLive>[0];
  await assert.rejects(runLive(harness, (text) => printed.push(text)), /stream lost/u);
  assert.ok(printed.some((line) => line.startsWith("FAIL terminal.list")), printed.join(""));
  assert.deepEqual([closed, stopped], [["mine"], true]);
});
