#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { constants, homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, posix, win32 } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { resolveCommandLaunch } from "./command-launch.mts";
import { runProductionSupervisor, type GateSupervisorResult } from "./workload-supervisor.mts";

export const PRE_PUSH_WORKLOAD_HANG_CEILING_MILLISECONDS = 45 * 60 * 1_000;
export interface WorkloadResult {
  readonly exitCode: number;
  readonly signal: NodeJS.Signals | null;
  readonly usedLedger: boolean;
}

export function signalExitCode(signal: NodeJS.Signals): number {
  const signalNumber = constants.signals[signal];
  return signalNumber === undefined ? 1 : 128 + signalNumber;
}

export function taskLedgerCandidates(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cwd: string,
): readonly string[] {
  const variable = (name: string): string | undefined => {
    const key = Object.keys(environment).find((entry) => entry.toUpperCase() === name);
    return key === undefined ? undefined : environment[key];
  };
  const paths = platform === "win32" ? win32 : posix;
  const extensions = platform === "win32"
    ? (variable("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((entry) => entry.startsWith(".") && entry.length > 1)
    : [""];
  return (variable("PATH") ?? "").split(paths.delimiter).filter((entry) => entry.length > 0)
    .map((entry) => platform === "win32" && entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry)
    .filter((entry) => entry.length > 0)
    .flatMap((directory) => extensions.map((extension) => paths.resolve(cwd, directory, `task-ledger${extension}`)));
}

export function resolveTaskLedger(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cwd: string,
  executables: ReadonlySet<string>,
): string | undefined {
  return taskLedgerCandidates(environment, platform, cwd).find((candidate) => executables.has(candidate));
}

export function installedTaskLedger(inherited: NodeJS.ProcessEnv, cwd: string): string | undefined {
  // A shell without the user's local bin folder on PATH must still wait in line.
  const pathName = Object.keys(inherited).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const fallback = join(inherited.HOME || homedir(), ".local", "bin");
  const environment = { ...inherited, [pathName]: [inherited[pathName], fallback].filter(Boolean).join(delimiter) };
  const executables = new Set(taskLedgerCandidates(environment, process.platform, cwd).filter((candidate) => {
    try { accessSync(candidate, fsConstants.X_OK); return statSync(candidate).isFile(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "EACCES" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
      throw error;
    }
  }));
  return resolveTaskLedger(environment, process.platform, cwd, executables);
}

const CALLER_CHECK_MILLISECONDS = 1_000;
// A clock step on Linux moves the start time `ps` prints, so only a larger difference is another process.
const SAME_START_MILLISECONDS = 5_000;

/** When the process started, "gone", or undefined when `ps` could not tell, which proves nothing. */
function lookAt(pid: number): number | "gone" | undefined {
  const result = spawnSync("ps", ["-o", "stat=,lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, windowsHide: true });
  if (result.status === 1 && result.stdout.trim() === "" && result.stderr.trim() === "") return "gone";
  if (result.status !== 0) return undefined;
  const [state = "", ...started] = result.stdout.trim().split(/\s+/u);
  if (state.startsWith("Z")) return "gone";
  const time = Date.parse(started.join(" "));
  return Number.isNaN(time) ? undefined : time;
}

/** Calls `gone` once the process that ran the hook has ended, so a dead push does not stay in line. */
function watchCaller(pid: number, gone: () => void): () => void {
  let began: number | undefined;
  const check = (): void => {
    const now = lookAt(pid);
    if (now === undefined) return;
    if (now !== "gone") {
      began ??= now;
      if (Math.abs(now - began) < SAME_START_MILLISECONDS) return;
    }
    clearInterval(timer);
    gone();
  };
  const timer = setInterval(check, CALLER_CHECK_MILLISECONDS);
  check();
  return () => clearInterval(timer);
}

/** The command behind a starter that writes `mark` once it runs inside its place. */
export function startedInPlace(command: string, argumentsList: readonly string[]) {
  const mark = join(mkdtempSync(join(tmpdir(), "cairn-push-")), "started");
  return {
    mark,
    workload: [process.execPath, fileURLToPath(import.meta.url), "--started", mark, command, ...argumentsList],
    remove: (): void => rmSync(dirname(mark), { recursive: true, force: true }),
  };
}

function reportResult(result: GateSupervisorResult, kind: "gate" | "mutation", label: string): number {
  if (result.terminal === "timedOut") {
    process.stderr.write(`${label}: workload exceeded ${PRE_PUSH_WORKLOAD_HANG_CEILING_MILLISECONDS} ms hang ceiling; the ${kind === "gate" ? "push" : "mutation run"} can be retried\n`);
    return 1;
  }
  if (result.workload.error !== undefined) {
    process.stderr.write(`${label}: ${kind} workload could not start: ${result.workload.error}\n`);
    return 1;
  }
  if (result.survivors.length > 0) {
    process.stderr.write(`${label}: ${kind} workload processes survived cleanup: ${result.survivors.map((member) => `pid=${member.pid} command=${member.command}`).join("; ")}\n`);
    return 1;
  }
  if (result.errors.length > 0 || result.terminal !== "completed") {
    process.stderr.write(`${label}: ${kind} supervisor errors: ${result.errors.join("; ")}\n`);
    return 1;
  }
  const exitCode = result.workload.signal === null ? result.workload.status ?? 1 : signalExitCode(result.workload.signal);
  if (kind === "gate" && exitCode !== 0) process.stderr.write(`pre-push gate failed${result.workload.signal === null ? "" : ` on signal ${result.workload.signal}`}\n`);
  return exitCode;
}

export async function runLedgerWorkload(
  kind: "gate" | "mutation",
  label: string,
  command: string,
  argumentsList: readonly string[],
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
  cleanup: () => void = () => undefined,
  observeStdout?: (output: Readable) => void,
): Promise<WorkloadResult> {
  const ledger = installedTaskLedger(environment, cwd);
  if (ledger === undefined) process.stderr.write(`${label}: task-ledger not installed; running without a slot\n`);
  const childEnvironment = ledger === undefined ? { ...environment, CAIRN_HEAVY_NOTICED: "1" } : environment;
  // `run` may wait in line, so a starter inside the place marks when the ceiling begins to count.
  const started = ledger === undefined || kind !== "gate" || process.platform === "win32" ? undefined
    : startedInPlace(command, argumentsList);
  const startMark = started?.mark;
  const removeMark = (): void => started?.remove();
  const inPlace = started?.workload ?? [command, ...argumentsList];
  const workload = ledger === undefined ? inPlace
    : [ledger, "run", "--kind", kind, "--label", label, "--", ...inPlace];
  const request = JSON.stringify({ workload, kind, cwd, startMark });
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), request], {
    cwd,
    env: childEnvironment,
    detached: true,
    stdio: ["pipe", observeStdout === undefined ? "inherit" : "pipe", "inherit", "pipe"],
    windowsHide: true,
  });
  child.stdin?.on("error", () => undefined);
  if (child.stdout !== null) observeStdout?.(child.stdout);
  let resultText = "";
  const resultPipe = child.stdio[3];
  if (resultPipe === null || resultPipe === undefined || !("setEncoding" in resultPipe)) throw new Error("supervisor result pipe is missing");
  resultPipe.setEncoding("utf8").on("data", (chunk: string) => { resultText += chunk; });
  const cleanAndExit = (signal: NodeJS.Signals): void => {
    try { removeMark(); cleanup(); } finally {
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", terminate);
      process.removeListener("SIGHUP", hangup);
      process.kill(process.pid, signal);
    }
  };
  const interrupt = (): void => cleanAndExit("SIGINT");
  const terminate = (): void => cleanAndExit("SIGTERM");
  const hangup = (): void => cleanAndExit("SIGHUP");
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  process.once("SIGHUP", hangup);
  const caller = Number(environment.CAIRN_PUSH_CALLER);
  const unwatch = kind === "gate" && process.platform !== "win32" && caller > 1 ? watchCaller(caller, interrupt) : () => undefined;
  try {
    await new Promise<void>((resolveExit, rejectError) => {
      child.once("error", rejectError);
      child.once("close", (code) => code === 0 ? resolveExit() : rejectError(new Error(`gate supervisor exited ${String(code)}`)));
    });
    if (resultText.trim() === "") throw new Error("gate supervisor returned no result");
    const result = JSON.parse(resultText) as GateSupervisorResult;
    const exitCode = reportResult(result, kind, label);
    // The ledger has no signal field, so an encoded signal exit is treated as an interrupted run.
    const ledgerSignal = ledger === undefined ? undefined
      : Object.entries(constants.signals).find((entry) => result.workload.status === 128 + entry[1])?.[0] as NodeJS.Signals | undefined;
    return { exitCode, signal: result.workload.signal ?? ledgerSignal ?? null, usedLedger: ledger !== undefined };
  } finally {
    unwatch();
    removeMark();
    child.stdin?.end();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    process.removeListener("SIGHUP", hangup);
  }
}

async function startCommand(mark: string, command: string, argumentsList: readonly string[]): Promise<void> {
  try {
    writeFileSync(mark, "", { flag: "wx" });
  } catch (error) {
    // Unmarked, the command would run without a ceiling.
    process.stderr.write(`pre-push: cannot mark the start (${(error as Error).message}); the command did not start\n`);
    process.exitCode = 75;
    return;
  }
  const launch = resolveCommandLaunch(command, argumentsList);
  const child = spawn(launch.command, launch.args, { shell: launch.shell, stdio: "inherit", windowsHide: true });
  // Ctrl+C already reaches the command; this process stays to report how it ended.
  const stay = (): void => undefined;
  const forward = (signal: NodeJS.Signals): void => { child.kill(signal); };
  process.on("SIGINT", stay).on("SIGTERM", forward).on("SIGHUP", forward);
  const [status, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, closeSignal) => resolve([code, closeSignal]));
  });
  process.removeListener("SIGINT", stay).removeListener("SIGTERM", forward).removeListener("SIGHUP", forward);
  if (signal !== null) process.kill(process.pid, signal);
  process.exitCode = status ?? 1;
}

