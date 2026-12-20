#!/usr/bin/env node
/*
 * A worker that starts a grandchild witness and then waits to be signalled. In
 * `witness-ignores-term` the witness ignores SIGTERM, so only the grace SIGKILL can end it; in
 * `all-exit-on-term` it exits on SIGTERM like the worker. Mode `complete` exits 0 at once;
 * `complete-leaving-member` exits 0 once its witness has started, leaving the witness in the group.
 */
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";

const [mode = "", logPath = ""] = process.argv.slice(2);

if (mode === "complete") {
  process.send?.({ kind: "step", step: "done" });
  process.disconnect?.();
} else {
  const handler = mode === "witness-ignores-term" ? `process.on("SIGTERM", () => fs.appendFileSync(log, "witness-got-term\\n"));` : "";
  const witnessCode = `const fs = require("node:fs"); const log = process.argv[1]; ${handler} fs.appendFileSync(log, "witness " + process.pid + "\\n"); setInterval(() => {}, 1 << 30);`;
  const witness = spawn(process.execPath, ["-e", witnessCode, logPath], { stdio: "ignore" });
  appendFileSync(logPath, `worker ${String(process.pid)}\n`);
  if (mode === "complete-leaving-member") {
    appendFileSync(logPath, `member ${String(witness.pid)}\n`);
    witness.unref();
    process.send?.({ kind: "step", step: "done" });
    process.disconnect?.();
  } else {
    process.send?.({ kind: "step", step: "push" });
    setInterval(() => undefined, 1 << 30);
  }
}
