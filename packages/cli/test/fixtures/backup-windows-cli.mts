#!/usr/bin/env node
/*
 * The real `cairn backup` on Windows (supervisor, launcher and worker) with smoke seams, driven by a
 * control file (CAIRN_TEST_CONTROL) and logging to a marker file (CAIRN_TEST_MARKER):
 * - the deadline, startup ceiling and numbered script graces fire only on their `fire ...` controls;
 * - CAIRN_TEST_LAUNCHER_PAUSE=before-join|after-join holds the launcher there until it is killed;
 * - CAIRN_TEST_KILL_GATE=1 holds the supervisor's kill of the launcher until `release kill`;
 * - CAIRN_TEST_STALL_TERMINATE=1 replaces the first terminate script after the launcher's exit with one
 *   that holds the job open until the supervisor kills it and starts another;
 * - CAIRN_TEST_STALL_BEFORE_HELLO=1 blocks the worker before it connects to the pipe;
 * - CAIRN_TEST_INBOX_HOOK=block starts a child that ignores every catchable signal and a detached
 *   orphaner whose detached grandchild outlives it, then never finishes the inbox step;
 *   =linger starts a detached child that lives until `release lingerer`, and the run carries on.
 * Each process re-enters this file, as `cairn` re-enters its bin.
 */
import { execFile, spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readRunJobAnswer, WINDOWS_ADD_TYPE_PRELUDE, type RunJobAnswer, type RunJobScript } from "@cairn/host-service";
import { runBackupCommand } from "../../src/backup/commands.ts";
import { RUN_DEADLINE_MILLISECONDS, TERMINATION_GRACE_MILLISECONDS } from "../../src/backup/deadline-controller.ts";
import type { Scheduler } from "../../src/backup/git.ts";
import { realScheduler } from "../../src/backup/processes.ts";
import type { WindowsRunPorts } from "../../src/backup/windows-processes.ts";
import { STARTUP_CEILING_MILLISECONDS, type ScriptProcess, type WindowsSupervisorPorts } from "../../src/backup/windows-supervisor.ts";

const control = process.env.CAIRN_TEST_CONTROL ?? "";
const marker = process.env.CAIRN_TEST_MARKER ?? "";
const nodeId = process.env.CAIRN_TEST_NODE_ID ?? "test-node";
const argumentList = process.argv.slice(3);
const log = (line: string): void => appendFileSync(marker, `${line}\n`);
const controlSays = (word: string): boolean => {
  try {
    return readFileSync(control, "utf8").includes(word);
  } catch {
    return false;
  }
};
/** Polls the control file; the spacing only paces the reads, and the test's hang ceiling bounds the wait. */
const whenControlSays = (word: string, action: () => void): void => {
  const timer = setInterval(() => {
    if (!controlSays(word)) return;
    clearInterval(timer);
    action();
  }, 20);
};

const IGNORER = `for (const name of ["SIGTERM", "SIGINT", "SIGBREAK", "SIGHUP"]) process.on(name, () => undefined); setInterval(() => undefined, 1 << 30);`;
const ORPHANER = `const { spawn } = require("node:child_process"); const leaf = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1 << 30)"], { detached: true, stdio: "ignore", windowsHide: true }); require("node:fs").appendFileSync(process.argv[1], "orphan " + leaf.pid + "\\n"); leaf.unref();`;
const LINGERER = `const fs = require("node:fs"); const timer = setInterval(() => { try { if (fs.readFileSync(process.argv[1], "utf8").includes("release lingerer")) { clearInterval(timer); } } catch {} }, 20);`;

function spawnLogged(role: string, code: string, argument: string, detached: boolean): void {
  const child = spawn(process.execPath, ["-e", code, argument], { detached, stdio: "ignore", windowsHide: true });
  log(`${role} ${String(child.pid)}`);
  child.unref();
}

function inboxHook(): Promise<void> {
  const hook = process.env.CAIRN_TEST_INBOX_HOOK;
  log(`worker ${String(process.pid)}`);
  if (hook === "block") {
    spawnLogged("ignorer", IGNORER, "", false);
    spawnLogged("orphaner", ORPHANER, marker, true);
    log("blocked inbox");
    return new Promise(() => undefined);
  }
  if (hook === "linger") spawnLogged("lingerer", LINGERER, control, true);
  return Promise.resolve();
}

let scriptGrace = 0;
// Step deadlines so native tool startup cannot decide the test result.
const steppedScheduler: Scheduler = (delay, callback) => {
  const name = delay === RUN_DEADLINE_MILLISECONDS ? "deadline"
    : delay === STARTUP_CEILING_MILLISECONDS ? "startup"
    : delay === TERMINATION_GRACE_MILLISECONDS ? `script grace ${++scriptGrace}` : undefined;
  if (name === undefined) return realScheduler(delay, callback);
  if (delay === TERMINATION_GRACE_MILLISECONDS) log(`armed ${name}`);
  let cancelled = false;
  const timer = setInterval(() => {
    if (cancelled || !controlSays(`fire ${name}`)) return;
    clearInterval(timer);
    log(`fired ${name}`);
    callback();
  }, 20);
  timer.unref();
  return () => {
    cancelled = true;
    clearInterval(timer);
  };
};

