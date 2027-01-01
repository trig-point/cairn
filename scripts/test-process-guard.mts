/**
 * Loaded with `--import` by every package's `node --test` script and by the root and web test runners (CAI-3172); the
 * Vitest suites do not load it. It puts a shim for each guarded program first on PATH. A shim records the call and
 * exits non-zero, and the test process whose run made the call exits non-zero naming itself, so a test that reaches a
 * real docker, launchctl, systemctl or gh fails even when the code under test swallows the failed command. It gives the
 * run a home folder of its own and unsets every other variable that leads to the person's. On Windows it also gives the
 * run its own LOCALAPPDATA, keeps an inherited PowerShell module cache path (else uses the one under the original
 * LOCALAPPDATA), and puts the lane's native Git first on PATH for local fixtures. There it also counts each test file's
 * powershell.exe starts against its allowance (docs/TESTING.md), excluding any synchronous start that timed out.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative, win32 } from "node:path";
import { afterEach, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";
import { inheritedModuleCachePath } from "../packages/host-service/src/windows-child-environment.ts";
import { HOME_VARIABLES } from "../test-support/home-variables.mts";
import { createRunDirectory, GUARD_FAILURE_VARIABLE, guardFailureSign, removeRunDirectory, runTempEnvironment } from "../test-support/test-run-temp.mts";

const GUARDED_PROGRAMS = ["docker", "launchctl", "systemctl", "gh"] as const;
const GUARD_EXIT_CODE = 97;
const UNRECORDED_EXIT_CODE = 98;
const DIRECTORY_VARIABLE = "CAIRN_TEST_PROCESS_GUARD_DIR";
const LOG_VARIABLE = "CAIRN_TEST_PROCESS_GUARD_LOG";
const UNOWNED_LOG = "unowned.log";
const CALL_LOG = /^calls-\d+\.log$/u;
const STARTS_VARIABLE = "CAIRN_TEST_PROCESS_GUARD_STARTS";
const STARTS_ALLOWANCES = "scripts/powershell-start-allowances.json";
const POWERSHELL_PROGRAMS = new Set(["powershell", "powershell.exe"]);
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/u;
// The package suites that ci.yml and nightly.yml leave out on Windows, plus the root scripts suite.
const UNMEASURED_SUITES = /^(?:scripts|apps\/web|packages\/journeys)\//u;
const TEST_FILTERS = ["--test-name-pattern", "--test-skip-pattern", "--test-only"];

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}
/** A call the caller's log cannot take goes to the folder's own log, which the folder's creator always reads. */
function guardShim(program: string, directory: string): string {
  return [
    "#!/bin/sh",
    `unowned=${shellQuote(join(directory, UNOWNED_LOG))}`,
    `if ! printf '%s\\n' "${program} $*" 2>/dev/null >> "\${${LOG_VARIABLE}:-$unowned}"; then`,
    `  printf '%s\\n' "${program} $*" 2>/dev/null >> "$unowned" || {`,
    `    echo "Cairn test guard: a test started the real ${program} and no log could record it." >&2`,
    `    exit ${UNRECORDED_EXIT_CODE}`,
    "  }",
    "fi",
    `echo "Cairn test guard: a test started the real ${program}; give the code under test a fake." >&2`,
    `exit ${GUARD_EXIT_CODE}`,
    "",
  ].join("\n");
}

let unsigned = false;

// A caller may excuse the runner's exit status, and no test event carries this failure, so it is signed by pid.
export function failRun(): void {
  const folder = process.env[GUARD_FAILURE_VARIABLE];
  try {
    if (folder !== undefined) writeFileSync(guardFailureSign(folder, process.pid), "");
  } catch (error) {
    unsigned = true;
    process.stderr.write(`Cairn test guard: this failure could not be signed: ${String(error)}\n`);
  }
  // No caller excuses this status, so an unsigned failure stays red.
  process.exitCode = unsigned ? UNRECORDED_EXIT_CODE : 1;
}

