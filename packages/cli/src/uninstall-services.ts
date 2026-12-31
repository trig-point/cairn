import { join } from "node:path";
import { CONNECTOR_SUPERVISOR_EXECUTABLES, type CairnConfig, type ConfigEnvironment } from "@cairn/contract/config";
import { HOST_INSTALL_SERVICE_PREFIX } from "@cairn/contract/install-config";
import { GATEWAY_RESTART_SERVICE_NAME, isRoleMoveServiceDefinition, LAUNCH_DAEMONS_DIRECTORY, launchdStartMissing, parseWindowsTaskName, ROLE_MOVE_SERVICE_NAME, roleMoveServiceTarget, serviceName, type WindowsTaskName, type ServiceDefinition, type ServiceInspection, type ServiceManager, type ServiceTarget, type ToolRunner } from "@cairn/host-service";
import type { InstallRecord } from "./host-install-record.ts";
import { SNAPSHOT_PRODUCER_LABEL, windowsLauncherPath, type UninstallService } from "./uninstall-legacy-corpus.ts";
import type { RetainedOwnership } from "./uninstall-state.ts";
import { contains, entryAt, directoryNames, qualifyFile, qualifyPath } from "./uninstall-files.ts";
import { runUninstallTool } from "./uninstall-command.ts";

type ServiceInputs = Readonly<{
  platform: NodeJS.Platform; config: CairnConfig | undefined; savedServices: InstallRecord["services"];
  environment: ConfigEnvironment; record: Pick<InstallRecord, "corpusSyncService">; retained: RetainedOwnership;
  protectedRoots: string[]; keptPaths: string[]; left: string[]; problems: string[];
}>;
export type { UninstallService } from "./uninstall-legacy-corpus.ts";

export const runLaunchdListing: ToolRunner = async (executable, argumentsList) => {
  return runUninstallTool(executable, argumentsList);
};

/** Labels in the user's launchd listing that start with `prefix`, or that match it when it is a pattern. */
export async function discoverLaunchdLabels(prefix: string | RegExp, runTool: ToolRunner): Promise<readonly string[]> {
  const listing = await runTool(CONNECTOR_SUPERVISOR_EXECUTABLES.launchd, ["list"]);
  if (listing.exitCode !== 0 || listing.stderr.trim() !== "") throw new Error(`launchd discovery ${prefix}: listing failed`);
  const [header, ...rows] = listing.stdout.trimEnd().split(/\r?\n/u);
  if (header !== "PID\tStatus\tLabel") throw new Error(`launchd discovery ${prefix}: unreadable listing`);
  return rows.map((row) => {
    const columns = row.split("\t");
    if (columns.length !== 3 || !/^(?:-|[0-9]+)$/u.test(columns[0]!) || !/^-?[0-9]+$/u.test(columns[1]!) || columns[2] === "") {
      throw new Error(`launchd discovery ${prefix}: unreadable listing`);
    }
    return columns[2]!;
  }).filter((label) => typeof prefix === "string" ? label.startsWith(prefix) : prefix.test(label));
}

export function sameOwnedDefinitions(name: WindowsTaskName | undefined, expected: readonly ServiceDefinition[], actual: readonly ServiceDefinition[]): boolean {
  if (name === undefined) return JSON.stringify(expected) === JSON.stringify(actual);
  const taskPath = `windows-task:\\${name}`;
  const text = (definition: ServiceDefinition) => definition.path === taskPath
    ? definition.text.split("\n").filter((line) => !line.startsWith("Task/Settings/Enabled=")).join("\n") : definition.text;
  const saved = new Map(expected.map((definition) => [definition.path, text(definition)]));
  return saved.size === expected.length && actual.length === expected.length && new Set(actual.map((definition) => definition.path)).size === actual.length
    && actual.every((definition) => saved.get(definition.path) === text(definition));
}

function isRecordedLaunchdPath(name: string, path: string, agents: string): boolean {
  const filename = `${name}.plist`;
  if (path === join(agents, filename)) return true;
  return (name === "cairn.connector" || name === "cairn.herdr") && path === join(LAUNCH_DAEMONS_DIRECTORY, filename);
}