// The movement build roots at src, so it cannot import scripts/main-module.mts; this is the same check inline.
if (process.argv[1] !== undefined && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  if (process.argv[2] === "--started") {
    await startCommand(process.argv[3]!, process.argv[4]!, process.argv.slice(5));
  } else try {
    const request = JSON.parse(process.argv[2]!) as { workload: string[]; kind: "gate" | "mutation"; cwd: string; startMark?: string };
    const result = await runProductionSupervisor({
      ledgerPath: "external", taskId: "external", workload: request.workload, environment: process.env, cwd: request.cwd,
      ...(request.startMark === undefined ? {} : { startMark: request.startMark }),
      ...(request.kind === "gate" ? { workloadHangCeilingMilliseconds: PRE_PUSH_WORKLOAD_HANG_CEILING_MILLISECONDS } : {}),
    }, {
      attach: () => Promise.resolve({ ok: true }),
      release: () => Promise.resolve({ ok: true }),
    });
    // A killed push cannot remove its own mark.
    if (result.terminal === "hookExited" && request.startMark !== undefined) rmSync(dirname(request.startMark), { recursive: true, force: true });
    if (result.terminal !== "hookExited") writeSync(3, JSON.stringify(result));
    process.exitCode = 0;
  } catch (error) {
    process.stderr.write(`gate-supervisor: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
