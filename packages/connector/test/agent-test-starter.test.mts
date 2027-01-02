import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { isProcessAlive, runAgentTestStarter } from "../src/agent-test/starter.ts";

void test("starter ends a process that ignores SIGTERM at the time limit", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "cairn-starter-timeout-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidPath = join(dir, "pid");
  const script = `require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); process.on("SIGTERM", () => {}); setInterval(() => undefined, 60000);`;
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const result = await runAgentTestStarter({
    command: process.execPath,
    args: ["-e", script],
    cwd: dir,
    env,
    timeoutMs: process.platform === "win32" ? 2_000 : 120,
    graceMs: 50,
    ownerPid: process.pid,
    ownerPollMs: 500,
    resultPath: join(dir, "result.json"),
  }, { stdio: "ignore", pipeStdio: false });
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
      const stopped = new Promise<{ workerExit: undefined; cleanup: true; receipt: undefined; failure: undefined }>((resolve) => {
        options.signal.addEventListener("abort", () => {
          aborted = true;
          stdout.end();
          stderr.end();
          resolve({ workerExit: undefined, cleanup: true, receipt: undefined, failure: undefined });
        }, { once: true });
      });
      ownerAlive = false;
      return { stdin, stdout, stderr, started: new Promise(() => undefined), channel: undefined, exited: stopped, stop: () => undefined };
    },
  });
  assert.equal(aborted, true);
  assert.equal(winResult.reason, "owner-gone");
});
