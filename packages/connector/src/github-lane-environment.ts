import { constants } from "node:fs";
import { access, chmod, link, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveAgentCliInLoginShell, securePrivateDirectory, type AgentCliResolution } from "@cairn/host-service";
import { quote } from "@cairn/host-service/windows-powershell";
import { GITHUB_HOST, resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import { normalizeRepositoryKey } from "@cairn/contract";
import { EXPECTED_REPOSITORY_REFUSALS as REFUSALS, GITHUB_WITHOUT_REPOSITORY_REFUSALS as WITHOUT_REPOSITORY } from "@cairn/contract/fleet";
import { requireLaneGitIdentity, requireWindowsGitLongPaths } from "./lane-git-prerequisites.ts";
import { MUSE_API_KEY_NAMES } from "./child-environment.ts";
import { quoteForPosixShell } from "./environment-probe.ts";
import type { AgentRole } from "@cairn/contract";
import { roleForAgentName } from "./dispatch-roster.ts";
import { GIT_RELAY_PATH, githubRepositoryOwner } from "./github-git-relay.ts";
import { installWindowsGitHubLauncher, windowsGitHubLauncherDirectory, writeWindowsLauncherManifest } from "./windows-gh-launcher.ts";

const execute = promisify(execFile);
export const GITHUB_CLI_NOT_FOUND = WITHOUT_REPOSITORY.cliMissing;
export const GITHUB_LANE_GIT_NOT_FOUND = WITHOUT_REPOSITORY.gitMissing;
export const GITHUB_GIT_RELAY_UNAVAILABLE = WITHOUT_REPOSITORY.relayUnavailable;
export const originRemote = "origin";
export const originUrlKey = `remote.${originRemote}.url`;
export const gitIncludePathKey = "include.path";
const gitOverrideNames = "GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT GIT_ASKPASS";
const gitOverridePattern = "GIT_CONFIG_(KEY|VALUE)_[A-Za-z0-9_]*";
export const githubLaneGitOverride = new RegExp(`^(${gitOverrideNames.replaceAll(" ", "|")}|${gitOverridePattern})$`, "u");

function gitRelayConfig(port: number | "retired"): string {
  const retiredProtocol = "cairn-relay-unavailable";
  const relay = port === "retired" ? `${retiredProtocol}://${GITHUB_HOST}/` : `http://127.0.0.1:${port}${GIT_RELAY_PATH}`;
  const refuse = relay + "ssh-refused/";
  return [
    `[url "${relay}"]`, `insteadOf = https://${GITHUB_HOST}/`,
    `[url "${refuse}"]`,
    ...[GITHUB_HOST, `ssh.${GITHUB_HOST}`].flatMap(host =>
      [`git@${host}:`, `${host}:`, `git://${host}/`, ...["ssh", "git+ssh"].flatMap(protocol =>
        ["", "git@"].flatMap(user => ["/", ":"].map(end => `${protocol}://${user}${host}${end}`)))].map(url => "insteadOf = " + url)),
    `[credential "https://${GITHUB_HOST}"]`, "helper =", "interactive = false",
    `[credential "${relay}"]`, "helper =", "interactive = false",
    ...(port === "retired" ? [`[protocol "${retiredProtocol}"]`, "allow = never"]
      : [`[http "${relay}"]`, "proxy =", "followRedirects = false", "extraHeader ="]), "",
  ].join("\n");
}

export async function writeGitRelayConfig(directory: string, port: number | "retired"): Promise<void> {
  const staged = join(directory, `gitconfig-${randomUUID()}`);
  await writeFile(staged, gitRelayConfig(port), { flag: "wx", mode: 0o600 });
  try { await rename(staged, join(directory, "gitconfig")); }
  finally { await rm(staged, { force: true }); }
}

export async function readGitRelayRoute(path: string): Promise<number | "retired" | undefined> {
  const config = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (config === gitRelayConfig("retired")) return "retired";
  const port = Number(/^\[url "http:\/\/127[.]0[.]0[.]1:([1-9][0-9]{0,4})\//u.exec(config ?? "")?.[1]);
  if (port <= 65535 && config === gitRelayConfig(port)) return port;
  return undefined;
}

type ReadGitConfig = (args: readonly string[], missingStatus?: number) => Promise<string | undefined>;

export async function repairPrimaryGitRelayInclude(path: string, git: ReadGitConfig, readOnly = false): Promise<boolean> {
  const [gitDir, commonDir, ...extra] = (await git(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]))?.trim().split(/\r?\n/u) ?? [];
  if (!gitDir || !commonDir || extra.length > 0) return false;
  const enabled = await git(["config", "--local", "--type=bool", "--get", worktreeConfigKey], 1);
  if (!readOnly && enabled?.trim() === "true" && await readGitRelayRoute(path) !== undefined) {
    // The primary config lives in the common directory even when Git runs from a linked worktree.
    await git(["config", "--file", join(commonDir, "config.worktree"), "--fixed-value", "--unset-all", gitIncludePathKey, path], 5);
  }
  return gitDir === commonDir;
}

type GitHubWorkspaceEnvironment = Readonly<{ CAIRN_GITHUB_REPO: string; CAIRN_TEST_GIT_DIRECTORY?: string }>;

export async function configureGitHubWorktree(cwd: string, directory: string, signal: AbortSignal,
  environment = process.env): Promise<GitHubWorkspaceEnvironment> {
  const worktree = await probeGitHubWorktree(cwd, directory, signal, undefined, environment);
  const finish = await worktree?.install();
  await finish?.(true);
  return { CAIRN_GITHUB_REPO: worktree?.repo ?? "", ...(process.platform === "win32"
    ? { CAIRN_TEST_GIT_DIRECTORY: join(directory, "test-git") } : {}) };
}

export type FinishGitHubWorktree = (keep: boolean) => Promise<void>;
export type GitHubWorktree = Readonly<{ repo: string; install(): Promise<FinishGitHubWorktree | undefined> }>;
const pendingWorktreeIncludes = new Map<string, Promise<void>>();
const worktreeConfigKey = "extensions.worktreeConfig";

export class GitHubWorktreeRefusal extends Error {}

function recordedRepoMismatch(repo: string): GitHubWorktreeRefusal {
  return new GitHubWorktreeRefusal(`Git checkout does not match recorded GitHub repo ${repo}.`);
}

function gitProbeEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const windows = process.platform === "win32";
  return Object.fromEntries(Object.entries(environment).filter(([key]) =>
    !githubLaneGitOverride.test(windows ? key.toUpperCase() : key) && !/^GIT_(?:CONFIG|DIR|WORK_TREE|COMMON_DIR|TRACE.*)$/iu.test(key)));
}

function isNotGitRepository(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === 128 && "stderr" in error
    && typeof error.stderr === "string" && /^fatal: not a git repository\b/u.test(error.stderr);
}

/** Reads the checkout's origin and writes nothing. Refusals carry no Git text, because an address can hold a token. */
export async function requireExpectedRepository(cwd: string | undefined, directory: string | undefined, expected: string,
  signal: AbortSignal, environment = process.env): Promise<void> {
  if (directory === undefined) throw new GitHubWorktreeRefusal(REFUSALS.noLaneSetup);
  if (cwd === undefined || !isAbsolute(cwd)) throw new GitHubWorktreeRefusal(REFUSALS.notCheckout);
  const laneBin = process.platform === "win32" ? dirname(directory) : directory;
  const program = await findNativeGit(laneBin, environment);
  if (program === undefined) throw new GitHubWorktreeRefusal(REFUSALS.unreadable);
  const env = { ...gitProbeEnvironment(environment), LC_ALL: "C" };
  const read = async (args: readonly string[], refusal: (error: unknown) => string) => {
    try {
      return (await execute(program, args, { cwd, env, signal, windowsHide: true })).stdout.trim();
    } catch (error) {
      signal.throwIfAborted();
      throw new GitHubWorktreeRefusal(refusal(error));
    }
  };
  await read(["rev-parse", "--show-toplevel"], error => isNotGitRepository(error) ? REFUSALS.notCheckout : REFUSALS.unreadable);
  const url = await read(["config", "--includes", "--get", originUrlKey],
    error => error instanceof Error && "code" in error && error.code === 1 ? REFUSALS.noAddress : REFUSALS.unreadable);
  // Judged after the comparison, so another repository keeps its own line whatever the relay's state.
  let relayFailure: unknown;
  const port = await readGitRelayRoute(join(laneBin, "gitconfig")).catch((cause: unknown) => {
    relayFailure = cause;
    return undefined;
  });
  const relay = typeof port === "number" ? `http://127.0.0.1:${port}${GIT_RELAY_PATH}` : undefined;
  const repo = repositoryFromRoute(url, relay);
  if (repo === undefined) throw new GitHubWorktreeRefusal(REFUSALS.noAddress);
  if (normalizeRepositoryKey(repo) !== expected) throw new GitHubWorktreeRefusal(REFUSALS.otherRepository);
  if (relay === undefined) throw new GitHubWorktreeRefusal(REFUSALS.noLaneSetup, { cause: relayFailure });
}

/** The current folder's origin repository: undefined with no checkout or origin, empty for an origin Cairn doesn't take. */
export async function readCheckoutRepository(program: string, laneBin: string, signal: AbortSignal,
  environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  const env = { ...gitProbeEnvironment(environment), LC_ALL: "C" };
  const git = async (args: readonly string[]) => (await execute(program, args, { env, signal, windowsHide: true })).stdout.trim();
  try {
    await git(["rev-parse", "--git-dir"]);
    const url = await git(["config", "--includes", "--get", originUrlKey]);
    const port = url.startsWith("http://127.0.0.1:") ? await readGitRelayRoute(join(laneBin, "gitconfig")) : undefined;
    return repositoryFromRoute(url, typeof port === "number" ? `http://127.0.0.1:${port}${GIT_RELAY_PATH}` : undefined) ?? "";
  } catch (error) {
    if (isNotGitRepository(error) || (error instanceof Error && "code" in error && error.code === 1)) return undefined;
    // No Git text: an address can hold a token.
    throw new GitHubWorktreeRefusal("Could not read this checkout's GitHub origin.", { cause: error });
  }
}

/** Whose GitHub login an agent without a repository gets. An unreadable or unknown value never means "machine". */
export async function githubWithoutRepository(read: (() => Promise<string | undefined>) | undefined): Promise<"machine" | "cairn"> {
  const value = await read?.().catch((cause: unknown) => {
    throw new GitHubWorktreeRefusal(WITHOUT_REPOSITORY.settingUnreadable, { cause });
  });
  if (value === undefined || value === "machine") return "machine";
  if (value === "cairn") return value;
  throw new GitHubWorktreeRefusal(WITHOUT_REPOSITORY.settingUnknown);
}

export async function probeGitHubWorktree(cwd: string, directory: string, signal: AbortSignal,
  savedRepo?: string, environment = process.env, readOnly = false): Promise<GitHubWorktree | undefined> {
  if (!isAbsolute(cwd)) throw new Error("GitHub worktree path unavailable.");
  const windows = process.platform === "win32";
  const laneBin = windows ? dirname(directory) : directory;
  const env = gitProbeEnvironment(environment);
  const program = await findNativeGit(laneBin, environment);
  if (program === undefined) throw new GitHubWorktreeRefusal(GITHUB_LANE_GIT_NOT_FOUND);
  const git = (args: readonly string[], activeSignal?: AbortSignal) =>
    execute(program, args, { cwd, env: { ...env, LC_ALL: "C" }, signal: activeSignal, windowsHide: true });
  const top = await git(["rev-parse", "--show-toplevel"], signal)
    .then(result => result.stdout.trim(), (error: unknown) => {
      if (isNotGitRepository(error)) return "";
      throw error;
    });
  if (top === "") {
    if (savedRepo !== undefined) throw recordedRepoMismatch(savedRepo);
    return undefined;
  }
  const get = (scope: readonly string[], key: string, value?: string) =>
    git(["config", ...scope, ...(value === undefined ? ["--get", key] : ["--fixed-value", "--get", key, value])], signal)
      .then(result => result.stdout.trim(), (error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === 1) return undefined;
        throw error;
      });
  const local = ["--local"];
  const localBool = [...local, "--type=bool"];
  const worktree = ["--worktree"];
  const path = join(laneBin, "gitconfig");
  const primary = await repairPrimaryGitRelayInclude(path, async (args, missingStatus) =>
    git(args, signal).then(result => result.stdout, (error: unknown) => {
      if (missingStatus !== undefined && error instanceof Error && "code" in error && error.code === missingStatus) return undefined;
      throw error;
    }), readOnly);
  const configState = async () => {
    const enabled = await get(localBool, worktreeConfigKey) === "true";
    if (!enabled && (await get(localBool, "core.bare") === "true" || await get(local, "core.worktree") !== undefined)) {
      throw new GitHubWorktreeRefusal("GitHub access needs worktree Git config.");
    }
    return enabled;
  };
  const readOrigin = async () => await get(["--includes"], originUrlKey) ?? "";
  const originUrl = await readOrigin();
  const origin = URL.parse(originUrl);
  const githubRepo = githubRepositoryFromOrigin(origin, undefined);
  const loopback = origin?.protocol === "http:" && origin.hostname === "127.0.0.1" && origin.pathname.startsWith(GIT_RELAY_PATH);
  const readRelay = async () => {
    const port = await readGitRelayRoute(path).catch((cause: unknown) => {
      throw new GitHubWorktreeRefusal(GITHUB_GIT_RELAY_UNAVAILABLE, { cause });
    });
    if (typeof port !== "number") throw new GitHubWorktreeRefusal(GITHUB_GIT_RELAY_UNAVAILABLE);
    return `http://127.0.0.1:${port}${GIT_RELAY_PATH}`;
  };
  const relay = githubRepo !== undefined || loopback ? await readRelay() : undefined;
  const repo = githubRepo ?? repositoryFromRoute(originUrl, relay);
  if (savedRepo !== undefined && repo?.toLowerCase() !== savedRepo.toLowerCase()) throw recordedRepoMismatch(savedRepo);
  if (repo === undefined || relay === undefined) return undefined;
  const verifyDestinations = async () => {
    const route = await readRelay();
    if (repositoryFromRoute(await readOrigin(), route)?.toLowerCase() !== repo.toLowerCase()) throw recordedRepoMismatch(repo);
    const urls = await Promise.all([[], ["--push"]].map(flags =>
      git(["-c", `${gitIncludePathKey}=${path}`, "remote", "get-url", ...flags, "--all", originRemote], signal)));
    if (urls.some(result => result.stdout.trim().split(/\r?\n/u).some(url => !url.startsWith(route) ||
      repositoryFromRoute(url, route)?.toLowerCase() !== repo.toLowerCase()))) {
      await readRelay();
      throw new GitHubWorktreeRefusal("Remove the conflicting GitHub URL rewrite.");
    }
  };
  if (!primary) await configState();
  await verifyDestinations();
  const readGitConfig = (args: readonly string[]) =>
    git(args, signal).then(result => result.stdout, (error: unknown) => {
      signal.throwIfAborted();
      if (error instanceof Error && "code" in error && error.code === 1) return undefined;
      throw new Error("Could not check Git config.");
    });
  try {
    await requireLaneGitIdentity(readGitConfig);
    if (windows) await requireWindowsGitLongPaths(readGitConfig);
  } catch (error) {
    signal.throwIfAborted();
    throw new GitHubWorktreeRefusal(error instanceof Error ? error.message : "Could not check Git config.");
  }
  if (primary) return { repo, install: () => Promise.resolve(undefined) };
  const commonDir = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], signal)).stdout.trim();
  return { repo, install: async () => {
    // Linked worktrees share the extension flag, so hold the claim until launch outcome is known.
    const previous = pendingWorktreeIncludes.get(commonDir);
    const pending = Promise.withResolvers<void>();
    pendingWorktreeIncludes.set(commonDir, pending.promise);
    const release = () => {
      if (pendingWorktreeIncludes.get(commonDir) === pending.promise) pendingWorktreeIncludes.delete(commonDir);
      pending.resolve();
    };
    let enabled = false;
    let installed = false;
    let previousFlag: string | undefined;
    const restoreFlag = async () => {
      if (!enabled) return;
      const args = previousFlag === undefined ? ["--unset", worktreeConfigKey, "true"]
        : ["--replace-all", worktreeConfigKey, previousFlag, "true"];
      await git(["config", ...local, "--fixed-value", ...args]);
    };
    const finish: FinishGitHubWorktree = async keep => {
      try {
        if (keep) return;
        try {
          if (installed) await git(["config", ...worktree, "--fixed-value", "--unset-all", gitIncludePathKey, path]);
        } finally {
          await restoreFlag();
        }
      } finally { release(); }
    };
    try {
      await previous;
      const wasEnabled = await configState();
      if (!wasEnabled) previousFlag = await get(local, worktreeConfigKey);
      await verifyDestinations();
      signal.throwIfAborted();
      if (!wasEnabled) {
        await git(["config", ...local, worktreeConfigKey, "true"]);
        enabled = true;
      }
      const present = await get(worktree, gitIncludePathKey, path) !== undefined;
      // Enabling the extension can expose a worktree's existing remote settings.
      await verifyDestinations();
      signal.throwIfAborted();
      if (present) {
        if (enabled) return finish;
        release();
        return undefined;
      }
      await git(["config", ...worktree, "--add", gitIncludePathKey, path]);
      installed = true;
      return finish;
    } catch (error) {
      await finish(false).catch(cleanupError => {
        if (error instanceof Error) error.cause = cleanupError;
      });
      throw error;
    }
  } };
}