/** A log this process must have read and cannot is a failure: "could not check" never reads as clean. */
function report(path: string, owner: string, required: boolean): void {
  let calls: string;
  try {
    calls = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !required) return;
    process.stderr.write(`Cairn test guard: ${owner}'s call log ${path} is missing or unreadable, so its calls were not checked: ${String(error)}\n`);
    failRun();
    return;
  }
  const lines = calls.split("\n").filter((line) => line.length > 0);
  for (const line of lines) process.stderr.write(`Cairn test guard: ${owner} started the real ${line}\n`);
  if (lines.length > 0) failRun();
}
function prependPath(directory: string): void {
  const path = process.env["PATH"] ?? "";
  if (path.split(delimiter)[0] !== directory) process.env["PATH"] = path.length === 0 ? directory : `${directory}${delimiter}${path}`;
}
/** Returns the shim folder, and whether this process made it and so must read every log in it and remove it. */
function installGuard(): { directory: string; created: boolean } {
  const inherited = process.env[DIRECTORY_VARIABLE];
  if (inherited !== undefined && existsSync(inherited)) {
    // A child started with its own PATH still finds the shims first.
    if (process.platform !== "win32") prependPath(inherited);
    return { directory: inherited, created: false };
  }
  const directory = createRunDirectory();
  if (process.platform !== "win32") {
    for (const program of GUARDED_PROGRAMS) {
      const shim = join(directory, program);
      writeFileSync(shim, guardShim(program, directory));
      chmodSync(shim, 0o755);
    }
    prependPath(directory);
  }
  process.env[DIRECTORY_VARIABLE] = directory;
  const variables = isolatedWindowsVariables(process.platform, directory, process.env);
  if (variables !== undefined) {
    mkdirSync(variables.LOCALAPPDATA, { recursive: true });
    // Playwright finds its installed browsers under the real LOCALAPPDATA unless told where they are.
    if (process.env["LOCALAPPDATA"] !== undefined) process.env["PLAYWRIGHT_BROWSERS_PATH"] ??= join(process.env["LOCALAPPDATA"], "ms-playwright");
    Object.assign(process.env, variables);
  }
  for (const [name, folder] of Object.entries(sharedToolFolders(process.platform, homedir(), process.env))) process.env[name] ??= folder;
  for (const folder of isolateHome(process.platform, directory, process.env)) mkdirSync(folder, { recursive: true });
  return { directory, created: true };
}
/** Windows keeps the install receipt under LOCALAPPDATA, so a test run gets its own and never the machine's (CAI-3789). */
export function isolatedLocalAppData(platform: NodeJS.Platform, guardDirectory: string): string | undefined {
  return platform === "win32" ? join(guardDirectory, "AppData", "Local") : undefined;
}

/**
 * Where Playwright's browsers, Corepack's package managers and the pnpm store are on macOS and Linux. A run names them
 * before its home changes, so no test downloads them again. Turbo's cache is in the checkout and needs no name.
 */
export function sharedToolFolders(platform: NodeJS.Platform, home: string, environment: NodeJS.ProcessEnv): Readonly<Record<string, string>> {
  if (platform === "win32") return {};
  const cache = environment["XDG_CACHE_HOME"] || join(home, ".cache");
  const data = environment["XDG_DATA_HOME"] || (platform === "darwin" ? join(home, "Library") : join(home, ".local", "share"));
  return {
    PLAYWRIGHT_BROWSERS_PATH: join(platform === "darwin" ? join(home, "Library", "Caches") : cache, "ms-playwright"),
    COREPACK_HOME: join(cache, "node", "corepack"),
    pnpm_config_store_dir: join(environment["PNPM_HOME"] || join(data, "pnpm"), "store"),
  };
}

/**
 * Points HOME (and USERPROFILE on Windows) at one folder inside the guard folder and unsets the other variables, so they
 * default under it and a test that sets only HOME gets its own. A default built from the home never leads to the person's,
 * and code that needs HOME works where it is unset (CAI-6384, CAI-7616). Code that asks userInfo() for the home still gets
 * the real one. Returns the folders to create.
 */
export function isolateHome(platform: NodeJS.Platform, guardDirectory: string, environment: NodeJS.ProcessEnv): readonly string[] {
  const home = join(guardDirectory, "home"), windows = platform === "win32";
  for (const name of HOME_VARIABLES) {
    // LOCALAPPDATA is the guard's own (isolatedWindowsVariables); APPDATA, gh's default too, holds tools' own settings and stays.
    if (windows && (name === "LOCALAPPDATA" || name === "APPDATA" || name === "GH_CONFIG_DIR")) continue;
    if (name === "HOME" || (windows && name === "USERPROFILE")) environment[name] = home;
    else delete environment[name];
  }
  // turbo derives its global config folder from USERPROFILE\AppData\Roaming and needs it to exist.
  return windows ? [home, join(home, "AppData", "Roaming")] : [home];
}

