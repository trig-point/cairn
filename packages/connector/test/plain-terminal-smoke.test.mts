import assert from "node:assert/strict";
import test from "node:test";
import { restartRun } from "../smoke/plain-terminal-herdr-restart.mts";
import { runLive } from "../smoke/plain-terminal-live.mts";

void test("the restart run refuses without its flag and a matching hostname", async () => {
  let loaded = 0;
  const load = (): Promise<never> => { loaded += 1; return Promise.reject(new Error("harness loaded")); };
  for (const argv of [[], ["--test-machine"], ["--test-machine", "other-machine"], ["this-machine"], ["--test-machine", "this-machine", "--server-pid=123"]]) {
    assert.equal(await restartRun(argv, "this-machine", "linux", load), 2, argv.join(" "));
  }
  const named = ["--test-machine", "this-machine"];
  // The loader rejects, so a run that reaches it is reported as -1 rather than a throw.
  assert.equal(await restartRun(named, "this-machine", "win32", load).catch(() => -1), 2, "Windows");
  assert.equal(loaded, 0);
  await assert.rejects(restartRun(named, "this-machine", "linux", load), /harness loaded/u);
});

type Fault = "second-open" | "first-close" | "observe";

/** One pass through the live run against a terminal that fails at one place; every wait reads once. */
async function liveAgainst(fault: Fault) {
  const closed: unknown[] = [];
  const printed: string[] = [];
  let stopped = false;
  let opens = 0;
  let visibleReads = 0;
  const frame = { geometry: { width: 90 } };
  const stream = { failed: () => undefined, frames: () => [frame], resize: () => undefined,
    text: () => "\u001b[4;5Hecho\u001b[4;10Hcairn-typed\u001b[5;1H" };
  const act = (name: string, payload: { source?: string }) => {
    if (name === "terminal.open") {
      opens += 1;
      return opens > 1 && fault === "second-open" ? { outcome: "refused" }
        : { outcome: "ok", result: { workspaceId: `w-${opens}`, paneId: `p-${opens}`, terminalId: "term-a" } };
    }
    if (name === "pane.read" && payload.source === "visible") {
      visibleReads += 1;
      return visibleReads === 1 ? { outcome: "ok", result: { text: "cairn-kill" } } : { outcome: "refused" };
    }
    return { outcome: "ok", result: name === "pane.resize" ? { outcome: "reverted" } : { terminals: [], panes: [] } };
  };
  const harness = {
    nodeId: "node-a",
    action: (name: string, payload: { source?: string }) => Promise.resolve(act(name, payload)),
    observe: () => fault === "observe" ? Promise.reject(new Error("stream lost")) : Promise.resolve(stream),
    feed: () => [],
    daemonClient: { request: (_node: string, method: string, params: { workspace_id?: string }) => {
      if (method === "workspace.close") {
        if (fault === "first-close" && params.workspace_id === "w-1") return Promise.reject(new Error("close lost"));
        closed.push(params.workspace_id);
      }
      return Promise.resolve({ workspaces: [{ workspace_id: "w-1" }, { workspace_id: "w-2" }, { workspace_id: "someone-else" }] });
    } },
    stop: () => { stopped = true; return Promise.resolve(); },
  } as unknown as Parameters<typeof runLive>[0];
  const code = await runLive(harness, (text) => printed.push(text), async (read) => await read())
    .catch((error: unknown) => (error as Error).message);
  return { code, closed, stopped, output: printed.join("") };
}

void test("the live run closes its own workspace when a check fails", async () => {
  const unopened = await liveAgainst("second-open");
  for (const failed of ["exiting the shell", "Ctrl+L", "pane.resize", "the stream carries"]) {
    assert.match(unopened.output, new RegExp(`^FAIL ${failed.replace("+", "\\+")}`, "mu"), failed);
  }
  assert.deepEqual([unopened.code, unopened.closed, unopened.stopped], [1, ["w-1"], true]);

  const unclosed = await liveAgainst("first-close");
  assert.deepEqual([unclosed.code, unclosed.closed, unclosed.stopped], [1, ["w-2"], true]);
  assert.match(unclosed.output, /^FAIL workspace w-1 closed: left behind/mu);

  const thrown = await liveAgainst("observe");
  assert.deepEqual([thrown.code, thrown.closed, thrown.stopped], ["stream lost", ["w-1"], true]);
  assert.doesNotMatch(thrown.output, /ALL PASSED/u);
});
