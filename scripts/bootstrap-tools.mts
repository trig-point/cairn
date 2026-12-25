#!/usr/bin/env node
import { createAgentCliResolver, runResolvedAgentCli, WINDOWS_AGENT_LOOKUP_TIMEOUT_MILLISECONDS, withWindowsAgentPath, type LoginShellOutput, type LoginShellStep } from "../packages/host-service/src/agent-cli-lookup.ts";
import { createDockerBackendSelector } from "../packages/host-service/src/docker-backend.ts";
import { spawn, spawnSync } from "node:child_process";
import { createInterface, type ReadLineOptions } from "node:readline/promises";
import { checkOlderCorpusInstall, requireLegacySelection, validateLegacyCorpus } from "../packages/cli/src/corpus-older-install.ts";
import { inspectNativeFile } from "../packages/host-service/src/native-file.ts";
import { systemPowerShell } from "../packages/host-service/src/windows-powershell.ts";
import { readWindowsFileDescriptor } from "../packages/host-service/src/windows-key-acl.ts";
import { planPrivateDirectory } from "../packages/host-service/src/private-directory.ts";

import { askSetupSelection, keepInstalledGateways, readInstalledGateways, readSavedSetupSelection, readSetupSelection, resolveSetupJoin, saveSetupSelection, selectionJoinDestination, setupSelectionPath, type JoinDetailsReader, type SetupSelection } from "../packages/cli/src/setup-selection.ts";
import { readJoinDestination } from "../packages/contract/src/fleet/join-details.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "../packages/cli/src/outside-command-limits.ts";
import { missingPrerequisites, requirePrerequisites } from "../packages/cli/src/setup-prerequisites.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import { delimiter, dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { markBootstrapReceipt, parseBootstrapArguments, prepareCheckout, recordBootstrapWrite, requireCliOnlyMember, type ReceiptEnvironment } from "./bootstrap-checkout.mts";
import { bootstrapRoot, ownershipBefore, type Ownership } from "../packages/contract/src/install-receipt.ts";
import { isMainModule } from "./main-module.mts";

type Result = Readonly<{ code: number; output: string; missing?: boolean }>;
type Run = (command: string, argumentsList: string[], interactive?: boolean, timeout?: number, cwd?: string, environment?: NodeJS.ProcessEnv, outputMode?: "stdout") => Promise<Result>;
type Runtime = Readonly<{
  selection: SetupSelection;
  platform: string; arch: string; tools: string; node: string; interactive: boolean;
  /** Set for a public download, which needs no GitHub CLI or sign-in. */
  downloads?: string;
  /** `CAIRN_BOOTSTRAP_ROOT_FOUND` and `CAIRN_BOOTSTRAP_TOOLS_FOUND` are the entry script's yes or no, read before it made those folders. */
  environment: ReceiptEnvironment & Readonly<{ CAIRN_BOOTSTRAP_ROOT_FOUND?: string; CAIRN_BOOTSTRAP_TOOLS_FOUND?: string; SystemRoot?: string }>;
  run: Run;
  say: (text: string) => void;
  /** The POSIX login-shell lookup runs outside `run`, so it needs the interrupt and the timing log itself. */
  signal: AbortSignal; log: (line: string) => void;
}>;
function firstLine(output: string): string { return output.trim().split(/\r?\n/u)[0] ?? ""; }

async function requireSuccess(run: Run, command: string, argumentsList: string[], interactive = false, timeout = 300_000): Promise<void> {
  const result = await run(command, argumentsList, interactive, timeout);
  if (result.code !== 0) throw new Error(`${command} failed: ${firstLine(result.output)}`);
}

