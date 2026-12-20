import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { isBackupRole, PINNED_NODE_VERSION } from "@cairn/host-service";
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  GITATTRIBUTES_PATH,
  GITATTRIBUTES_TEXT,
  gitBlobId,
  inboxMemberPath,
  MANIFEST_PATH,
  renderManifest,
  RESTORE_PATH,
  restoreText,
  sha256Hex,
  storeMemberPath,
  type ManifestMember,
  type ManifestStore,
} from "./format.ts";
import { createGitRunner, isolatedGitEnvironment, parseGithubRepository, sshCommandFor, type GitRunner, type Scheduler } from "./git.ts";
import type { VisibilityClassifier } from "./github.ts";
import { copyInbox, NODE_INBOX_ACCESS, type InboxAccess } from "./inbox-copy.ts";
import {
  branchOf,
  readJob,
  roleDirectoryOf,
  newRunDirectoryName,
  RUN_DIRECTORY_PATTERN,
  STATUS_FILE_NAME,
  type BackupJob,
} from "./job-file.ts";
import { publishTree, type TreeFile } from "./publish.ts";
import { nextStatus, readStatus, writeStatus, type AttemptRecord, type RunOutcome } from "./status-file.ts";
import { copyStore } from "./store-copy.ts";

/** The two ids the canonical check compares, read from the config the job file names. */
export type NodeIdentity = Readonly<{ nodeId: string; canonicalNodeId: string | undefined }>;

export type WorkerDependencies = Readonly<{
  jobPath: string;
  /** PATH and HOME for git and ssh; nothing else is inherited. */
  environment: NodeJS.ProcessEnv;
  now: () => Date;
  readNodeIdentity: (configPath: string) => Promise<NodeIdentity>;
  classifyVisibility: VisibilityClassifier;
  /** Tells the deadline controller the step now running. */
  reportStep: (step: string) => void;
  /** Asks the deadline controller to end the run now (a git command outlived its budget). */
  escalate: (step: string) => void;
  scheduleAfter: Scheduler;
  print: (line: string) => void;
  /** Called at the start of every step, after it is reported. */
  beforeStep?: (step: string) => void;
  /** Wraps every git call; tests use it to stand in for a remote that misbehaves. */
  wrapGit?: (runner: GitRunner) => GitRunner;
  /** Runs between the inbox copy and its second listing. */
  betweenInboxListings?: () => Promise<void>;
  /** How inbox entries are opened; tests stand in a platform without O_NOFOLLOW. */
  inboxAccess?: InboxAccess;
  /** The running Node's version (`process.version`); a run under any other release pushes nothing. */
  runtimeVersion?: string;
  /** Removes one leftover run directory; tests stand in a removal that fails. */
  removeLeftover?: (path: string) => Promise<void>;
}>;

/** Checked between steps; a synchronous copy or scan cannot be interrupted, so the group deadline is the hard bound. */
const STEP_BUDGET_MILLISECONDS = 5 * 60 * 1000;

type RunResult = Readonly<{ outcome: RunOutcome; misses: readonly string[]; commit: string | null; excluded: readonly string[] }>;

/**
 * One run. The process that holds the run lock (the deadline controller on macOS, `cairn backup run`
 * itself on Windows) took it before starting the worker and holds it until every process of the run
 * has ended, so the worker never runs beside another run of this role, and only the run that holds
 * the lock writes `status.json`. Nothing is pushed unless every step succeeded.
 */
