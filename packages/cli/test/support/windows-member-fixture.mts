import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import assert from "node:assert/strict";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { nativeHandleIdentity, serviceName, type AgentCliResolver, type KeyDescriptorReading, type NativeFileReading, type ServiceDefinition, type ServiceInspection, type ServiceManager, type ServiceSpec } from "@cairn/host-service";
import type { InstallRecord } from "../../src/install-shared-types.ts";
import type { MemberInstallContext } from "../../src/member-install-types.ts";
import { fixtureLauncherText, legacyActionLines } from "./windows-task-definitions.mts";
import type { WindowsPrivateWriteOperations } from "../../src/windows-private-publication.ts";
import { windowsChildVariables } from "@cairn/host-service/windows-child-environment";
type Fixture = Readonly<{ root: string; context: MemberInstallContext }>;

const TASK_USER = "S-1-5-21-1000-2000-3000-1001";

export const field = (key: string, value: string): string => `${key}=${Buffer.from(value).toString("base64")}`;

type TaskControls = Readonly<{
  inspect?: (name: string) => ServiceInspection | undefined;
  afterRegister?: (name: string) => Promise<void>;
  beforeReplace?: (name: string) => void;
  interruptsReplacement?: (name: string) => boolean;
  refusesRegistration?: (name: string, definitions: readonly ServiceDefinition[]) => boolean;
  refusesRemoval?: (name: string) => boolean;
}>;

export function fakeTaskScheduler(control: TaskControls = {}) {
  const tasks = new Map<string, readonly ServiceDefinition[]>();
  const specs = new Map<string, ServiceSpec>();
  const loaded = new Set<string>();
  const stopped = new Set<string>();
  const disabled = new Set<string>();
  /** Stopped tasks whose job still holds processes. */
  const held = new Set<string>();
  /** Tasks whose next start fails at the supervisor. */
  const failingStarts = new Set<string>();
  /** Tasks whose next replace renames an altered task host aside, as the Task Scheduler manager reports it. */
  const alteredHosts = new Set<string>();
  const operations: string[] = [];
  const render = (spec: ServiceSpec): readonly ServiceDefinition[] => {
    assert.equal(spec.target.kind, "windows-task", "Windows members register only Task Scheduler tasks");
    const name = serviceName(spec.target);
    return [
      { path: `windows-task:\\${name}`, text: [field("Task/Principals/Principal/UserId", TASK_USER), field("Task/Principals/Principal/RunLevel", "LeastPrivilege"), field("Task/Principals/Principal/LogonType", "InteractiveToken"), field("Task/Settings/Enabled", "true"), ...legacyActionLines(`launchers\\${name}.ps1`)].join("\n") },
      { path: `launchers\\${name}.ps1`, text: fixtureLauncherText(spec) },
    ];
  };
  const manager: ServiceManager & { stop(target: Parameters<ServiceManager["remove"]>[0], expected: readonly ServiceDefinition[]): Promise<{ outcome: "stopped"; name: string }> } = {
    render: (spec) => Promise.resolve({ status: "rendered", name: serviceName(spec.target), definitions: render(spec) }),
    start: (target, expected) => {
      const name = serviceName(target);
      operations.push(`start ${name}`);
      const installed = tasks.get(name);
      if (installed === undefined) return Promise.resolve({ outcome: "refused", name, reason: "not-registered", message: `${name} is not a scheduled task` });
      if (JSON.stringify(installed) !== JSON.stringify(expected)) return Promise.resolve({ outcome: "failed", name, step: "ownership", message: "fixture task differs from the expected definition" });
      if (failingStarts.delete(name)) return Promise.resolve({ outcome: "failed", name, step: "start", message: "fixture start failed" });
      if (!stopped.has(name) && !disabled.has(name)) return Promise.resolve({ outcome: "started", name, definitionPath: `windows-task:\\${name}`, alreadyRunning: true });
      if (held.has(name)) return Promise.resolve({ outcome: "refused", name, reason: "job-holds-processes", message: "fixture job holds processes" });
      disabled.delete(name);
      loaded.add(name);
      stopped.delete(name);
      return Promise.resolve({ outcome: "started", name, definitionPath: `windows-task:\\${name}` });
    },
    stop: (target, expected) => {
      const name = serviceName(target);
      assert.deepEqual(tasks.get(name), expected);
      stopped.add(name);
      disabled.add(name);
      loaded.delete(name);
      return Promise.resolve({ outcome: "stopped", name });
    },
    inspect: (target): Promise<ServiceInspection> => {
      const name = serviceName(target);
      const override = control.inspect?.(name);
      if (override !== undefined) return Promise.resolve(override);
      const definitions = tasks.get(name)?.map((definition) => disabled.has(name) && definition.path.startsWith("windows-task:")
        ? { ...definition, text: definition.text.replace(field("Task/Settings/Enabled", "true"), field("Task/Settings/Enabled", "false")) }
        : definition);
      const job = stopped.has(name) && held.has(name) ? { jobHoldsProcesses: true as const } : {};
      return Promise.resolve(definitions === undefined ? { status: "absent", name } : { status: "present", name, definitions, loaded: !disabled.has(name), running: !stopped.has(name), ...job });
    },
    register: async (spec) => {
      const name = serviceName(spec.target);
      operations.push(`register ${name}`);
      const definitions = render(spec);
      if (control.refusesRegistration?.(name, definitions)) return { outcome: "failed", name, step: "register", message: "fixture registration refused" };
      tasks.set(name, definitions);
      specs.set(name, spec);
      loaded.add(name);
      stopped.delete(name);
      disabled.delete(name);
      await control.afterRegister?.(name);
      return { outcome: "registered", name, definitionPath: `windows-task:\\${name}`, path: `windows-task:\\${name}` };
    },
    replace: async (spec, beforeStop, _apply, beforeRestore) => {
      const name = serviceName(spec.target);
      control.beforeReplace?.(name);
      const blocked = await beforeStop?.();
      if (blocked !== undefined) return { outcome: "refused", name, reason: "replacement-blocked", message: blocked };
      operations.push(`replace ${name}`);
      const definitions = render(spec);
      if (control.interruptsReplacement?.(name) === true) {
        const previous = tasks.get(name)!;
        loaded.delete(name);
        stopped.add(name);
        disabled.add(name);
        tasks.set(name, [previous[0]!, definitions[1]!]);
        const refusal = await beforeRestore?.(previous);
        if (refusal !== undefined) return { outcome: "failed", name, step: "rollback", message: refusal, previousJob: "lost" };
        tasks.set(name, previous);
        loaded.add(name);
        stopped.delete(name);
        disabled.delete(name);
        await control.afterRegister?.(name);
        return { outcome: "failed", name, step: "replace", message: "fixture replacement interrupted", previousJob: "restored" };
      }
      if (control.refusesRegistration?.(name, definitions)) return { outcome: "failed", name, step: "replace", message: "fixture replacement refused" };
      tasks.set(name, definitions);
      specs.set(name, spec);
      loaded.add(name);
      stopped.delete(name);
      disabled.delete(name);
      await control.afterRegister?.(name);
      const aside = alteredHosts.delete(name) ? { hostAlteredAside: `C:\\launchers\\altered-task-host-${name}` } : {};
      return { outcome: "replaced", name, definitionPath: `windows-task:\\${name}`, path: `windows-task:\\${name}`, ...aside };
    },
    remove: async (target) => {
      const name = serviceName(target);
      operations.push(`remove ${name}`);
      if (control.refusesRemoval?.(name)) return { outcome: "failed", name, step: "remove", message: "fixture removal refused" };
      for (const definition of tasks.get(name) ?? []) if (isAbsolute(definition.path)) await rm(definition.path, { force: true });
      tasks.delete(name);
      specs.delete(name);
      loaded.delete(name);
      disabled.delete(name);
      return { outcome: "removed", name, definitionPath: `windows-task:\\${name}` };
    },
  };
  return { manager, tasks, specs, loaded, stopped, disabled, held, failingStarts, alteredHosts, operations };
}

