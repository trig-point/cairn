import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { enabledTaskDefinitions, serviceName, type ServiceDefinition, type ServiceInspection, type ServiceManager, type ServiceTarget } from "@cairn/host-service";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { definitionRoot } from "./definition-root.ts";
import type { HostPaths } from "./host-install-config.ts";
import { readInstallRecord, type InstallRecord, type ServicePlan } from "./host-install-record.ts";
import { hostServiceTarget } from "./host-install-services.ts";
import { installWait, type InstallPhases, type InstallProgress } from "./install-progress.ts";
import type { HostInstallContext, InstallOutcome } from "./install-shared-types.ts";
import { readReleaseLink } from "./release-link.ts";
import { bootstrapPaths } from "./uninstall-layout.ts";

export const HOST_STATE_INPUTS = [
  "config",
  "publisher-config",
  "tunnel-config",
  "keys",
  "install-record",
  "release-link",
  "task-definitions",
  "launchers",
] as const;

export type HostStateInput = (typeof HOST_STATE_INPUTS)[number];

/** Code at the start of stderr when a host input changed between `--check` and the switch. */
export const HOST_STATE_CHANGED_CODE = "host-state-changed";
/** Code at the start of stderr when the host-state comparison itself could not be completed. */
export const HOST_STATE_UNVERIFIED_CODE = "host-state-unverified";
/** Single-line machine-readable plan emitted on piped stdout by `cairn install --role host --check`. */
export const HOST_CHECK_PLAN_PREFIX = "[host-check-plan] ";

