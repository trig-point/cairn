import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import type { Readable } from "node:stream";

import { resolveCommandLaunch } from "./command-launch.mts";
import {
  installedTaskLedger,
  PRE_PUSH_WORKLOAD_HANG_CEILING_MILLISECONDS,
  signalExitCode,
  startedInPlace,
} from "./ledger-workload.mts";

const STDOUT_DRAIN_MILLISECONDS = 1_000;
const START_CHECK_MILLISECONDS = 100;
const CALLER_CHECK_MILLISECONDS = 1_000;

// cmd.exe would put `task-ledger` a level below the hook, where it outlives a killed hook.
function nodeBehindShim(shim: string): { command: string; args: string[] } | undefined {
  const line = /^"([^"]*node(?:\.exe)?)"((?: --[^\s"]+)*) "([^"]+\.[cm]?[jt]s)" %\*\s*$/imu.exec(readFileSync(shim, "utf8"));
  return line === null ? undefined : { command: line[1]!, args: [...line[2]!.split(" ").filter(Boolean), line[3]!] };
}

// The hook runs in the repository's folder, where a bare name could find a file first.
const systemProgram = (name: string): string | undefined => {
  const root = process.env["SystemRoot"];
  return root ? win32.join(root, "System32", name) : undefined;
};

// Git outlives no notice here and `sh` waits on: only WMI names `sh`'s parent without another PowerShell start.
function parentOf(pid: number, folder: string): number | undefined {
  const script = join(folder, "parent.js");
  const scriptRunner = systemProgram("cscript.exe");
  writeFileSync(script, 'var rows = new Enumerator(GetObject("winmgmts:").ExecQuery("SELECT ParentProcessId FROM Win32_Process WHERE ProcessId=" + WScript.Arguments(0)));\nif (!rows.atEnd()) WScript.Echo(rows.item().ParentProcessId);\n');
  const found = scriptRunner === undefined ? 0
    : Number(spawnSync(scriptRunner, ["//nologo", "//E:JScript", script, String(pid)], { encoding: "utf8", timeout: 10_000, windowsHide: true }).stdout);
  if (found > 0) return found;
  process.stderr.write("pre-push: cannot find git's process; a killed git will not end this check\n");
  return undefined;
}

const running = (pid: number): boolean => {
  try { return process.kill(pid, 0); }
  catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    // EPERM is a process this user may not signal, so one that is there.
    if (code === "EPERM") return true;
    throw error;
  }
};

/** The hook's parent, `sh` and `git`: the check is for nobody once one of them ends. */
function pushProcesses(environment: NodeJS.ProcessEnv, folder: string): number[] {
  const shell = Number(environment["CAIRN_PUSH_CALLER"]);
  if (!(shell > 1)) return [process.ppid];
  return [process.ppid, shell, parentOf(shell, folder)].filter((pid) => pid !== undefined);
}

/** The pre-push check on native Windows: one place in the machine's line when `task-ledger` is installed. */
export async function runWindowsGate(
  argumentsList: readonly string[],
  environment: NodeJS.ProcessEnv,
  observeStdout: (output: Readable) => void,
  ceilingMilliseconds = PRE_PUSH_WORKLOAD_HANG_CEILING_MILLISECONDS,
): Promise<number> {
  const ledger = installedTaskLedger(environment, process.cwd());
  if (ledger === undefined) process.stderr.write("pre-push: task-ledger not installed; running without a slot\n");
  const inPlace = ledger === undefined ? undefined : startedInPlace("pnpm", argumentsList);
  const run = inPlace === undefined ? [] : ["run", "--kind", "gate", "--label", "pre-push", "--", ...inPlace.workload];
  const direct = inPlace === undefined ? undefined : nodeBehindShim(ledger!);
  const launch = direct !== undefined ? { command: direct.command, args: [...direct.args, ...run], shell: false }
    : resolveCommandLaunch(ledger ?? "pnpm", inPlace === undefined ? argumentsList : run, process.platform, environment);
  const askers = inPlace === undefined ? [] : pushProcesses(environment, dirname(inPlace.mark));
  const child = spawn(launch.command, launch.args, {
    env: ledger === undefined ? { ...environment, CAIRN_HEAVY_NOTICED: "1" } : environment,
    shell: launch.shell,
    stdio: ["ignore", "pipe", "inherit"],
    windowsHide: true,
  });
  observeStdout(child.stdout);
  let deadline: NodeJS.Timeout | undefined;
  let started: NodeJS.Timeout | undefined;
  let drain: NodeJS.Timeout | undefined;
  let watch: NodeJS.Timeout | undefined;
  const exitCode = await new Promise<number>((resolve, reject) => {
    const end = (reason: string): void => {
      reject(new Error(reason));
      // The whole tree, for a `task-ledger` behind cmd.exe; its job then takes the check with it.
      const taskkill = inPlace === undefined ? undefined : systemProgram("taskkill.exe");
      if (taskkill === undefined) child.kill();
      else spawnSync(taskkill, ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true });
    };
    const arm = (): void => { deadline = setTimeout(end, ceilingMilliseconds, "Turbo exceeded the pre-push hang ceiling"); };
    if (askers.length > 0) watch = setInterval(() => {
      if (!askers.every(running)) end("the push that asked for this check has ended");
    }, CALLER_CHECK_MILLISECONDS);
    if (inPlace === undefined) arm();
    // Waiting in line is not the check hanging: the ceiling counts from the command's start.
    else started = setInterval(() => {
      if (!existsSync(inPlace.mark)) return;
      clearInterval(started);
      arm();
    }, START_CHECK_MILLISECONDS);
    child.once("error", reject);
    child.once("exit", () => {
      // Its number is free again from here, so nothing may end a tree by it.
      clearTimeout(deadline);
      clearInterval(started);
      clearInterval(watch);
      // A descendant can keep the pipe open after the child exits.
      drain = setTimeout(() => reject(new Error("Turbo stdout stayed open after exit")), STDOUT_DRAIN_MILLISECONDS);
    });
    child.once("close", (status, signal) => resolve(signal === null ? status ?? 1 : signalExitCode(signal)));
  }).finally(() => {
    clearTimeout(deadline);
    clearInterval(started);
    clearTimeout(drain);
    clearInterval(watch);
    inPlace?.remove();
    child.stdout.destroy();
    child.unref();
  });
  // 75 is `run` saying the check never started; its own line above says why.
  if (exitCode !== 0) process.stderr.write(exitCode === 75 ? "pre-push gate did not start\n" : "pre-push gate failed\n");
  return exitCode;
}
