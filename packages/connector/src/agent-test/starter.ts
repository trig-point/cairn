import { spawn, type StdioOptions } from "node:child_process";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AtomicOpenError, AtomicSessionError, processSignal, startWindowsJobTool } from "@cairn/host-service/windows-job-tool";

export type AgentTestStarterSpec = Readonly<{
  command: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  timeoutMs: number;
  ownerPid: number;
  graceMs?: number;
  ownerPollMs?: number;
  resultPath?: string;
}>;

export type StarterExitReason = "exited" | "timeout" | "owner-gone" | "signal";
export type StarterExit = Readonly<{ reason: StarterExitReason; exitCode: number | null; signal: NodeJS.Signals | null }>;

export type StarterDependencies = Readonly<{
  platform?: NodeJS.Platform;
  isAlive?: (pid: number) => boolean;
  startWindowsJob?: typeof startWindowsJobTool;
  stdio?: StdioOptions;
  pipeStdio?: boolean;
}>;

export function isProcessAlive(pid: number, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return processSignal(pid) !== "dead";
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true;
    if (code === "ESRCH") return false;
    throw error;
  }
}

function killPosixGroup(pid: number, signal: NodeJS.Signals): NodeJS.ErrnoException | undefined {
  try {
    process.kill(-pid, signal);
    return undefined;
  } catch (error: unknown) {
    return error as NodeJS.ErrnoException;
  }
}

function writeStarterResult(path: string | undefined, result: StarterExit): void {
  if (path === undefined) return;
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(result)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

/** Command line to launch the starter inside a Herdr pane on POSIX or Windows PowerShell. */
export function starterCommandLine(platform: NodeJS.Platform, nodePath: string, starterScript: string, specPath: string): string {
  const quote = platform === "win32"
    ? (value: string) => `'${value.replaceAll("'", "''")}'`
    : (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return `${platform === "win32" ? "& " : ""}${quote(nodePath)} ${quote(starterScript)} ${quote(specPath)}`;
}

type RunContext = Readonly<{
  spec: AgentTestStarterSpec;
  deps: StarterDependencies;
  graceMs: number;
  signal: AbortSignal;
  stopReason: () => StarterExitReason | undefined;
}>;

async function runWindowsStarter({ spec, deps, graceMs, signal, stopReason }: RunContext): Promise<StarterExit> {
  const tool = (deps.startWindowsJob ?? startWindowsJobTool)({
    executable: spec.command,
    args: spec.args,
    cwd: spec.cwd,
    env: spec.env,
    runMs: Math.ceil(spec.timeoutMs),
    graceMs,
    signal,
  });
  tool.stdin.on("error", () => undefined);
  if (deps.pipeStdio !== false) {
    tool.stdout.pipe(process.stdout);
    tool.stderr.pipe(process.stderr);
  } else {
    tool.stdout.resume();
    tool.stderr.resume();
  }
  const exit = await tool.exited;
  const timedOut = (exit.failure instanceof AtomicSessionError && exit.failure.outcome === "deadline")
    || (exit.failure instanceof AtomicOpenError && (exit.failure.reason === "bounds" || exit.failure.reason === "timeout"));
  const reason: StarterExitReason = stopReason() ?? (timedOut ? "timeout" : "exited");
  return { reason, exitCode: exit.workerExit ?? null, signal: null };
}

async function runPosixStarter({ spec, deps, graceMs, signal, stopReason }: RunContext): Promise<StarterExit> {
  const child = spawn(spec.command, [...spec.args], {
    cwd: spec.cwd,
    env: spec.env,
    detached: true,
    stdio: deps.stdio ?? "inherit",
    windowsHide: true,
  });
  const childPid = child.pid;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  const stopGroup = (): void => {
    if (childPid === undefined || stopping) return;
    stopping = true;
    killPosixGroup(childPid, "SIGTERM");
    forceKillTimer = setTimeout(() => { killPosixGroup(childPid, "SIGKILL"); }, graceMs);
    forceKillTimer.unref();
  };
  signal.addEventListener("abort", stopGroup, { once: true });
  if (signal.aborted) stopGroup();
  // End lingering descendants even if the root process exits before they do.
  child.once("exit", () => {
    if (childPid === undefined) return;
    if (stopReason() !== undefined) killPosixGroup(childPid, "SIGKILL");
    else stopGroup();
  });
  return await new Promise<StarterExit>((resolve, reject) => {
    child.once("error", (error) => {
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
      reject(error);
    });
    child.once("close", (exitCode, exitSignal) => {
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
      if (childPid !== undefined) killPosixGroup(childPid, "SIGKILL");
      resolve({ reason: stopReason() ?? "exited", exitCode, signal: exitSignal });
    });
  });
}

/** Runs one test command under a POSIX process group or Cairn's Windows Job Object, ending it on timeout or owner exit. */
export async function runAgentTestStarter(spec: AgentTestStarterSpec, deps: StarterDependencies = {}): Promise<StarterExit> {
  if (!Number.isSafeInteger(spec.ownerPid) || spec.ownerPid <= 0) throw new Error("Invalid starter ownerPid");
  if (!Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0) throw new Error("Invalid starter timeoutMs");
  const platform = deps.platform ?? process.platform;
  const alive = deps.isAlive ?? ((pid: number) => isProcessAlive(pid, platform));
  const graceMs = spec.graceMs ?? 500;
  if (!alive(spec.ownerPid)) {
    const gone: StarterExit = { reason: "owner-gone", exitCode: null, signal: null };
    writeStarterResult(spec.resultPath, gone);
    return gone;
  }
  const controller = new AbortController();
  let stopReason: StarterExitReason | undefined;
  const trigger = (reason: StarterExitReason): void => {
    if (stopReason !== undefined) return;
    stopReason = reason;
    controller.abort(reason);
  };
  const deadlineTimer = setTimeout(() => trigger("timeout"), spec.timeoutMs);
  const ownerTimer = setInterval(() => { if (!alive(spec.ownerPid)) trigger("owner-gone"); }, spec.ownerPollMs ?? 200);
  ownerTimer.unref();
  const onSignal = (): void => trigger("signal");
  const signals: readonly NodeJS.Signals[] = platform === "win32" ? ["SIGTERM", "SIGINT"] : ["SIGTERM", "SIGINT", "SIGHUP"];
  for (const sig of signals) process.on(sig, onSignal);
  try {
    const context: RunContext = { spec, deps, graceMs, signal: controller.signal, stopReason: () => stopReason };
    const result = platform === "win32" ? await runWindowsStarter(context) : await runPosixStarter(context);
    writeStarterResult(spec.resultPath, result);
    return result;
  } finally {
    clearTimeout(deadlineTimer);
    clearInterval(ownerTimer);
    for (const sig of signals) process.removeListener(sig, onSignal);
  }
}

const entryScript = process.argv[1];
if (entryScript !== undefined && existsSync(entryScript) && realpathSync(entryScript) === realpathSync(fileURLToPath(import.meta.url))) {
  const specPath = process.argv[2];
  if (specPath === undefined) {
    console.error("Usage: starter.js <spec.json>");
    process.exit(1);
  }
  const spec = JSON.parse(readFileSync(specPath, "utf8")) as AgentTestStarterSpec;
  runAgentTestStarter(spec).then(
    (result) => process.exit(result.exitCode ?? (result.reason === "exited" ? 0 : 1)),
    (error: unknown) => {
      console.error("[agent-test-starter] fatal:", error);
      process.exit(1);
    },
  );
}
