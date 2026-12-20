import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { test } from "node:test";
import { shellFixture } from "./test-fixtures/bootstrap/shell-fixture.mts";
import { SCRIPT_TEST_HANG_CEILING_MILLISECONDS } from "./test-hang-ceiling.mts";

function fixture(context: { after(cleanup: () => void): void; signal: AbortSignal }) {
  const { root, tools, source, env: shellEnv } = shellFixture(context,
    "#!/bin/sh\nif [ \"$1\" = --version ]; then echo v22.23.4; exit; fi\nprintf '%s' \"$PPID\" > \"$READY\"\n[ -z \"$HOLD\" ] || read signal < \"$RELEASE_FIFO\"\n");
  const ready = join(root, "ready");
  const fifo = join(root, "release");
  const lock = join(tools, "bootstrap.lock");
  const env = { ...shellEnv, READY: ready, RELEASE_FIFO: fifo };
  const run = (extra = {}, detached = false) => spawn("/bin/sh", [join(source, "install.sh")], { env: { ...env, ...extra }, detached, stdio: ["ignore", "pipe", "pipe"] });
  // fs.watch on macOS can miss a write made before its stream starts, so poll for the file (CAI-3843).
  const waitForReady = async () => {
    while (!existsSync(ready)) {
      context.signal.throwIfAborted();
      await new Promise<void>((turn) => setImmediate(turn));
    }
  };
  return { root, tools, lock, ready, fifo, run, waitForReady };
}

const HANG = { timeout: SCRIPT_TEST_HANG_CEILING_MILLISECONDS, skip: process.platform !== "darwin" };

void test("macOS bootstrap lock records its shell owner and refuses a live owner", HANG, async (context) => {
  const state = fixture(context);
  spawnSync("mkfifo", [state.fifo]);
  const owner = state.run({ HOLD: "1" }, true);
  context.after(() => { if (owner.exitCode === null) process.kill(-owner.pid!, "SIGKILL"); });
  await state.waitForReady();
  assert.equal(readFileSync(join(state.lock, "pid"), "utf8").trim(), String(owner.pid));
  const contender = state.run();
  const output = await new Promise<string>((done) => { let text = ""; contender.stdout?.on("data", (part) => { text += part; }); contender.stderr?.on("data", (part) => { text += part; }); contender.once("close", () => done(text)); });
  assert.notEqual(contender.exitCode, 0);
  assert.ok(output.includes(state.lock), output);
  writeFileSync(state.fifo, "release");
  await once(owner, "close");
});


void test("macOS bootstrap lock recovers after SIGKILL", HANG, async (context) => {
  const state = fixture(context);
  spawnSync("mkfifo", [state.fifo]);
  const owner = state.run({ HOLD: "1" }, true);
  await state.waitForReady();
  process.kill(-owner.pid!, "SIGKILL");
  await once(owner, "close");
  assert.equal(readFileSync(join(state.lock, "pid"), "utf8").trim(), String(owner.pid));
  rmSync(state.ready, { force: true });
  const attempt = state.run();
  let output = "";
  attempt.stderr?.on("data", (part) => { output += part; });
  const [code] = await once(attempt, "close") as [number];
  assert.equal(code, 0, output);
  assert.equal(existsSync(join(state.lock, "pid")), false);
});
