#!/usr/bin/env node
/*
 * The real deadline controller with a stepped scheduler, over a witness worker, holding a stand-in
 * run lock. Arguments: the mode (`witness-ignores-term` or `all-exit-on-term`), the control file,
 * the log file. Every group signal is logged synchronously before it is sent, so the log survives the
 * controller's own SIGKILL.
 */
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runDeadlineController, RUN_DEADLINE_MILLISECONDS, TERMINATION_GRACE_MILLISECONDS } from "../../src/backup/deadline-controller.ts";
import { isWorkerMessage, liveGroupMembers } from "../../src/backup/processes.ts";
import { fileSteppedScheduler } from "./stepped-scheduler.mts";

const [mode = "", controlPath = "", logPath = ""] = process.argv.slice(2);
const workerScript = fileURLToPath(new URL("./witness-worker.mts", import.meta.url));

await runDeadlineController({
  deadlineMilliseconds: RUN_DEADLINE_MILLISECONDS,
  graceMilliseconds: TERMINATION_GRACE_MILLISECONDS,
  scheduleAfter: fileSteppedScheduler(controlPath, logPath),
  ignoreTermination: () => process.on("SIGTERM", () => undefined),
  takeRunLock: () => Promise.resolve({ kind: "held", lock: { release: () => appendFileSync(logPath, "lock-released\n") } }),
  print: (line) => appendFileSync(logPath, `print ${line}\n`),
  signalOwnGroup: (signal) => {
    appendFileSync(logPath, `signal ${signal} ${String(-process.pid)}\n`);
    process.kill(-process.pid, signal);
  },
  forwardStep: (step) => appendFileSync(logPath, `step ${step}\n`),
  groupHasOtherMembers: () => (liveGroupMembers(process.pid, [process.pid]) ?? [0]).length > 0,
  startWorker: () => {
    const child = spawn(process.execPath, [workerScript, mode, logPath], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    return {
      onMessage: (listener) => child.on("message", (message: unknown) => {
        if (isWorkerMessage(message)) listener(message);
      }),
      onExit: (listener) => child.on("exit", (code) => {
        appendFileSync(logPath, `worker-exited ${String(code)}\n`);
        listener(code);
      }),
    };
  },
  exit: (code) => {
    appendFileSync(logPath, `controller-exit ${String(code)}\n`);
    process.exit(code);
  },
});