function repositoryFromRoute(url: string, route: string | undefined): string | undefined {
  const relayPath = route !== undefined && url.startsWith(route) ? url.slice(route.length) : undefined;
  return githubRepositoryFromOrigin(URL.parse(url), relayPath);
}

function githubRepositoryFromOrigin(origin: URL | null, relayPath: string | undefined): string | undefined {
  if (origin === null || origin.username || origin.password || origin.search || origin.hash) return;
  if (relayPath?.toLowerCase().startsWith("ssh-refused/")) return;
  const repoPath = relayPath ?? (origin.origin === `https://${GITHUB_HOST}` ? origin.pathname.slice(1) : "");
  const repository = repoPath.replace(/([^/])\.git$/iu, "$1");
  return githubRepositoryOwner(repository) === undefined ? undefined : repository;
}

async function findLaneExecutable(name: string, path: string | undefined, shim: string): Promise<string | undefined> {
  const laneBin = await realpath(shim).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return shim;
    throw error;
  });
  for (const directory of path?.split(delimiter) ?? []) {
    if (!isAbsolute(directory)) continue;
    try {
      const canonical = await realpath(directory);
      if (isInsideLaneBin(canonical, laneBin)) continue;
      const executable = await realpath(join(canonical, name));
      if (isInsideLaneBin(dirname(executable), laneBin) || !(await stat(executable)).isFile()) continue;
      await access(executable, constants.X_OK);
      return executable;
    } catch { continue; }
  }
  return undefined;
}