export async function qualifyDefinitions(name: string, saved: InstallRecord["services"][string], agents: string, launcher: string, protectedRoots: string[], windowsName: WindowsTaskName | undefined): Promise<void> {
  for (const definitions of [saved.recorded, saved.pending]) {
    if (definitions === null) continue;
    if (saved.target.kind === "windows-task") {
      if (windowsName === undefined) throw new Error(`unqualified recorded service ${name}`);
      const taskPath = `windows-task:\\${windowsName}`;
      if (definitions.length !== 2 || !definitions.some((definition) => definition.path === taskPath)
        || !definitions.some((definition) => definition.path === launcher)) throw new Error(`recorded service path disagrees ${name}`);
      await qualifyFile(launcher, protectedRoots);
    } else for (const definition of definitions) {
      if (!isRecordedLaunchdPath(name, definition.path, agents)) throw new Error(`recorded service path disagrees ${name}`);
      await qualifyPath(definition.path, protectedRoots);
    }
  }
}

async function recordedTargets(inputs: ServiceInputs, agents: string, launchers: string): Promise<Map<string, ServiceTarget>> {
  const targets = new Map<string, ServiceTarget>();
  for (const [name, saved] of Object.entries(inputs.savedServices)) {
    if (retainedJob(inputs, name)) continue;
    const expectedKind = inputs.platform === "win32" ? "windows-task" : "launchd";
    if (inputs.platform === "win32" && typeof parseWindowsTaskName(name) !== "string") throw new Error(`Left service ${name}: invalid task name.`);
    if (saved.target.kind !== expectedKind || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(name)) throw new Error(`unqualified recorded service ${name}`);
    const parsed = saved.target.kind === "windows-task" ? parseWindowsTaskName(saved.target.taskName) : undefined;
    if (parsed !== undefined && typeof parsed !== "string") throw new Error(`Left service ${name}: invalid task name.`);
    const launcher = typeof parsed === "string" ? windowsLauncherPath(inputs, parsed, launchers, saved.target) : "";
    await qualifyDefinitions(name, saved, agents, launcher, inputs.protectedRoots, parsed);
    targets.set(name, saved.target);
  }
  return targets;
}

function retainedJob(inputs: ServiceInputs, label: string): boolean {
  return inputs.retained.service(label);
}

export async function serviceTargets(inputs: ServiceInputs, agents: string, launchers: string): Promise<Map<string, ServiceTarget>> {
  const targets = await recordedTargets(inputs, agents, launchers);
  if (inputs.platform === "darwin") {
    const roots = inputs.protectedRoots.filter(root => root === agents || !contains(agents, root));
    await qualifyPath(agents, roots);
    for (const name of await directoryNames(agents)) if (name.startsWith(HOST_INSTALL_SERVICE_PREFIX) && name.endsWith(".plist")) {
      const label = name.slice(0, -".plist".length);
      // An unrecorded snapshot producer is the operator's loader job, which uninstall reports separately and never removes.
      if (retainedJob(inputs, label) || label === SNAPSHOT_PRODUCER_LABEL && !targets.has(label)) continue;
      targets.set(label, { kind: "launchd", label });
    }
  }
  const supervisor = inputs.config?.connector?.supervisor;
  if (supervisor?.kind === (inputs.platform === "win32" ? "windows-task" : "launchd") && !retainedJob(inputs, serviceName(supervisor))) {
    targets.set(serviceName(supervisor), supervisor);
  }
  return targets;
}

export function ownedDefinitions(saved: InstallRecord["services"][string] | undefined, name: WindowsTaskName | undefined, actual: ServiceInspection): readonly ServiceDefinition[] | undefined {
  if (saved === undefined || saved.adopted || actual.status !== "present") return undefined;
  return [saved.recorded, saved.pending].some((definitions) => definitions !== null
    && (sameOwnedDefinitions(name, definitions, actual.definitions) || launchdStartMissing(serviceName(saved.target), definitions, actual.definitions))) ? actual.definitions : undefined;
}

function uninstallTaskName(name: string, target: ServiceTarget): WindowsTaskName | undefined {
  const parsed = target.kind === "windows-task" ? parseWindowsTaskName(target.taskName) : undefined;
  if (parsed !== undefined && typeof parsed !== "string") throw new Error(`Left service ${name}: invalid task name.`);
  return parsed;
}

async function retainAbsentLauncher(inputs: ServiceInputs, name: string, target: ServiceTarget, saved: InstallRecord["services"][string] | undefined, parsed: WindowsTaskName | undefined, launchers: string): Promise<void> {
  if (target.kind === "windows-task" && saved !== undefined && !saved.adopted && (saved.recorded !== null || saved.pending !== null)) {
    if (parsed === undefined) throw new Error(`unqualified recorded service ${name}`);
    const launcher = windowsLauncherPath(inputs, parsed, launchers, target);
    if (await entryAt(launcher) !== undefined) {
      inputs.keptPaths.push(launcher);
      inputs.left.push(`Left launcher ${launcher}: its scheduled task is absent.`);
      inputs.problems.push(`launcher ${launcher} retained: scheduled task absent`);
    }
  }
}

