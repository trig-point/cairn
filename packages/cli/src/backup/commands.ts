import { preflightCorpusHome } from "@cairn/contract/corpus-home-policy";
import { admissionClock, type AdmissionClock } from "../admission-probe.ts";
import { installWait, type ProgressContext } from "../install-progress.ts";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "@cairn/contract/config";
import { BACKUP_ROLES, isBackupRole } from "@cairn/host-service";
import { runDeadlineController, RUN_DEADLINE_MILLISECONDS, TERMINATION_GRACE_MILLISECONDS } from "./deadline-controller.ts";
import { createGitRunner, GITHUB_REPOSITORY_FORM, isolatedGitEnvironment, type Scheduler } from "./git.ts";
import { createGithubKnownHostsSource, createGithubVisibilityClassifier } from "./github.ts";
import { DEFAULT_BACKUP_INTERVAL_SECONDS, runBackupInit, sshKeygenChecksNoPassphrase, type InitDependencies } from "./init.ts";
import { roleDirectoryOf, RUN_LOCK_FILE_NAME } from "./job-file.ts";
import { liveGroupMembers, realScheduler, sendToParent, spawnControllerProcess, startWorkerProcess, type ProcessWiring } from "./processes.ts";
import { tryTakeRunLock } from "./run-lock.ts";
import { describeBackupStatus } from "./status.ts";
import { runBackupSupervisor } from "./supervisor.ts";
import { verifyBackup } from "./verify.ts";
import { connectToSupervisor, windowsSupervisorPorts, type WindowsRunOverrides } from "./windows-processes.ts";
import { runWindowsSupervisor } from "./windows-supervisor.ts";
import { restoreText } from "./format.ts";
import { runBackupWorker, type NodeIdentity, type WorkerDependencies } from "./worker.ts";

export const BACKUP_USAGE = [
  `  cairn backup init --role <${BACKUP_ROLES.join("|")}> --repository ${GITHUB_REPOSITORY_FORM} --ssh-key <path> [--interval-seconds <n>]`,
  `  cairn backup init --role <${BACKUP_ROLES.join("|")}> --refresh-known-hosts`,
  "  cairn backup run --job <job file>",
  "  cairn backup status --job <job file>",
  "  cairn backup verify --source <clone> --branch <backup branch> --extract <empty directory> [--commit <sha>]",
].join("\n");

export class BackupUsageError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BackupUsageError";
  }
}

/** Seams for tests and fixtures; production takes every default. */
export type BackupCliContext = ProgressContext & Readonly<{
  clock?: Pick<AdmissionClock, "now" | "schedule">;
  environment: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  wiring: ProcessWiring;
  print: (line: string) => void;
  now?: () => Date;
  controllerScheduler?: Scheduler;
  /** Smoke seams for the Windows supervisor; production passes none. */
  windowsRun?: WindowsRunOverrides;
  worker?: Partial<WorkerDependencies>;
  init?: Partial<InitDependencies>;
}>;

