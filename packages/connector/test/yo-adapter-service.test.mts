import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { closeSync } from "node:fs";
import { test } from "node:test";

import { HANG_CEILING_MS, SteppedClock } from "./fixtures/yo-adapter/test-support.mts";
import { GATEWAY_UNAVAILABLE } from "../src/yo-adapter/request-policy.ts";
import { serve } from "../src/yo-adapter/service.ts";

if (process.send) {
  const mode = process.argv[2];
  const clock = new SteppedClock();
  const released = once(process, "message").then(() => {
    if (mode !== "ceiling") return;
    clock.step(4_999);
    process.send!("before-ceiling");
    clock.step(1);
    process.send!("missed-ceiling");
  });
  await serve(() => ({
    async start() {
      if (mode === "stdout") { closeSync(1); throw GATEWAY_UNAVAILABLE; }
      process.send!("ready");
    },
    async stop() {
      process.send!("draining");
      if (mode === "drain") { await released; process.send!("drained"); }
    },
  }), { clock, async emit() {
    if (mode === "ceiling") { await released; return new Promise<never>(() => {}); }
    return { kind: "disabled" };
  } });
} else {
  for (const [mode, expected] of [["stdout", []], ["ceiling", ["ready", "draining", "before-ceiling"]], ["drain", ["ready", "draining", "drained"]]] as const) {
    test(`service regression: ${mode}`, { timeout: HANG_CEILING_MS }, async (context) => {
      const child = fork(import.meta.filename, [mode], { execArgv: [], stdio: ["ignore", "ignore", "pipe", "ipc"] });
      context.after(() => { child.kill("SIGKILL"); });
      const stderr = child.stderr!.setEncoding("utf8").toArray();
      const closed = once(child, "close");
      const messages: string[] = [];
      child.on("message", (message: string) => {
        messages.push(message);
        if (message === "ready") child.kill("SIGTERM");
        if (message === "draining") child.send("release");
        if (message === "missed-ceiling") child.kill("SIGKILL");
      });
      assert.deepEqual(await closed, [mode === "stdout" ? 69 : 0, null]);
      assert.deepEqual(messages, [...expected]);
      assert.equal((await stderr).join(""), mode === "stdout" ? "review-adapter: gateway-unavailable\n" : "");
    });
  }
}
