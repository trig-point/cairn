#!/usr/bin/env node
import assert from "node:assert/strict";
import  { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Processes, WORK_CEILING_MS } from "../support/processes.mts";






for (const expired of [false, true]) {
  void test(`teardown finds an unsampled setsid grandchild with ${expired ? "expired" : "active"} work signal`, async () => {
    const signal = AbortSignal.timeout(WORK_CEILING_MS);
    const home = await mkdtemp("/tmp/cj-tree-");
    const work = new AbortController();
    const processes = new Processes(work.signal);
    let pid: number | undefined;
    try {
      const child = processes.start(process.execPath, [fileURLToPath(new URL("../support/tree-fixture.mts", import.meta.url))], { HOME: home, XDG_CONFIG_HOME: join(home, "c"), XDG_STATE_HOME: join(home, "s") }, true);
      const [message] = await once(child, "message", { signal }) as [{ leaf: number }];
      pid = message.leaf;
      const exited = once(child, "exit", { signal });
      child.send("exit");
      await exited;
      const { stdout } = await promisify(execFile)("ps", ["-p", String(pid), "-o", "ppid=,pgid="], { signal, windowsHide: true });
      const [parent, group] = stdout.trim().split(/\s+/u).map(Number);
      assert.notEqual(parent, child.pid, "The grandchild must outlive its parent");
      assert.equal(group, pid, "Detached launch must create a separate session and process group");
      if (expired) work.abort(new Error("Work aborted before teardown"));
      await processes.close();
      const remaining = await processes.capture(processes.cleanupSignal());
      assert.equal(remaining.some((row) => row.pid === pid && !row.state.startsWith("Z")), false, "A reparented setsid descendant must not survive teardown");
      assert.ok(processes.known.has(pid), "Environment inventory must find the grandchild across sessions");
    } finally {
      await processes.close();
      await rm(home, { recursive: true, force: true });
    }
  });
}

void test("a process with piped stdin receives input and is cleaned up", async () => {
  const signal = AbortSignal.timeout(WORK_CEILING_MS);
  const home = await mkdtemp("/tmp/cj-stdin-");
  const processes = new Processes(signal);
  try {
    const child = processes.start(process.execPath, ["-e", 'process.stdin.once("data", data => process.send({received: data.toString()}))'], { HOME: home, XDG_CONFIG_HOME: join(home, "c"), XDG_STATE_HOME: join(home, "s") }, true, true);
    assert.ok(child.stdin?.writable, "Piped stdin must be writable");
    const received = once(child, "message", { signal });
    child.stdin.write("journey stdin marker");
    assert.deepEqual((await received)[0], { received: "journey stdin marker" });
    await processes.close();
    const inventory = await processes.capture(processes.cleanupSignal());
    assert.equal(inventory.some(row => row.pid === child.pid && !row.state.startsWith("Z")), false, "The stdin child must not survive cleanup");
    assert.equal(processes.cleanupVerified, true);
  } finally {
    await processes.close();
    await rm(home, { recursive: true, force: true });
  }
});
