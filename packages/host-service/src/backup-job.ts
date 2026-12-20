import { execFile } from "node:child_process";
import { dirname } from "node:path";
import type { ServiceSpec, ServiceTarget } from "./service.ts";

/**
 * One scheduled backup job per role (CAI-2075). `canonical` copies the AIDB inbox and the corpus
 * write-lock store on the canonical host; `app-store` copies the desktop app's store on a machine
 * that holds it. A machine that holds both registers both.
 */
export const BACKUP_ROLES = ["canonical", "app-store"] as const;
export type BackupRole = (typeof BACKUP_ROLES)[number];

/** The Node release the job runs under, as `node --version` prints it; a test pins it to the root `engines.node`. */
export const PINNED_NODE_VERSION = "v22.23.4";

/** Reads `<program> --version`; undefined when the program cannot be run or prints nothing. */
export type NodeVersionReader = (program: string) => Promise<string | undefined>;

const NODE_VERSION_CEILING_MILLISECONDS = 30_000;

export const readNodeProgramVersion: NodeVersionReader = (program) =>
  new Promise((settle) => {
    execFile(program, ["--version"], { encoding: "utf8", windowsHide: true, timeout: NODE_VERSION_CEILING_MILLISECONDS }, (error, stdout) => {
      const version = stdout.trim();
      settle(error === null && version !== "" ? version : undefined);
    });
  });

export function isBackupRole(value: string): value is BackupRole {
  return (BACKUP_ROLES as readonly string[]).includes(value);
}

export type BackupJobServiceOptions = Readonly<{
  /** Named by the caller, one per role (the installer's `<prefix>-backup-<role>`). */
  target: ServiceTarget;
  role: BackupRole;
  /** Absolute path of the repository's pinned Node; its directory leads the service's PATH. */
  nodeProgram: string;
  /** The built `cairn` entry point. */
  cliPath: string;
  /** The job file `cairn backup init` wrote; its directory is the role's directory. */
  jobPath: string;
  intervalSeconds: number;
  homeDirectory: string;
  logPath?: string;
}>;

/**
 * The job runs `cairn backup run --job <path>` once per interval with only HOME in its environment:
 * every path the run needs was resolved into the job file by `init`, so nothing is re-resolved here.
 */
export function backupJobServiceSpec(options: BackupJobServiceOptions): ServiceSpec {
  return {
    target: options.target,
    program: options.nodeProgram,
    arguments: [options.cliPath, "backup", "run", "--job", options.jobPath],
    workingDirectory: dirname(options.jobPath),
    environment: { HOME: options.homeDirectory },
    agentCommands: [],
    run: { kind: "every", intervalSeconds: options.intervalSeconds },
    ...(options.logPath === undefined ? {} : {
      logPath: options.logPath,
      ...(options.target.kind === "windows-task" ? {} : { logNode: options.nodeProgram }),
    }),
  };
}
