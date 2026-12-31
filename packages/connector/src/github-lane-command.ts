import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Writable } from "node:stream";
import { GITHUB_MERGE_DEADLINE_ENV, GITHUB_MERGE_EXPIRED_EXIT, GITHUB_MERGE_TIMEOUT_EXIT, GITHUB_MERGE_WINDOW_MS } from "@cairn/contract";
import { GITHUB_HOST } from "@cairn/contract/config";
import type { GitHubTokenResult } from "@cairn/contract/fleet";
import { inheritedModuleCachePath } from "@cairn/host-service/windows-child-environment";
import { githubRepositoryOwner, missingGitHubTokenMessage } from "./github-git-relay.ts";
import { findRelayGit, GitHubWorktreeRefusal, posixLaneGitScript, readCheckoutRepository } from "./github-lane-environment.ts";
import { commandRepositories, repoFlag } from "./github-lane-target.ts";
import { GitHubHostLinkDownError, loadSpawnRelayKey, readGitHubTokenViaRelay } from "./spawn-relay-client.ts";
import { prepareWindowsChildCommands } from "./windows-gh-launcher.ts";
import { forwardFiltered } from "./github-lane-output.ts";
import { reportOpenedPullRequest, watchForPullRequest } from "./github-pull-request-report.ts";

const commands = new Set(["pr", "issue", "repo", "api", "run", "workflow", "release", "label", "search"]);
const urlPrefix = /^(?:[a-z][a-z0-9+.-]*:)?\/\//iu;
const textFlags = new Set(["-b", "--body", "-t", "--title", "-n", "--notes", "-f", "--raw-field", "-F", "--field", "-q", "--jq", "--template"]);
const repoCommands = new Set(["repo", "issue", "label"]);
const repoCommandFlag = /^(?:--(?:source|template)(?:=|$)|-[a-zA-Z]*?[ps]=?)(.*)$/u;
type CommandOptions = Readonly<{
  executable: string; stateRoot: string; credentialPath: string; socketPath: string;
  windows?: { launcher: string; git: string; systemRoot: string; entry: string };
}>;
class LaneCommandError extends Error {}
class MergeDecisionExpired extends LaneCommandError {}
const TOKEN_READ_LIMIT_MS = 10_000;
const NOT_HTTPS_ORIGIN = "Use an HTTPS GitHub or GitHub relay origin.";
const NO_REPOSITORY = "No GitHub repository here. Run gh in a checkout, set CAIRN_GITHUB_REPO to <owner>/<name>, "
  + "or add -R <owner>/<name> where the command takes it.";
const AUTH_STATUS = "Check GitHub access with: gh repo view <owner>/<name>";
const PUBLIC_REPOSITORY_HINT = " To read a public repository, set CAIRN_GITHUB_REPO to one of your own.";
type TokenReadClock = Readonly<{ signal(milliseconds: number): AbortSignal; now(): number; monotonicNow?: () => bigint;
  every(callback: () => void, milliseconds: number): () => void }>;
const tokenReadClock: TokenReadClock = { signal: milliseconds => AbortSignal.timeout(milliseconds), now: () => performance.now(),
  every: (callback, milliseconds) => { const timer = setInterval(callback, milliseconds).unref(); return () => clearInterval(timer); } };

