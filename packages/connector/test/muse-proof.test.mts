import assert from "node:assert/strict";
import test from "node:test";

import { readPaneRunsMuse } from "../src/muse-proof.ts";
import type { ProcessTableRead } from "../src/process-table.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS as timeoutMs } from "./support/await-with-deadline.mts";

void test("a suspended Muse under the pane's shell counts, and an unread process table is no answer", { timeout: timeoutMs }, async () => {
  const table = (...rows: readonly (readonly [number, number, string])[]): (() => Promise<ProcessTableRead>) => () => Promise.resolve({
    kind: "ok", durationMs: 0,
    rows: rows.map(([pid, parentPid, basename]) => ({ kind: "unread" as const, pid, parentPid, basename, reason: "fixture" })),
  });
  const info = { shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [] };
  const runs = async (readProcesses: () => Promise<ProcessTableRead>) => await readPaneRunsMuse(info, readProcesses);
  assert.equal(await runs(table([100, 1, "zsh"], [101, 100, "bash"], [102, 101, "muse-bin-1.5.5-R11585.1"])), true);
  assert.equal(await runs(table([100, 1, "zsh"], [200, 1, "muse-bin-1.5.5-R11585.1"])), false, "another pane's Muse");
  assert.equal(await runs(table([1, 1, "launchd"])), undefined, "the shell is not listed");
  assert.equal(await runs(() => Promise.resolve({ kind: "failed", reason: "exit", detail: "ps failed", durationMs: 0 })), undefined);
  assert.equal(await readPaneRunsMuse({}, table([100, 1, "zsh"])), undefined, "no shell pid");
});
