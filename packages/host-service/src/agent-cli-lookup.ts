import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { serviceCommandPolicy, type ServiceCommandPolicy, type ToolRunner } from "./command-policy.ts";
import { isWindowsDrivePath, windowsPathRefreshSource } from "./windows-path.ts";
import { ASCII_EMIT, quote, runScript, runToolProcess, withPowerShellScript } from "./windows-powershell.ts";

export type AgentCliLookup =
  | Readonly<{ found: true; command: string; directory: string; executable?: string; searchPath?: readonly string[] }>
  /** `deselected`: setup was told not to use this agent, which is a confirmed absence. */
  | Readonly<{ found: false; command: string; detail: string; absent?: true; timedOut?: true; deselected?: true }>;

export type AgentCliResolver = (command: string) => Promise<AgentCliLookup>;
type ResolvedAgentCli = Extract<AgentCliLookup, { found: true }> & Readonly<{
  executable: string;
  environment: NodeJS.ProcessEnv;
  alternates?: readonly string[];
}>;
export type AgentCliResolution =
  | ResolvedAgentCli
  | Extract<AgentCliLookup, { found: false }>;

const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const LOOKUP_TIMEOUT_MILLISECONDS = 15_000;
const LOOKUP_KILL_GRACE_MILLISECONDS = 2_000;
const LOOKUP_GROUP_PROBE_MILLISECONDS = 25;
const LOOKUP_MAX_OUTPUT_BYTES = 1024 * 1024;
export const WINDOWS_AGENT_LOOKUP_TIMEOUT_MILLISECONDS = 60_000;
const FALLBACK_LOGIN_SHELL = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";

class LoginShellLookupTimeout extends Error {}

function loginShellLookupFailure(command: string, shell: string, error: Error): Extract<AgentCliLookup, { found: false }> {
  return { found: false, command, detail: `${shell} lookup failed: ${error.message}`,
    ...(error instanceof LoginShellLookupTimeout ? { timedOut: true } : {}) };
}

type LoginShellOutput = { stdout: string; exitCode?: number; error?: Error };
type LoginShellState =
  | { phase: "running" }
  | { phase: "reply-ready" }
  | { phase: "awaiting-reply"; exitCode: number }
  | { phase: "draining-output" }
  | { phase: "stopping"; error: Error; shellExited: boolean }
  | { phase: "finished" };