function stalledHolder(jobName: string): ScriptProcess {
  const script = `$ErrorActionPreference = 'Stop'
${WINDOWS_ADD_TYPE_PRELUDE}
Add-CairnType 'using System; using System.Runtime.InteropServices; public static class CairnStallHolder { [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern IntPtr OpenJobObject(uint access, bool inherit, string name); }'
$handle = [CairnStallHolder]::OpenJobObject(0x000C, $false, '${jobName}')
if ($handle -eq [IntPtr]::Zero) { throw 'Could not open the run job' }
[Console]::Out.WriteLine("stalled-holder opened " + $handle + " pid " + $PID)
([Threading.ManualResetEvent]::new($false)).WaitOne() | Out-Null`;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    windowsHide: true,
    stdio: ["ignore", "inherit", "inherit"],
  });
  return {
    finished: new Promise((settle) => child.on("close", () => settle({ kind: "failed", failure: { step: "terminate", message: "the stalled holder exited" } }))),
    kill: () => {
      log("stalled-holder killed");
      child.kill();
    },
  };
}

function failedCount(): ScriptProcess {
  let child: ReturnType<typeof execFile>;
  const finished = new Promise<RunJobAnswer>((settle) => {
    child = execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "exit 1"], { windowsHide: true, encoding: "utf8" }, (error, stdout, stderr) => {
      settle(readRunJobAnswer("count", { exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr }));
    });
  });
  return { finished, kill: () => child.kill() };
}

function wrapPorts(ports: WindowsRunPorts): WindowsSupervisorPorts {
  log(`job-name ${ports.jobName}`);
  const counts = new Map<RunJobScript, number>();
  let launcherExited = false;
  let stalledOnce = false;
  return {
    ...ports,
    scheduleAfter: steppedScheduler,
    takeRunLock: async () => {
      const attempt = await ports.takeRunLock();
      if (attempt.kind !== "held") {
        log(`lock ${attempt.kind}`);
        return attempt;
      }
      log("lock taken");
      return { kind: "held", lock: { release: () => {
        attempt.lock.release();
        log("lock released");
      } } };
    },
    startScript: (kind) => {
      const number = (counts.get(kind) ?? 0) + 1;
      counts.set(kind, number);
      const stall = kind === "terminate" && launcherExited && !stalledOnce && process.env.CAIRN_TEST_STALL_TERMINATE === "1";
      if (stall) stalledOnce = true;
      log(`script ${kind} ${String(number)} start${stall ? " (stalled holder)" : ""}`);
      const fail = kind === "count" && number === 1 && process.env.CAIRN_TEST_FAIL_FIRST_COUNT === "1";
      const script = stall ? stalledHolder(ports.jobName) : fail ? failedCount() : ports.startScript(kind);
      void script.finished.then((answer) =>
        log(`script ${kind} ${String(number)} answer ${answer.kind === "counted" ? `counted ${String(answer.active)}` : answer.kind === "failed" ? `failed ${answer.failure.message}` : answer.kind}`),
      );
      return script;
    },
    openChannel: async () => {
      const channel = await ports.openChannel();
      if ("failure" in channel) return channel;
      channel.onMessage((message) => log(`message ${message.kind}${"step" in message ? ` ${message.step}` : ""}${"code" in message ? ` ${String(message.code)}` : ""}`));
      return channel;
    },
    startLauncher: () => {
      const launcher = ports.startLauncher();
      log("launcher start");
      void launcher.exited.then((code) => {
        launcherExited = true;
        log(`launcher exit ${String(code)}`);
      });
      return {
        exited: launcher.exited,
        kill: () => {
          log("launcher kill requested");
          if (process.env.CAIRN_TEST_KILL_GATE !== "1") {
            launcher.kill();
            return;
          }
          whenControlSays("release kill", () => {
            log("launcher kill");
            launcher.kill();
          });
        },
      };
    },
    recordTimedOut: async (miss) => {
      log(`record ${miss}`);
      await ports.recordTimedOut(miss);
    },
  };
}

function launcherPauses() {
  const where = process.env.CAIRN_TEST_LAUNCHER_PAUSE;
  if (where !== "before-join" && where !== "after-join") return undefined;
  const lines = [
    `[Console]::Out.WriteLine('launcher paused ${where} ' + $PID)`,
    "([Threading.ManualResetEvent]::new($false)).WaitOne() | Out-Null",
  ];
  return where === "before-join" ? { beforeJoin: lines } : { afterJoin: lines };
}

if (argumentList[0] === "worker" && process.env.CAIRN_TEST_STALL_BEFORE_HELLO === "1") {
  log(`worker stalled before hello ${String(process.pid)}`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

const pauses = launcherPauses();
process.exitCode = await runBackupCommand(argumentList, {
  environment: process.env,
  platform: process.platform,
  wiring: { nodeProgram: process.execPath, nodeArguments: ["--disable-warning=ExperimentalWarning"], cliEntry: fileURLToPath(import.meta.url) },
  print: (line) => {
    log(`print ${line}`);
    process.stdout.write(`${line}\n`);
  },
  windowsRun: { wrapPorts, ...(pauses === undefined ? {} : { launcherPauses: pauses }) },
  worker: {
    readNodeIdentity: () => Promise.resolve({ nodeId, canonicalNodeId: nodeId }),
    classifyVisibility: () => Promise.resolve("private"),
    betweenInboxListings: inboxHook,
  },
});