type WindowsMemberOptions = Readonly<{ missing?: readonly string[]; agy?: boolean; elevated?: boolean; realPathCheck?: boolean }>;

export async function windowsMember(fixture: Fixture, { missing = [], agy = false, elevated = false, realPathCheck = false }: WindowsMemberOptions = {}) {
  const tools = join(fixture.root, "tools");
  await mkdir(tools);
  for (const program of ["herdr.exe", "codex", "codex.exe", "claude"].filter((name) => !missing.includes(name) && !(name === "codex.exe" && missing.includes("codex")))) {
    await writeFile(join(tools, program), "");
    await chmod(join(tools, program), 0o755);
  }
  const resolveCli: AgentCliResolver = (command) => Promise.resolve(missing.includes(command) || command === "agy" && !agy
    ? { found: false, command, absent: true, detail: "not on PATH" }
    : { found: true, command, directory: tools });
  const secured: Array<Readonly<{ scope: string; credentialExisted: boolean }>> = [];
  const tokenProbes: string[] = [];
  const commits: string[] = [];
  const writeOperations: WindowsPrivateWriteOperations = {
    ...nodeConfigWriteOperations,
    createPrivateDirectory: async (path) => { await mkdir(path, { mode: 0o700 }); },
    commitWithoutReplacing: async (temporary, target) => { commits.push(target); await nodeConfigWriteOperations.commitWithoutReplacing(temporary, target); },
    commitReplacing: async (temporary, target) => { commits.push(target); await nodeConfigWriteOperations.commitReplacing(temporary, target); },
  };
  const control: {
    pipe: "absent" | "reachable"; descriptors: Map<string, KeyDescriptorReading>;
    native: Map<string, NativeFileReading>; createdPrivately: string[][];
    afterRegister?: (name: string) => Promise<void>;
  } = { pipe: "absent", descriptors: new Map(), native: new Map(), createdPrivately: [] };
  const scheduler = fakeTaskScheduler({ afterRegister: (name) => control.afterRegister?.(name) ?? Promise.resolve() });
  const localAppData = join(fixture.root, "local-app-data");
  const localCairn = join(localAppData, "Cairn");
  await mkdir(localCairn, { recursive: true });
  const context: MemberInstallContext = {
    ...fixture.context,
    platform: "win32",
    environment: {
      ...fixture.context.environment, ...windowsChildVariables(process.env), LOCALAPPDATA: localAppData,
    },
    writeOperations: fixture.context.writeOperations ?? writeOperations,
    member: {
      ...fixture.context.member,
      nodeProgram: process.execPath,
      manager: scheduler.manager,
      resolveCli,
      windows: {
        tokenRunner: (program) => { tokenProbes.push(program); return Promise.resolve({ exitCode: 0, stdout: elevated ? "True\r\n" : "False\r\n", stderr: "" }); },
        privatePublication: async (paths, scope = "all") => {
          secured.push({ scope, credentialExisted: existsSync(paths.credentialPath) });
          const directories = scope === "lock" ? [dirname(paths.lockPath)] : [paths.cairnState, paths.logDirectory, dirname(paths.configPath), dirname(paths.credentialPath), dirname(paths.keyPath), dirname(paths.recordPath)];
          for (const directory of directories) await mkdir(directory, { recursive: true, mode: 0o700 });
        },
        keyCheck: () => Promise.resolve(undefined),
        ...(realPathCheck ? {} : { pathProblem: () => undefined }),
        connectPipe: () => Promise.resolve(control.pipe),
        readDescriptor: (path) => Promise.resolve(control.descriptors.get(path) ?? ownerOnlyReading()),
        inspectNative: async (path) => control.native.get(path) ?? privateNativeReading(path, {
          ...await observedIdentity(path),
          ...(path === localCairn ? { accessList: { present: true, protected: true,
            entries: [{ type: 0, flags: 0x03, sid: TASK_USER, mask: 0x1f01ff }] } } : {}),
        }),
        createPrivateDirectories: recordingPrivateDirectories(control.createdPrivately),
      },
    },
  };
  return { context, scheduler, secured, tokenProbes, commits, control };
}