async function refreshWindowsPath(runtime: Runtime, initialPath: string): Promise<void> {
  let program: string;
  try { program = systemPowerShell(); }
  catch (error) { throw new Error(`Cannot read Windows PATH: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
  const paths = await runtime.run(program, ["-NoProfile", "-NonInteractive", "-Command",
    "[Environment]::GetEnvironmentVariable('Path','User')+';'+[Environment]::GetEnvironmentVariable('Path','Machine')"]);
  if (paths.code !== 0) throw new Error(`Cannot read Windows PATH: ${firstLine(paths.output)}`);
  const entries = [dirname(runtime.node), ...paths.output.trim().split(";"), ...initialPath.split(";")];
  const seen = new Set<string>();
  process.env.PATH = entries.filter((entry) => {
    const lower = entry.toLowerCase();
    const key = /^[a-z]:[\\/]+$/u.test(lower) ? `${lower.slice(0, 2)}\\` : lower.replace(/[\\/]+$/u, "");
    if (entry.length === 0 || seen.has(key)) return false;
    seen.add(key); return true;
  }).join(";");
}

/** The entry script's answer when it gave one; run without it, the folder as it is now. */
async function foundBefore(answer: string | undefined, path: string): Promise<Ownership> {
  if (answer === "no") return "created";
  if (answer === "yes" || answer === undefined) return ownershipBefore(path);
  throw new Error(`The entry script passed ${answer} for ${path}; expected yes or no.`);
}

async function recordBootstrapFolders(site: { environment: NodeJS.ProcessEnv; platform: string; tools: string; cliOnly?: true }): Promise<void> {
  const { environment, platform, tools } = site;
  const root = bootstrapRoot(environment, platform as NodeJS.Platform);
  if (root === undefined) throw new Error("Cannot name the Cairn folder to record the install.");
  const ownership = await foundBefore(environment.CAIRN_BOOTSTRAP_ROOT_FOUND, root);
  await recordBootstrapWrite(site, { kind: "folder", path: root }, site.cliOnly && ownership === "created" ? "shared" : ownership);
  await recordBootstrapWrite(site, { kind: "folder", path: tools }, await foundBefore(environment.CAIRN_BOOTSTRAP_TOOLS_FOUND, tools));
}

function timedLoginShell(signal: AbortSignal, write: (line: string) => void): LoginShellStep {
  return async (shell, args, run) => {
    // After an interrupt the next lookup must read like every other cancelled command.
    if (signal.aborted) throw new Error(`${shell} was cancelled.`);
    let output: LoginShellOutput | undefined;
    await timedRun(async () => {
      output = await run();
      return { code: output.exitCode ?? 1, output: "" };
    }, write)(shell, [...args]);
    return output!;
  };
}

/** Returns the GitHub CLI path the private release download uses, or undefined for a public download. */
export async function provisionTools(runtime: Runtime): Promise<string | undefined> {
  if (runtime.platform === "win32") await refreshWindowsPath(runtime, process.env.PATH ?? "");
  const platform = runtime.platform as NodeJS.Platform;
  const environment = runtime.platform === "win32" ? { ...runtime.environment, PATH: process.env.PATH } : runtime.environment;
  requirePrerequisites(await missingPrerequisites({ ...runtime, selectDockerBackend: createDockerBackendSelector, selection: { agents: runtime.selection.agents,
    gateway: runtime.selection.nodeId === runtime.selection.modelGatewayMachine },
    resolveAgentCli: createAgentCliResolver(platform, { loginShell: timedLoginShell(runtime.signal, runtime.log), windows: async (program, args, lookupEnvironment) => {
      // The lookup script names bare powershell.exe, which this runner would otherwise find through PATH.
      const result = await runtime.run(program === "powershell.exe" ? systemPowerShell() : program, [...args], false, platform === "win32" ? WINDOWS_AGENT_LOOKUP_TIMEOUT_MILLISECONDS : LOCAL_TOOL_HANG_CEILING_MS, undefined, lookupEnvironment, "stdout");
      return { exitCode: result.code, stdout: result.output, stderr: "" };
    } }, environment, "login", undefined, runtime.signal),
    runAgent: (lookup, args, timeout) => runResolvedAgentCli(lookup, args, platform,
      (program, argv, runEnvironment) => runtime.run(program, [...argv], false, timeout, undefined, runEnvironment)),
    visualCppPresent: () => runtime.environment.SystemRoot !== undefined && isAbsolute(runtime.environment.SystemRoot)
      && existsSync(join(runtime.environment.SystemRoot, "System32", "vcruntime140.dll")) }));
  if (!isAbsolute(runtime.tools) || !isAbsolute(runtime.node)) throw new Error("Tool paths must be absolute.");
  if (runtime.platform !== "darwin" && runtime.platform !== "win32") throw new Error("Use macOS or Windows.");
  if (runtime.arch !== "arm64" && runtime.arch !== "x64") throw new Error("This CPU is unsupported.");
  // The receipt lives in the root, so the root's ownership is read before the begin marker creates it.
  await recordBootstrapFolders(runtime);
  // After the receipt writes: install.ps1 already made these folders, and a rerun would record them as pre-existing.
  mkdirSync(runtime.tools, { recursive: true, mode: 0o700 });
  process.env.CAIRN_CHECKED_PREREQUISITES = JSON.stringify({ agents: runtime.selection.agents, gateway: runtime.selection.nodeId === runtime.selection.modelGatewayMachine });
  if (runtime.downloads !== undefined) {
    runtime.say("Tools ready.");
    return undefined;
  }
  const lookup = await runtime.run(runtime.platform === "win32" ? "where.exe" : "/usr/bin/which", ["gh"]);
  const gh = lookup.output.trim().split(/\r?\n/u)[0];
  if (lookup.code !== 0 || gh === undefined || !isAbsolute(gh)) throw new Error("Cannot locate GitHub CLI.");
  await githubSignIn(runtime, gh);
  runtime.say("Tools ready.");
  return gh;
}

async function githubSignIn(runtime: Runtime, gh: string): Promise<void> {
  const statusArguments = ["auth", "status", "--hostname", "github.com", "--active"];
  const status = await runtime.run(gh, statusArguments);
  if (status.code !== 0) {
    if (!status.output.includes("You are not logged into any GitHub hosts") && !status.output.includes("not logged into any accounts on github.com")) throw new Error(`GitHub sign-in could not be verified: ${firstLine(status.output)}`);
    if (!runtime.interactive) {
      const executable = runtime.platform === "win32" ? `& '${gh.replaceAll("'", "''")}'` : `'${gh.replaceAll("'", "'\\''")}'`;
      throw new Error(`Run ${executable} auth login --hostname github.com --git-protocol https --web, then rerun.`);
    }
    runtime.say("Sign in to GitHub in your browser.");
    await requireSuccess(runtime.run, gh, ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web"], true, 900_000);
    await requireSuccess(runtime.run, gh, statusArguments);
  }
  const helper = await runtime.run("git", ["config", "--get-all", "--show-scope", "--includes", "credential.https://github.com.helper"]);
  if (helper.code !== 0 && helper.code !== 1) throw new Error("Cannot check GitHub's git credential helper.");
  if (!hasGitHubHelper(helper.output, gh)) {
    const before = await globalHelpers(runtime);
    await requireSuccess(runtime.run, gh, ["auth", "setup-git", "--hostname", "github.com"]);
    const verified = await runtime.run("git", ["config", "--get-all", "--show-scope", "--includes", "credential.https://github.com.helper"]);
    if (verified.code !== 0 || !hasGitHubHelper(verified.output, gh)) throw new Error("GitHub's git credential helper was not configured.");
    const after = await globalHelpers(runtime);
    recordHelpers(runtime, before, after);
    await recordAddedHelpers(runtime, before, after);
  }
}

// Recorded after the command because only now are the values it added known; the empty reset value is not a setting.
async function recordAddedHelpers(runtime: Runtime, before: Record<string, string[]>, after: Record<string, string[]>): Promise<void> {
  for (const key of GH_HELPER_KEYS) {
    const added = (after[key] ?? []).filter((value) => value !== "" && !(before[key] ?? []).includes(value));
    for (const value of added) await recordBootstrapWrite(runtime, { kind: "git-config", key, value }, "shared");
  }
}

const GITHUB_HOST = "github.com";
/** The keys `gh auth setup-git --hostname github.com` replaces in the global Git config: GitHub's and its gist host's. */
export const GH_HELPER_KEYS = [`credential.https://${GITHUB_HOST}.helper`, `credential.https://gist.${GITHUB_HOST}.helper`] as const;
/** Where the bootstrap records those keys' values from before and after it ran `gh auth setup-git`; uninstall restores from it. */
export function helperRecordPath(tools: string): string { return join(dirname(tools), "git-credential-helpers.json"); }

async function globalHelpers(runtime: Runtime): Promise<Record<string, string[]>> {
  const values = Object.create(null) as Record<string, string[]>;
  for (const key of GH_HELPER_KEYS) {
    const result = await runtime.run("git", ["config", "--global", "--get-all", key]);
    if (result.code !== 0 && result.code !== 1) throw new Error("Cannot read the global Git credential helpers.");
    values[key] = result.code === 1 ? [] : result.output.replace(/\r?\n$/u, "").split(/\r?\n/u);
  }
  return values;
}

// An earlier record keeps its "before": that run saw the values from before Cairn.
function recordHelpers(runtime: Runtime, before: Record<string, string[]>, after: Record<string, string[]>): void {
  const path = helperRecordPath(runtime.tools);
  const prior = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as { before?: Record<string, string[]> } : {};
  writeFileSync(path, JSON.stringify({ version: 1, before: prior.before ?? before, after }), { mode: 0o600 });
}

function hasGitHubHelper(output: string, gh: string): boolean {
  const entries = output.split(/\r?\n/u);
  if (entries.at(-1) === "") entries.pop();
  const values = entries.map((entry) => {
    const separator = entry.indexOf("\t");
    if (separator < 0) throw new Error("Cannot read Git credential helper scope.");
    return entry.slice(separator + 1);
  });
  const active = values.slice(values.lastIndexOf("") + 1);
  const foreign = active.find((line) => line !== `!${gh} auth git-credential` && line !== `!'${gh.replaceAll("'", "'\\''")}' auth git-credential`);
  if (foreign !== undefined) throw new Error(`Existing GitHub credential helper: ${foreign}`);
  return active.length > 0;
}

/** Writes one `[timing]` line per command, naming only the command and its first argument, since later arguments can carry tokens. */
export function timedRun(run: Run, write: (line: string) => void, now: () => number = Date.now): Run {
  const name = (value: string): string => (value.split(/[\\/]/u).at(-1) ?? "").replace(/\s+/gu, " ");
  return async (command, argumentsList, ...rest) => {
    const started = now();
    let exit = "error";
    try {
      const result = await run(command, argumentsList, ...rest);
      exit = String(result.code);
      return result;
    } finally {
      const label = argumentsList[0] === undefined ? name(command) : `${name(command)} ${name(argumentsList[0])}`;
      write(`[timing] ${new Date(started).toISOString()} exit=${exit} ms=${now() - started} ${label}`);
    }
  };
}

export async function bootstrapOutput(environment: NodeJS.ProcessEnv, stdout: { isTTY?: boolean; write: (text: string) => unknown } = process.stdout,
  platform: NodeJS.Platform = process.platform, cliOnly?: true) {
  const logged = stdout.isTTY !== true;
  const root = bootstrapRoot(environment, platform);
  if (root === undefined) throw new Error("Cannot locate the Cairn folder.");
  const inherited = environment.CAIRN_BOOTSTRAP_LOG || undefined;
  const logs = join(root, "logs"), bootstrapLog = inherited ?? join(logs, `bootstrap-${randomUUID()}.log`);
  if (dirname(bootstrapLog) !== logs) throw new Error("Bootstrap log must be in Cairn's logs folder.");
  if (inherited !== undefined && !existsSync(bootstrapLog)) throw new Error("Bootstrap log is missing.");
  const site = { environment, platform, tools: join(root, "tools"), ...(cliOnly ? { cliOnly } : {}) };
  const rootOwnership = await foundBefore(environment.CAIRN_BOOTSTRAP_ROOT_FOUND, root);
  await recordBootstrapWrite(site, { kind: "folder", path: root }, cliOnly && rootOwnership === "created" ? "shared" : rootOwnership);
  await recordBootstrapWrite(site, { kind: "folder", path: logs }, await foundBefore(environment.CAIRN_BOOTSTRAP_LOGS_FOUND, logs));
  await recordBootstrapWrite(site, { kind: "file", path: bootstrapLog }, "created");
  if (inherited === undefined) {
    mkdirSync(dirname(bootstrapLog), { recursive: true, mode: 0o700 });
    writeFileSync(bootstrapLog, "", { flag: "wx", mode: 0o600 });
    stdout.write(`Bootstrap log: ${bootstrapLog}\n`);
  }
  const log = (line: string): void => {
    writeFileSync(bootstrapLog, `${line}\n`, { flag: "a", mode: 0o600 });
    if (logged) stdout.write(`${line}\n`);
  };
  const say = (line: string): void => { stdout.write(`${logged ? `${new Date().toISOString()} ` : ""}${line}\n`); };
  return { log, say };
}

type RunClock = { set: (callback: () => void, milliseconds: number) => unknown; clear: (timer: unknown) => void };
const RUN_CLOCK: RunClock = { set: setTimeout, clear: (timer) => { clearTimeout(timer as NodeJS.Timeout); } };

export function processListing(): string {
  let program = "";
  if (process.platform === "win32") {
    try { program = systemPowerShell(); }
    catch (error) { throw new Error("Process listing failed.", { cause: error }); }
  }
  const listing = process.platform === "win32"
    ? spawnSync(program, ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { [string]$_.ProcessId+' '+[string]$_.ParentProcessId+' R' }"], { encoding: "utf8", timeout: 3_000, windowsHide: true })
    : spawnSync("/bin/ps", ["-axo", "pid=,ppid=,stat="], { encoding: "utf8", timeout: 3_000 });
  if (listing.status !== 0 || listing.stdout.trim() === "") throw new Error("Process listing failed.");
  return listing.stdout;
}

function saveTerminalModes(interactive: boolean) {
  const terminal = interactive && process.platform !== "win32" && process.stdin.isTTY === true;
  const modes = terminal ? spawnSync("/bin/stty", ["-g"], { stdio: [0, "pipe", "pipe"], encoding: "utf8", timeout: 2_000 }) : undefined;
  if (modes !== undefined && (modes.status !== 0 || modes.stdout.trim() === "")) throw new Error("Cannot save terminal modes.");
  return modes;
}

function spawnRunChild(command: string, argumentsList: string[], interactive: boolean, cwd?: string, environment?: NodeJS.ProcessEnv) {
  const merged = { ...process.env, ...environment };
  const env = process.platform === "win32" && environment?.PATH !== undefined ? withWindowsAgentPath(merged, environment.PATH) : merged;
  return spawn(command, argumentsList, { stdio: interactive ? "inherit" : ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32" && !interactive, windowsHide: !interactive, cwd, env });
}

function killPosixTargets(targets: number[]): void {
  for (const pid of targets) {
    try { process.kill(pid, "SIGKILL"); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error; }
  }
}

function restoreTerminalModes(forced: boolean, modes: ReturnType<typeof saveTerminalModes>, failure: Error | undefined): Error | undefined {
  if (forced && modes !== undefined) {
    const restored = spawnSync("/bin/stty", [modes.stdout.trim()], { stdio: [0, "ignore", "pipe"], timeout: 2_000 });
    if (restored.status !== 0) failure = new Error("Cannot restore terminal modes.", { cause: failure });
  }
  return failure;
}

function completedRunResult(command: string, code: number | null, termination: NodeJS.Signals | null, missing: boolean, output: string): Result {
  let result: Result;
  if (missing) result = { code: 127, output: "", missing: true };
  else if (termination !== null || code === null) throw new Error(`${command} did not finish.`);
  else result = { code, output };
  return result;
}

export function nativeRun(signal: AbortSignal, clock: RunClock = RUN_CLOCK, listProcesses = processListing): Run {
  return async (command, argumentsList, interactive = false, timeout = 30_000, cwd, environment, outputMode) => {
    if (signal.aborted) throw new Error(`${command} was cancelled.`);
    const modes = saveTerminalModes(interactive);
    const child = spawnRunChild(command, argumentsList, interactive, cwd, environment);
    let output = "";
    let outputSize = 0;
    let failure: Error | undefined;
    let missing = false;
    let stopping = false;
    let forced = false;
    let grace: unknown;
    let drain: unknown;
    const identities = new Set(child.pid === undefined ? [] : [child.pid]);
    let inspectionFailure: Error | undefined;
    const snapshot = (): number[] | undefined => {
      let text: string;
      try { text = listProcesses(); }
      catch { inspectionFailure ??= new Error(`Cannot verify child processes: ${[...identities].join(", ")}`); return undefined; }
      const rows = text.trim().split("\n").map((row) => row.trim().split(/\s+/u));
      const present = new Set(rows.map(([pid]) => Number(pid)));
      for (const pid of identities) if (!present.has(pid)) identities.delete(pid);
      for (let size = -1; size !== identities.size;) {
        size = identities.size;
        for (const [pid, parent] of rows) if (identities.has(Number(parent))) identities.add(Number(pid));
      }
      return rows.filter(([pid, , state]) => identities.has(Number(pid)) && state !== undefined && !state.startsWith("Z")).map(([pid]) => Number(pid));
    };
    let expire: (error: Error) => void = () => {};
    const expired = new Promise<never>((_resolve, reject) => { expire = reject; });
    const beginDrain = (): void => {
      if (drain !== undefined) return;
      drain = clock.set(() => {
        const survivors = snapshot();
        if (inspectionFailure !== undefined || (survivors !== undefined && survivors.length > 0)) { force(); snapshot(); }
        expire(inspectionFailure ?? new Error(survivors !== undefined && survivors.length > 0 ? `Processes did not exit: ${survivors.join(", ")}` : `Cannot verify process exit: ${child.pid}`));
      }, 5_000);
    };
    const force = (): void => {
      forced = true;
      beginDrain();
      try {
        if (child.pid === undefined) return;
        if (process.platform === "win32") {
          const killed = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { timeout: 3_000, stdio: "ignore", windowsHide: true });
          if (killed.status !== 0) child.kill("SIGKILL");
        } else {
          if (interactive) snapshot();
          const targets = interactive ? [...identities].reverse() : [-child.pid];
          killPosixTargets(targets);
        }
        if (!interactive || process.platform === "win32") snapshot();
      } catch (error) { expire(error instanceof Error ? error : new Error(String(error))); }
    };
    const stop = (fromTerminal = false): void => {
      if (stopping) { force(); return; }
      stopping = true;
      for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(name, force);
      if (!interactive) { force(); return; }
      snapshot();
      // Foreground children already received the terminal signal.
      if (!fromTerminal && process.platform !== "win32") child.kill("SIGINT");
      // Setup may spend one second killing children and four seconds emitting telemetry.
      grace = clock.set(force, 6_000);
    };
    const abort = (): void => { failure = new Error(`${command} could not finish (cancelled).`); stop(signal.reason === "SIGINT" || signal.reason === "SIGHUP"); };
    signal.addEventListener("abort", abort, { once: true });
    const deadline = clock.set(() => { failure = new Error(`${command} could not finish (timeout).`); stop(); }, timeout);
    const collect = (chunk: Buffer, include: boolean): void => {
      if (stopping) return;
      const text = chunk.toString("utf8");
      outputSize += text.length;
      if (include) output += text;
      if (outputSize > 1_048_576) { failure = new Error(`${command} output limit exceeded.`); stop(); }
    };
    child.stdout?.on("data", (chunk: Buffer) => collect(chunk, true));
    child.stderr?.on("data", (chunk: Buffer) => collect(chunk, outputMode !== "stdout"));
    const closed = new Promise<{ code: number | null; termination: NodeJS.Signals | null }>((resolve) => {
      child.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") missing = true;
        else failure = new Error(`${command} could not finish (${error.code ?? error.name}).`);
      });
      child.once("close", (code, termination) => { resolve({ code, termination }); });
    });
    let result: Result | undefined;
    try {
      const { code, termination } = await Promise.race([closed, expired]);
      if (stopping) {
        beginDrain();
        for (;;) {
          const survivors = snapshot();
          if (inspectionFailure !== undefined) { force(); throw inspectionFailure; }
          if (survivors?.length === 0) break;
          await Promise.race([delay(25), expired]);
        }
      }
      if (failure !== undefined) throw failure;
      result = completedRunResult(command, code, termination, missing, output);
    } catch (error) {
      const reported = error instanceof Error ? error : new Error(String(error));
      failure = failure === undefined || failure === reported ? reported : new AggregateError([failure, reported], `${failure.message} ${reported.message}`);
    } finally {
      clock.clear(deadline); clock.clear(grace); clock.clear(drain);
      signal.removeEventListener("abort", abort);
      for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(name, force);
      failure = restoreTerminalModes(forced, modes, failure);
    }
    if (failure !== undefined) throw failure;
    if (result === undefined) throw new Error(`${command} did not finish.`);
    return result;
  };
}

function validateBootstrapCorpus(environment: NodeJS.ProcessEnv, expected: Awaited<ReturnType<typeof checkOlderCorpusInstall>>) {
  return validateLegacyCorpus({ environment, platform: process.platform }, { expected },
    readWindowsFileDescriptor,
    async root => process.platform !== "win32" || planPrivateDirectory(await inspectNativeFile(root, "directory")).kind === "unchanged");
}

export async function bootstrapSelection(argumentsList: string[], signal: AbortSignal, say: (line: string) => void,
  environment = process.env, prompt?: Parameters<typeof askSetupSelection>[0],
  readJoin: JoinDetailsReader = readJoinDestination, entry?: { expected: Awaited<ReturnType<typeof checkOlderCorpusInstall>> }): Promise<SetupSelection> {
  const legacy = entry === undefined ? await checkOlderCorpusInstall(environment) : entry.expected;
  if (entry === undefined && legacy !== undefined) await validateBootstrapCorpus(environment, legacy);
  const value = (flag: string): string | undefined => {
    const index = argumentsList.indexOf(flag);
    return index < 0 ? undefined : argumentsList[index + 1];
  };
  const file = value("--answers");
  if (file !== undefined) {
    const document = JSON.parse(readFileSync(file, "utf8")) as { answers?: { destination?: { modelGatewayMachine?: unknown } } };
    return requireLegacySelection(legacy, readSetupSelection({ ...document.answers, modelGatewayMachine: document.answers?.destination?.modelGatewayMachine }));
  }
  if (prompt === undefined && (process.stdin.isTTY !== true || process.stdout.isTTY !== true)) throw new Error("Answer the setup questions in a terminal, or use --answers.");
  const given = value("--join");
  // Resolved before readline takes the terminal, so Ctrl-C during the fetch still cancels the run.
  const join = given === undefined ? undefined : await resolveSetupJoin(given, readJoin, signal);
  const terminal = prompt === undefined ? terminalQuestions(signal) : undefined;
  try {
    const installed = await readInstalledGateways(environment);
    const previous = keepInstalledGateways(await readSavedSetupSelection(environment, say), installed);
    const selection = requireLegacySelection(legacy, await askSetupSelection(prompt ?? terminal!.prompt, hostname().split(".")[0]!, terminal?.signal ?? signal,
      join === undefined ? undefined : selectionJoinDestination(join), previous, join, say, readJoin, installed));
    await validateBootstrapCorpus(environment, legacy);
    return selection;
  } finally { terminal?.close(); }
}

/** Readline reads Ctrl-C as a key press, not a process signal, so the returned signal aborts on it for the questions and the address lookup. */
export function terminalQuestions(signal: AbortSignal, streams: ReadLineOptions = { input: process.stdin, output: process.stdout }) {
  const terminal = createInterface(streams);
  const interrupted = new AbortController();
  terminal.on("SIGINT", () => { interrupted.abort("SIGINT"); });
  const prompt: Parameters<typeof askSetupSelection>[0] = (question, fallback, cancellation) =>
    terminal.question(`${question}${fallback === "" ? "" : ` [${fallback}]`} `, { signal: cancellation });
  return { prompt, signal: AbortSignal.any([signal, interrupted.signal]), close: () => { terminal.close(); } };
}

async function bootstrapTools(options: ReturnType<typeof parseBootstrapArguments>, signal: AbortSignal, tools: string, run: Run, say: (line: string) => void, log: (line: string) => void, entry: { expected: Awaited<ReturnType<typeof checkOlderCorpusInstall>> }): Promise<{ gh?: string; setupRole?: SetupSelection["role"] }> {
  if (options.launcherOnly !== undefined) return {};
  const environment = process.env;
  const site = { environment, platform: process.platform, tools };
  if (options.cliOnly) {
    await recordBootstrapFolders({ ...site, cliOnly: true });
    return {};
  }
  const selection = await bootstrapSelection(options.setupArguments, signal, say, environment, undefined, undefined, entry);
  await validateBootstrapCorpus(environment, entry.expected);
  process.env.CAIRN_SETUP_SELECTION = JSON.stringify(selection);
  if (selection.join !== undefined && !options.setupArguments.includes("--join")) options.setupArguments.push("--join", selection.join);
  // Prerequisites may stop the bootstrap before setup can save complete answers.
  if (!options.setupArguments.includes("--answers")) try {
    await markBootstrapReceipt(site, "begin");
    await recordBootstrapFolders(site);
    const path = setupSelectionPath(environment);
    const folder = dirname(path), home = environment.USERPROFILE ?? environment.HOME;
    for (let current = folder; await ownershipBefore(current) === "created"; current = dirname(current)) {
      await recordBootstrapWrite(site, { kind: "folder", path: current }, current === folder ? "created" : "shared");
      if (home === undefined || !current.startsWith(`${home}${sep}`)) break;
    }
    await recordBootstrapWrite(site, { kind: "file", path }, await ownershipBefore(path));
    await saveSetupSelection(selection, environment, process.platform);
  } catch { say("Cannot save answers for the next run."); }
  const gh = await provisionTools({ selection, platform: process.platform, arch: process.arch, tools, node: process.execPath, environment, ...options.downloads === undefined ? {} : { downloads: options.downloads },
    signal, log, run, interactive: process.stdin.isTTY === true && process.stdout.isTTY === true && process.stderr.isTTY === true, say });
  return { setupRole: selection.role, ...(gh === undefined ? {} : { gh }) };
}

async function main(): Promise<void> {
  const controller = new AbortController();
  const interrupt = (): void => { controller.abort("SIGINT"); };
  const terminate = (): void => { controller.abort("SIGTERM"); };
  const hangup = (): void => { controller.abort("SIGHUP"); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  process.on("SIGHUP", hangup);
  try {
    if (process.version !== "v22.23.4") throw new Error("Run the bootstrap with Node 22.23.4.");
    if (process.argv.length === 3 && process.argv[2] === "--help") {
      process.stdout.write(`Usage: install.sh | install.ps1 [--downloads <url>] [--ref <sha>] [--join <host address|join line>] [--answers <file>] [--cloudflare-token-file <file>] [--restart-herdr] [--print-admit-line]\n       install.sh --cli-only [--downloads <url>] [--ref <sha>]\nDefault downloads: ${parseBootstrapArguments([]).downloads}\nCLI-only uses the public release unless --ref selects another public release.\nWith --ref alone outside CLI-only, download the private GitHub release.\n`);
      return;
    }
    process.env.PATH = [dirname(process.execPath), process.env.PATH ?? ""].join(delimiter);
    const native = nativeRun(controller.signal);
    const options = parseBootstrapArguments(process.argv.slice(2), undefined, process.env.CAIRN_BOOTSTRAP_CALLER_DIR ?? process.cwd());
    if (options.cliOnly) requireCliOnlyMember({ platform: process.platform, environment: process.env });
    const entry = { expected: options.cliOnly || options.launcherOnly !== undefined ? undefined : await checkOlderCorpusInstall(process.env) };
    if (entry.expected !== undefined) await validateBootstrapCorpus(process.env, entry.expected);
    let git: string | undefined;
    const { log, say } = await bootstrapOutput(process.env, undefined, undefined, options.cliOnly);
    log(`[timing] ${new Date(performance.timeOrigin).toISOString()} exit=0 ms=${Math.round(performance.now())} node startup`);
    const resolved: Run = (program, args, ...rest) => native(program === "git" && git !== undefined ? git : program, args, ...rest);
    const run = timedRun(resolved, log);
    const tools = process.platform === "win32"
      ? join(requireEnvironment("LOCALAPPDATA"), "Cairn", "tools") : join(homedir(), ".local", "share", "cairn", "tools");
    const prepared = await bootstrapTools(options, controller.signal, tools, run, say, log, entry);
    const { gh } = prepared;
    if (process.platform === "darwin" && options.launcherOnly === undefined) {
      const lookup = await run("/usr/bin/which", ["git"]);
      git = lookup.output.trim().split(/\r?\n/u)[0];
      if (lookup.code !== 0 || git === undefined || !isAbsolute(git)) throw new Error("Cannot locate Git.");
    }
    if (gh !== undefined) process.env.PATH = `${dirname(gh)}${delimiter}${process.env.PATH ?? ""}`;
    process.exitCode = await prepareCheckout({ source: dirname(dirname(fileURLToPath(import.meta.url))), home: homedir(), tools, ...prepared, ...(git === undefined ? {} : { git }),
      node: process.execPath, platform: process.platform, environment: process.env, run, say,
      log, signal: controller.signal }, options);
  } catch (error) {
    process.stderr.write(`cairn: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = controller.signal.aborted ? 130 : 1;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("SIGHUP", hangup);
  }
}

function requireEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || !isAbsolute(value)) throw new Error(`${name} must be absolute.`);
  return value;
}

if (isMainModule(process.argv[1], import.meta.url)) await main();
