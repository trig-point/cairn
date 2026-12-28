import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  type Stats, closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  readlinkSync, realpathSync, readdirSync, renameSync, rmSync, symlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { CODEX_PROFILE_VERSION, sameAgentProfileIdentity } from "@cairn/contract/fleet";
import { CODEX_PROFILE_FOLDER_NAME } from "@cairn/contract/config";
import { readVerifiedAgentProfile, withVerifiedCodexProfile, type DesiredAgentProfile, type VerifiedAgentProfileRead } from "./agent-profile-store.ts";
import { readManagedCodexHook, registerCodexHook } from "./codex-hook-registration.ts";
import {
  checkRuntimeFiles, checkRuntimeLayout, CODEX_PROFILE_HOOK_MATCHER, CODEX_PROFILE_HOOK_TIMEOUT, currentHookPaths,
  exactHookGroup, groupForRuntime, hookLauncher, installedHookLauncher, parseHookRuntime, profileHookGroup,
  readHookRuntime, readLegacyHookPaths, runtimeBinding, runtimeChanged, runtimePathsMoved, verifyRuntimeMove, type HookRuntime,
} from "./codex-hook-runtime.ts";
import { CODEX_PROFILE_HANDLER_PATH } from "./codex-profile-canary.ts";
import {
  assertOrdinarySkillEnabled, assertSystemSkillsOutsideProfile, CODEX_ORCHESTRATOR_SKILL, codexRecords as records, discoveryInputs,
  nativeDiscoveryConfig, nativeInstructions, nativeOrchestratorSkills, projectInstructionSuffix,
} from "./codex-profile-inputs.ts";
import { CODEX_PROFILE_HANDLER, CODEX_PROFILE_HANDLER_FILE, CODEX_PROFILE_SNAPSHOT_KEY } from "./codex-profile-hook.ts";
import { SYSTEM_DURABLE_WRITE_OPERATIONS, writeFileDurably, writeFileDurablyExclusive } from "./durable-write.ts";
import { CodexAppServer, isRecord } from "./transcript/codex/app-server.ts";

const execute = promisify(execFile);
const QUALIFIED_VERSION = `codex-cli ${CODEX_PROFILE_VERSION}`;
const PROBE_MS = 15_000;
const RULES = "AGENTS.md";
const SKILL = CODEX_ORCHESTRATOR_SKILL;
const WORKFLOW = "workflows/managed-lane-launch.md";

type Profile = Extract<VerifiedAgentProfileRead, { status: "verified" }>["profile"];
type HookAuthorization = { desired: DesiredAgentProfile; owns(): boolean; confirm(): Promise<boolean> };
type HookMigration = {
  original: HookRuntime; source: HookRuntime; target: HookRuntime; priorSnapshot: string; priorReceiptHash: string;
};

export type CodexProfileOptions = Readonly<{
  stateRoot: string;
  nodeId: string;
  codexHome: string;
  executable: string;
  cwd: string;
  environment: NodeJS.ProcessEnv;
  configArgs?: readonly string[];
  publicationBusyTimeoutMilliseconds?: number;
  signal: AbortSignal;
}>;