/** Stands in for the Windows private folder writer, which needs PowerShell: records each call, then creates the folders. */
export function recordingPrivateDirectories(created: string[][]): (directories: readonly string[]) => Promise<void> {
  return async (directories) => {
    created.push([...directories]);
    for (const directory of directories) await mkdir(directory, { recursive: true, mode: 0o700 });
  };
}

/** Protected reads compare the reported identity with the open file, so an existing path reports its own. */
async function observedIdentity(path: string): Promise<Partial<Extract<NativeFileReading, { kind: "read" }>>> {
  try { return { identity: nativeHandleIdentity(await stat(path, { bigint: true })) }; } catch { return {}; }
}

export function ownerOnlyReading(extraSid?: string): KeyDescriptorReading {
  const entries = [TASK_USER, ...(extraSid === undefined ? [] : [extraSid])].map((sid) => ({ type: 0, flags: 0, sid, mask: 0x1f01ff }));
  return { kind: "read", descriptor: { daclPresent: true, daclNull: false, owner: TASK_USER, user: TASK_USER, groups: [], entries, label: [], readable: true, openFailure: "" } };
}

/** What the native reader reports for a path owned by this user, granting access only to this user, SYSTEM and Administrators. */
export function privateNativeReading(path: string, change: Partial<Extract<NativeFileReading, { kind: "read" }>> = {}): NativeFileReading {
  return { kind: "read", identity: { volume: "0000000A", fileId: "000000000000000B" }, owner: TASK_USER, user: TASK_USER, reparse: false, private: true, realPath: path, othersReadOnly: true, ...change };
}

/** Gives each recorded task the launcher path production records, and writes the launcher, so uninstall can qualify it. */
export async function recordLauncherFiles(paths: Readonly<{ cairnState: string; recordPath: string }>, scheduler: ReturnType<typeof fakeTaskScheduler>): Promise<void> {
  const record = JSON.parse(await readFile(paths.recordPath, "utf8")) as InstallRecord;
  for (const [name, saved] of Object.entries(record.services)) {
    const launcher = join(paths.cairnState, "launchers", `${name}.ps1`);
    const definitions = saved.recorded!.map((definition, index) => index === 0 ? definition : { ...definition, path: launcher });
    await mkdir(dirname(launcher), { recursive: true });
    await writeFile(launcher, definitions[1]!.text);
    saved.recorded = definitions;
    scheduler.tasks.set(name, definitions);
  }
  await writeFile(paths.recordPath, JSON.stringify(record));
}