const MODULE_CACHE_FILE = "ModuleAnalysisCache";

/**
 * On Windows, the test run's own LOCALAPPDATA and a PowerShell module cache path: the inherited one, else PowerShell's
 * default under the original LOCALAPPDATA, else the run's own folder. The path is always set, never left to PowerShell.
 * Windows CI images point the variable at a prebuilt cache. Without it, every PowerShell start that loads a module rescans
 * all modules (about 12 s each on windows-latest), and a cache PowerShell writes itself does not help (CAI-6365).
 */
export function isolatedWindowsVariables(platform: NodeJS.Platform, guardDirectory: string, inherited: { LOCALAPPDATA?: string | undefined; PSModuleAnalysisCachePath?: string | undefined }): { LOCALAPPDATA: string; PSModuleAnalysisCachePath: string } | undefined {
  const localAppData = isolatedLocalAppData(platform, guardDirectory);
  if (localAppData === undefined) return undefined;
  const kept = inheritedModuleCachePath(inherited).PSModuleAnalysisCachePath;
  if (kept !== undefined) return { LOCALAPPDATA: localAppData, PSModuleAnalysisCachePath: kept };
  // Guard-only step on top of the shared rule: with no inherited path, point PowerShell at a computed one rather than leave it unset.
  const original = inherited.LOCALAPPDATA;
  const moduleCacheFolder = original === undefined || original === "" ? localAppData : join(original, "Microsoft", "Windows", "PowerShell");
  return { LOCALAPPDATA: localAppData, PSModuleAnalysisCachePath: join(moduleCacheFolder, MODULE_CACHE_FILE) };
}

type Launch = (...launchArguments: unknown[]) => unknown;
type Launchers = { ChildProcess: { prototype: { spawn: Launch } }; spawnSync: Launch; execFileSync: Launch; execSync: Launch };
type RecordStart = (program: string, seconds?: number) => void;
export type StartAllowances = { readonly [file: string]: { readonly count: number; readonly reason: string } };

const didStart = (value: unknown): boolean => ((value as { pid?: number } | null)?.pid ?? 0) > 0;

/** Wraps ChildProcess.prototype.spawn, which every asynchronous launch goes through; a failed start has no pid. */
export function countingSpawn(real: Launch, record: RecordStart): Launch {
  return function counted(this: { pid?: number }, ...launchArguments) {
    const result = real.apply(this, launchArguments);
    if (this.pid !== undefined) record((launchArguments[0] as { file: string }).file);
    return result;
  };
}

const ranOutOfTime = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";

/**
 * Wraps a synchronous launcher. With a shell, the program started is the shell, not the first argument. Timed-out starts
 * are not counted: slow runners cause them, and the product reruns those probes.
 */
export function countingSync(real: Launch, record: RecordStart, shellByDefault = false, now: () => number = () => process.uptime()): Launch {
  return function counted(this: unknown, ...launchArguments) {
    // The start is known to count only once the program has ended.
    const startedAt = now();
    const started = () => {
      const options = launchArguments.slice(1).find((value) => typeof value === "object" && value !== null && !Array.isArray(value)) as { shell?: unknown } | undefined;
      const shell = options?.shell || shellByDefault;
      record(typeof shell === "string" ? shell : shell ? "cmd.exe" : String(launchArguments[0]), startedAt);
    };
    let result: unknown;
    try { result = real.apply(this, launchArguments); }
    catch (error) {
      if (didStart(error) && !ranOutOfTime(error)) started();
      throw error;
    }
    // spawnSync answers a failed start with pid 0; execFileSync and execSync answer with output only after a start.
    if (typeof result !== "object" || result === null || !("pid" in result) || (didStart(result) && !ranOutOfTime((result as { error?: unknown }).error))) started();
    return result;
  };
}

export function isPowerShell(program: string): boolean {
  return POWERSHELL_PROGRAMS.has(win32.basename(program).toLowerCase());
}