function runLoginShell(shell: string, args: readonly string[], env: NodeJS.ProcessEnv, closing: string,
  cwd: string | undefined, signal?: AbortSignal): Promise<LoginShellOutput> {
  signal?.throwIfAborted();
  return new Promise(resolve => {
    const child = spawn(shell, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const decoder = new StringDecoder("utf8");
    const stdoutParts: string[] = [];
    const closingLine = `${closing}\n`;
    let markerTail = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let state: LoginShellState = { phase: "running" };
    let outputDrain: ReturnType<typeof setImmediate> | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let probe: ReturnType<typeof setInterval> | undefined;

    const signalGroup = (name: NodeJS.Signals | 0): boolean => {
      if (child.pid === undefined) return false;
      try { return process.kill(-child.pid, name); }
      catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    };
    const closePipes = (): void => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const finish = (output: LoginShellOutput): void => {
      if (state.phase === "finished") return;
      state = { phase: "finished" };
      clearTimeout(deadline);
      clearTimeout(escalation);
      clearInterval(probe);
      clearImmediate(outputDrain);
      signal?.removeEventListener("abort", abort);
      closePipes();
      resolve(output);
    };
    const confirmStopped = (): void => {
      if (state.phase === "stopping" && state.shellExited && !signalGroup(0)) finish({ stdout: "", error: state.error });
    };
    const terminate = (error: Error): void => {
      if (state.phase === "finished" || state.phase === "stopping") return;
      state = { phase: "stopping", error, shellExited: state.phase === "awaiting-reply" || state.phase === "draining-output" };
      clearImmediate(outputDrain);
      child.stdin.destroy();
      signalGroup("SIGTERM");
      escalation = setTimeout(() => { signalGroup("SIGKILL"); }, LOOKUP_KILL_GRACE_MILLISECONDS);
      probe = setInterval(confirmStopped, LOOKUP_GROUP_PROBE_MILLISECONDS).unref();
      confirmStopped();
    };
    const abort = () => terminate(new Error("lookup cancelled"));
    const deadline = setTimeout(() => terminate(new LoginShellLookupTimeout("lookup timed out")), LOOKUP_TIMEOUT_MILLISECONDS);
    signal?.addEventListener("abort", abort, { once: true });
    const finishReply = (exitCode: number): void => {
      state = { phase: "draining-output" };
      const finishAfterPoll = (): void => {
        const bytesBeforePoll = stdoutBytes + stderrBytes;
        outputDrain = setImmediate(() => {
          if (stdoutBytes + stderrBytes === bytesBeforePoll) finish({ stdout: stdoutParts.join(""), exitCode });
          else finishAfterPoll();
        });
      };
      // A full poll turn lets queued bytes reach both cap checks even if a worker keeps a pipe open.
      outputDrain = setImmediate(finishAfterPoll);
    };
    const replyReady = (): void => {
      if (state.phase === "running") state = { phase: "reply-ready" };
      else if (state.phase === "awaiting-reply") finishReply(state.exitCode);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (state.phase === "stopping" || state.phase === "finished") return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > LOOKUP_MAX_OUTPUT_BYTES) {
        terminate(new Error("lookup stdout exceeded its limit"));
        return;
      }
      if (state.phase === "draining-output") return;
      const text = decoder.write(chunk);
      stdoutParts.push(text);
      if (state.phase === "reply-ready") return;
      // A marker-length overlap catches split markers without scanning earlier output again.
      const window = markerTail + text;
      if (window.includes(closingLine)) replyReady();
      else markerTail = window.slice(1 - closingLine.length);
    });
    child.stdout.once("end", () => {
      if (state.phase === "draining-output" || state.phase === "stopping" || state.phase === "finished") return;
      stdoutParts.push(decoder.end());
      replyReady();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > LOOKUP_MAX_OUTPUT_BYTES) terminate(new Error("lookup stderr exceeded its limit"));
    });
    child.stdout.once("error", terminate);
    child.stderr.once("error", terminate);
    child.once("error", error => finish({ stdout: "", error }));
    child.once("exit", (code, exitSignal) => {
      if (state.phase === "finished") return;
      if (state.phase === "stopping") {
        state.shellExited = true;
        closePipes();
        confirmStopped();
      } else if (code === null) finish({ stdout: "", error: new Error(`lookup ended with ${exitSignal}`) });
      else if (code !== 0 && code !== 1 && code !== 127) finish({ stdout: "", exitCode: code });
      else if (state.phase === "reply-ready") finishReply(code);
      else state = { phase: "awaiting-reply", exitCode: code };
    });
  });
}

function restrictLoginProfile(env: NodeJS.ProcessEnv, trustedPath: (path: string) => readonly string[],
  inheritedPath: readonly string[]): void {
  const profileDirectory = (directory: string | undefined) =>
    directory && !directory.includes(posix.delimiter) ? trustedPath(directory)[0] : undefined;
  env.PATH = inheritedPath.join(posix.delimiter);
  env.HOME = profileDirectory(env.HOME) ?? "/";
  const zdotdir = profileDirectory(env.ZDOTDIR);
  if (zdotdir === undefined) delete env.ZDOTDIR;
  else env.ZDOTDIR = zdotdir;
  delete env.ENV;
  delete env.BASH_ENV;
}

