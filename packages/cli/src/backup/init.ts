import { spawn } from "node:child_process";
import type { Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { resolveBackupRoleDirectory, resolveConfigFilePath } from "@cairn/contract/config";
import {
  resolveAidbRoot,
  resolveCorpusWriteLockPath,
  resolveDbPath,
  resolveInboxPath,
} from "@cairn/corpus-core/backup-inputs";
import type { BackupRole, KeyDescriptorReading } from "@cairn/host-service";
import { backupBranch, roleLayout } from "./format.ts";
import {
  createGitRunner,
  firstLine,
  GITHUB_REPOSITORY_FORM,
  githubOwnerRepositoryKey,
  isolatedGitEnvironment,
  parseGithubRepository,
  sshCommandFor,
  type Scheduler,
} from "./git.ts";
import type { KnownHostsSource, VisibilityClassifier } from "./github.ts";
import { gitShellKeyLoads, judgeWindowsKey, type KeyLoad } from "./key-acl.ts";
import { readWindowsFileDescriptor } from "@cairn/host-service";
import { jobPathIn, KNOWN_HOSTS_FILE_NAME, readJob, renderJob, type BackupJob } from "./job-file.ts";
import { inspectRemoteBranch } from "./publish.ts";
import type { NodeIdentity } from "./worker.ts";

/** Names a local bare repository to use in place of GitHub; for tests and smokes only. */
const LOCAL_REMOTE_ENVIRONMENT_KEY = "CAIRN_BACKUP_LOCAL_REMOTE";
export const DEFAULT_BACKUP_INTERVAL_SECONDS = 3600;

export type InitRequest =
  | Readonly<{ kind: "setup"; role: BackupRole; repository: string; sshKeyPath: string; intervalSeconds: number }>
  | Readonly<{ kind: "refresh-known-hosts"; role: BackupRole }>;

export type InitDependencies = Readonly<{
  environment: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  readNodeIdentity: (configPath: string) => Promise<NodeIdentity>;
  knownHostsSource: KnownHostsSource;
  classifyVisibility: VisibilityClassifier;
  /** True when the key decrypts with an empty passphrase (`ssh-keygen -y -P ""`). */
  keyHasNoPassphrase: (keyPath: string) => Promise<boolean>;
  scheduleAfter: Scheduler;
  print: (line: string) => void;
  /** Windows: reads the key's owner and DACL; defaults to PowerShell. */
  readKeyDescriptor?: (keyPath: string) => Promise<KeyDescriptorReading>;
  /** Windows: whether the key loads with an empty passphrase through Git's ssh-keygen; defaults to running it. */
  keyLoads?: (keyPath: string) => Promise<KeyLoad>;
}>;

export type InitOutcome = Readonly<{ exitCode: number; refusal?: string; jobPath?: string }>;

/**
 * Resolves every path the job needs in the user's own environment and writes them to the role's job
 * file, after refusing anything that would push somewhere it should not: a non-GitHub or public
 * repository, the corpus repository, a branch that is not this role's backup, or a key another user
 * can read or that needs a passphrase. Read access is verified here; the first run proves write access.
 */
export async function runBackupInit(request: InitRequest, dependencies: InitDependencies): Promise<InitOutcome> {
  if (dependencies.platform !== "darwin" && dependencies.platform !== "win32") {
    return refuse(dependencies, `unsupported-platform the backup job is qualified on macOS and Windows only, not ${dependencies.platform}`);
  }
  const roleDirectory = resolveBackupRoleDirectory(request.role, dependencies.environment);
  if (request.kind === "refresh-known-hosts") return refreshKnownHosts(roleDirectory, dependencies);

  const repository = parseGithubRepository(request.repository);
  if (repository === undefined) {
    return refuse(dependencies, `repository-not-github-ssh "${request.repository}" is not ${GITHUB_REPOSITORY_FORM}`);
  }
  const keyProblem = await checkKey(request.sshKeyPath, dependencies);
  if (keyProblem !== undefined) return refuse(dependencies, keyProblem);

  const configPath = resolveConfigFilePath(dependencies.environment);
  let identity: NodeIdentity;
  try {
    identity = await dependencies.readNodeIdentity(configPath);
  } catch (error) {
    return refuse(dependencies, `config-unreadable ${describe(error)}`);
  }
  if (request.role === "canonical" && identity.canonicalNodeId !== identity.nodeId) {
    return refuse(dependencies, `not-canonical this node is ${identity.nodeId}; the canonical node is ${identity.canonicalNodeId ?? "unset"}`);
  }

  const localRemote = await readLocalRemote(dependencies.environment);
  if (typeof localRemote === "object") return refuse(dependencies, localRemote.problem);
  const inputs = await resolveInputs(request.role, dependencies.environment);
  if ("problem" in inputs) return refuse(dependencies, inputs.problem);

  const corpusProblem = await checkNotCorpusRemote(request.repository, dependencies);
  if (corpusProblem !== undefined) return refuse(dependencies, corpusProblem);

  await mkdir(roleDirectory, { recursive: true, mode: 0o700 });
  const knownHostsPath = join(await realpath(roleDirectory), KNOWN_HOSTS_FILE_NAME);
  try {
    await writeFile(knownHostsPath, await dependencies.knownHostsSource(), { mode: 0o600 });
  } catch (error) {
    return refuse(dependencies, `known-hosts-unavailable ${describe(error)}`);
  }
  const visibility = await dependencies.classifyVisibility(repository, localRemote ?? null);
  if (visibility !== "private") return refuse(dependencies, visibility === "public" ? "repository-public" : "visibility-unknown");

  const job: BackupJob = {
    role: request.role,
    nodeId: identity.nodeId,
    repository: request.repository,
    configPath: await canonicalPath(configPath),
    inboxPath: inputs.inboxPath,
    stores: inputs.stores,
    sshKeyPath: await canonicalPath(resolve(request.sshKeyPath)),
    knownHostsPath,
    intervalSeconds: request.intervalSeconds,
    localRemote: localRemote ?? null,
  };
  const remoteProblem = await checkRemote(job, roleDirectory, dependencies);
  if (remoteProblem !== undefined) return refuse(dependencies, remoteProblem);

  const jobPath = jobPathIn(await realpath(roleDirectory));
  await writeFile(jobPath, renderJob(job), { mode: 0o600 });
  dependencies.print(`backup ${request.role}: job written to ${jobPath}`);
  dependencies.print(`branch ${backupBranch(job.nodeId, job.role)} of ${job.repository}`);
  dependencies.print("read access verified; write access is proven by the first run");
  return { exitCode: 0, jobPath };
}

async function refreshKnownHosts(roleDirectory: string, dependencies: InitDependencies): Promise<InitOutcome> {
  const reading = await readJob(jobPathIn(roleDirectory));
  if ("problem" in reading) return refuse(dependencies, `job-file-invalid ${reading.problem}`);
  try {
    await writeFile(reading.job.knownHostsPath, await dependencies.knownHostsSource(), { mode: 0o600 });
  } catch (error) {
    return refuse(dependencies, `known-hosts-unavailable ${describe(error)}`);
  }
  dependencies.print(`backup ${reading.job.role}: known hosts rewritten at ${reading.job.knownHostsPath}`);
  return { exitCode: 0 };
}

async function checkKey(keyPath: string, dependencies: InitDependencies): Promise<string | undefined> {
  if (!isAbsolute(keyPath)) return `ssh-key-not-regular "${keyPath}" is not an absolute path`;
  let stats: Stats;
  try {
    stats = await lstat(keyPath);
  } catch (error) {
    return `ssh-key-not-regular ${describe(error)}`;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) return `ssh-key-not-regular "${keyPath}" is not a regular file`;
  if (dependencies.platform === "win32") return checkWindowsKey(keyPath, dependencies);
  if ((stats.mode & 0o077) !== 0) return `ssh-key-permissions "${keyPath}" is readable or writable by others; chmod 600 it`;
  // A scheduled job has no ssh agent to unlock a key, so an encrypted key would fail every run.
  if (!(await dependencies.keyHasNoPassphrase(keyPath))) return `ssh-key-has-passphrase "${keyPath}" needs a passphrase; the job has no agent`;
  return undefined;
}

// Windows has no mode bits to read, so the key's DACL and an open for read are the gate, and loading it proves the empty passphrase.
async function checkWindowsKey(keyPath: string, dependencies: InitDependencies): Promise<string | undefined> {
  const reading = await (dependencies.readKeyDescriptor ?? readWindowsFileDescriptor)(keyPath);
  return judgeWindowsKey(keyPath, reading, dependencies.keyLoads ?? gitShellKeyLoads(dependencies.environment));
}

type Inputs = Readonly<{ inboxPath: string | null; stores: ReadonlyArray<{ name: string; path: string }> }> | Readonly<{ problem: string }>;

async function resolveInputs(role: BackupRole, environment: NodeJS.ProcessEnv): Promise<Inputs> {
  const [storeName] = roleLayout(role).stores;
  if (storeName === undefined) return { problem: `no store for role ${role}` };
  try {
    if (role === "app-store") {
      return { inboxPath: null, stores: [{ name: storeName, path: await canonicalPath(resolveDbPath(environment)) }] };
    }
    const inboxPath = resolveInboxPath(environment);
    const created = await ensureInbox(inboxPath);
    if (created !== undefined) return { problem: created };
    return {
      inboxPath: await realpath(inboxPath),
      stores: [{ name: storeName, path: await canonicalPath(resolve(resolveCorpusWriteLockPath(environment))) }],
    };
  } catch (error) {
    return { problem: `config-unreadable ${describe(error)}` };
  }
}

/** A fresh canonical host has no inbox until its first staged write; `init` creates it so runs do not fail on it. */
async function ensureInbox(inboxPath: string): Promise<string | undefined> {
  try {
    const stats = await lstat(inboxPath);
    return stats.isDirectory() && !stats.isSymbolicLink() ? undefined : `inbox-entry-not-regular ${inboxPath} is not a directory`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return `inbox-unreadable ${describe(error)}`;
  }
  try {
    const parent = await lstat(dirname(inboxPath));
    if (!parent.isDirectory() || parent.isSymbolicLink()) return `inbox-missing the AIDB root ${dirname(inboxPath)} is not a directory`;
  } catch {
    return `inbox-missing the AIDB root ${dirname(inboxPath)} does not exist`;
  }
  await mkdir(inboxPath);
  return undefined;
}

async function checkNotCorpusRemote(repository: string, dependencies: InitDependencies): Promise<string | undefined> {
  const git = createGitRunner({
    environment: isolatedGitEnvironment(dependencies.environment, undefined),
    scheduleAfter: dependencies.scheduleAfter,
    onBudgetExpired: () => undefined,
  });
  const aidbRoot = resolveAidbRoot(dependencies.environment);
  const origin = await git({ step: "init", arguments: ["-C", aidbRoot, "remote", "get-url", "origin"] });
  // No repository or no origin at the AIDB root means there is no corpus remote to collide with.
  if (origin.exitCode !== 0) return undefined;
  const corpusKey = githubOwnerRepositoryKey(origin.stdout.toString("utf8").trim());
  return corpusKey !== undefined && corpusKey === githubOwnerRepositoryKey(repository)
    ? "corpus-remote the backup repository is the corpus repository; use a separate private repository"
    : undefined;
}

async function checkRemote(job: BackupJob, roleDirectory: string, dependencies: InitDependencies): Promise<string | undefined> {
  const scratch = await mkdtemp(join(roleDirectory, "init-"));
  try {
    const sshCommand = job.localRemote === null ? sshCommandFor(job.sshKeyPath, job.knownHostsPath) : undefined;
    const git = createGitRunner({
      environment: isolatedGitEnvironment(dependencies.environment, sshCommand),
      scheduleAfter: dependencies.scheduleAfter,
      onBudgetExpired: () => undefined,
    });
    const inspection = await inspectRemoteBranch({
      git,
      remoteUrl: job.localRemote ?? job.repository,
      branch: backupBranch(job.nodeId, job.role),
      role: job.role,
      nodeId: job.nodeId,
      repositoryPath: join(scratch, "repository.git"),
    });
    return inspection.kind === "missed" ? inspection.misses.join("; ") : undefined;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function readLocalRemote(environment: NodeJS.ProcessEnv): Promise<string | undefined | Readonly<{ problem: string }>> {
  const value = environment[LOCAL_REMOTE_ENVIRONMENT_KEY];
  if (value === undefined || value === "") return undefined;
  if (!isAbsolute(value)) return { problem: `local-remote-invalid ${LOCAL_REMOTE_ENVIRONMENT_KEY} must be an absolute path` };
  try {
    if (!(await stat(value)).isDirectory()) return { problem: `local-remote-invalid ${value} is not a directory` };
    return await realpath(value);
  } catch (error) {
    return { problem: `local-remote-invalid ${describe(error)}` };
  }
}

/** The real path of the nearest existing ancestor plus the rest, so a later run can detect a link swapped in. */
async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return join(await canonicalPath(dirname(path)), basename(path));
  }
}

export function sshKeygenChecksNoPassphrase(keyPath: string): Promise<boolean> {
  return new Promise((settle) => {
    const child = spawn("ssh-keygen", ["-y", "-P", "", "-f", keyPath], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true });
    child.on("error", () => settle(false));
    child.on("close", (code) => settle(code === 0));
  });
}

function refuse(dependencies: InitDependencies, refusal: string): InitOutcome {
  dependencies.print(`cairn backup init refused: ${refusal}. No job file was written.`);
  return { exitCode: 1, refusal };
}

function describe(error: unknown): string {
  return firstLine(error instanceof Error ? error.message : String(error));
}