export function readStartAllowances(read: () => string): StartAllowances {
  let text: string;
  try { text = read(); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const allowances = JSON.parse(text) as StartAllowances;
  for (const [file, entry] of Object.entries(allowances)) {
    if (!Number.isSafeInteger(entry.count) || entry.count < 2 || typeof entry.reason !== "string" || entry.reason === "") throw new Error(`${STARTS_ALLOWANCES}: ${file} needs a count of at least 2 and a reason`);
  }
  return allowances;
}

export function staleStartAllowances(allowances: StartAllowances, exists: (file: string) => boolean): string[] {
  return Object.keys(allowances).filter((file) => !exists(file)).map((file) => `${STARTS_ALLOWANCES}: ${file} no longer exists; remove its entry`);
}

const STACK_FRAMES = 40;

// Outside the checkout a path can hold the account's name; only its last part is kept.
const OUTSIDE_FOLDERS = /(?<=^|\(|^async )(?:file:|[A-Za-z]:|[\\/]).*[\\/]/u;

/** One start as the log holds it: program, seconds into the test process, the test case, and the callers, nearest first. */
export function describeStart(program: string, stack: string, root: string, seconds: number, testCase: string): string {
  const prefixes = [`${pathToFileURL(root).href.replace(/\/$/u, "")}/`, join(root, "/")];
  const callers = stack.split("\n").map((frame) => frame.trim()).filter((frame) => frame.startsWith("at ") && !/node:|test-process-guard\.mts/u.test(frame))
    .map((frame) => prefixes.reduce((text, prefix) => text.replaceAll(prefix, ""), frame.slice(3)).replace(OUTSIDE_FOLDERS, "").replaceAll("\\", "/"));
  return `${program}\t${seconds.toFixed(1)}s\t${testCase.replace(/\s+/gu, " ")}\t${callers.join(" < ")}`;
}

export function appendStart(path: string, program: string, root: string, seconds: number, testCase: string): void {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = STACK_FRAMES;
  const stack = new Error().stack ?? "";
  Error.stackTraceLimit = limit;
  appendFileSync(path, `${describeStart(program, stack, root, seconds, testCase)}\n`);
}

type CaseHook = (hook: (context: { name: string; fullName?: string }) => void) => void;

/**
 * Follows node:test's cases through its hooks. A start through a shared PowerShell helper has only the helper's frames,
 * so the running case is what says who asked.
 */
export function caseTracker(before: CaseHook, after: (hook: () => void) => void): () => string {
  const running: string[] = [];
  let last: string | undefined;
  before((context) => { running.push(context.fullName ?? context.name); });
  after(() => { last = running.pop(); });
  return () => running.at(-1) ?? (last === undefined ? "outside a case" : `after ${last}`);
}

function listStarts(lines: readonly string[]): string {
  return lines.map((line, position) => {
    const [, seconds, testCase, callers] = line.split("\t");
    return `\n  ${position + 1}. ${seconds ?? "?"} [${testCase ?? "no case recorded"}] ${callers || "no caller recorded"}`;
  }).join("");
}

/** A log or allowance that cannot be read is a failure, never a count of zero. */
export function judgeStarts(file: string, readLog: () => string, readAllowances: () => string, filtered: boolean): { failure?: string; notice?: string } {
  let lines: string[];
  let entry: StartAllowances[string] | undefined;
  try {
    lines = readLog().split("\n").filter((line) => line !== "");
    entry = readStartAllowances(readAllowances)[file];
  } catch (error) {
    return { failure: `${file}: its powershell.exe starts could not be checked: ${String(error)}` };
  }
  const count = lines.length;
  // Nobody can measure or keep a count for a suite that no Windows CI job runs.
  if (entry === undefined && UNMEASURED_SUITES.test(file)) return {};
  const limit = entry?.count ?? 1;
  if (count > limit) return { failure: `${file} started powershell.exe ${count} times; its allowance is ${limit}. Cases outside withSharedPowerShell already share one PowerShell session for the whole process, and each withSharedPowerShell call starts another. Put every case of a file inside one call, or use no call at all. Or use withIsolatedPowerShell and add an entry to ${STARTS_ALLOWANCES}.${listStarts(lines)}` };
  if (entry !== undefined && count < limit && !filtered) return { notice: `${file} started powershell.exe ${count} times; ${count < 2 ? "remove its entry from" : `lower its entry of ${limit} in`} ${STARTS_ALLOWANCES}.` };
  return {};
}

/** The allowance key of a test file. Both sides are resolved, as in main-module.mts. */
export function startsKey(root: string, owner: string): string {
  return relative(realpathSync.native(root), realpathSync.native(owner)).replaceAll("\\", "/");
}

/** Records this process's powershell.exe starts in a log that worker threads share and nothing truncates. */
function countStarts(directory: string): string {
  const owned = `${process.pid}:`;
  const inherited = process.env[STARTS_VARIABLE];
  const path = inherited?.startsWith(owned) ? inherited.slice(owned.length) : join(directory, `starts-${process.pid}-${randomUUID()}.log`);
  process.env[STARTS_VARIABLE] = owned + path;
  appendFileSync(path, "");
  const record: RecordStart = (program, seconds = process.uptime()) => {
    if (!isPowerShell(program)) return;
    try { appendStart(path, program, root, seconds, runningCase()); } catch (error) {
      process.stderr.write(`Cairn test guard: a powershell.exe start could not be recorded: ${String(error)}\n`);
      failRun();
    }
  };
  const childProcess = createRequire(import.meta.url)("node:child_process") as Launchers;
  childProcess.ChildProcess.prototype.spawn = countingSpawn(childProcess.ChildProcess.prototype.spawn, record);
  childProcess.spawnSync = countingSync(childProcess.spawnSync, record);
  childProcess.execFileSync = countingSync(childProcess.execFileSync, record);
  childProcess.execSync = countingSync(childProcess.execSync, record, true);
  // Named imports, made before or after this line, see the wrapped functions.
  syncBuiltinESMExports();
  return path;
}

const fixtureGitDirectory = process.env.CAIRN_TEST_GIT_DIRECTORY;
if (process.platform === "win32" && fixtureGitDirectory !== undefined) {
  if (!isAbsolute(fixtureGitDirectory) || fixtureGitDirectory.includes(delimiter) || !statSync(join(fixtureGitDirectory, "git.exe"), { throwIfNoEntry: false })?.isFile()) throw new Error("Lane Git for Windows unavailable");
  prependPath(fixtureGitDirectory);
}
for (const name of [...process.env.NODE_TEST_CONTEXT === "child-v8" ? ["CAIRN_NIGHTLY_FAILURES_FILE"] : [], "HERDR_SOCKET_PATH", "HERDR_CLIENT_SOCKET_PATH", "HERDR_CONFIG_PATH"]) delete process.env[name];
const { directory, created } = installGuard();
Object.assign(process.env, runTempEnvironment(directory));
const logName = `calls-${process.pid}.log`;
const log = join(directory, logName);
writeFileSync(log, "");
process.env[LOG_VARIABLE] = log;
const root = fileURLToPath(new URL("..", import.meta.url));
const owner = process.argv[1] ?? "the node --test runner";
const counted = Symbol.for("cairn.test-process-guard.starts");
const shared = globalThis as { [counted]?: true };
let runningCase = (): string => "outside a case";
const startsLog = process.platform === "win32" && !shared[counted] ? countStarts(directory) : undefined;
shared[counted] = true;
// The "node --test" process itself also has a test file in argv; only the process that runs the file is judged.
const judged = startsLog !== undefined && isMainThread && TEST_FILE.test(owner) && (process.env.NODE_TEST_CONTEXT?.startsWith("child") === true || !process.execArgv.includes("--test"))
  ? startsKey(root, owner) : undefined;

if (judged !== undefined) runningCase = caseTracker(beforeEach, afterEach);

function reportStarts(path: string, file: string): void {
  const filtered = process.execArgv.some((argument) => TEST_FILTERS.some((filter) => argument.startsWith(filter)));
  const { failure, notice } = judgeStarts(file, () => readFileSync(path, "utf8"), () => readFileSync(join(root, STARTS_ALLOWANCES), "utf8"), filtered);
  if (notice !== undefined) process.stderr.write(`Cairn test guard: ${notice}\n`);
  if (failure === undefined) return;
  process.stderr.write(`Cairn test guard: ${failure}\n`);
  failRun();
}
// One listener, so every log is read before the folder holding them is removed.
process.on("exit", () => {
  if (unsigned) process.exitCode = UNRECORDED_EXIT_CODE;
  report(log, owner, true);
  if (startsLog !== undefined && judged !== undefined) reportStarts(startsLog, judged);
  if (!created) return;
  // A guarded child that was killed, or whose failure its parent ignored, left its log here unread.
  let names: string[] = [];
  try { names = readdirSync(directory); } catch (error) {
    process.stderr.write(`Cairn test guard: cannot list ${directory}, so other processes' calls were not checked: ${String(error)}\n`);
    failRun();
  }
  for (const name of names) if (CALL_LOG.test(name) && name !== logName) report(join(directory, name), `a guarded process (${name})`, true);
  report(join(directory, UNOWNED_LOG), "a process outside any test file", false);
  removeRunDirectory(directory);
});