/** Resolves a CLI and its PATH through the user's login shell. */
export async function resolveAgentCliInLoginShell(command: string, runTool?: ServiceCommandPolicy["capture"],
  environment = process.env, signal?: AbortSignal, filter?: {
    path: (path: string | undefined) => readonly string[];
    executable: (path: string) => string | undefined;
    collectAlternates?: boolean;
  }): Promise<AgentCliResolution> {
  if (!COMMAND_NAME.test(command)) {
    return { found: false, command, detail: "not a plain command name" };
  }
  const requestedShell = isAbsolute(environment.SHELL ?? "") ? String(environment.SHELL) : FALLBACK_LOGIN_SHELL;
  const shell = filter === undefined ? requestedShell : filter.executable(requestedShell);
  if (shell === undefined) return { found: false, command, detail: `${requestedShell} is not a trusted login shell` };
  // Profile hooks print escape sequences with no trailing newline and can print after the
  // script, so the answer is framed by a per-call nonce that no hook can know in advance.
  const nonce = randomBytes(12).toString("hex");
  const opening = `cairn-cli-lookup-${nonce}<`;
  const separator = `|cairn-cli-lookup-${nonce}|`;
  const closing = `>cairn-cli-lookup-${nonce}`;
  const lookup = filter === undefined
    ? 'if answer=$(command -v "$1"); then lookup_status=0; else lookup_status=$?; fi'
    : 'answer=; lookup_status=0';
  const script = `${lookup}
printf '\\n%s%s%s%s%s\\n' '${opening}' "$answer" '${separator}' "$PATH" '${closing}' || exit 2
exit "$lookup_status"`;
  const args = ["-l", "-i", "-c", script, basename(shell), command];
  const env: NodeJS.ProcessEnv = { ...environment, PROCESS_LAUNCHED_BY_Q: "1" };
  const inheritedPath = filter?.path(environment.PATH) ?? [];
  if (filter !== undefined) restrictLoginProfile(env, filter.path, inheritedPath);
  const output = await (runTool === undefined ? runLoginShell(shell, args, env, closing, filter === undefined ? undefined : "/", signal) : runTool(shell, args, env));
  if ("error" in output && output.error !== undefined) {
    return loginShellLookupFailure(command, shell, output.error);
  }
  if (output.exitCode !== 0 && output.exitCode !== 1 && output.exitCode !== 127) {
    return { found: false, command, detail: `${shell} lookup failed (exit ${String(output.exitCode)})` };
  }
  const answer = framedAnswer(output.stdout, opening, closing);
  if (typeof answer !== "string") {
    return { found: false, command, detail: `${shell} ${answer.problem}` };
  }
  const [executable, path, ...extra] = answer.split(separator);
  if (executable === undefined || path === undefined || extra.length !== 0) {
    return { found: false, command, detail: `${shell} did not return a lookup and PATH` };
  }
  if (output.exitCode !== 0) return executable === ""
    ? { found: false, command, absent: true, detail: `${shell} did not find ${command}` }
    : { found: false, command, detail: `${shell} returned a path with exit ${String(output.exitCode)}` };
  if (filter !== undefined) {
    const searchPath = [...new Set([...filter.path(path), ...inheritedPath])];
    return resolveServiceAgentCli(command, agentEnvironment(environment, searchPath, posix),
      { searchPath, qualifyExecutable: filter.executable, collectAlternates: filter.collectAlternates === true });
  }
  const problem = executableProblem(executable, command);
  if (problem !== undefined) return { found: false, command, detail: problem };
  const searchPath = path.split(posix.delimiter).filter(entry => posix.isAbsolute(entry));
  return { found: true, command, directory: dirname(executable), executable, searchPath,
    environment: agentEnvironment(environment, searchPath, posix) };
}

export function createAgentCliResolver(platform: NodeJS.Platform, runTool?: ServiceCommandPolicy["capture"], environment = process.env,
  search: "login" | "provided-path" = "login", windowsCacheEnvironment?: NodeJS.ProcessEnv, posixSignal?: AbortSignal,
  windowsCaller?: SharedLookupCaller) {
  return platform === "win32" ? createWindowsAgentCliResolver(runTool, environment, search, windowsCacheEnvironment, windowsCaller)
    : (command: string) => resolveAgentCliInLoginShell(command, runTool, environment, posixSignal);
}