async function qualifyRetainedDefinitions(retained: RetainedOwnership, target: ServiceTarget, actual: ServiceInspection): Promise<void> {
  if (actual.status === "present" && target.kind === "launchd") {
    const protectedDefinitions = await Promise.all(actual.definitions.map(({ path }) => retained.protects(path)));
    if (protectedDefinitions.includes(true)) throw new Error(`Retained job ownership is ambiguous: ${serviceName(target)}`);
  }
}

const MOVE_SERVICES = [ROLE_MOVE_SERVICE_NAME, GATEWAY_RESTART_SERVICE_NAME];

function ownedRoleMoveDefinitions(
  name: string,
  target: ServiceTarget,
  actual: ServiceInspection,
  agents: string,
  launchers: string,
  parsed: WindowsTaskName | undefined,
): readonly ServiceDefinition[] | undefined {
  if (!MOVE_SERVICES.includes(name) || actual.status !== "present" || !isRoleMoveServiceDefinition(actual.definitions, target.kind, name)) return undefined;
  if (target.kind === "launchd") {
    return actual.definitions.length === 1 && actual.definitions[0]!.path === join(agents, `${name}.plist`) ? actual.definitions : undefined;
  }
  if (target.kind === "windows-task" && parsed !== undefined) {
    const taskPath = `windows-task:\\${parsed}`;
    const launcherPath = join(launchers, `${parsed}.ps1`);
    return actual.definitions.length === 2
      && actual.definitions.some((definition) => definition.path === taskPath)
      && actual.definitions.some((definition) => definition.path === launcherPath) ? actual.definitions : undefined;
  }
  return undefined;
}

function withRoleMoveTarget(inputs: ServiceInputs, targets: Map<string, ServiceTarget>): Map<string, ServiceTarget> {
  const result = new Map(targets);
  if (inputs.platform === "darwin" || inputs.platform === "win32") {
    for (const name of MOVE_SERVICES) if (!retainedJob(inputs, name) && !result.has(name)) result.set(name, roleMoveServiceTarget(inputs.platform, name));
  }
  return result;
}

function verifiedServiceDefinitions(
  name: string,
  target: ServiceTarget,
  saved: InstallRecord["services"][string] | undefined,
  actual: ServiceInspection,
  agents: string,
  launchers: string,
  parsed: WindowsTaskName | undefined,
): readonly ServiceDefinition[] | undefined {
  return ownedDefinitions(saved, parsed, actual)
    ?? (saved === undefined ? ownedRoleMoveDefinitions(name, target, actual, agents, launchers, parsed) : undefined);
}

export async function selectServices(inputs: ServiceInputs, manager: ServiceManager, targets: Map<string, ServiceTarget>, launchers: string, agents: string) {
  const services: UninstallService[] = [];
  let retainedService = false;
  for (const [name, target] of withRoleMoveTarget(inputs, targets)) {
    const parsed = uninstallTaskName(name, target);
    const actual = await manager.inspect(target);
    const saved = inputs.savedServices[name];
    if (actual.status === "absent") {
      await retainAbsentLauncher(inputs, name, target, saved, parsed, launchers);
      continue;
    }
    await qualifyRetainedDefinitions(inputs.retained, target, actual);
    const definitions = verifiedServiceDefinitions(name, target, saved, actual, agents, launchers, parsed);
    if (definitions !== undefined) services.push({ target, definitions: definitions.map((definition) => ({ ...definition })) });
    else {
      retainedService = true;
      const reason = saved?.adopted === true ? "adopted" : saved === undefined ? "unrecorded" : "definition ownership unverified";
      inputs.left.push(`Left service ${name}: ${reason}.`);
      if (actual.status === "unreadable") inputs.left.push(`Left service ${name}: ${actual.message}.`);
      inputs.problems.push(`service ${name} retained: ${reason}`);
      inputs.keptPaths.push(...[...(saved?.recorded ?? []), ...(saved?.pending ?? []), ...(actual.status === "present" ? actual.definitions : [])].map((definition) => definition.path));
    }
  }
  return { services: services.reverse(), retainedService };
}