export async function runBackupCommand(argumentList: readonly string[], context: BackupCliContext): Promise<number> {
  const [subcommand, ...rest] = argumentList;
  const now = context.now ?? (() => new Date());
  switch (subcommand) {
    case "init":
      await preflightCorpusHome(context.environment, context.platform);
      return runInit(rest, context);
    case "run": {
      const jobPath = requireJob(rest);
      if (context.platform === "win32") {
        return installWait(context, "running backup", context.clock ?? admissionClock, endLine => runWindowsSupervisor(
          windowsSupervisorPorts({ wiring: context.wiring, jobPath, now, print: line => { endLine(); context.print(line); }, scheduleAfter: realScheduler, overrides: context.windowsRun }),
        ), code => code === 0);
      }
      return installWait(context, "running backup", context.clock ?? admissionClock, endLine => runBackupSupervisor({
        jobPath,
        spawnController: () => spawnControllerProcess(context.wiring, jobPath),
        tryTakeRunLock,
        now,
        print: line => { endLine(); context.print(line); },
      }), code => code === 0);
    }
    case "controller": {
      const jobPath = requireJob(rest);
      const started = await runDeadlineController({
        deadlineMilliseconds: RUN_DEADLINE_MILLISECONDS,
        graceMilliseconds: TERMINATION_GRACE_MILLISECONDS,
        scheduleAfter: context.controllerScheduler ?? realScheduler,
        ignoreTermination: () => process.on("SIGTERM", () => undefined),
        takeRunLock: () => tryTakeRunLock(join(roleDirectoryOf(jobPath), RUN_LOCK_FILE_NAME)),
        print: context.print,
        signalOwnGroup: (signal) => process.kill(-process.pid, signal),
        forwardStep: (step) => sendToParent({ kind: "step", step }),
        groupHasOtherMembers: () => (liveGroupMembers(process.pid, [process.pid]) ?? [0]).length > 0,
        startWorker: () => startWorkerProcess(context.wiring, jobPath),
        exit: (code) => process.exit(code),
      });
      if (started === "started") return new Promise<number>(() => undefined);
      // The open IPC channel to `cairn backup run` would keep this process alive.
      if (process.connected) process.disconnect();
      return 1;
    }
    case "worker": {
      if (context.platform === "win32") return runWindowsWorker(rest, context, now);
      const jobPath = requireJob(rest);
      // The worker takes no lock of its own: only a controller that holds it starts one, over IPC.
      if (process.send === undefined) {
        context.print("run-lock-failed the worker runs only under its deadline controller, which holds the run lock");
        return 1;
      }
      const code = await runBackupWorker({
        jobPath,
        environment: context.environment,
        now,
        readNodeIdentity,
        classifyVisibility: createGithubVisibilityClassifier(),
        reportStep: (step) => sendToParent({ kind: "step", step }),
        escalate: (step) => sendToParent({ kind: "escalate", step }),
        scheduleAfter: realScheduler,
        print: context.print,
        ...context.worker,
      });
      // An open IPC channel keeps a child alive; the controller learns the outcome from the exit.
      if (process.connected) process.disconnect();
      return code;
    }
    case "status": {
      const jobPath = requireJob(rest);
      const report = await installWait(context, "reading backup status", context.clock ?? admissionClock,
        () => describeBackupStatus(jobPath, now()), result => result.exitCode === 0);
      for (const line of report.lines) context.print(line);
      return report.exitCode;
    }
    case "verify":
      return runVerify(rest, context);
    default:
      throw new BackupUsageError(subcommand === undefined ? "backup needs a subcommand" : `unknown backup subcommand "${subcommand}"`);
  }
}

/**
 * The worker under the Windows supervisor, which holds the run lock and started it through the
 * launcher inside the run's job. Its steps, escalation and outcome travel over the run's pipe; it
 * says `hello` first and `completed` last, and runs nothing if the pipe cannot be reached.
 */
async function runWindowsWorker(argumentList: readonly string[], context: BackupCliContext, now: () => Date): Promise<number> {
  const values = parse(argumentList, { job: { type: "string" }, pipe: { type: "string" } });
  if (typeof values.job !== "string") throw new BackupUsageError("--job <job file> is required");
  if (typeof values.pipe !== "string") {
    context.print("run-lock-failed the worker runs only under cairn backup run, which holds the run lock");
    return 1;
  }
  const pipe = await connectToSupervisor(values.pipe);
  if ("failure" in pipe) {
    context.print(`run-lock-failed the worker cannot reach cairn backup run, which holds the run lock: ${pipe.failure}`);
    return 1;
  }
  pipe.send({ kind: "hello" });
  const code = await runBackupWorker({
    jobPath: values.job,
    environment: context.environment,
    now,
    readNodeIdentity,
    classifyVisibility: createGithubVisibilityClassifier(),
    reportStep: (step) => pipe.send({ kind: "step", step }),
    escalate: (step) => pipe.send({ kind: "escalate", step }),
    scheduleAfter: realScheduler,
    print: context.print,
    ...context.worker,
  });
  pipe.send({ kind: "completed", code });
  await pipe.end();
  return code;
}

async function readNodeIdentity(configPath: string): Promise<NodeIdentity> {
  const config = await loadConfig({ configPath });
  return { nodeId: config.daemon.nodeId, canonicalNodeId: config.corpus.canonicalNodeId };
}