/** Qualifies an already-rendered service PATH using the environment the service will receive. */
export function resolveServiceAgentCli(command: string, environment: NodeJS.ProcessEnv, options?: Readonly<{
  searchPath: readonly string[];
  executable?: string;
  qualifyExecutable?: (path: string) => string | undefined;
  collectAlternates?: boolean;
}>): AgentCliResolution {
  if (!COMMAND_NAME.test(command)) return { found: false, command, detail: "not a plain command name" };
  const candidates = options?.executable === undefined
    ? (options?.searchPath ?? (environment.PATH ?? "").split(posix.delimiter))
      .filter(entry => posix.isAbsolute(entry)).map(directory => `${directory}/${command}`)
    : [options.executable].filter(entry => posix.isAbsolute(entry));
  let refusal: string | undefined;
  let selected: ResolvedAgentCli | undefined;
  const alternates = new Set<string>();
  for (const candidate of candidates) {
    const executable = options?.qualifyExecutable === undefined ? candidate : options.qualifyExecutable(candidate);
    if (executable === undefined) continue;
    const problem = executableFileProblem(executable);
    if (problem === undefined) {
      selected ??= { found: true, command, directory: posix.dirname(executable), executable, environment };
      if (!options?.collectAlternates) return selected;
      if (executable !== selected.executable) alternates.add(executable);
    } else if (problem !== "absent") refusal ??= `${executable} is ${problem}`;
  }
  if (selected !== undefined) return { ...selected, alternates: [...alternates] };
  return refusal === undefined ? { found: false, command, absent: true, detail: `Service PATH did not contain ${command}` }
    : { found: false, command, detail: refusal };
}

export function withWindowsAgentPath(environment: NodeJS.ProcessEnv, PATH: string): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(environment).filter(([name]) => name.toUpperCase() !== "PATH")),
    NoDefaultCurrentDirectoryInExePath: "1", PATH };
}

function agentEnvironment(environment: NodeJS.ProcessEnv, searchPath: readonly string[], paths: typeof posix): NodeJS.ProcessEnv {
  // npm shims need Node even when the login shell replaces PATH.
  const PATH = [...new Set([...searchPath, paths.dirname(process.execPath)])].join(paths.delimiter);
  return paths === win32 ? withWindowsAgentPath(environment, PATH) : { ...environment, PATH };
}

