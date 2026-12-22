/**
 * Loaded with `--import` by every package's `node --test` script and by the root and web test runners (CAI-3172); the
 * Vitest suites do not load it. It puts a shim for each guarded program first on PATH. A shim records the call and
 * exits non-zero, and the test process whose run made the call exits non-zero naming itself, so a test that reaches a
 * real docker, launchctl, systemctl or gh fails even when the code under test swallows the failed command. On Windows
 * it gives the run its own LOCALAPPDATA, HOME and USERPROFILE (the XDG folders unset), keeps an inherited PowerShell
 * module cache path (else uses the one under the original LOCALAPPDATA), and puts the lane's native Git first on PATH
 * for local fixtures.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { inheritedModuleCachePath } from "../packages/host-service/src/windows-child-environment.ts";
import { HOME_VARIABLES } from "../test-support/home-variables.mts";

const GUARDED_PROGRAMS = ["docker", "launchctl", "systemctl", "gh"] as const;
const GUARD_EXIT_CODE = 97;
const UNRECORDED_EXIT_CODE = 98;
const DIRECTORY_VARIABLE = "CAIRN_TEST_PROCESS_GUARD_DIR";
const LOG_VARIABLE = "CAIRN_TEST_PROCESS_GUARD_LOG";
const UNOWNED_LOG = "unowned.log";
const CALL_LOG = /^calls-\d+\.log$/u;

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

/** A log this process must have read and cannot is a failure: "could not check" never reads as clean. */
function report(path: string, owner: string, required: boolean): void {
  let calls: string;
  try {
    calls = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !required) return;
    process.stderr.write(`Cairn test guard: ${owner}'s call log ${path} is missing or unreadable, so its calls were not checked: ${String(error)}\n`);
    process.exitCode = 1;
    return;
  }
  const lines = calls.split("\n").filter((line) => line.length > 0);
  for (const line of lines) process.stderr.write(`Cairn test guard: ${owner} started the real ${line}\n`);
  if (lines.length > 0) process.exitCode = 1;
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
  const directory = mkdtempSync(join(tmpdir(), "cairn-test-guard-"));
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
  for (const folder of isolateWindowsHome(process.platform, directory, process.env)) mkdirSync(folder, { recursive: true });
  return { directory, created: true };
}
/** Windows keeps the install receipt under LOCALAPPDATA, so a test run gets its own and never the machine's (CAI-3789). */
export function isolatedLocalAppData(platform: NodeJS.Platform, guardDirectory: string): string | undefined {
  return platform === "win32" ? join(guardDirectory, "AppData", "Local") : undefined;
}

/**
 * On Windows, points HOME and USERPROFILE at one folder inside the guard folder and unsets the XDG folders, so they default
 * under it and a test that sets only HOME gets its own. Cairn resolves its state folder from them, so a test never writes
 * into the machine's, and code that needs HOME works where it is unset (CAI-6384). Returns the folder to create.
 */
export function isolateWindowsHome(platform: NodeJS.Platform, guardDirectory: string, environment: NodeJS.ProcessEnv): readonly string[] {
  if (platform !== "win32") return [];
  const home = join(guardDirectory, "home");
  for (const name of HOME_VARIABLES) {
    switch (name) {
      case "HOME": case "USERPROFILE": environment[name] = home; break;
      case "XDG_STATE_HOME": case "XDG_CONFIG_HOME": case "XDG_DATA_HOME": case "XDG_CACHE_HOME": delete environment[name]; break;
      // LOCALAPPDATA is the guard's own (isolatedWindowsVariables); APPDATA holds tools' own settings and stays.
      case "LOCALAPPDATA": case "APPDATA": break;
      default: { const unclassified: never = name; throw new Error(`unclassified home variable ${String(unclassified)}`); }
    }
  }
  // turbo derives its global config folder from USERPROFILE\AppData\Roaming and needs it to exist.
  return [home, join(home, "AppData", "Roaming")];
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

const fixtureGitDirectory = process.env.CAIRN_TEST_GIT_DIRECTORY;
if (process.platform === "win32" && fixtureGitDirectory !== undefined) {
  if (!isAbsolute(fixtureGitDirectory) || fixtureGitDirectory.includes(delimiter) || !statSync(join(fixtureGitDirectory, "git.exe"), { throwIfNoEntry: false })?.isFile()) throw new Error("Lane Git for Windows unavailable");
  prependPath(fixtureGitDirectory);
}
for (const name of [...process.env.NODE_TEST_CONTEXT === "child-v8" ? ["CAIRN_NIGHTLY_FAILURES_FILE"] : [], "HERDR_SOCKET_PATH", "HERDR_CLIENT_SOCKET_PATH", "HERDR_CONFIG_PATH"]) delete process.env[name];
const { directory, created } = installGuard();
const logName = `calls-${process.pid}.log`;
const log = join(directory, logName);
writeFileSync(log, "");
process.env[LOG_VARIABLE] = log;
const owner = process.argv[1] ?? "the node --test runner";
// One listener, so every log is read before the folder holding them is removed.
process.on("exit", () => {
  report(log, owner, true);
  if (!created) return;
  // A guarded child that was killed, or whose failure its parent ignored, left its log here unread.
  let names: string[] = [];
  try { names = readdirSync(directory); } catch (error) {
    process.stderr.write(`Cairn test guard: cannot list ${directory}, so other processes' calls were not checked: ${String(error)}\n`);
    process.exitCode = 1;
  }
  for (const name of names) if (CALL_LOG.test(name) && name !== logName) report(join(directory, name), `a guarded process (${name})`, true);
  report(join(directory, UNOWNED_LOG), "a process outside any test file", false);
  // A process ended just above this listener can hold a file for a moment on Windows.
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