export async function runBackupWorker(dependencies: WorkerDependencies): Promise<number> {
  const roleDirectory = roleDirectoryOf(dependencies.jobPath);
  const step = (name: string): void => {
    dependencies.reportStep(name);
    dependencies.beforeStep?.(name);
  };
  const runDirectory = join(roleDirectory, newRunDirectoryName(randomBytes(8).toString("hex")));
  try {
    const startedAt = dependencies.now();
    const runtimeVersion = dependencies.runtimeVersion ?? process.version;
    // No live run should own a leftover run directory, since this run holds the lock; one that cannot
    // be removed is still held by something, so the run reads nothing and pushes nothing.
    const busy = await removeLeftoverRuns(roleDirectory, dependencies.removeLeftover ?? removeRunDirectory);
    const reading = await readJob(dependencies.jobPath);
    const job = "job" in reading ? reading.job : undefined;
    const blocked = [
      ...(runtimeVersion === PINNED_NODE_VERSION ? [] : [`node-version-mismatch this run is on ${runtimeVersion}, the job needs ${PINNED_NODE_VERSION}`]),
      ...busy.map((name) => `leftover-run-busy ${name}`),
    ];
    const result =
      blocked.length > 0
        ? failed(blocked)
        : "problem" in reading
          ? failed([`job-file-invalid ${reading.problem}`])
          : await performRun(reading.job, runDirectory, dependencies, step);
    const record: AttemptRecord = {
      startedAt: startedAt.toISOString(),
      finishedAt: dependencies.now().toISOString(),
      outcome: result.outcome,
      misses: result.misses,
      commit: result.commit,
      excluded: result.excluded,
    };
    step("status");
    const directoryName = basename(roleDirectory);
    const role = job?.role ?? (isBackupRole(directoryName) ? directoryName : undefined);
    const statusPath = join(roleDirectory, STATUS_FILE_NAME);
    // A job file outside any role's directory gets no status; the printed line and exit code carry it.
    let statusWritten = role !== undefined;
    if (role !== undefined) {
      try {
        const previous = await readStatus(statusPath);
        await writeStatus(statusPath, nextStatus(previous.kind === "read" ? previous.status : undefined, role, job?.intervalSeconds ?? null, record));
      } catch (error) {
        statusWritten = false;
        dependencies.print(`status-write-failed ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    dependencies.print(describeResult(role, result));
    const succeeded = result.outcome === "pushed" || result.outcome === "unchanged";
    return succeeded && statusWritten ? 0 : 1;
  } finally {
    await rm(runDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function performRun(
  job: BackupJob,
  runDirectory: string,
  dependencies: WorkerDependencies,
  step: (name: string) => void,
): Promise<RunResult> {
  try {
    await mkdir(runDirectory, { mode: 0o700 });
  } catch (error) {
    return failed([`staging-failed ${describe(error)}`]);
  }
  step("config");
  let identity: NodeIdentity;
  try {
    identity = await dependencies.readNodeIdentity(job.configPath);
  } catch (error) {
    return failed([`config-unreadable ${describe(error)}`]);
  }
  if (job.role === "canonical" && (identity.canonicalNodeId !== identity.nodeId || identity.nodeId !== job.nodeId)) {
    return failed([
      `not-canonical this node is ${identity.nodeId}, the job is for ${job.nodeId}, the canonical node is ${identity.canonicalNodeId ?? "unset"}`,
    ]);
  }
  // The branch is named for the job's node, so a job copied or kept across a node-ID change must not push.
  if (identity.nodeId !== job.nodeId) return failed([`node-mismatch this node is ${identity.nodeId}, the job is for ${job.nodeId}`]);
  const keyMiss = await unreadableKeyMiss(job);
  if (keyMiss !== undefined) return failed([keyMiss]);
  const treeDirectory = join(runDirectory, "tree");
  const { misses, storeRecords } = await stageStores(job, runDirectory, treeDirectory, dependencies, step);
  let excluded: readonly string[] = [];
  const inboxMembers: Array<{ path: string; stagedPath: string }> = [];
  if (job.inboxPath !== null) {
    step("inbox");
    const started = dependencies.now().getTime();
    const inbox = await copyInbox(job.inboxPath, join(treeDirectory, "inbox"), dependencies.betweenInboxListings, dependencies.inboxAccess ?? NODE_INBOX_ACCESS);
    misses.push(...inbox.misses);
    excluded = inbox.excluded;
    inboxMembers.push(...inbox.copied.map((entry) => ({ path: inboxMemberPath(entry.relativePath), stagedPath: entry.stagedPath })));
    if (dependencies.now().getTime() - started > STEP_BUDGET_MILLISECONDS) misses.push("timed-out inbox");
  }
  if (misses.length > 0) return { ...failed(misses), excluded };

  step("manifest");
  let files: TreeFile[];
  try {
    files = await writeGeneratedFiles(job, treeDirectory, storeRecords, inboxMembers);
  } catch (error) {
    return { ...failed([`staging-failed ${describe(error)}`]), excluded };
  }

  const repository = parseGithubRepository(job.repository);
  if (repository === undefined) return { ...failed([`job-file-invalid repository ${job.repository}`]), excluded };
  step("visibility");
  const visibility = await dependencies.classifyVisibility(repository, job.localRemote);
  if (visibility !== "private") return { ...failed([visibility === "public" ? "repository-public" : "visibility-unknown"]), excluded };

  const git = reportingGitRunner(job, dependencies, step);
  const published = await publishTree({
    git,
    remoteUrl: job.localRemote ?? job.repository,
    branch: branchOf(job),
    role: job.role,
    nodeId: job.nodeId,
    repositoryPath: join(runDirectory, "repository.git"),
    indexPath: join(runDirectory, "index"),
    files,
    commitMessage: `cairn backup: ${job.role} on ${job.nodeId}\n\nTaken at ${dependencies.now().toISOString()}.\n`,
  });
  if (published.kind === "missed") return { ...failed(published.misses), excluded };
  if (published.kind === "pushed") {
    // Visibility can flip between the check and the push; a public answer now means the data is exposed.
    step("visibility-after-push");
    const after = await dependencies.classifyVisibility(repository, job.localRemote);
    if (after !== "private") return { ...visibilityAfterPushMiss(after), commit: published.commit, excluded };
  }
  return { outcome: published.kind, misses: [], commit: published.commit, excluded };
}

function visibilityAfterPushMiss(after: "public" | "unknown"): Pick<RunResult, "outcome" | "misses"> {
  return after === "public"
    ? { outcome: "repository-public-after-push", misses: ["repository-public-after-push the backup is already exposed on a public repository"] }
    : { outcome: "repository-visibility-unknown-after-push", misses: ["repository-visibility-unknown-after-push"] };
}

async function stageStores(
  job: BackupJob,
  runDirectory: string,
  treeDirectory: string,
  dependencies: WorkerDependencies,
  step: (name: string) => void,
): Promise<{ misses: string[]; storeRecords: ManifestStore[] }> {
  const misses: string[] = [];
  const sqlite = await import("node:sqlite");
  const storeRecords: ManifestStore[] = [];
  for (const store of job.stores) {
    const name = `store ${store.name}`;
    step(name);
    const started = dependencies.now().getTime();
    await mkdir(join(treeDirectory, "stores"), { recursive: true, mode: 0o700 });
    const copied = await copyStore(sqlite, {
      name: store.name,
      sourcePath: store.path,
      destinationPath: join(treeDirectory, ...storeMemberPath(store.name).split("/")),
      intermediatePath: join(runDirectory, `${store.name}.first`),
      dropLitestreamTables: job.role === "app-store",
      readMigrationVersion: job.role === "app-store",
    });
    misses.push(...copied.misses);
    if (copied.misses.length === 0) {
      storeRecords.push({ name: store.name, path: storeMemberPath(store.name), integrity: "ok", migrationVersion: copied.migrationVersion });
    }
    if (dependencies.now().getTime() - started > STEP_BUDGET_MILLISECONDS) misses.push(`timed-out ${name}`);
  }
  return { misses, storeRecords };
}

async function writeGeneratedFiles(
  job: BackupJob,
  treeDirectory: string,
  stores: readonly ManifestStore[],
  inboxMembers: ReadonlyArray<{ path: string; stagedPath: string }>,
): Promise<TreeFile[]> {
  const memberFiles = [
    ...stores.map((store) => ({ path: store.path, stagedPath: join(treeDirectory, ...store.path.split("/")) })),
    ...inboxMembers,
  ];
  const members: ManifestMember[] = [];
  const files: TreeFile[] = [];
  for (const member of memberFiles) {
    const bytes = await readFile(member.stagedPath);
    const blob = gitBlobId(bytes);
    members.push({ path: member.path, size: bytes.byteLength, sha256: sha256Hex(bytes), blob });
    files.push({ path: member.path, stagedPath: member.stagedPath, blob });
  }
  const generated: Array<[string, string]> = [
    [MANIFEST_PATH, renderManifest({ format: BACKUP_FORMAT, formatVersion: BACKUP_FORMAT_VERSION, role: job.role, nodeId: job.nodeId, members, stores })],
    [GITATTRIBUTES_PATH, GITATTRIBUTES_TEXT],
    [RESTORE_PATH, restoreText(job.role)],
  ];
  for (const [path, text] of generated) {
    const stagedPath = join(treeDirectory, path);
    await writeFile(stagedPath, text, { mode: 0o600 });
    files.push({ path, stagedPath, blob: gitBlobId(Buffer.from(text, "utf8")) });
  }
  return files;
}

function reportingGitRunner(job: BackupJob, dependencies: WorkerDependencies, step: (name: string) => void): GitRunner {
  const sshCommand = job.localRemote === null ? sshCommandFor(job.sshKeyPath, job.knownHostsPath) : undefined;
  const created = createGitRunner({
    environment: isolatedGitEnvironment(dependencies.environment, sshCommand),
    scheduleAfter: dependencies.scheduleAfter,
    onBudgetExpired: (stepName) => dependencies.escalate(stepName),
  });
  const runner = dependencies.wrapGit === undefined ? created : dependencies.wrapGit(created);
  let current: string | undefined;
  return (call) => {
    if (call.step !== current) {
      current = call.step;
      step(call.step);
    }
    return runner(call);
  };
}

/**
 * CAI-2142: opens a real-remote job's key under the job's own token, so it catches what init's check cannot
 * see; ssh would only say auth failed. Nothing is read, and a local remote never needs the key.
 */
async function unreadableKeyMiss(job: BackupJob): Promise<string | undefined> {
  if (job.localRemote !== null) return undefined;
  try {
    await (await open(job.sshKeyPath, "r")).close();
    return undefined;
  } catch (error) {
    return `ssh-key-unreadable "${job.sshKeyPath}": ${(error as NodeJS.ErrnoException).code ?? describe(error)}`;
  }
}

function removeRunDirectory(path: string): Promise<void> {
  return rm(path, { recursive: true, force: true });
}

/** The names of the leftover run directories that could not be removed, sorted. */
async function removeLeftoverRuns(roleDirectory: string, remove: (path: string) => Promise<void>): Promise<string[]> {
  const names = (await readdir(roleDirectory).catch(() => [] as string[])).filter((name) => RUN_DIRECTORY_PATTERN.test(name));
  const removals = await Promise.allSettled(names.map((name) => remove(join(roleDirectory, name))));
  return names.flatMap((name, index) => (removals[index]?.status === "rejected" ? [name] : [])).sort();
}

function failed(misses: readonly string[]): RunResult {
  return { outcome: "failed", misses, commit: null, excluded: [] };
}

function describeResult(role: string | undefined, result: RunResult): string {
  const label = `backup ${role ?? "(unknown role)"}`;
  if (result.outcome === "pushed" || result.outcome === "unchanged") return `${label}: ${result.outcome} ${result.commit ?? ""}`.trim();
  return `${label}: ${result.outcome}: ${result.misses.join("; ")}`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
