#!/usr/bin/env node
import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants, realpathSync, statSync, writeSync } from "node:fs";
import { constants } from "node:os";
import { posix, win32 } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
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

function installedTaskLedger(environment: NodeJS.ProcessEnv, cwd: string): string | undefined {
  const executables = new Set(taskLedgerCandidates(environment, process.platform, cwd).filter((candidate) => {
    try { accessSync(candidate, fsConstants.X_OK); return statSync(candidate).isFile(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "EACCES" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
      throw error;
    }
  }));
  return resolveTaskLedger(environment, process.platform, cwd, executables);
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
  const workload = ledger === undefined ? [command, ...argumentsList]
    : [ledger, "run", "--kind", kind, "--label", label, "--", command, ...argumentsList];
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), JSON.stringify({ workload, kind, cwd })], {
    cwd,
    env: environment,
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
    try { cleanup(); } finally {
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
    child.stdin?.end();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    process.removeListener("SIGHUP", hangup);
  }
}

// The movement build roots at src, so it cannot import scripts/main-module.mts; this is the same check inline.
if (process.argv[1] !== undefined && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  try {
    const request = JSON.parse(process.argv[2]!) as { workload: string[]; kind: "gate" | "mutation"; cwd: string };
    const result = await runProductionSupervisor({
      ledgerPath: "external", taskId: "external", workload: request.workload, environment: process.env, cwd: request.cwd,
      ...(request.kind === "gate" ? { workloadHangCeilingMilliseconds: PRE_PUSH_WORKLOAD_HANG_CEILING_MILLISECONDS } : {}),
    }, {
      attach: () => Promise.resolve({ ok: true }),
      release: () => Promise.resolve({ ok: true }),
    });
    if (result.terminal !== "hookExited") writeSync(3, JSON.stringify(result));
    process.exitCode = 0;
  } catch (error) {
    process.stderr.write(`gate-supervisor: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