function findNativeGit(laneBin: string, environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  return process.platform === "win32" ? findLaneExecutable("git.exe", windowsVariable(environment, "PATH"), laneBin)
    : findLaneExecutable("git", environment.PATH ?? "/usr/bin:/bin", laneBin);
}

export function findRelayGit(stateRoot: string, environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  return findNativeGit(join(stateRoot, "lane-bin"), environment);
}

function windowsVariable(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  return Object.entries(environment).find(([key]) => key.toUpperCase() === name)?.[1];
}

function isInsideLaneBin(candidate: string, laneBin: string): boolean {
  if (process.platform !== "win32") return candidate === laneBin;
  const fromRoot = relative(laneBin, candidate);
  return !isAbsolute(fromRoot) && fromRoot.split(sep)[0] !== "..";
}

async function resolveGitHubCliInAccountShell(environment: NodeJS.ProcessEnv,
  resolveLogin: (environment: NodeJS.ProcessEnv) => Promise<AgentCliResolution>): Promise<AgentCliResolution> {
  let shell = environment.SHELL;
  if (!isAbsolute(shell ?? "")) {
    try { shell = userInfo().shell ?? undefined; }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ERR_SYSTEM_ERROR")) throw error;
      return { found: false, command: "gh", detail: "Cannot read the account login shell" };
    }
  }
  return resolveLogin({ ...environment, SHELL: shell });
}