async function runInit(argumentList: readonly string[], context: BackupCliContext): Promise<number> {
  const values = parse(argumentList, {
    role: { type: "string" },
    repository: { type: "string" },
    "ssh-key": { type: "string" },
    "interval-seconds": { type: "string" },
    "refresh-known-hosts": { type: "boolean", default: false },
  });
  const role = values.role;
  if (typeof role !== "string" || !isBackupRole(role)) throw new BackupUsageError(`--role must be one of ${BACKUP_ROLES.join(", ")}`);
  const dependencies: InitDependencies = {
    environment: context.environment,
    platform: context.platform,
    readNodeIdentity,
    knownHostsSource: createGithubKnownHostsSource(),
    classifyVisibility: createGithubVisibilityClassifier(),
    keyHasNoPassphrase: sshKeygenChecksNoPassphrase,
    scheduleAfter: realScheduler,
    print: context.print,
    ...context.init,
  };
  if (values["refresh-known-hosts"] === true) {
    if (values.repository !== undefined || values["ssh-key"] !== undefined) {
      throw new BackupUsageError("--refresh-known-hosts takes only --role");
    }
    return (await installWait(context, "refreshing backup hosts", context.clock ?? admissionClock,
      endLine => runBackupInit({ kind: "refresh-known-hosts", role }, { ...dependencies, print: line => { endLine(); dependencies.print(line); } }), result => result.exitCode === 0)).exitCode;
  }
  const repository = values.repository;
  const sshKeyPath = values["ssh-key"];
  if (typeof repository !== "string" || typeof sshKeyPath !== "string") throw new BackupUsageError("init needs --repository and --ssh-key");
  const intervalText = values["interval-seconds"];
  const intervalSeconds = intervalText === undefined ? DEFAULT_BACKUP_INTERVAL_SECONDS : Number(intervalText);
  if (typeof intervalText === "boolean" || !Number.isSafeInteger(intervalSeconds) || intervalSeconds <= 0) {
    throw new BackupUsageError("--interval-seconds must be a positive whole number");
  }
  return (await installWait(context, "initializing backup", context.clock ?? admissionClock,
    endLine => runBackupInit({ kind: "setup", role, repository, sshKeyPath, intervalSeconds }, { ...dependencies, print: line => { endLine(); dependencies.print(line); } }), result => result.exitCode === 0)).exitCode;
}

async function runVerify(argumentList: readonly string[], context: BackupCliContext): Promise<number> {
  const values = parse(argumentList, {
    source: { type: "string" },
    branch: { type: "string" },
    extract: { type: "string" },
    commit: { type: "string" },
    help: { type: "boolean", default: false },
  });
  if (values.help === true) {
    for (const role of BACKUP_ROLES) context.print(restoreText(role));
    return 0;
  }
  const { source, branch, extract, commit } = values;
  if (typeof source !== "string" || typeof branch !== "string" || typeof extract !== "string") {
    throw new BackupUsageError("verify needs --source, --branch and --extract");
  }
  const git = createGitRunner({
    environment: isolatedGitEnvironment(context.environment, undefined),
    scheduleAfter: realScheduler,
    onBudgetExpired: () => undefined,
  });
  const result = await installWait(context, "verifying backup", context.clock ?? admissionClock, async () => verifyBackup(
    { source, branch, commit: typeof commit === "string" ? commit : undefined, extractDirectory: extract },
    git,
    await import("node:sqlite"),
  ), report => report.problems.length === 0);
  if (result.problems.length === 0) {
    context.print(`verified ${result.commit ?? ""}: ${String(result.members)} members extracted to ${extract}`);
    return 0;
  }
  for (const problem of result.problems) context.print(`verify failed: ${problem}`);
  return 1;
}

function requireJob(argumentList: readonly string[]): string {
  const values = parse(argumentList, { job: { type: "string" } });
  if (typeof values.job !== "string") throw new BackupUsageError("--job <job file> is required");
  return values.job;
}

type OptionSpec = Record<string, { type: "string" } | { type: "boolean"; default: boolean }>;

function parse(argumentList: readonly string[], options: OptionSpec): Record<string, string | boolean | undefined> {
  try {
    return parseArgs({ args: [...argumentList], strict: true, allowPositionals: false, options }).values;
  } catch (error: unknown) {
    throw new BackupUsageError((error as Error).message);
  }
}