export function windowsAgentPowerShell(environment: NodeJS.ProcessEnv): string {
  const root = environment.SystemRoot ?? environment.SYSTEMROOT;
  if (root === undefined || !isWindowsDrivePath(root)) throw new Error("Windows directory missing");
  return win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** Windows command shims need a shell; their argv stays quoted in a temporary script. */
export function runResolvedAgentCli<Result>(lookup: ResolvedAgentCli, args: readonly string[], platform: NodeJS.Platform,
  run: (program: string, args: readonly string[], environment: NodeJS.ProcessEnv) => Promise<Result>): Promise<Result> {
  const { executable, environment } = lookup;
  if (platform !== "win32" || !/\.(?:cmd|bat)$/iu.test(executable)) return run(executable, args, environment);
  const shell = windowsAgentPowerShell(environment);
  const target = quote(executable);
  const source = `if (!(Test-Path -LiteralPath ${target} -PathType Leaf)) { exit 127 }
& ${target} ${args.map(quote).join(" ")}; if ($null -eq $LASTEXITCODE) { exit 1 }; exit $LASTEXITCODE`;
  return withPowerShellScript(source, shellArgs => run(shell, shellArgs, environment));
}

const WINDOWS_LOOKUP_FRESHNESS_MILLISECONDS = 30_000;
type WindowsLookupEntry = Readonly<{ executable: string; directory: string; searchPath: readonly string[]; expiresAt: number }>;
type WindowsLookupMiss = Extract<AgentCliResolution, { found: false }>;
type WindowsSharedLookup = Readonly<{ entry?: WindowsLookupEntry; miss?: WindowsLookupMiss; ownLimit: boolean; failure?: unknown; thrown?: Error }>;
type WindowsLookupSlot = { entry?: WindowsLookupEntry; running?: Promise<WindowsSharedLookup> };

/** Passed by a caller that shares lookups with others running at the same time, each under its own limit. */
export type SharedLookupCaller = Readonly<{
  /** How the lookup this caller started ended; `ownLimit` when its own deadline or abort stopped it. */
  ending: () => Readonly<{ ownLimit: boolean; failure?: unknown }>;
  /** Records the failure of a lookup another caller started. */
  adopt: (failure: unknown) => void;
  /** Waits for another caller's lookup; undefined once this caller's own limit passes. */
  wait: <Value>(running: Promise<Value>) => Promise<Value | undefined>;
}>;
type WindowsLookupScope = Readonly<{ path: string; agents: Map<string, WindowsLookupSlot> }>;
const windowsLookups = {
  login: new WeakMap<NodeJS.ProcessEnv, WindowsLookupScope>(),
  "provided-path": new WeakMap<NodeJS.ProcessEnv, WindowsLookupScope>(),
};

function windowsLookupCache(environment: NodeJS.ProcessEnv, search: keyof typeof windowsLookups): Map<string, WindowsLookupSlot> {
  const scopes = windowsLookups[search];
  const path = JSON.stringify(Object.keys(environment).filter(name => name.toUpperCase() === "PATH").map(name => [name, environment[name]]));
  const current = scopes.get(environment);
  if (current !== undefined && current.path === path) return current.agents;
  const agents = new Map<string, WindowsLookupSlot>();
  scopes.set(environment, { path, agents });
  return agents;
}

/** Another caller's ending, as this caller reads it under its own limit. */
async function joinLookup(command: string, caller: SharedLookupCaller, running: Promise<WindowsSharedLookup>):
  Promise<"ask-again" | Readonly<{ entry: WindowsLookupEntry }> | Readonly<{ miss: WindowsLookupMiss }>> {
  const shared = await caller.wait(running);
  if (shared === undefined) return { miss: { found: false, command, detail: "lookup timed out", timedOut: true } };
  if (shared.ownLimit) return "ask-again";
  if (shared.thrown !== undefined) throw shared.thrown;
  caller.adopt(shared.failure);
  if (shared.entry !== undefined) return { entry: shared.entry };
  if (shared.miss !== undefined) return { miss: shared.miss };
  return "ask-again";
}

/** Resolves an agent CLI the way the registering user's PowerShell does. */
export function createWindowsAgentCliResolver(runTool: ToolRunner = runToolProcess,
  environment = serviceCommandPolicy()?.environment ?? process.env, search: "login" | "provided-path" = "login",
  cacheEnvironment?: NodeJS.ProcessEnv, caller?: SharedLookupCaller) {
  const resolved = (command: string, { executable, directory, searchPath }: WindowsLookupEntry): ResolvedAgentCli => ({
    found: true, command, executable, directory, environment: agentEnvironment(environment, searchPath, win32),
  });
  return async (command: string): Promise<AgentCliResolution> => {
    if (!COMMAND_NAME.test(command)) return { found: false, command, detail: "not a plain command name" };
    const agents = cacheEnvironment === undefined ? undefined : windowsLookupCache(cacheEnvironment, search);
    for (;;) {
      const startedAt = performance.now();
      const slot = agents?.get(command);
      const cached = slot?.entry;
      if (cached !== undefined && startedAt < cached.expiresAt && executableFileProblem(cached.executable) === undefined) {
        return resolved(command, cached);
      }
      if (caller !== undefined && slot?.running !== undefined) {
        const shared = await joinLookup(command, caller, slot.running);
        // Another caller's shorter limit says nothing about this one, so ask again.
        if (shared === "ask-again") continue;
        return "entry" in shared ? resolved(command, shared.entry) : shared.miss;
      }

      // Each attempt gets its own slot so a later miss still supersedes an older lookup.
      const pending: WindowsLookupSlot = {};
      agents?.set(command, pending);
      const attempt = (async (): Promise<AgentCliResolution> => {
        try {
          const outcome = await runScript(runTool, "resolve-cli", resolveCliScript(command, search));
          if ("failure" in outcome) return { found: false, command, detail: `PowerShell lookup failed: ${outcome.failure.message}` };
          const source = outcome.answer.source;
          if (outcome.answer.status !== "resolved" || (source !== null && typeof source !== "string")) {
            return { found: false, command, detail: `PowerShell lookup answer did not parse: ${JSON.stringify(outcome.answer)}` };
          }
          if (source === null) return { found: false, command, absent: true, detail: "Get-Command found no application by that name" };
          const path = outcome.answer.path;
          if (typeof path !== "string") return { found: false, command, detail: "PowerShell lookup did not return PATH" };
          const extension = win32.extname(source);
          if (!isWindowsDrivePath(source) || win32.basename(source, extension).toLowerCase() !== command.toLowerCase()) {
            return { found: false, command, detail: `lookup answered ${source}, which is not a file named ${command}` };
          }
          const directory = win32.dirname(source);
          if (directory.includes(";")) return { found: false, command, detail: `${directory} contains ";" and cannot be a PATH entry` };
          pending.entry = { executable: source, directory, searchPath: path.split(win32.delimiter).filter(entry => win32.isAbsolute(entry)),
            expiresAt: startedAt + WINDOWS_LOOKUP_FRESHNESS_MILLISECONDS };
          return resolved(command, pending.entry);
        } finally {
          if (pending.entry === undefined && agents?.get(command) === pending) agents.delete(command);
        }
      })();
      if (caller !== undefined) {
        pending.running = attempt.then(
          (result): WindowsSharedLookup => ({ ...(pending.entry === undefined ? {} : { entry: pending.entry }),
            ...(result.found ? {} : { miss: result }), ...caller.ending() }),
          (cause: unknown): WindowsSharedLookup => ({ ownLimit: false, thrown: new Error("shared lookup failed", { cause }) }),
        ).finally(() => { delete pending.running; });
      }
      return await attempt;
    }
  };
}

function resolveCliScript(command: string, search: "login" | "provided-path"): string {
  return `${ASCII_EMIT}
try {
  $step = 'lookup'
  ${search === "login" ? windowsPathRefreshSource(command === "herdr") : ""}
  $env:PATHEXT = '.COM;.EXE;.BAT;.CMD'
  $found = @(Get-Command -Name ${quote(command)} -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1)
  Emit @{ status = 'resolved'; path = [string]$env:Path; source = $(if ($found.Count -gt 0) { [string]$found[0].Source } else { $null }) }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  exit 1
}
`;
}

export function launchdAgentDirectories(lookups: readonly AgentCliLookup[], programDirectory: string): string[] {
  const found = lookups.filter(lookup => lookup.found);
  const directories = new Set(found.map(lookup => lookup.directory));
  const agents = found.filter(lookup => lookup.command === "claude" || lookup.command === "codex");
  for (const { command, searchPath } of agents) {
    for (const directory of searchPath ?? []) {
      if (isAbsolute(directory) && executableProblem(join(directory, command), command) === undefined) directories.add(directory);
    }
  }
  if (agents.some(({ command, directory, searchPath }) => searchPath !== undefined && directory !== programDirectory
    && executableProblem(join(programDirectory, command), command) === undefined)) directories.add(programDirectory);
  // Preserving login PATH order lets a shim find the next executable with the same name.
  const loginOrder = agents.find(lookup => lookup.searchPath !== undefined)?.searchPath ?? [];
  return [...loginOrder.filter(directory => directories.delete(directory)), ...directories];
}

// A program directory already in the agent list keeps its login PATH position, so it cannot shadow a shim.
export function servicePathDirectories(programDirectory: string, agentDirectories: readonly string[]): readonly string[] {
  return agentDirectories.includes(programDirectory) ? agentDirectories : [programDirectory, ...agentDirectories];
}

function framedAnswer(stdout: string, opening: string, closing: string): string | Readonly<{ problem: string }> {
  const start = stdout.indexOf(opening);
  const end = stdout.indexOf(closing);
  if (start < 0 || end < 0 || start !== stdout.lastIndexOf(opening) || end !== stdout.lastIndexOf(closing)) {
    return { problem: "did not print exactly one lookup opening and closing" };
  }
  const after = end + closing.length;
  if (end < start || (start > 0 && stdout[start - 1] !== "\n") || stdout[after] !== "\n") {
    return { problem: "printed a malformed lookup frame" };
  }
  return stdout.slice(start + opening.length, end);
}

function executableProblem(resolved: string, command: string): string | undefined {
  if (!isAbsolute(resolved)) return `lookup did not resolve it to a file (got "${resolved}")`;
  if (basename(resolved) !== command) return `lookup answered ${resolved}, which is not named ${command}`;
  if (dirname(resolved).includes(":")) return `${dirname(resolved)} contains ":" and cannot be a PATH entry`;
  const problem = executableFileProblem(resolved);
  return problem === undefined ? undefined : `${resolved} is ${problem === "absent" ? "not an executable file" : problem}`;
}

function executableFileProblem(resolved: string): "absent" | "not a regular file" | "not an executable file" | undefined {
  try {
    if (!statSync(resolved).isFile()) return "not a regular file";
    accessSync(resolved, constants.X_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "not an executable file";
  }
  return undefined;
}