export async function resolvePosixGitHubCli(directory: string, environment: NodeJS.ProcessEnv,
  resolveLogin = (loginEnvironment: NodeJS.ProcessEnv) => resolveAgentCliInLoginShell("gh", undefined, loginEnvironment)):
  Promise<Readonly<{ executable: string | undefined; lookupFailed?: true }>> {
  const inherited = await findLaneExecutable("gh", environment.PATH, directory);
  if (inherited !== undefined) return { executable: inherited };
  const login = await resolveGitHubCliInAccountShell(environment, resolveLogin);
  if (!login.found) return login.absent === true ? { executable: undefined } : { executable: undefined, lookupFailed: true };
  // A login shell can select a hashed command outside its PATH.
  const searchPath = [dirname(login.executable), ...(login.searchPath ?? [])].join(delimiter);
  return { executable: await findLaneExecutable("gh", searchPath, directory) };
}

export async function installGitHubLaneCommands(stateRoot: string, credentialPath: string, environment = process.env, enableWindows = false,
  report?: (message: string) => void): Promise<string | undefined> {
  const windows = process.platform === "win32";
  if (windows ? !enableWindows : process.platform !== "darwin" && process.platform !== "linux") return undefined;
  const directory = join(stateRoot, "lane-bin");
  const entry = fileURLToPath(new URL(import.meta.url.endsWith(".js") ? "./github-lane-entry.js" : "./github-lane-entry.ts", import.meta.url));
  const socket = resolveSpawnRelaySocketPath(stateRoot);
  if (windows) {
    await securePrivateDirectory(directory);
    const laneBin = await realpath(directory);
    const shim = windowsGitHubLauncherDirectory(laneBin);
    const bashShim = windowsPathToGitBash(shim);
    await mkdir(shim, { recursive: true });
    const path = windowsVariable(environment, "PATH");
    const systemRoot = windowsVariable(environment, "SYSTEMROOT");
    if (systemRoot === undefined || !isAbsolute(systemRoot)) throw new Error("Windows system directory unavailable");
    const [executable, git, launch] = await Promise.all([
      findLaneExecutable("gh.exe", path, laneBin), findNativeGit(laneBin, environment), installWindowsGitHubLauncher(shim),
    ]);
    const gitShim = join(shim, "git.exe");
    // The Git install can contain tools that would shadow the lane's pinned Node and pnpm.
    const fixtureDirectory = join(shim, "test-git");
    const fixtureGit = join(fixtureDirectory, "git.exe");
    await mkdir(fixtureDirectory, { recursive: true });
    await Promise.all([gitShim, fixtureGit].map(target => link(launch, target).catch((error: unknown) => {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    })));
    await Promise.all([
      writeWindowsLauncherManifest(launch, [process.execPath, entry, executable ?? "", stateRoot, credentialPath, socket, git ?? "", systemRoot]),
      writeWindowsLauncherManifest(gitShim, [process.execPath, entry, "--git", git ?? "", stateRoot, credentialPath]),
      writeWindowsLauncherManifest(fixtureGit, [git ?? ""]),
      // Claude sources this after Git Bash's login profile resets PATH order.
      writeLaneScript(shim, "claude-env", githubLaneSetup(bashShim)),
    ]);
    if (executable === undefined) report?.(GITHUB_CLI_NOT_FOUND);
    if (git === undefined) report?.(GITHUB_LANE_GIT_NOT_FOUND);
    return shim;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const status = await lstat(directory);
  if (!status.isDirectory() || status.uid !== process.getuid?.()) throw new Error("GitHub lane command directory is not private");
  await chmod(directory, 0o700);
  const { executable, lookupFailed } = await resolvePosixGitHubCli(directory, environment);
  const git = await findRelayGit(stateRoot, environment) ?? "/usr/bin/git";
  const gh = executable === undefined ? `#!/bin/sh\nprintf '%s\\n' '${GITHUB_CLI_NOT_FOUND}' >&2\nexit 127`
    : `#!/bin/sh\nunset NODE_OPTIONS NODE_DEBUG NODE_DEBUG_NATIVE GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN\nexec ${
        [process.execPath, entry, executable, stateRoot, credentialPath, socket].map(quoteForPosixShell).join(" ")
      } "$@"`;
  const gitScript = posixLaneGitScript(entry, git, stateRoot, credentialPath);
  for (const [tool, script] of [["gh", gh], ["claude-env", githubLaneSetup(directory)], ["git", gitScript]] as const) {
    await writeLaneScript(directory, tool, script);
  }
  if (executable === undefined) report?.(lookupFailed === true ? "Could not check GitHub CLI" : GITHUB_CLI_NOT_FOUND);
  return directory;
}

async function writeLaneScript(directory: string, name: string, script: string): Promise<void> {
  const staged = join(directory, `${name}-${randomUUID()}`);
  await writeFile(staged, script + "\n", { flag: "wx", mode: 0o700 });
  try { await rename(staged, join(directory, name)); }
  finally { await rm(staged, { force: true }); }
}

export function posixLaneGitScript(entry: string, git: string, stateRoot: string, credentialPath: string): string {
  return "#!/bin/sh\nunset NODE_OPTIONS NODE_DEBUG NODE_DEBUG_NATIVE\nexec " +
    [process.execPath, entry, "--git", git, stateRoot, credentialPath].map(quoteForPosixShell).join(" ") + ' "$@"';
}

export function windowsPathToGitBash(path: string): string {
  if (!/^[A-Za-z]:[\\/]/u.test(path)) throw new Error("Expected a drive-absolute Windows path");
  return `/${path[0]!.toLowerCase()}${path.slice(2).replaceAll("\\", "/")}`;
}

export function githubLaneSetup(directory: string): string {
  return [
    `unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN ${gitOverrideNames}`,
    `for cairn_git_config in $(/usr/bin/env | /usr/bin/sed -En 's/^(${gitOverridePattern})=.*/\\1/p' | /usr/bin/paste -sd ' ' -); do unset "$cairn_git_config"; done`,
    `unset cairn_git_config; export PATH=${quoteForPosixShell(directory)}:"$PATH"`,
  ].join("; ");
}

/** Every Muse key name, each to be taken out. */
type MuseKeysRemoved = Partial<Record<(typeof MUSE_API_KEY_NAMES)[number], undefined>>;
const museKeysRemoved: MuseKeysRemoved = Object.fromEntries(MUSE_API_KEY_NAMES.map(name => [name, undefined]));

/** What a start exports into its pane; undefined means the pane must not carry that name. */
export type AgentStartEnvironment = MuseKeysRemoved & Readonly<{
  CAIRN_AGENT_KIND: AgentRole | undefined;
  /** Never set: each session compacts at the number in the user's settings. */
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined;
}>;

// With no known role, a "-director" name stays unset: agent-config's hooks then look up the live name, so a rename is followed.
export function agentStartEnvironment(start: Readonly<{
  name: string; kind?: string | undefined; agentRole?: AgentRole | null | undefined;
}>): AgentStartEnvironment {
  const role = start.agentRole ?? (start.name.endsWith("-director") ? undefined : roleForAgentName(start.name));
  return { CAIRN_AGENT_KIND: role, CLAUDE_CODE_AUTO_COMPACT_WINDOW: undefined,
    ...(start.kind === "muse" ? museKeysRemoved : {}) };
}

// The wire and the identity store accept only a known role.
function startEnvironmentEntries(environment: AgentStartEnvironment): [string, string | undefined][] {
  return Object.entries(environment);
}

export function posixAgentStartEnvironment(environment: AgentStartEnvironment): string {
  return startEnvironmentEntries(environment)
    .map(([name, value]) => value === undefined ? `unset ${name}` : `export ${name}=${quoteForPosixShell(value)}`).join("; ");
}

function powerShellStartEnvironment(environment: AgentStartEnvironment | undefined): string[] {
  return environment === undefined ? [] : startEnvironmentEntries(environment)
    .map(([name, value]) => `$env:${name} = ${value === undefined || value === "" ? "$null" : quote(value)}`);
}

function cmdStartEnvironment(environment: AgentStartEnvironment | undefined): string[] {
  return environment === undefined ? [] : startEnvironmentEntries(environment).map(([name, value]) => `@set "${name}=${value ?? ""}"`);
}

/** The line that takes only Muse's keys out of a terminal, for the shell standing in it; undefined is a POSIX one. */
export function typedMuseKeyUnset(shell: "ps" | "cmd" | undefined): string {
  const environment = museKeysRemoved as AgentStartEnvironment;
  if (shell === undefined) return posixAgentStartEnvironment(environment);
  return shell === "ps" ? powerShellStartEnvironment(environment).join("; ") : cmdStartEnvironment(environment).join(" & ");
}

export function githubLaneLaunchSetup(directory: string, repo: string, claude: boolean, announce: boolean): string {
  const hook = claude ? `; export CLAUDE_ENV_FILE=${quoteForPosixShell(join(directory, "claude-env"))}` : "";
  // A lane without a repository has an empty one and no name to announce.
  const notice = announce && repo !== "" ? `; printf '%s\\n' ${quoteForPosixShell(`GitHub relay on for ${repo}`)}` : "";
  return `${githubLaneSetup(directory)}; export CAIRN_GITHUB_REPO=${quoteForPosixShell(repo)}${hook}${notice}`;
}

/** Succeeds only when gh and git each resolve to Cairn's own command. */
export function githubLaneProof(directory: string): string {
  return ["gh", "git"].map(tool => `[ "$(command -v ${tool})" = ${quoteForPosixShell(join(directory, tool))} ]`).join(" && ");
}

export function skipGitHubLaneSetup(directory: string): string {
  return [
    'cairn_remaining_path=${PATH-}:; cairn_clean_path=',
    'while [ -n "$cairn_remaining_path" ]; do cairn_segment=${cairn_remaining_path%%:*}; cairn_remaining_path=${cairn_remaining_path#*:}',
    `case "$cairn_segment" in ''|${quoteForPosixShell(directory)}) ;; *) cairn_clean_path=\${cairn_clean_path:+$cairn_clean_path:}$cairn_segment ;; esac; done`,
    'export PATH="$cairn_clean_path"; unset cairn_remaining_path cairn_clean_path cairn_segment CAIRN_GITHUB_REPO',
    `if [ "\${CLAUDE_ENV_FILE-}" = ${quoteForPosixShell(join(directory, "claude-env"))} ]; then unset CLAUDE_ENV_FILE; fi`,
    "hash -r; printf '%s\\n' 'GitHub lane setup skipped'",
  ].join("; ");
}

const windowsGitHubOverrides = ["GIT_ASKPASS", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE", "GH_TOKEN", "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];

// Herdr runs with XDG_CONFIG_HOME, which gh prefers over %APPDATA%\GitHub CLI where Windows gh keeps its login.
// A lane with no repo uses the user's own gh login, so point gh back at it when XDG_CONFIG_HOME has no gh folder.
const windowsGhConfigDirectoryPowerShell = "if ($env:XDG_CONFIG_HOME -and -not $env:GH_CONFIG_DIR -and $env:APPDATA -and " +
  "-not (Test-Path -LiteralPath (Join-Path $env:XDG_CONFIG_HOME 'gh')) -and (Test-Path -LiteralPath (Join-Path $env:APPDATA 'GitHub CLI'))) " +
  "{$env:GH_CONFIG_DIR = Join-Path $env:APPDATA 'GitHub CLI'}";
const windowsGhConfigDirectoryCmd = '@if defined XDG_CONFIG_HOME if not defined GH_CONFIG_DIR if defined APPDATA ' +
  'if not exist "%XDG_CONFIG_HOME%\\gh" if exist "%APPDATA%\\GitHub CLI" set "GH_CONFIG_DIR=%APPDATA%\\GitHub CLI"';

export async function prepareWindowsGitHubShell(directory: string, ready: string, shell: "ps" | "cmd",
  repo: string | undefined, claude: boolean, announce = false, environment?: AgentStartEnvironment): Promise<string> {
  if (directory.includes(";")) throw new Error("GitHub command directory unusable");
  const notice = repo === undefined ? "GitHub lane setup skipped" : announce && repo !== "" ? `GitHub relay on for ${repo}` : undefined;
  const hook = join(directory, "claude-env");
  const useHook = repo !== undefined && claude;
  // Herdr's Windows agent.start inherits the pane environment.
  if (shell === "ps") return [
    ...(notice === undefined ? [] : [`Write-Host ${quote(notice)}`]),
    ...powerShellStartEnvironment(environment),
    useHook ? `$env:CLAUDE_ENV_FILE = ${quote(hook)}`
      : `if ($env:CLAUDE_ENV_FILE -ieq ${quote(hook)}) {Remove-Item Env:CLAUDE_ENV_FILE}`,
    ...(repo === undefined ? [
      `$env:Path = (($env:Path -split ';') | Where-Object {$_ -ne ${quote(directory)}}) -join ';'`,
      `$env:CAIRN_GITHUB_REPO = $null; $env:CAIRN_TEST_GIT_DIRECTORY = $null`,
      windowsGhConfigDirectoryPowerShell, `[IO.File]::WriteAllText(${quote(ready)}, '')`] : [
      `$env:CAIRN_GITHUB_REPO = ${quote(repo)}`,
      `$env:CAIRN_TEST_GIT_DIRECTORY = ${quote(join(directory, "test-git"))}`,
      `Get-ChildItem Env: | Where-Object {$_.Name -match '^(GIT_CONFIG(_.*)?|${windowsGitHubOverrides.join("|")})$'} | ForEach-Object {Remove-Item -LiteralPath ('Env:' + $_.Name)}`,
      `$env:NoDefaultCurrentDirectoryInExePath = '1'`,
      `$env:PATHEXT = '.EXE;' + ($env:PATHEXT -replace '"', '')`,
      `$env:Path = ${quote(directory + ";")} + $env:Path`,
      `if ($env:CAIRN_LANE_NODE_WARNING) {Write-Host $env:CAIRN_LANE_NODE_WARNING; Remove-Item Env:CAIRN_LANE_NODE_WARNING}`,
      `if ((Get-Command gh -ErrorAction Stop).Source -ieq ${quote(join(directory, "gh.exe"))} -and ` +
        `(Get-Command git -ErrorAction Stop).Source -ieq ${quote(join(directory, "git.exe"))}) {[IO.File]::WriteAllText(${quote(ready)}, '')}`,
    ]),
  ].join("; ");
  const script = join(dirname(ready), "setup.cmd");
  if (/["%!\r\n]/u.test(script)) throw new Error("GitHub command directory unusable in cmd");
  await writeFile(script, [
    ...(notice === undefined ? [] : [`@echo ${notice}`]),
    ...cmdStartEnvironment(environment),
    ...(useHook ? [`@for %%D in ("%~dp0..\\claude-env") do @set "CLAUDE_ENV_FILE=%%~fD"`] : [
      `@setlocal EnableDelayedExpansion`,
      `@for %%D in ("%~dp0..\\claude-env") do @if /i "!CLAUDE_ENV_FILE!"=="%%~fD" (endlocal & set "CLAUDE_ENV_FILE=") else endlocal`,
    ]),
    ...(repo === undefined ? [
      // Doubled separators let one replacement take every copy. No delayed expansion, which would eat a "!" in PATH.
      `@setlocal DisableDelayedExpansion`,
      `@set "CAIRN_PATH="`,
      `@for %%D in ("%~dp0..") do @set "CAIRN_LANE_DIR=%%~fD"`,
      `@if defined PATH set "CAIRN_PATH=;%PATH:;=;;%;"`,
      `@if defined CAIRN_PATH call set "CAIRN_PATH=%%CAIRN_PATH:;%CAIRN_LANE_DIR%;=%%"`,
      `@if not defined CAIRN_PATH set "CAIRN_PATH=;;"`,
      `@set "CAIRN_PATH=%CAIRN_PATH:;;=;%"`,
      `@endlocal & set "PATH=%CAIRN_PATH:~1,-1%"`,
      `@set "CAIRN_GITHUB_REPO="`,
      `@set "CAIRN_TEST_GIT_DIRECTORY="`,
      windowsGhConfigDirectoryCmd,
    ] : [
      `@set "CAIRN_GITHUB_REPO=${repo}"`,
      `@for %%D in ("%~dp0..\\test-git") do @set "CAIRN_TEST_GIT_DIRECTORY=%%~fD"`,
      `@for /f "tokens=1 delims==" %%V in ('set GIT_CONFIG 2^>nul') do @set "%%V="`,
      ...windowsGitHubOverrides.map(name => `@set "${name}="`),
      ...["gh", "git", "gh.exe", "git.exe"].map(tool => `@"%SystemRoot%\\System32\\doskey.exe" ${tool}= || exit /b 1`),
      `@set "NoDefaultCurrentDirectoryInExePath=1"`,
      `@if defined PATHEXT (set "PATHEXT=.EXE;%PATHEXT:"=%") else set "PATHEXT=.EXE"`,
      `@for %%D in ("%~dp0..") do @if defined PATH (set "PATH=%%~fD;%PATH:"=%") else set "PATH=%%~fD"`,
      ...["gh.exe", "git.exe"].map(tool => `@for %%D in ("%~dp0..\\${tool}") do @for %%G in (${tool}) do @if /i not "%%~$PATH:G"=="%%~fD" exit /b 1`),
      `@setlocal EnableDelayedExpansion`,
      `@if defined CAIRN_LANE_NODE_WARNING echo(!CAIRN_LANE_NODE_WARNING!`,
      `@endlocal`,
      `@set "CAIRN_LANE_NODE_WARNING="`,
    ]),
    `@type nul > "%~dp0ready" & @exit /b 0`, "",
  ].join("\r\n"), { flag: "wx" });
  return `"${script}"`;
}