function githubUrl(value: string, api: boolean): boolean {
  // Read the raw authority so even a default port or empty userinfo is refused.
  const host = /^(?:https:)?\/\/([^/?#]+)/iu.exec(value)?.[1]?.toLowerCase();
  return host === GITHUB_HOST || (api && host === "api." + GITHUB_HOST);
}

function foreignRepo(value: string): boolean {
  if (urlPrefix.test(value)) return !githubUrl(value, false);
  if (/^[^/\s]+:[^/\s]+\//u.test(value)) return true;
  const [host, owner, repo, extra] = value.split("/");
  return extra === undefined && !!owner && !!repo && host?.toLowerCase() !== GITHUB_HOST;
}

function githubArguments(command: string, args: readonly string[]): string[] {
  const checked: string[] = [];
  const refusal = () => new LaneCommandError("Cairn lanes reach " + GITHUB_HOST + " only.");
  for (const [index, argument] of args.entries()) {
    const host = argument === "--hostname" ? args[index + 1] ?? "" : /^--hostname=(.*)$/u.exec(argument)?.[1];
    if (host !== undefined && host.toLowerCase() !== GITHUB_HOST) throw refusal();
    const repo = repoFlag.exec(argument) ?? (command === "repo" ? repoCommandFlag.exec(argument) : null);
    if (repo && foreignRepo(repo[1] || args[index + 1] || "")) throw refusal();
    const foreign = urlPrefix.test(argument) ? !githubUrl(argument, command === "api") :
      repoCommands.has(command) && !argument.startsWith("-") && foreignRepo(argument);
    if (!foreign) { checked.push(argument); continue; }
    const previous = checked.at(-1);
    if (previous === undefined || !textFlags.has(previous) || !isTextFlag(command, previous)) throw refusal();
    // Bind the value to its flag so gh cannot interpret it as a positional URL.
    checked[checked.length - 1] = previous + "=" + argument;
  }
  return checked;
}

function isTextFlag(command: string, flag: string): boolean {
  if (flag === "-f" || flag === "-F") return command === "api" || command === "workflow";
  if (flag === "-n") return command === "release";
  return flag !== "--template" || command !== "repo";
}

async function readToken(owner: string, options: CommandOptions, progressOutput: Writable, clock: TokenReadClock,
  missingHint: string): Promise<string> {
  const started = clock.now();
  const stopProgress = clock.every(() => {
    progressOutput.write(`Reading GitHub access (${Math.floor((clock.now() - started) / 1000)}s)\n`);
  }, 2_000);
  try {
    const key = await loadSpawnRelayKey(options.credentialPath, options.stateRoot);
    return await readTokenBeforeDeadline(owner, (signal, deadlineAt) => readGitHubTokenViaRelay(options.socketPath, key, owner, signal, deadlineAt), clock, missingHint);
  } finally { stopProgress(); }
}

function requireMergeDecisionFresh(deadline: string | undefined, clock: TokenReadClock, cause?: unknown): void {
  if (deadline !== undefined && (!/^\d+$/u.test(deadline) || (clock.monotonicNow ?? process.hrtime.bigint)() >= BigInt(deadline))) {
    throw new MergeDecisionExpired("Merge decision expired.", { cause });
  }
}

function githubCliFailure(error: unknown, output: Writable): number {
  const known = error instanceof LaneCommandError || error instanceof GitHubWorktreeRefusal;
  output.write((known ? error.message : "GitHub token unavailable.") + "\n");
  return error instanceof MergeDecisionExpired ? GITHUB_MERGE_EXPIRED_EXIT : 1;
}

async function waitForGitHub(child: ChildProcess, deadline: string | undefined, clock: TokenReadClock): Promise<number | null> {
  const closed = once(child, "close") as Promise<[number | null]>;
  if (deadline === undefined) return (await closed)[0];
  const remaining = Number(BigInt(deadline) - (clock.monotonicNow ?? process.hrtime.bigint)()) / 1_000_000;
  let stopped = false;
  const stop = () => { stopped = true; child.kill("SIGKILL"); };
  const timer = setTimeout(stop, Math.max(1, Math.min(GITHUB_MERGE_WINDOW_MS, Math.ceil(remaining)))).unref();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    const [status] = await closed;
    return stopped ? GITHUB_MERGE_TIMEOUT_EXIT : status;
  } finally {
    clearTimeout(timer);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

/**
 * The lane and the relay share the deadline so reconnecting cannot restart the wait.
 */
async function readTokenBeforeDeadline(owner: string, read: (signal: AbortSignal, deadlineAt: number) => Promise<GitHubTokenResult>,
  clock: TokenReadClock, missingHint: string): Promise<string> {
  const deadlineAt = Date.now() + TOKEN_READ_LIMIT_MS;
  const signal = clock.signal(TOKEN_READ_LIMIT_MS);
  const started = clock.now();
  const timeout = () => signal.aborted || clock.now() - started >= TOKEN_READ_LIMIT_MS
    ? new LaneCommandError("GitHub access timed out. Try again.") : undefined;
  let result: GitHubTokenResult;
  try {
    result = await read(signal, deadlineAt);
  } catch (error) {
    if (error instanceof GitHubHostLinkDownError) throw new LaneCommandError(error.message, { cause: error });
    throw timeout() ?? error;
  }
  if (result.kind === "available") return result.token;
  if (result.kind === "missing") throw new LaneCommandError(missingGitHubTokenMessage(owner, result.browserOrigin) + missingHint);
  throw timeout() ?? new LaneCommandError("GitHub token unavailable.");
}

/**
 * For a lane without a repository: the one the command names, or the folder gh runs in. gh finds the first by itself,
 * and passing it on would let a misread command act on another repository.
 */
async function unrecordedRepository(command: string, parameters: readonly string[], options: CommandOptions,
  environment: NodeJS.ProcessEnv, clock: TokenReadClock): Promise<Readonly<{ repo: string; named: boolean }>> {
  const { targets, branch } = commandRepositories(command, parameters);
  requireOneOwner([...targets, ...branch]);
  if (targets[0] !== undefined) return { repo: targets[0], named: true };
  const git = options.windows?.git ?? await findRelayGit(options.stateRoot, environment);
  if (git === undefined) throw new LaneCommandError("Git unavailable.");
  const checkout = await readCheckoutRepository(git, join(options.stateRoot, "lane-bin"), clock.signal(TOKEN_READ_LIMIT_MS), environment);
  if (checkout === undefined) throw new LaneCommandError(NO_REPOSITORY);
  requireOneOwner([checkout, ...branch]);
  return { repo: checkout, named: false };
}

function requireOneOwner(repositories: readonly string[]): void {
  if (new Set(repositories.map(name => githubRepositoryOwner(name)?.toLowerCase())).size > 1) {
    throw new LaneCommandError("This command names two GitHub owners. Name one.");
  }
}

async function prepareChildCommands(bin: string, options: CommandOptions): Promise<NodeJS.ProcessEnv> {
  const { windows } = options;
  if (windows !== undefined) {
    if (!isAbsolute(windows.git)) throw new LaneCommandError("GitHub CLI unavailable.");
    await prepareWindowsChildCommands(bin, windows.launcher, windows.entry, windows.git, options.stateRoot, options.credentialPath);
    return { PATH: bin, SystemRoot: windows.systemRoot, PATHEXT: ".EXE" };
  }

  const entry = fileURLToPath(new URL(import.meta.url.endsWith(".js") ? "./github-lane-entry.js" : "./github-lane-entry.ts", import.meta.url));
  await writeFile(join(bin, "git"), posixLaneGitScript(entry, "/usr/bin/git", options.stateRoot, options.credentialPath) + "\n", { mode: 0o700 });
  return { PATH: [bin, "/usr/bin", "/bin"].join(delimiter) };
}

/** The Windows-only part of gh's child environment: its own profile folders, plus an inherited PowerShell module cache path (CAI-6381). */
function windowsGitHubCliVariables(home: string, environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, TEMP: home, TMP: home, ...inheritedModuleCachePath(environment) };
}

export async function runGitHubCli(args: readonly string[], options: CommandOptions,
  environment = process.env, output: { stdout: Writable; stderr: Writable } = { stdout: process.stdout, stderr: process.stderr },
  clock: TokenReadClock = tokenReadClock, report: typeof reportOpenedPullRequest = reportOpenedPullRequest,
): Promise<number> {
  try {
    const [command, ...parameters] = args;
    if (command === "auth" && parameters[0] === "status") throw new LaneCommandError(AUTH_STATUS);
    if (command === undefined || !commands.has(command)) throw new LaneCommandError("GitHub CLI command unavailable.");
    const checkedArguments = githubArguments(command, parameters);
    if (!isAbsolute(options.executable)) throw new LaneCommandError("GitHub CLI unavailable.");
    const recorded = environment.CAIRN_GITHUB_REPO || undefined;
    if (recorded !== undefined && githubRepositoryOwner(recorded) === undefined) {
      throw new LaneCommandError(`${NOT_HTTPS_ORIGIN} CAIRN_GITHUB_REPO is ${JSON.stringify(recorded)}.`);
    }
    const { repo, named } = recorded === undefined ? await unrecordedRepository(command, parameters, options, environment, clock)
      : { repo: recorded, named: false };
    const owner = githubRepositoryOwner(repo);
    if (owner === undefined) throw new LaneCommandError(NOT_HTTPS_ORIGIN);
    const home = await mkdtemp(join(tmpdir(), "cairn-gh-"));
    try {
      const bin = join(home, "bin"), config = join(home, "config");
      await mkdir(bin);
      await mkdir(config);
      const commandsEnvironment = await prepareChildCommands(bin, options);
      const disabled = options.windows === undefined ? "/usr/bin/false" : "false.exe";
      const deadline = environment[GITHUB_MERGE_DEADLINE_ENV];
      requireMergeDecisionFresh(deadline, clock);
      const token = await readToken(owner, options, output.stderr, clock, recorded === undefined ? PUBLIC_REPOSITORY_HINT : "").catch((error: unknown) => {
        requireMergeDecisionFresh(deadline, clock, error);
        throw error;
      });
      requireMergeDecisionFresh(deadline, clock);
      const child = spawn(options.executable, [command, ...checkedArguments], { env: {
        HOME: home, GH_CONFIG_DIR: config, ...commandsEnvironment,
        ...(options.windows === undefined ? {} : windowsGitHubCliVariables(home, environment)),
        LANG: environment.LANG, LC_ALL: environment.LC_ALL, LC_CTYPE: environment.LC_CTYPE, LC_MESSAGES: environment.LC_MESSAGES,
        TERM: environment.TERM, COLORTERM: environment.COLORTERM, NO_COLOR: environment.NO_COLOR,
        GH_HOST: GITHUB_HOST, GH_REPO: named ? undefined : repo, GH_TOKEN: token, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_PAGER: "cat", PAGER: "cat",
        GH_BROWSER: disabled, GH_EDITOR: disabled, GIT_EDITOR: disabled,
      }, stdio: ["inherit", "pipe", "pipe"], windowsHide: true });
      const secrets = [token, ...[token, ":" + token, "x-access-token:" + token].flatMap(value => {
        const bytes = Buffer.from(value);
        const basic = bytes.toString("base64");
        return [basic, basic.replace(/=+$/u, ""), bytes.toString("base64url")];
      })];
      const openedPullRequest = watchForPullRequest(command, parameters, child.stdout);
      forwardFiltered(child.stdout, output.stdout, secrets);
      forwardFiltered(child.stderr, output.stderr, secrets);
      const status = await waitForGitHub(child, deadline, clock);
      const opened = status === 0 ? openedPullRequest?.() : undefined;
      if (opened !== undefined) await report(opened, environment, output.stderr);
      return status ?? 1;
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() =>
        output.stderr.write("GitHub command cleanup failed.\n"));
    }
  } catch (error) {
    return githubCliFailure(error, output.stderr);
  }
}
