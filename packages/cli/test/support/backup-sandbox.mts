import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after } from "node:test";
import { BACKUP_GITHUB_SSH_HOST, BACKUP_GITHUB_SSH_USER } from "@cairn/contract/config";
import { secureWindowsDirectories, type BackupRole } from "@cairn/host-service";
import { backupBranch } from "../../src/backup/format.ts";
import { isolatedGitEnvironment } from "../../src/backup/git.ts";
import { jobPathIn, renderJob, type BackupJob } from "../../src/backup/job-file.ts";
import type { WorkerDependencies } from "../../src/backup/worker.ts";
import { runBackupWorker } from "../../src/backup/worker.ts";
import { inheritedWindowsVariable } from "../../src/git-environment.ts";

export { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./backup-hang-ceiling.mts";
/** Forces a timeout; the verdict does not depend on elapsed time. */

export const NODE_ID = "test-node";
export const REPOSITORY = `${BACKUP_GITHUB_SSH_USER}@${BACKUP_GITHUB_SSH_HOST}:backup-owner/backup-store.git`;
const scratchRoots = new Set<string>();
after(async () => {
  const failures: unknown[] = [];
  for (const root of scratchRoots) {
    try { await rm(root, { recursive: true, force: true }); }
    catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw new AggregateError(failures, "backup fixture cleanup failed");
});

export type Sandbox = Readonly<{
  root: string;
  home: string;
  stateHome: string;
  configHome: string;
  aidbRoot: string;
  inbox: string;
  writeLockStore: string;
  appStore: string;
  remote: string;
  keyPath: string;
}>;

export async function makeSandbox(): Promise<Sandbox> {
  const directory = process.platform === "win32"
    ? join(tmpdir(), `cairn-backup-${randomUUID()}`)
    : await mkdtemp(join(tmpdir(), "cairn-backup-"));
  scratchRoots.add(directory);
  if (process.platform === "win32") await secureWindowsDirectories([directory]);
  const root = await realpath(directory);
  const sandbox: Sandbox = {
    root,
    home: join(root, "home"),
    stateHome: join(root, "state"),
    configHome: join(root, "config"),
    aidbRoot: join(root, "aidb"),
    inbox: join(root, "aidb", "_inbox"),
    writeLockStore: join(root, "state", "cairn", "corpus-write-lock.db"),
    appStore: join(root, "app", "aidb-hub.db"),
    remote: join(root, "remote.git"),
    keyPath: join(root, "keys", "deploy"),
  };
  for (const directory of [sandbox.home, sandbox.inbox, join(root, "state", "cairn"), join(root, "app"), join(root, "keys")]) {
    await mkdir(directory, { recursive: true });
  }
  await writeFile(join(sandbox.inbox, "first.md"), "# First\n\nstaged before the backup\n");
  createWriteLockStore(sandbox.writeLockStore);
  createAppStore(sandbox.appStore).close();
  await writeFile(sandbox.keyPath, "not read by these tests\n", { mode: 0o600 });
  // An elevated token makes BUILTIN\Administrators the owner of new files, and the key gate requires this user.
  if (process.platform === "win32") execFileSync("takeown", ["/f", sandbox.keyPath], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  gitIn(root, ["init", "--bare", "--quiet", sandbox.remote]);
  return sandbox;
}

export function sandboxEnvironment(sandbox: Sandbox): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: sandbox.home, USERPROFILE: sandbox.home };
  if (process.platform === "win32") {
    for (const name of ["SystemRoot", "WINDIR", "ProgramData", "TEMP", "TMP"]) {
      const value = inheritedWindowsVariable(process.env, name);
      if (value !== undefined) environment[name] = value;
    }
  }
  return environment;
}

export function createWriteLockStore(path: string): void {
  const database = new DatabaseSync(path);
  database.exec("PRAGMA journal_mode = WAL");
  database.exec("CREATE TABLE corpus_write_lock (slot INTEGER PRIMARY KEY CHECK (slot = 1), resource TEXT NOT NULL, holder TEXT NOT NULL, acquired_at_ms INTEGER NOT NULL)");
  database.prepare("INSERT INTO corpus_write_lock VALUES (1, ?, ?, ?)").run("docs/a.md", "create_handoff", 1);
  database.close();
}

/** The desktop store's shape as far as the backup cares: Litestream's two tables, migrations and free text. */
export function createAppStore(path: string): DatabaseSync {
  const database = new DatabaseSync(path);
  database.exec("PRAGMA journal_mode = WAL");
  database.exec(`
    CREATE TABLE IF NOT EXISTS _litestream_seq (id INTEGER PRIMARY KEY, seq INTEGER);
    CREATE TABLE IF NOT EXISTS _litestream_lock (id INTEGER);
    CREATE TABLE IF NOT EXISTS _sqlx_migrations (version INTEGER PRIMARY KEY, success BOOLEAN NOT NULL);
    CREATE TABLE IF NOT EXISTS audit_entries (id INTEGER PRIMARY KEY, note TEXT);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value BLOB);
    INSERT OR REPLACE INTO _litestream_seq VALUES (1, 42);
    INSERT OR REPLACE INTO _sqlx_migrations VALUES (3, 1);
    INSERT OR REPLACE INTO audit_entries VALUES (1, 'promoted docs/a.md');
  `);
  return database;
}

export function jobFor(sandbox: Sandbox, role: BackupRole, overrides: Partial<BackupJob> = {}): BackupJob {
  return {
    role,
    nodeId: NODE_ID,
    repository: REPOSITORY,
    configPath: join(sandbox.configHome, "cairn", "config.json"),
    inboxPath: role === "canonical" ? sandbox.inbox : null,
    stores: role === "canonical" ? [{ name: "corpus-write-lock.db", path: sandbox.writeLockStore }] : [{ name: "aidb-hub.db", path: sandbox.appStore }],
    sshKeyPath: sandbox.keyPath,
    knownHostsPath: join(roleDirectory(sandbox, role), "known_hosts"),
    intervalSeconds: 3600,
    localRemote: sandbox.remote,
    ...overrides,
  };
}

export function roleDirectory(sandbox: Sandbox, role: BackupRole): string {
  return join(sandbox.stateHome, "cairn", "backup", role);
}

export async function writeJob(sandbox: Sandbox, job: BackupJob): Promise<string> {
  const directory = roleDirectory(sandbox, job.role);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const jobPath = jobPathIn(directory);
  await writeFile(jobPath, renderJob(job), { mode: 0o600 });
  return jobPath;
}

export type WorkerRun = Readonly<{ exitCode: number; lines: string[]; steps: string[] }>;

export async function runWorker(sandbox: Sandbox, jobPath: string, overrides: Partial<WorkerDependencies> = {}): Promise<WorkerRun> {
  const lines: string[] = [];
  const steps: string[] = [];
  const exitCode = await runBackupWorker({
    jobPath,
    environment: sandboxEnvironment(sandbox),
    now: () => new Date(),
    readNodeIdentity: () => Promise.resolve({ nodeId: NODE_ID, canonicalNodeId: NODE_ID }),
    classifyVisibility: () => Promise.resolve("private"),
    reportStep: (step) => steps.push(step),
    escalate: () => undefined,
    scheduleAfter: () => () => undefined,
    print: (line) => lines.push(line),
    ...overrides,
  });
  return { exitCode, lines, steps };
}

export function gitIn(directory: string, argumentList: readonly string[]): string {
  return execFileSync("git", ["-c", "core.precomposeunicode=false", ...argumentList], {
    cwd: directory,
    env: isolatedGitEnvironment(process.env, undefined),
    encoding: "utf8",
    windowsHide: true,
  });
}

export function remoteTip(sandbox: Sandbox, role: BackupRole, nodeId = NODE_ID): string | null {
  const output = gitIn(sandbox.root, ["ls-remote", "--refs", sandbox.remote, `refs/heads/${backupBranch(nodeId, role)}`]).trim();
  return output === "" ? null : (output.split("\t")[0] ?? null);
}

export function treePaths(sandbox: Sandbox, commit: string): string[] {
  return gitIn(sandbox.root, ["--git-dir", sandbox.remote, "ls-tree", "-r", "-z", "--name-only", commit])
    .split("\0")
    .filter((path) => path !== "");
}

export function blobAt(sandbox: Sandbox, commit: string, path: string): Buffer {
  return execFileSync("git", ["--git-dir", sandbox.remote, "cat-file", "blob", `${commit}:${path}`], {
    env: isolatedGitEnvironment(process.env, undefined),
    windowsHide: true,
  });
}

/** Every byte of every blob in the commit, for asserting what never reached the remote. */
export function everyBlob(sandbox: Sandbox, commit: string): Buffer {
  return Buffer.concat(treePaths(sandbox, commit).map((path) => blobAt(sandbox, commit, path)));
}

/** A credential shape the scanner refuses, assembled so no literal token sits in this file. */
export function sentinelToken(): string {
  return ["gh", "p_"].join("") + "Z".repeat(36);
}
