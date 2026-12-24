import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { closeSync } from "node:fs";
import { test } from "node:test";

import { HANG_CEILING_MS, SteppedClock } from "./fixtures/yo-adapter/test-support.mts";
import { GATEWAY_UNAVAILABLE } from "../src/yo-adapter/request-policy.ts";
import { STOP_MILLISECONDS } from "../src/yo-adapter/adapter.ts";
import { serve } from "../src/yo-adapter/service.ts";

if (process.send) {
  const mode = process.argv[2];
  const clock = new SteppedClock();
  const released = once(process, "message").then(() => {
    if (mode !== "deadline") return;
    clock.step(STOP_MILLISECONDS - 1);
    process.send!("before-deadline");
    clock.step(1);
    process.send!("missed-deadline");
  });
  await serve(() => ({
    start() {
      if (mode === "stdout") { closeSync(1); return Promise.reject(GATEWAY_UNAVAILABLE); }
      process.send!("ready");
      return Promise.resolve();
    },
    async stop() {
      process.send!("draining");
      if (mode === "drain") { await released; process.send!("drained"); }
      if (mode === "deadline") return new Promise<never>(() => {});
    },
  }), { clock });
} else {
  for (const [mode, expected] of [["stdout", []], ["deadline", ["ready", "draining", "before-deadline"]], ["drain", ["ready", "draining", "drained"]]] as const) {
    void test(`service regression: ${mode}`, { timeout: HANG_CEILING_MS, skip: process.platform === "win32" }, async (context) => {
      const child = fork(import.meta.filename, [mode], { execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"] });
      context.after(() => { child.kill("SIGKILL"); });
      const stderr = child.stderr!.setEncoding("utf8").toArray();
      const closed = once(child, "close");
      const messages: string[] = [];
      child.on("message", (message: string) => {
        messages.push(message);
        if (message === "ready") child.kill("SIGTERM");
        if (message === "draining") child.send("release");
        if (message === "missed-deadline") child.kill("SIGKILL");
      });
      assert.deepEqual(await closed, [{ stdout: 69, deadline: 1, drain: 0 }[mode], null]);
      assert.deepEqual(messages, [...expected]);
      // The stop deadline's line goes to stdout, which the child ignores.
      assert.equal((await stderr).join(""), mode === "stdout" ? "review-adapter: gateway-unavailable\n" : "");
    });
  }
}