function digest(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function missing(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function stat(path: string): Stats | undefined {
  try { return lstatSync(path); } catch (error) { if (missing(error)) return undefined; throw error; }
}

function text(path: string): string | undefined {
  const info = stat(path);
  if (info === undefined) return undefined;
  if (!info.isFile() || info.size > 2_097_152 || (info.mode & 0o444) === 0) throw new Error("Managed file is unreadable.");
  return readFileSync(path, "utf8");
}

function write(path: string, value: string, previous = text(path)): void {
  const result = writeFileDurably(path, value, 0o600, {
    ...SYSTEM_DURABLE_WRITE_OPERATIONS,
    rename(from, to) {
      if (text(to) !== previous) throw new Error("Codex files changed during installation.");
      renameSync(from, to);
    },
  });
  if (!result.written) throw new Error(result.error);
}

function requireNativeBinary(path: string): void {
  const descriptor = openSync(path, "r");
  try {
    const header = Buffer.alloc(4);
    if (readSync(descriptor, header) !== header.length
      || ![0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xcafebabf].includes(header.readUInt32BE())) {
      throw new Error("Pass the native Codex executable path.");
    }
  } finally {
    closeSync(descriptor);
  }
}

function requirePrivate(path: string, directoryEntry = false): void {
  const info = lstatSync(path);
  if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()
    || (directoryEntry ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) {
    throw new Error("Codex profile permissions changed.");
  }
}

function directory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (realpathSync(path) !== path) throw new Error("Codex profile directory resolves elsewhere.");
}

function link(path: string): string | undefined {
  const info = stat(path);
  if (info === undefined) return undefined;
  if (!info.isSymbolicLink()) throw new Error("Foreign Codex file blocks profile installation.");
  return readlinkSync(path);
}

function point(path: string, target: string): void {
  const temporary = join(dirname(path), randomUUID());
  symlinkSync(target, temporary);
  try { renameSync(temporary, path); } finally { rmSync(temporary, { force: true }); }
  SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(dirname(path));
}

function verifyNativePaths(home: string, current: string, install: boolean): string[] {
  const nativePaths = [RULES, SKILL, WORKFLOW];
  for (const entry of nativePaths) {
    const path = join(home, entry);
    if (install) directory(dirname(path));
    else if (realpathSync(dirname(path)) !== dirname(path)) throw new Error("Codex discovery path changed.");
    const target = link(path);
    if (target !== join(current, entry) && (target !== undefined || !install)) throw new Error("Codex discovery path changed or is already owned.");
  }
  return nativePaths;
}

function selection(profile: Profile) {
  const rules = profile.files.find(file => file.path === RULES)?.content;
  const skill = profile.files.find(file => file.path === `${SKILL}/SKILL.md`);
  const workflow = profile.files.find(file => file.path === WORKFLOW);
  const hooks = profile.files.filter(file => file.path.startsWith("hooks/"));
  if (rules === undefined || rules.trim() === "" || skill === undefined || workflow === undefined || hooks.length > 1 || profile.files.some(file =>
    file.path !== RULES && file.path !== WORKFLOW && !file.path.startsWith(SKILL + "/")
    && !(file.handler === CODEX_PROFILE_HANDLER && /^hooks\/[a-z0-9][a-z0-9-]*\.json$/u.test(file.path)))) {
    throw new Error("Codex profile contains unsupported files or hooks.");
  }
  return { rules, hook: hooks[0] };
}

function profileSnapshotKey(profile: Profile, runtime: HookRuntime | undefined, plan: string): string {
  return digest(JSON.stringify([profile.identity, profile.files.map(file => [file.path, file.sha256]), runtime === undefined ? null : runtimeBinding(runtime)]))
    + "." + digest(plan);
}

export async function manageCodexProfile(options: CodexProfileOptions, action: "install" | "check") {
  options.signal.throwIfAborted();
  if (process.platform !== "darwin") throw new Error("Codex profile support is qualified only on macOS.");
  if (![options.stateRoot, options.codexHome, options.executable, options.cwd].every(isAbsolute)) {
    throw new Error("Codex profile paths must be absolute.");
  }
  if (action === "check" && stat(join(options.codexHome, CODEX_PROFILE_FOLDER_NAME)) === undefined) {
    throw new Error("Codex profile is not installed. Run install.");
  }
  if (action === "install") mkdirSync(options.codexHome, { recursive: true, mode: 0o700 });
  const home = realpathSync(options.codexHome);
  if (action === "check") return await verifyCodexProfile(options, home, action);
  return await withCodexInstallLock(home, () => verifyCodexProfile(options, home, action));
}

export async function reconcileCodexHookRuntime(options: CodexProfileOptions, authorization: HookAuthorization): Promise<void> {
  if (process.platform !== "darwin" || !authorization.owns() || stat(join(options.codexHome, CODEX_PROFILE_FOLDER_NAME)) === undefined) return;
  const home = realpathSync(options.codexHome);
  const owner = join(home, CODEX_PROFILE_FOLDER_NAME);
  requirePrivate(owner, true);
  const installed = installedHookState(owner);
  const legacy = join(owner, "dispatch.mjs");
  if (installed.migration === undefined) {
    if (installed.runtime !== undefined && !runtimePathsMoved(installed.runtime, currentHookPaths)) return;
    if (installed.runtime === undefined && stat(legacy) === undefined) return;
    const observed = readManagedCodexHook(join(home, "hooks.json"));
    if (observed === undefined) {
      if (installed.runtime !== undefined) throw runtimeChanged();
      return;
    }
    if (installed.runtime === undefined && text(legacy) === hookLauncher(currentHookPaths)
      && isDeepStrictEqual(observed, profileHookGroup(owner, legacy, currentHookPaths.node))) return;
  }
  await withCodexInstallLock(home, () => verifyCodexProfile(options, home, "install", authorization));
}

async function withCodexInstallLock<TResult>(home: string, operation: () => Promise<TResult>): Promise<TResult> {
  const owner = join(home, CODEX_PROFILE_FOLDER_NAME);
  directory(owner);
  requirePrivate(owner, true);
  const sqlite = await import("node:sqlite");
  const lock = new sqlite.DatabaseSync(join(owner, "activation.lock"));
  try {
    try { lock.exec("BEGIN IMMEDIATE"); }
    catch (error) {
      if (isRecord(error) && error.errcode === 5) throw new Error("Another Codex profile install is running. Retry when it finishes.", { cause: error });
      throw error;
    }
    return await operation();
  } finally {
    lock.close();
  }
}

function installedHookState(owner: string) {
  const readPrivate = (path: string) => {
    if (stat(path) === undefined) return undefined;
    requirePrivate(path);
    return text(path);
  };
  const ready = readPrivate(join(owner, "ready.json"));
  const parsed: unknown = ready === undefined ? undefined : JSON.parse(ready);
  if (parsed !== undefined && (!isRecord(parsed) || typeof parsed.installation !== "string"
    || (parsed.trustedHash !== undefined && typeof parsed.trustedHash !== "string"))) throw runtimeChanged();
  const runtime = parsed?.runtime === undefined ? undefined : parseHookRuntime(parsed.runtime);
  const migrationPath = join(owner, "hook-migration.json");
  const journal = readPrivate(migrationPath);
  const stored: unknown = journal === undefined ? undefined : JSON.parse(journal);
  let migration: HookMigration | undefined;
  if (stored !== undefined) {
    if (!isRecord(stored) || typeof stored.priorSnapshot !== "string" || typeof stored.priorReceiptHash !== "string"
      || !CODEX_PROFILE_SNAPSHOT_KEY.test(stored.priorSnapshot)) throw runtimeChanged();
    migration = { original: parseHookRuntime(stored.original), source: parseHookRuntime(stored.source), target: parseHookRuntime(stored.target),
      priorSnapshot: stored.priorSnapshot, priorReceiptHash: stored.priorReceiptHash };
    if (!migration.target.versioned) throw runtimeChanged();
  }
  return { ready, parsed, runtime, migration, migrationPath, journal };
}

async function verifyCodexProfile(options: CodexProfileOptions, home: string, action: "install" | "check", authorization?: HookAuthorization) {
  const executable = realpathSync(options.executable);
  requireNativeBinary(executable);
  const cwd = realpathSync(options.cwd);
  const environment: NodeJS.ProcessEnv = { ...options.environment, CODEX_HOME: home };
  const commandOptions = { cwd, env: environment, signal: options.signal, timeout: PROBE_MS, maxBuffer: 2_097_152, windowsHide: true } as const;
  const flags = [...options.configArgs ?? []];
  if (flags.length % 2 !== 0 || flags.some((value, index) =>
    index % 2 === 0 && !["-c", "--config"].includes(value))) {
    throw new Error("Codex profile checks support only -c overrides.");
  }
  const run = (args: string[]) => execute(executable, args, commandOptions);
  const discoverRules = async (probeEnvironment: NodeJS.ProcessEnv, probeFlags: string[]) => {
    const command = execute(executable, [...probeFlags, "debug", "prompt-input", "Cairn profile discovery"],
      { ...commandOptions, env: probeEnvironment, killSignal: "SIGKILL", windowsHide: true });
    const exited = new Promise<void>(resolve => { command.child.once("close", () => resolve()); });
    try {
      return nativeInstructions(JSON.parse((await command).stdout));
    } finally {
      await exited;
    }
  };
  if ((await run(["--version"])).stdout.trim() !== QUALIFIED_VERSION) throw new Error("Codex version is unqualified.");
  const owner = join(home, CODEX_PROFILE_FOLDER_NAME);
  requirePrivate(owner, true);
  const current = join(owner, "current");
  const pending = join(owner, "pending.json");
  const receipt = join(owner, "ready.json");
  const hooksPath = join(home, "hooks.json");
  const legacyDispatcher = join(owner, "dispatch.mjs");
  const installationFor = (key: string, executableDigest = digest(readFileSync(executable))) => digest(JSON.stringify([key, executable, executableDigest]));
  let dispatcher = legacyDispatcher;
  let group = profileHookGroup(owner, dispatcher, currentHookPaths.node);
  let hookRuntime: HookRuntime | undefined;
  let migrationPending = false;
  function useHookRuntime(runtime: HookRuntime): void {
    hookRuntime = runtime;
    dispatcher = installedHookLauncher(owner, runtime);
    group = groupForRuntime(owner, runtime);
  }
  const guarded = <TResult>(operation: (profile: Profile) => TResult): TResult =>
    withVerifiedCodexProfile(options.stateRoot, options.nodeId, result => {
      options.signal.throwIfAborted();
      if (result.status !== "verified") throw new Error(`Verified member profile is ${result.status}.`);
      if (authorization !== undefined && (!authorization.owns()
        || !sameAgentProfileIdentity(authorization.desired.identity, result.profile.identity)
        || !isDeepStrictEqual(authorization.desired.manifest.entries,
          result.profile.files.map(({ path, sha256 }) => ({ path, sha256 }))))) {
        throw new Error("Codex hook needs startup migration.");
      }
      return operation(result.profile);
    }, options.publicationBusyTimeoutMilliseconds);

  function qualify(profile: Profile, phase: "register" | "activate" | "check") {
    const assets = selection(profile);
    if (stat(join(home, "AGENTS.override.md")) !== undefined) throw new Error("Codex AGENTS.override.md shadows managed rules.");
    requirePrivate(owner, true);
    const nativePaths = verifyNativePaths(home, current, phase !== "check");
    const hook = assets.hook;
    const handler = hook === undefined ? undefined : text(CODEX_PROFILE_HANDLER_PATH);
    if (hook !== undefined && (handler === undefined
      || !["/bin/sh", "/bin/bash", "/bin/zsh"].includes(environment.SHELL ?? "/bin/sh"))) {
      throw new Error("Codex hook runtime is unqualified.");
    }
    const handlerDigest = handler === undefined ? undefined : digest(handler);
    const launcher = hookLauncher(currentHookPaths);
    const dispatcherText = hook !== undefined || readManagedCodexHook(hooksPath) !== undefined ? text(dispatcher) : undefined;
    if (dispatcherText !== undefined && dispatcherText !== launcher) throw new Error("Codex hook dispatcher changed.");
    const mayRegister = phase === "register" && hook !== undefined && authorization === undefined;
    const { registered, contents: hookContents } = registerCodexHook(hooksPath, owner, group, mayRegister);
    if (registered && phase === "register" && dispatcherText === undefined) {
      const created = writeFileDurablyExclusive(dispatcher, launcher, 0o600);
      if (!created.written) throw new Error(`Could not create Codex hook dispatcher: ${created.error}`);
    }
    if ((hook !== undefined && !registered) || (registered && text(dispatcher) !== launcher)) throw new Error("Required Codex hook is missing.");
    const plan = JSON.stringify(hook === undefined ? { handler: null }
      : { handler: hook.handler, entry: hook.path, entryDigest: hook.sha256, digest: handlerDigest }) + "\n";
    const observedRuntime = registered ? readHookRuntime(currentHookPaths, dispatcher !== legacyDispatcher) : undefined;
    if (hookRuntime !== undefined && !isDeepStrictEqual(hookRuntime, observedRuntime)) throw runtimeChanged();
    const key = profileSnapshotKey(profile, observedRuntime, plan);
    const snapshot = join(owner, key);
    const executableDigest = digest(readFileSync(executable));
    const installation = installationFor(key, executableDigest);
    const configText = text(join(home, "config.toml"));
    const binding = digest(JSON.stringify([installation, cwd, flags, environment.SHELL, configText, hookContents]));
    return { ...assets, snapshot, key, plan, handler, registered, installation, binding, nativePaths, configText, executableDigest, observedRuntime };
  }

  function assertSnapshot(profile: Profile, layout: Pick<ReturnType<typeof qualify>, "snapshot" | "plan" | "handler">, snapshot = layout.snapshot): void {
    requirePrivate(snapshot, true);
    requirePrivate(join(snapshot, "dispatch.json"));
    if (layout.handler !== undefined) requirePrivate(join(snapshot, CODEX_PROFILE_HANDLER_FILE));
    if (realpathSync(snapshot) !== snapshot || text(join(snapshot, "dispatch.json")) !== layout.plan
      || text(join(snapshot, CODEX_PROFILE_HANDLER_FILE)) !== layout.handler
      || profile.files.some(file => {
        const path = join(snapshot, file.path);
        requirePrivate(path);
        return realpathSync(path) !== path || text(path) !== file.content;
      })) throw new Error("Codex profile snapshot changed.");
  }

  function recover(fallback?: string): void {
    const saved = text(pending) ?? fallback;
    if (saved === undefined) return;
    const journal: unknown = JSON.parse(saved);
    if (!isRecord(journal) || typeof journal.next !== "string" || !CODEX_PROFILE_SNAPSHOT_KEY.test(journal.next)
      || (journal.previous !== null && (typeof journal.previous !== "string" || !CODEX_PROFILE_SNAPSHOT_KEY.test(journal.previous)))
      || (journal.receiptBefore !== null && typeof journal.receiptBefore !== "string")
      || typeof journal.receiptAfter !== "string" || !Array.isArray(journal.created) || journal.created.some(entry => entry !== RULES && entry !== SKILL && entry !== WORKFLOW)) {
      throw new Error("Invalid Codex activation journal.");
    }
    const previous = journal.previous === null ? undefined : join(owner, journal.previous);
    const target = link(current);
    if (target === join(owner, journal.next)) {
      if (previous === undefined) rmSync(current);
      else point(current, previous);
    } else if (target !== previous) throw new Error("Codex activation changed during recovery.");
    for (const entry of journal.created as string[]) {
      const path = join(home, entry);
      if (link(path) === join(current, entry)) {
        rmSync(path);
        SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(dirname(path));
      }
    }
    const currentReceipt = text(receipt);
    if (currentReceipt === journal.receiptAfter) {
      if (journal.receiptBefore === null) rmSync(receipt);
      else if (journal.receiptBefore !== currentReceipt) write(receipt, journal.receiptBefore, currentReceipt);
    } else if (currentReceipt !== (journal.receiptBefore ?? undefined)) {
      throw new Error("Codex readiness receipt changed during recovery.");
    }
    rmSync(pending, { force: true });
    SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(owner);
  }

  function appServer(probeHome: string, probeFlags: string[], probeEnvironment: NodeJS.ProcessEnv) {
    const server = new CodexAppServer({
      executablePath: executable, configArgs: probeFlags, codexHome: probeHome, codexHomeSource: "config",
      workingDirectory: cwd, env: probeEnvironment, idleStopMilliseconds: PROBE_MS, clientVersion: "0.1.0",
      timer: { setTimeout, clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout) },
      onDiagnostic: () => undefined,
    });
    const call = (method: string, params: Record<string, unknown>) =>
      server.call({ method, params, signal: options.signal, remainingMs: () => PROBE_MS });
    return {
      stop: () => server.stopAndWaitForExit(),
      hooks: () => call("hooks/list", { cwds: [cwd] }),
      skills: () => call("skills/list", { cwds: [cwd], forceReload: true }),
      config: async () => nativeDiscoveryConfig(await call("config/read", { cwd, includeLayers: true })),
    };
  }

  function requireLauncher(runtime: HookRuntime): void {
    const path = installedHookLauncher(owner, runtime);
    requirePrivate(path);
    if (text(path) !== hookLauncher(runtime)) throw new Error("Codex hook dispatcher changed.");
  }

  function proveInstalledRuntime(profile: Profile, runtime: HookRuntime, installation: unknown): string {
    const snapshot = activeSnapshot();
    if (snapshot === undefined) throw runtimeChanged();
    requirePrivate(snapshot, true);
    const { hook } = selection(profile);
    const handler = hook === undefined ? undefined : text(join(snapshot, CODEX_PROFILE_HANDLER_FILE));
    if (hook !== undefined && handler === undefined) throw runtimeChanged();
    const plan = JSON.stringify(hook === undefined ? { handler: null }
      : { handler: hook.handler, entry: hook.path, entryDigest: hook.sha256, digest: digest(handler!) }) + "\n";
    const key = profileSnapshotKey(profile, runtime, plan);
    if (snapshot !== join(owner, key) || installation !== installationFor(key)) throw runtimeChanged();
    assertSnapshot(profile, { snapshot, plan, handler });
    requireLauncher(runtime);
    return key;
  }

  function ordinaryRuntime(runtime: HookRuntime | undefined, launcher: string | undefined, observed: unknown): boolean {
    if (runtime === undefined) {
      return observed === undefined || (launcher === hookLauncher(currentHookPaths) && isDeepStrictEqual(observed, group));
    }
    if (runtimePathsMoved(runtime, currentHookPaths)) return false;
    if (observed !== undefined && !exactHookGroup(owner, runtime, observed)) {
      throw new Error("Managed Codex hook registration changed.");
    }
    useHookRuntime(runtime);
    return true;
  }

  function completedMigration(profile: Profile, installed: ReturnType<typeof installedHookState>, observed: unknown) {
    const saved = installed.migration;
    if (saved === undefined || installed.ready === undefined || !isDeepStrictEqual(saved.target, installed.runtime)
      || digest(installed.ready) === saved.priorReceiptHash) return;
    proveInstalledRuntime(profile, saved.target, installed.parsed?.installation);
    if (!exactHookGroup(owner, saved.target, observed)) throw runtimeChanged();
    if (authorization !== undefined) clearMigration(installed.migrationPath);
    if (runtimePathsMoved(saved.target, currentHookPaths)) {
      if (authorization === undefined) throw new Error("Codex hook needs startup migration.");
      return "moved";
    }
    useHookRuntime(saved.target);
    action = "check";
    return "ready";
  }

  function locateMigration(profile: Profile) {
    let installed = installedHookState(owner);
    const legacy = installed.migration === undefined && installed.runtime === undefined;
    const defaultLauncher = legacy ? text(legacyDispatcher) : undefined;
    if (legacy && (installed.ready === undefined || defaultLauncher === undefined)) return;
    const observed = readManagedCodexHook(hooksPath);
    const committed = completedMigration(profile, installed, observed);
    if (committed === "ready") return;
    if (committed === "moved") installed = installedHookState(owner);
    const saved = installed.migration;
    if (saved === undefined && observed === undefined && action === "install" && authorization === undefined
      && selection(profile).hook === undefined) return;
    if (saved === undefined && ordinaryRuntime(installed.runtime, defaultLauncher, observed)) return;
    if (installed.ready === undefined || observed === undefined) throw runtimeChanged();
    const original = saved?.original ?? installed.runtime ?? (() => {
      if (defaultLauncher === undefined) throw runtimeChanged();
      const paths = readLegacyHookPaths(owner, defaultLauncher, observed);
      checkRuntimeLayout(paths, currentHookPaths);
      checkRuntimeFiles(paths);
      return readHookRuntime(paths);
    })();
    const priorSnapshot = proveInstalledRuntime(profile, original, installed.parsed?.installation);
    const priorReceiptHash = digest(installed.ready);
    if (saved !== undefined && (saved.priorSnapshot !== priorSnapshot || saved.priorReceiptHash !== priorReceiptHash)) throw runtimeChanged();
    const source = saved !== undefined && exactHookGroup(owner, saved.target, observed) ? saved.target : saved?.source ?? original;
    if (!exactHookGroup(owner, source, observed)) throw new Error("Managed Codex hook registration changed.");
    requireLauncher(source);
    checkRuntimeFiles(currentHookPaths);
    const target = readHookRuntime(currentHookPaths, true);
    verifyRuntimeMove(original, target);
    if (!isDeepStrictEqual(source, target)) verifyRuntimeMove(source, target);
    if (saved !== undefined && !isDeepStrictEqual(saved.target, target)) verifyRuntimeMove(saved.target, target);
    return { installed, original, source, target, priorSnapshot, priorReceiptHash, alreadyPublished: isDeepStrictEqual(source, target) };
  }

  function clearMigration(path: string): void {
    rmSync(path);
    SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(owner);
  }

  async function nativeHook(server: ReturnType<typeof appServer>, expected: typeof group) {
    const result = await server.hooks();
    const entry = isRecord(result) ? records(result.data)[0] : undefined;
    if (entry === undefined || !Array.isArray(entry.errors) || entry.errors.length !== 0) throw new Error("Codex hook discovery failed.");
    const entries = records(entry.hooks).filter(hook => hook.command === expected.hooks[0]?.command);
    const hook = entries[0];
    if (entries.length !== 1 || hook?.sourcePath !== hooksPath || hook.eventName !== "preToolUse"
      || hook.matcher !== CODEX_PROFILE_HOOK_MATCHER || hook.timeoutSec !== CODEX_PROFILE_HOOK_TIMEOUT
      || hook.enabled !== true || typeof hook.currentHash !== "string") throw new Error("Required hook needs native Codex trust. Review it in Codex and retry.");
    return { hash: hook.currentHash, trust: hook.trustStatus };
  }

  if (action === "install") {
    if (authorization === undefined && installedHookState(owner).migration !== undefined) action = "check";
    else if (authorization === undefined) withVerifiedCodexProfile(options.stateRoot, options.nodeId, () => recover());
    else guarded(() => recover());
  }
  async function publishMigration(transition: NonNullable<ReturnType<typeof locateMigration>>): Promise<void> {
    const { installed, original, source, target, priorSnapshot, priorReceiptHash } = transition;
    assertSystemSkillsOutsideProfile(home, owner);
    const previous = groupForRuntime(owner, source);
    const probe = appServer(home, flags, environment);
    let stopped = false;
    try {
      const discovered = await nativeHook(probe, previous);
      const oldHash = installed.parsed?.trustedHash;
      if (isDeepStrictEqual(source, original)
        ? discovered.trust !== "trusted" || discovered.hash !== oldHash
        : !["trusted", "modified"].includes(String(discovered.trust)) || discovered.hash === oldHash) throw runtimeChanged();
    } finally {
      stopped = await probe.stop();
    }
    if (!stopped) throw new Error("Codex discovery process did not exit.");
    await confirmMigration();
    guarded(profile => {
      if (!isDeepStrictEqual(locateMigration(profile), transition)) throw runtimeChanged();
      if (stat(dispatcher) === undefined) {
        const created = writeFileDurablyExclusive(dispatcher, hookLauncher(target), 0o600);
        if (!created.written) throw new Error(`Could not create Codex hook dispatcher: ${created.error}`);
      }
      requireLauncher(target);
      // A superseded journal must refer to an observed registration that survived the directory sync.
      SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(home);
      const journal: HookMigration = { original, source, target, priorSnapshot, priorReceiptHash };
      write(installed.migrationPath, JSON.stringify(journal) + "\n", installed.journal);
      registerCodexHook(hooksPath, owner, group, true, SYSTEM_DURABLE_WRITE_OPERATIONS, previous);
    });
  }

  async function confirmMigration(): Promise<void> {
    if (!await authorization?.confirm()) throw new Error("Codex hook needs startup migration.");
  }

  async function prepareMigration() {
    const transition = guarded(locateMigration);
    if (transition === undefined) {
      if (authorization !== undefined) action = "check";
      return;
    }
    const { target, alreadyPublished } = transition;
    if (authorization === undefined && !alreadyPublished) throw new Error("Codex hook needs startup migration.");
    if (authorization === undefined) action = "check";
    useHookRuntime(target);
    migrationPending = true;
    if (!alreadyPublished) await publishMigration(transition);
    if (authorization !== undefined) SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(home);
    return transition;
  }
  const transition = await prepareMigration();

  const layout = guarded(profile => {
    if (text(pending) !== undefined) throw new Error("Codex activation was interrupted. Run install again.");
    return qualify(profile, action === "install" ? "register" : "check");
  });

  let stagedDirectory: string | undefined;
  let stagedFilesReleased = true;

  function stage(profile: Profile): string {
    if (stat(layout.snapshot) !== undefined) {
      assertSnapshot(profile, layout);
      return layout.snapshot;
    }
    const staging = mkdtempSync(join(owner, ".candidate-"));
    stagedDirectory = staging;
    for (const file of profile.files) write(join(staging, file.path), file.content);
    write(join(staging, "dispatch.json"), layout.plan);
    if (layout.handler !== undefined) write(join(staging, CODEX_PROFILE_HANDLER_FILE), layout.handler);
    assertSnapshot(profile, layout, staging);
    return staging;
  }

  // Codex can refresh bundled skills when its app server starts.
  if (action === "install") assertSystemSkillsOutsideProfile(home, owner);
  const native = appServer(home, flags, environment);
  const skillDocument = (snapshot: string) => join(snapshot, SKILL, "SKILL.md");
  const expectedSkill = skillDocument(layout.snapshot);
  const skillError = "Codex did not discover exactly one approved orchestrator skill.";

  function activeSnapshot(): string | undefined {
    const previous = link(current);
    if (previous !== undefined && (dirname(previous) !== owner || !CODEX_PROFILE_SNAPSHOT_KEY.test(previous.slice(owner.length + 1)))) {
      throw new Error("Codex active profile pointer changed.");
    }
    return previous;
  }

  async function qualifyCandidate() {
    const config = await native.config();
    const capture = discoveryInputs(config, home, owner, cwd, environment.HOME);
    capture();
    // Codex can populate its plugin cache when discovery first runs.
    await native.skills();
    const previous = activeSnapshot();
    const initial = capture();
    const assertInputsUnchanged = () => {
      if (activeSnapshot() !== previous || capture() !== initial) throw new Error("Codex discovery inputs changed during qualification.");
    };
    assertOrdinarySkillEnabled(config, home, owner, layout.snapshot);
    const ordinaryInstructions = await discoverRules(environment, flags);
    const previousRules = previous === undefined || link(join(home, RULES)) === undefined
      ? undefined : text(join(previous, RULES));
    const suffix = projectInstructionSuffix(ordinaryInstructions, previousRules);
    const stagedSnapshot = guarded(profile => {
      if (qualify(profile, "activate").binding !== layout.binding || text(pending) !== undefined) {
        throw new Error("Codex activation changed during verification.");
      }
      assertInputsUnchanged();
      return stage(profile);
    });

    const privateHome = mkdtempSync(join(owner, "qualification-"));
    const sqliteHome = join(privateHome, "sqlite");
    const privateEnvironment = { ...environment, CODEX_HOME: privateHome, CODEX_SQLITE_HOME: sqliteHome };
    const privateFlags = [...flags, "-c", `sqlite_home=${JSON.stringify(sqliteHome)}`];
    const isolated = appServer(privateHome, privateFlags, privateEnvironment);
    let privateStopped: boolean;
    stagedFilesReleased = false;
    try {
      if (layout.configText !== undefined) write(join(privateHome, "config.toml"), layout.configText);
      directory(sqliteHome);
      directory(join(privateHome, "skills"));
      for (const entry of readdirSync(join(home, "skills"))) {
        if (entry.startsWith(".") || join(home, "skills", entry) === join(home, SKILL)) continue;
        symlinkSync(join(home, "skills", entry), join(privateHome, "skills", entry));
      }
      const privateRules = join(privateHome, RULES);
      if (previousRules !== undefined) write(privateRules, previousRules);
      const privateConfig = await isolated.config();
      if (privateConfig.config.sqlite_home !== sqliteHome) throw new Error("Private Codex state could not be isolated.");
      if (!isDeepStrictEqual(privateConfig.instructionSettings, config.instructionSettings)
        || (await discoverRules(privateEnvironment, privateFlags)) !== ordinaryInstructions) {
        throw new Error("Private Codex instruction discovery differs from the launch configuration.");
      }

      if (previousRules !== undefined) rmSync(privateRules);
      symlinkSync(join(stagedSnapshot, RULES), privateRules);
      symlinkSync(join(stagedSnapshot, SKILL), join(privateHome, SKILL));
      const candidateInstructions = await discoverRules(privateEnvironment, privateFlags);
      if (projectInstructionSuffix(candidateInstructions, layout.rules) !== suffix) {
        throw new Error("Codex workspace instructions changed during qualification.");
      }
      const candidateSkills = nativeOrchestratorSkills(await isolated.skills(), cwd);
      if (candidateSkills.length !== 1 || candidateSkills[0] !== skillDocument(stagedSnapshot)) throw new Error(skillError);
    } finally {
      // A probe that has not exited may still use its private home.
      privateStopped = await isolated.stop();
      stagedFilesReleased = privateStopped;
      if (privateStopped) rmSync(privateHome, { recursive: true, force: true });
    }
    if (!privateStopped) throw new Error("Private Codex discovery process did not exit.");
    const ordinarySkills = nativeOrchestratorSkills(await native.skills(), cwd);
    const nativeEntry = link(join(home, SKILL));
    const allowed = previous === undefined || nativeEntry === undefined ? undefined : skillDocument(previous);
    if (ordinarySkills.length > 1 || ordinarySkills.some(path => path !== allowed)) throw new Error(skillError);
    if (!isDeepStrictEqual((await native.config()).layers, config.layers)) {
      throw new Error("Codex config layers changed during qualification.");
    }
    assertInputsUnchanged();
    return assertInputsUnchanged;
  }

  async function activeHookTrust() {
    if (layout.hook === undefined && !migrationPending) return;
    const hook = await nativeHook(native, group);
    if (hook.trust !== "trusted" || hook.hash === transition?.installed.parsed?.trustedHash) {
      throw new Error("Required hook needs native Codex trust. Review it in Codex and retry.");
    }
    if (migrationPending && action === "check") throw new Error("Codex hook needs startup migration.");
    return layout.hook === undefined ? undefined : hook.hash;
  }

  let rollbackJournal: string | undefined;
  let probeStopped = false;
  try {
    const trustedHash = await activeHookTrust();
    const legacyReceipt = JSON.stringify({ installation: layout.installation, trustedHash }) + "\n";
    const installedReceipt = JSON.stringify({ installation: layout.installation, trustedHash, runtime: layout.observedRuntime }) + "\n";
    let assertInputsUnchanged: (() => void) | undefined;
    if (action === "install") {
      assertInputsUnchanged = await qualifyCandidate();
    } else {
      guarded(profile => {
        if (link(current) !== layout.snapshot) throw new Error("Codex profile is stale or has not been installed.");
        assertSnapshot(profile, layout);
      });
      projectInstructionSuffix(await discoverRules(environment, flags), layout.rules);
      const skills = nativeOrchestratorSkills(await native.skills(), cwd, false);
      if (skills.length !== 1 || skills[0] !== expectedSkill) throw new Error(skillError);
    }
    probeStopped = await native.stop();
    if (!probeStopped) throw new Error("Codex discovery process did not exit.");
    if (transition !== undefined) await confirmMigration();

    return guarded(profile => {
      if (text(pending) !== undefined || qualify(profile, action === "install" ? "activate" : "check").binding !== layout.binding) {
        throw new Error("Codex readiness changed.");
      }
      assertInputsUnchanged?.();
      if (stagedDirectory !== undefined) {
        assertSnapshot(profile, layout, stagedDirectory);
        if (stat(layout.snapshot) !== undefined) throw new Error("Codex profile snapshot changed.");
        renameSync(stagedDirectory, layout.snapshot);
        SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(owner);
        stagedDirectory = undefined;
      }
      assertSnapshot(profile, layout);
      if (action === "install" && link(current) !== layout.snapshot) {
        const previousKey = activeSnapshot()?.slice(owner.length + 1);
        const created = layout.nativePaths.filter(entry => link(join(home, entry)) === undefined);
        const journal = JSON.stringify({ previous: previousKey ?? null, next: layout.key, created,
          receiptBefore: text(receipt) ?? null, receiptAfter: installedReceipt });
        write(pending, journal);
        rollbackJournal = journal;
        for (const entry of created) {
          const path = join(home, entry);
          symlinkSync(join(current, entry), path);
          SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(dirname(path));
        }
        point(current, layout.snapshot);
      }
      if (link(current) !== layout.snapshot) throw new Error("Codex profile is stale or has not been installed.");
      if (action === "install") {
        verifyNativePaths(home, current, false);
        if (text(receipt) !== installedReceipt) write(receipt, installedReceipt);
      } else if (text(receipt) !== installedReceipt && text(receipt) !== legacyReceipt) {
        throw new Error("Codex version, runtime or hook trust changed. Run install again.");
      }
      const latest = readVerifiedAgentProfile(options.stateRoot, options.nodeId);
      if (latest.status !== "verified") throw new Error(`Verified member profile is ${latest.status}.`);
      if (rollbackJournal !== undefined) {
        rmSync(pending);
        SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(owner);
        rollbackJournal = undefined;
      }
      if (migrationPending && transition !== undefined) clearMigration(transition.installed.migrationPath);
      return { status: "ready" as const, identity: profile.identity, codexVersion: QUALIFIED_VERSION, trustedHash, binding: layout.binding,
        snapshot: { key: layout.key, executableDigest: layout.executableDigest, hookless: layout.hook === undefined,
          files: profile.files.map(({ path, sha256 }) => ({ path, sha256 })) } };
    });
  } finally {
    try {
      if (rollbackJournal !== undefined) withVerifiedCodexProfile(options.stateRoot, options.nodeId, () => recover(rollbackJournal));
    } finally {
      if (!probeStopped) await native.stop();
      if (stagedDirectory !== undefined && stagedFilesReleased) rmSync(stagedDirectory, { recursive: true, force: true });
    }
  }
}
