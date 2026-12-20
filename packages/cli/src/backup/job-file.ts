import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { isBackupRole, type BackupRole } from "@cairn/host-service";
import { backupBranch } from "./format.ts";

const JOB_FILE_NAME = "job.json";
export const RUN_LOCK_FILE_NAME = "run-lock.db";
export const STATUS_FILE_NAME = "status.json";
export const KNOWN_HOSTS_FILE_NAME = "known_hosts";
/** `run-<16 hex>`, exactly: the lock file `run-lock.db` shares the prefix and must never match. */
export const RUN_DIRECTORY_PATTERN = /^run-[0-9a-f]{16}$/u;

export function newRunDirectoryName(randomHex: string): string {
  return `run-${randomHex}`;
}
const JOB_FORMAT = "cairn-backup-job";
const JOB_FORMAT_VERSION = 1;

type JobStore = Readonly<{ name: string; path: string }>;

/**
 * Everything a run needs, resolved once by `init` in the user's own environment: a scheduled run
 * sees only HOME, so it reads these paths and never re-resolves one.
 */
export type BackupJob = Readonly<{
  role: BackupRole;
  nodeId: string;
  /** The GitHub SSH remote in GITHUB_REPOSITORY_FORM, checked by `init`. */
  repository: string;
  configPath: string;
  /** The canonical role's `<AIDB root>/_inbox`; absent for the app-store role. */
  inboxPath: string | null;
  stores: readonly JobStore[];
  sshKeyPath: string;
  knownHostsPath: string;
  intervalSeconds: number;
  /**
   * Test and smoke seam: a local bare repository used in place of the GitHub remote. Set only when
   * `init` ran with CAIRN_BACKUP_LOCAL_REMOTE; such a job never reaches GitHub.
   */
  localRemote: string | null;
}>;

export function roleDirectoryOf(jobPath: string): string {
  return dirname(jobPath);
}

export function branchOf(job: BackupJob): string {
  return backupBranch(job.nodeId, job.role);
}

export function renderJob(job: BackupJob): string {
  return `${JSON.stringify({ format: JOB_FORMAT, version: JOB_FORMAT_VERSION, ...job }, null, 2)}\n`;
}

export type JobReading = Readonly<{ job: BackupJob }> | Readonly<{ problem: string }>;

export async function readJob(jobPath: string): Promise<JobReading> {
  let text: string;
  try {
    text = await readFile(jobPath, "utf8");
  } catch (error) {
    return { problem: `cannot read ${jobPath}: ${describe(error)}` };
  }
  return parseJob(text, jobPath);
}

function parseStores(value: unknown): JobStore[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const parsed = value.flatMap((store: unknown) => {
    if (typeof store !== "object" || store === null) return [];
    const entry = store as Record<string, unknown>;
    return typeof entry.name === "string" && typeof entry.path === "string" && isAbsolute(entry.path)
      ? [{ name: entry.name, path: entry.path }]
      : [];
  });
  return parsed.length === value.length ? parsed : undefined;
}

function parseJob(text: string, jobPath: string): JobReading {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { problem: `${jobPath} is not JSON` };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { problem: `${jobPath} is not an object` };
  const record = value as Record<string, unknown>;
  const problems: string[] = [];
  if (record.format !== JOB_FORMAT || record.version !== JOB_FORMAT_VERSION) problems.push("unknown job file format");
  const role = typeof record.role === "string" && isBackupRole(record.role) ? record.role : undefined;
  if (role === undefined) problems.push("role is not canonical or app-store");
  const nonEmptyText = (key: string): string | undefined => (typeof record[key] === "string" && record[key] !== "" ? record[key] : undefined);
  const absolute = (key: string): string | undefined => {
    const candidate = nonEmptyText(key);
    return candidate !== undefined && isAbsolute(candidate) ? candidate : undefined;
  };
  const nodeId = nonEmptyText("nodeId");
  const repository = nonEmptyText("repository");
  const configPath = absolute("configPath");
  const sshKeyPath = absolute("sshKeyPath");
  const knownHostsPath = absolute("knownHostsPath");
  for (const [key, found] of [["nodeId", nodeId], ["repository", repository], ["configPath", configPath], ["sshKeyPath", sshKeyPath], ["knownHostsPath", knownHostsPath]] as const) {
    if (found === undefined) problems.push(`${key} is missing or not an absolute path where one is required`);
  }
  const inboxPath = record.inboxPath === null ? null : absolute("inboxPath");
  if (inboxPath === undefined) problems.push("inboxPath is neither null nor an absolute path");
  const localRemote = record.localRemote === null ? null : absolute("localRemote");
  if (localRemote === undefined) problems.push("localRemote is neither null nor an absolute path");
  const intervalSeconds = record.intervalSeconds;
  if (typeof intervalSeconds !== "number" || !Number.isSafeInteger(intervalSeconds) || intervalSeconds <= 0) {
    problems.push("intervalSeconds is not a positive whole number");
  }
  const parsedStores = parseStores(record.stores);
  if (parsedStores === undefined) problems.push("stores must name each store with an absolute path");
  if (role === "canonical" && inboxPath === null) problems.push("the canonical role needs an inbox path");
  if (role === "app-store" && inboxPath !== null) problems.push("the app-store role copies no inbox");
  if (
    problems.length > 0 ||
    role === undefined ||
    nodeId === undefined ||
    repository === undefined ||
    configPath === undefined ||
    sshKeyPath === undefined ||
    knownHostsPath === undefined ||
    inboxPath === undefined ||
    localRemote === undefined ||
    parsedStores === undefined ||
    typeof intervalSeconds !== "number"
  ) {
    return { problem: `${jobPath}: ${problems.join("; ")}` };
  }
  return {
    job: {
      role,
      nodeId,
      repository,
      configPath,
      inboxPath,
      stores: parsedStores,
      sshKeyPath,
      knownHostsPath,
      intervalSeconds,
      localRemote,
    },
  };
}

export function jobPathIn(roleDirectory: string): string {
  return join(roleDirectory, JOB_FILE_NAME);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
