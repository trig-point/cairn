import { spawn } from "node:child_process";
import {
  BACKUP_GITHUB_HTTPS_ORIGIN,
  BACKUP_GITHUB_SSH_HOST,
  BACKUP_GITHUB_SSH_USER,
} from "@cairn/contract/config";
import { corpusSshCommand, corpusWindowsSshProgram, isolatedGitEnvironment as sharedGitEnvironment } from "../git-environment.ts";

type GitRun = Readonly<{ exitCode: number; stdout: Buffer; stderr: string }>;

type GitCall = Readonly<{
  /** Names the run step in a timeout, e.g. `fetch` or `push`. */
  step: string;
  arguments: readonly string[];
  input?: string | Buffer;
  extraEnvironment?: Readonly<Record<string, string>>;
}>;

export type GitRunner = (call: GitCall) => Promise<GitRun>;

export type Scheduler = (delayMilliseconds: number, callback: () => void) => () => void;

/** A git command that runs past this ends the whole run (the deadline controller kills its group). */
const GIT_COMMAND_BUDGET_MILLISECONDS = 3 * 60 * 1000;

const BACKUP_COMMITTER_NAME = "cairn-backup";
const BACKUP_COMMITTER_EMAIL = "cairn-backup@localhost";

export type GithubRepository = Readonly<{ owner: string; name: string }>;

const OWNER_PATTERN = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})";
const NAME_PATTERN = "[A-Za-z0-9._-]+";

export const GITHUB_REPOSITORY_FORM = `${BACKUP_GITHUB_SSH_USER}@${BACKUP_GITHUB_SSH_HOST}:<owner>/<repo>.git`;

/** The only accepted remote is GITHUB_REPOSITORY_FORM, exactly. */
export function parseGithubRepository(url: string): GithubRepository | undefined {
  const pattern = new RegExp(`^${escapeRegExp(`${BACKUP_GITHUB_SSH_USER}@${BACKUP_GITHUB_SSH_HOST}:`)}(${OWNER_PATTERN})/(${NAME_PATTERN})\\.git$`, "u");
  const match = pattern.exec(url);
  const owner = match?.[1];
  const name = match?.[2];
  if (owner === undefined || name === undefined || name === "." || name === "..") return undefined;
  return { owner, name };
}

/**
 * Reduces the GitHub remote forms git accepts (scp-like, ssh://, https://) to lower-case
 * `owner/repo`, so the corpus remote and the backup remote compare equal however each is written.
 */
export function githubOwnerRepositoryKey(url: string): string | undefined {
  const host = escapeRegExp(BACKUP_GITHUB_SSH_HOST);
  const forms = [
    new RegExp(`^(?:[^@/]+@)?${host}:([^/]+)/([^/]+?)(?:\\.git)?/?$`, "iu"),
    new RegExp(`^(?:ssh|https?|git)://(?:[^@/]+@)?${host}(?::\\d+)?/([^/]+)/([^/]+?)(?:\\.git)?/?$`, "iu"),
  ];
  for (const form of forms) {
    const match = form.exec(url.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) return `${match[1]}/${match[2]}`.toLowerCase();
  }
  return undefined;
}

export function anonymousInfoRefsUrl(repository: GithubRepository): string {
  return `${BACKUP_GITHUB_HTTPS_ORIGIN}/${repository.owner}/${repository.name}.git/info/refs?service=git-upload-pack`;
}

/** ssh with no user config, no agent, no other identity and no host-key prompt. */
export function sshCommandFor(keyPath: string, knownHostsPath: string, platform = process.platform, environmentOrProgram: NodeJS.ProcessEnv | string = process.env): string {
  if (platform === "win32") {
    const sshProgram = typeof environmentOrProgram === "string" ? environmentOrProgram : corpusWindowsSshProgram(environmentOrProgram);
    return corpusSshCommand(keyPath, knownHostsPath, platform, sshProgram);
  }
  return [
    "ssh",
    "-F",
    "/dev/null",
    "-i",
    shellQuote(keyPath),
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "IdentityAgent=none",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile=${shellQuote(knownHostsPath)}`,
    "-o",
    "GlobalKnownHostsFile=/dev/null",
  ].join(" ");
}

/**
 * Every git call runs under this environment: no system or global config (so no excludes, filters,
 * hooks, signing or credential helpers take part), no prompt, a fixed identity and C-locale messages.
 */
export function isolatedGitEnvironment(
  inherited: NodeJS.ProcessEnv,
  sshCommand: string | undefined,
  platform = process.platform,
): Record<string, string> {
  return sharedGitEnvironment(inherited, sshCommand, platform, { name: BACKUP_COMMITTER_NAME, email: BACKUP_COMMITTER_EMAIL });
}

/** Apple Git precomposes Unicode paths unless told not to; every call says so. */
const GIT_PREFIX = ["-c", "core.precomposeunicode=false"] as const;

export type GitRunnerOptions = Readonly<{
  environment: Readonly<Record<string, string>>;
  scheduleAfter: Scheduler;
  /** Called once when a command outlives its budget; the command is left for the group kill. */
  onBudgetExpired: (step: string, processId: number | undefined) => void;
  budgetMilliseconds?: number;
  cwd?: string;
}>;

export function createGitRunner(options: GitRunnerOptions): GitRunner {
  const budget = options.budgetMilliseconds ?? GIT_COMMAND_BUDGET_MILLISECONDS;
  return (call) =>
    new Promise((settle) => {
      const child = spawn("git", [...GIT_PREFIX, ...call.arguments], {
        cwd: options.cwd,
        env: { ...options.environment, ...call.extraEnvironment },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      const cancel = options.scheduleAfter(budget, () => options.onBudgetExpired(call.step, child.pid));
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.stdin.on("error", () => undefined);
      child.on("error", (error) => {
        cancel();
        settle({ exitCode: 127, stdout: Buffer.alloc(0), stderr: error.message });
      });
      child.on("close", (code, signal) => {
        cancel();
        const text = Buffer.concat(stderr).toString("utf8");
        settle({ exitCode: code ?? 128, stdout: Buffer.concat(stdout), stderr: signal === null ? text : `${text}killed by ${signal}` });
      });
      child.stdin.end(call.input ?? "");
    });
}

export type RemoteFailure = "host-key-mismatch" | "ssh-auth-failed";

/** Names the ssh-side failures a remote call can hit; anything else is the caller's generic miss. */
export function classifyRemoteFailure(stderr: string): RemoteFailure | undefined {
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No [A-Z0-9-]+ host key is known/u.test(stderr)) {
    return "host-key-mismatch";
  }
  if (/Permission denied \(publickey|ERROR: Repository not found/u.test(stderr)) {
    return "ssh-auth-failed";
  }
  return undefined;
}

export function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.trim() ?? "";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