export type HostStateSnapshot = Readonly<{
  version: 1;
  inputs: Readonly<Record<HostStateInput, string>>;
}>;

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const HOST_SERVICE_SLOTS = ["sidecar", "herdr", "connector", "tunnel", "relay", "notify"] as const;

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function hashOptionalFile(path: string): Promise<string> {
  try {
    return `present:${sha256(await readFile(path))}`;
  } catch (error) {
    if (isMissingError(error)) return "absent";
    throw new Error(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

async function tunnelCredentialsFromConfig(configPath: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(configPath, "utf8");
  } catch (error) {
    if (isMissingError(error)) return undefined;
    throw new Error(`Cannot read ${configPath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  try {
    const parsed = JSON.parse(text) as { tunnel?: { credentialsFile?: unknown } } | null;
    return typeof parsed?.tunnel?.credentialsFile === "string" && parsed.tunnel.credentialsFile !== ""
      ? parsed.tunnel.credentialsFile : undefined;
  } catch (error) {
    // Unparseable config is still hashed as raw bytes; no separate tunnel credentials file can be resolved from it.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function releaseLinkDigest(context: SnapshotContext): string {
  const link = definitionRoot({
    environment: context.environment,
    platform: context.platform,
    repositoryRoot: context.repositoryRoot,
    ...(context.checkStagedRelease === undefined ? {} : { checkStagedRelease: context.checkStagedRelease }),
  }).link;
  if (link === undefined) return sha256("none");
  const reading = readReleaseLink(link.releases);
  return sha256(JSON.stringify(reading.kind === "link"
    ? { kind: reading.kind, target: reading.target.toLowerCase(), canonical: reading.canonical }
    : { kind: reading.kind }));
}

function taskDefinitionEntries(definitions: readonly ServiceDefinition[], platform: NodeJS.Platform): readonly Readonly<{ path: string; text: string }>[] {
  const normalized = enabledTaskDefinitions(definitions);
  const selected = platform === "win32" ? normalized.filter((definition) => definition.path.startsWith("windows-task:")) : normalized;
  const key = (path: string) => platform === "win32" ? path.toLowerCase() : path;
  return [...selected].sort((left, right) => key(left.path).localeCompare(key(right.path)))
    .map((definition) => ({ path: key(definition.path), text: definition.text }));
}

async function readTaskLauncherDirectory(directory: string, alreadyCovered: ReadonlySet<string>): Promise<readonly Readonly<[string, string]>[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isMissingError(error)) return [];
    throw new Error(`Cannot read launchers folder ${directory}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const extra: [string, string][] = [];
  for (const name of names.sort((left, right) => left.toLowerCase().localeCompare(right.toLowerCase()))) {
    if (!name.toLowerCase().endsWith(".ps1")) continue;
    const full = join(directory, name);
    if (alreadyCovered.has(full.toLowerCase())) continue;
    extra.push([name.toLowerCase(), await hashOptionalFile(full)]);
  }
  return extra;
}

async function hashCliLaunchers(context: SnapshotContext, home: string): Promise<Readonly<Record<string, string>>> {
  const bootstrap = bootstrapPaths(context.environment, context.platform, home);
  if (bootstrap === undefined) return {};
  const files: readonly (readonly [string, string])[] = context.platform === "win32"
    ? [["cairn.cmd", join(bootstrap.bin, "cairn.cmd")], ["cairn.mjs", join(bootstrap.bin, "cairn.mjs")], ["launcher.json", join(bootstrap.tools, "launcher.json")]]
    : [["cairn", join(bootstrap.bin, "cairn")], ["cairn.mjs", join(bootstrap.bin, "cairn.mjs")], ["launcher.json", join(bootstrap.tools, "launcher.json")]];
  return Object.fromEntries(await Promise.all(files.map(async ([label, path]) => [label, await hashOptionalFile(path)] as const)));
}

type SnapshotContext = Pick<HostInstallContext, "environment" | "platform" | "repositoryRoot" | "servicePrefix"> & {
  readonly checkStagedRelease?: boolean | undefined;
};

export type HostStateSnapshotOptions = Readonly<{
  paths: HostPaths;
  context: SnapshotContext;
  manager: ServiceManager;
  record: InstallRecord;
  tunnelCredentialsFile?: string | undefined;
  suppliedInspections?: ReadonlyMap<string, ServiceInspection> | undefined;
}>;

/**
 * Reads all eight host inputs into one normalized digest table, leaving out runtime state
 * and disabled-only task flags that stopping services changes.
 */
export async function readHostStateSnapshot(options: HostStateSnapshotOptions): Promise<Readonly<{ snapshot: HostStateSnapshot; inspections: Map<string, ServiceInspection> }>> {
  const { paths, context, manager, record, suppliedInspections } = options;
  const [config, publisherConfig, tunnelConfig, installRecord] = await Promise.all([
    hashOptionalFile(paths.configPath),
    hashOptionalFile(paths.publisherConfigPath),
    hashOptionalFile(paths.tunnelConfigPath),
    hashOptionalFile(paths.recordPath),
  ]);
  const configuredTunnelCredPath = await tunnelCredentialsFromConfig(paths.configPath);
  const requestedTunnelCredPath = options.tunnelCredentialsFile;
  const [credential, deployKey, deployPublicKey, configuredTunnelCredentials, requestedTunnelCredentials] = await Promise.all([
    hashOptionalFile(paths.credentialPath),
    hashOptionalFile(paths.keyPath),
    hashOptionalFile(`${paths.keyPath}.pub`),
    configuredTunnelCredPath === undefined ? Promise.resolve("none") : hashOptionalFile(configuredTunnelCredPath),
    requestedTunnelCredPath === undefined ? Promise.resolve("none") : hashOptionalFile(requestedTunnelCredPath),
  ]);
  const keys = sha256(JSON.stringify({ credential, deployKey, deployPublicKey, configuredTunnelCredentials, requestedTunnelCredentials }));
  const releaseLink = releaseLinkDigest(context);

  const targetsByName = new Map<string, ServiceTarget>();
  for (const slot of HOST_SERVICE_SLOTS) {
    const target = hostServiceTarget(context, slot);
    targetsByName.set(serviceName(target), target);
  }
  for (const saved of Object.values(record.services)) targetsByName.set(serviceName(saved.target), saved.target);
  const names = [...targetsByName.keys()].sort();
  const inspections = new Map<string, ServiceInspection>(suppliedInspections);
  const taskEntries: [string, unknown][] = [];
  const taskLaunchers: [string, string][] = [];
  const coveredLaunchers = new Set<string>();
  for (const name of names) {
    const inspection = inspections.get(name) ?? await manager.inspect(targetsByName.get(name)!);
    inspections.set(name, inspection);
    if (inspection.status === "unreadable") throw new Error(`Cannot inspect service ${name}: ${inspection.message}`);
    if (inspection.status === "absent") {
      taskEntries.push([name, "absent"]);
      continue;
    }
    taskEntries.push([name, taskDefinitionEntries(inspection.definitions, context.platform)]);
    if (context.platform === "win32") {
      for (const definition of inspection.definitions) {
        if (definition.path.startsWith("windows-task:")) continue;
        const lower = definition.path.toLowerCase();
        coveredLaunchers.add(lower);
        taskLaunchers.push([lower, `present:${sha256(definition.text)}`]);
      }
    }
  }
  const extraLaunchers = context.platform === "win32"
    ? await readTaskLauncherDirectory(join(paths.cairnState, "launchers"), coveredLaunchers) : [];
  taskLaunchers.sort((left, right) => left[0].localeCompare(right[0]));
  const cliLaunchers = await hashCliLaunchers(context, paths.home);

  return {
    snapshot: {
      version: 1,
      inputs: {
        config: sha256(config),
        "publisher-config": sha256(publisherConfig),
        "tunnel-config": sha256(tunnelConfig),
        keys,
        "install-record": sha256(installRecord),
        "release-link": releaseLink,
        "task-definitions": sha256(JSON.stringify(taskEntries)),
        launchers: sha256(JSON.stringify({ taskLaunchers, extraLaunchers, cliLaunchers })),
      },
    },
    inspections,
  };
}

/** Returns only which host inputs differ between the `--check` snapshot and the live host. */
export function compareHostStateSnapshots(expected: HostStateSnapshot, actual: HostStateSnapshot): HostStateInput[] {
  return HOST_STATE_INPUTS.filter((input) => expected.inputs[input] !== actual.inputs[input]);
}

/** Writes the per-input hashes to the update's private owner-only file, never overwriting any non-snapshot file or folder. */
export async function writeHostStateSnapshot(path: string, snapshot: HostStateSnapshot, operations?: ConfigWriteOperations): Promise<void> {
  if (!isAbsolute(path)) throw new Error("Host state snapshot path must be absolute");
  let exists = false;
  try {
    const info = await lstat(path);
    exists = true;
    if (!info.isFile()) throw new Error("Host state snapshot path is not a regular file");
  } catch (error) {
    if (!isMissingError(error)) {
      if (error instanceof Error && error.message === "Host state snapshot path is not a regular file") throw error;
      throw new Error(`Host state snapshot path cannot be inspected (${error instanceof Error ? error.name : "error"})`, { cause: error });
    }
  }
  if (exists) await readSavedHostStateSnapshot(path);
  await writeConfigFileAtomically(path, `${JSON.stringify(snapshot, null, 2)}\n`, { replaceExisting: exists }, operations);
}

/** Reads and validates a snapshot written by `--check`, never quoting its contents in errors. */
export async function readSavedHostStateSnapshot(path: string): Promise<HostStateSnapshot> {
  if (!isAbsolute(path)) throw new Error("Host state snapshot path must be absolute");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`Host state snapshot cannot be read (${error instanceof Error ? error.name : "error"})`, { cause: error });
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Host state snapshot is invalid");
  const candidate = raw as { version?: unknown; inputs?: unknown };
  if (candidate.version !== 1 || typeof candidate.inputs !== "object" || candidate.inputs === null || Array.isArray(candidate.inputs)) {
    throw new Error("Host state snapshot is invalid");
  }
  const fields = candidate.inputs as Record<string, unknown>;
  const keys = Object.keys(fields);
  if (keys.length !== HOST_STATE_INPUTS.length || !HOST_STATE_INPUTS.every((input) => typeof fields[input] === "string" && SHA256_HEX.test(fields[input]))) {
    throw new Error("Host state snapshot is invalid");
  }
  return { version: 1, inputs: fields as Record<HostStateInput, string> };
}

type HostInstallRefusal = Extract<InstallOutcome, { status: "refused" }>;

export async function saveCheckHostState(
  path: string | undefined,
  options: HostStateSnapshotOptions & { wait?: HostStateWaitOptions },
  operations?: ConfigWriteOperations,
): Promise<HostInstallRefusal | undefined> {
  if (path === undefined) return undefined;
  const run = async (): Promise<HostInstallRefusal | undefined> => {
    try {
      const { snapshot } = await readHostStateSnapshot(options);
      await writeHostStateSnapshot(path, snapshot, operations);
      return undefined;
    } catch (error) {
      return { status: "refused", reason: `Cannot save host state snapshot: ${error instanceof Error ? error.message : String(error)}` };
    }
  };
  if (options.wait === undefined) return run();
  const waitContext = {
    ...(options.wait.progress === undefined ? {} : { progress: options.wait.progress }),
    ...(options.wait.phases === undefined ? {} : { phases: options.wait.phases }),
  };
  return installWait(waitContext, "recording host state snapshot", options.wait.clock ?? admissionClock, run, result => result === undefined);
}

export function hostKeepRunningAllowed(context: Pick<HostInstallContext, "platform" | "servicePrefix">): readonly string[] {
  return [serviceName(hostServiceTarget(context, "tunnel")), serviceName(hostServiceTarget(context, "relay"))];
}

export function keepRunningServices(plans: readonly ServicePlan[], context: Pick<HostInstallContext, "platform" | "servicePrefix">): readonly string[] {
  const allowed = new Set(hostKeepRunningAllowed(context));
  return plans.filter((plan) => plan.operation === "skip" && allowed.has(serviceName(plan.spec.target)))
    .map((plan) => serviceName(plan.spec.target)).sort();
}

export type HostStateWaitOptions = Readonly<{
  progress?: InstallProgress | undefined;
  phases?: InstallPhases | undefined;
  clock?: AdmissionClock | undefined;
}>;

export async function verifyExpectedHostStateSnapshot(
  snapshotPath: string | undefined,
  options: Omit<HostStateSnapshotOptions, "record"> & { record?: InstallRecord; wait?: HostStateWaitOptions },
): Promise<
  | Readonly<{ inspections: Map<string, ServiceInspection> }>
  | Readonly<{ refusal: HostInstallRefusal }>
  | undefined
> {
  if (snapshotPath === undefined) return undefined;
  const check = async (): Promise<Readonly<{ inspections: Map<string, ServiceInspection> }> | Readonly<{ refusal: HostInstallRefusal }>> => {
    try {
      const recordProblems: string[] = [];
      const record = options.record ?? await readInstallRecord(options.paths.recordPath, recordProblems);
      if (recordProblems.length > 0) throw new Error(recordProblems.join("; "));
      const expected = await readSavedHostStateSnapshot(snapshotPath);
      const { snapshot: actual, inspections } = await readHostStateSnapshot({ ...options, record });
      const changed = compareHostStateSnapshots(expected, actual);
      if (changed.length > 0) {
        return {
          refusal: {
            status: "refused",
            reason: `Host state changed since --check (${changed.join(", ")}); Cairn's files and tasks are unchanged.`,
            hostStateChanged: changed,
          },
        };
      }
      return { inspections };
    } catch (error) {
      return {
        refusal: {
          status: "refused",
          reason: `Cannot verify expected host state: ${error instanceof Error ? error.message : String(error)}; Cairn's files and tasks are unchanged.`,
          hostStateUnverified: true,
        },
      };
    }
  };
  if (options.wait === undefined) return check();
  const waitContext = {
    ...(options.wait.progress === undefined ? {} : { progress: options.wait.progress }),
    ...(options.wait.phases === undefined ? {} : { phases: options.wait.phases }),
  };
  return installWait(waitContext, "checking host state before writing", options.wait.clock ?? admissionClock, check, result => !("refusal" in result));
}
