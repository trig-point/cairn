import { spawn, type ChildProcess } from "node:child_process";
import { once, type EventEmitter } from "node:events";
import type { Readable } from "node:stream";

import {
  BUILT_IN_LAUNCH_MODELS,
  CLAUDE_MODEL_ALIASES,
  GEMINI_HELIUM_MODEL,
  GEMINI_HELIUM_MODELS,
  GEMINI_MODEL_EFFORT_SUFFIX,
  agentCliExecutableFor,
  geminiEffortsInModelName,
  type AgentCliPresence,
  type GeminiRouteModels,
  type LaunchRoute,
  type SetupAgentKind,
  type SupportedAgentKind,
  type LaunchModels,
  type AgentEffortLevel,
  type CodexModelEfforts,
  isAgentEffortLevel,
} from "@cairn/contract";

import { GEMINI_GATEWAY_MODELS, harnessVersionIn, type HarnessReading, type HarnessVersion } from "@cairn/contract/fleet";

import { parseAgentSignIn, type AgentSignIn } from "./agent-sign-in.ts";
import { AGY_PATH_KEY, createAgentCliResolver, runResolvedAgentCli, withWindowsAgentPath, type AgentCliResolution } from "@cairn/host-service";
import type { UplinkTimer } from "./uplink/socket.ts";
import { childEnvironment, withoutMuseKeys } from "./child-environment.ts";
import { MUSE_LIST_LAUNCH } from "./muse-launch-env.ts";

/**
 * Result of running `codex debug models`. `missing` means no codex is installed, the only case
 * that clears a list already reported; `failed` covers all other failures.
 */
export type CodexCatalogRun =
  | Readonly<{ kind: "output"; stdout: string }>
  | Readonly<{ kind: "missing"; reason: string }>
  | Readonly<{ kind: "failed"; reason: string }>;

export type RunCodexCatalog = () => Promise<CodexCatalogRun>;

export const CODEX_CATALOG_DEADLINE_MS = 10_000;
export const CODEX_CATALOG_TIMEOUT_REASON = `no answer within ${String(CODEX_CATALOG_DEADLINE_MS)} ms`;
export const CODEX_CATALOG_KILL_GRACE_MS = 2_000;
const CODEX_CATALOG_MAX_BYTES = 16 * 1024 * 1024;

function catalogModels(stdout: string): readonly unknown[] | undefined {
  let catalog: unknown;
  try {
    catalog = JSON.parse(stdout.replace(/^\uFEFF/u, ""));
  } catch {
    return undefined;
  }
  const models = (catalog as { models?: unknown } | null)?.models;
  return Array.isArray(models) ? models as readonly unknown[] : undefined;
}

/**
 * The slugs codex shows in its own picker, in its order. `debug models` is a debug subcommand with
 * no stability promise, so any shape it was not seen to have yields undefined, never an empty list.
 */
export function parseCodexCatalog(stdout: string): readonly string[] | undefined {
  const models = catalogModels(stdout);
  if (models === undefined) return undefined;
  const listed: Array<{ slug: string; priority: number }> = [];
  for (const model of models) {
    if (typeof model !== "object" || model === null) {
      return undefined;
    }
    const { slug, visibility, priority } = model as Record<string, unknown>;
    if (typeof slug !== "string" || slug.length === 0 || typeof visibility !== "string"
      || typeof priority !== "number" || !Number.isFinite(priority)) {
      return undefined;
    }
    if (visibility === "list") {
      listed.push({ slug, priority });
    }
  }
  if (listed.length === 0) {
    return undefined;
  }
  return listed.sort((left, right) => left.priority - right.priority).map((entry) => entry.slug);
}

/** Levels for every model in the catalog, hidden ones too, since a person can type such a name. */
export function parseCodexEfforts(stdout: string): CodexModelEfforts | undefined {
  const models = catalogModels(stdout);
  if (models === undefined) return undefined;
  const read = models.flatMap((model) => {
    const { slug, supported_reasoning_levels: levels } = (model ?? {}) as Record<string, unknown>;
    const efforts = Array.isArray(levels) ? (levels as readonly unknown[])
      .map((level) => (level as { effort?: unknown } | null)?.effort)
      .filter((effort): effort is AgentEffortLevel => typeof effort === "string" && isAgentEffortLevel(effort)) : [];
    return typeof slug === "string" && slug.length > 0 && efforts.length > 0 ? [{ model: slug, efforts }] : [];
  });
  return read.length === 0 ? undefined : read;
}

/** Claude Code lists no models, so this is produced here rather than probed: aliases, then names. */
export function claudeLaunchModels(): readonly string[] {
  return [...CLAUDE_MODEL_ALIASES, ...BUILT_IN_LAUNCH_MODELS.claude];
}

const systemTimer: UplinkTimer = {
  setTimeout: (callback, delayMilliseconds) => setTimeout(callback, delayMilliseconds),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

type ProbeExit = EventEmitter & Pick<ChildProcess, "pid" | "exitCode" | "signalCode">;
type ProbeChild = ProbeExit & Readonly<{ stdout: Readable; stderr: Readable }>;
type SpawnProbe = (command: string, args: readonly string[]) => ProbeChild;
type StopWindowsTree = (pid: number, signal: AbortSignal) => Promise<TreeKillOutcome>;

export type CodexCatalogRunnerOptions = Readonly<{
  timer?: UplinkTimer;
  env?: NodeJS.ProcessEnv;
  cwd?: string | undefined;
  platform?: NodeJS.Platform;
  onDiagnostic?: (message: string) => void;
  run?: (command: string, args: readonly string[], shell: boolean) => Promise<BoundedRun>;
  deadlineMs?: number;
  now?: () => number;
  resolveCli?: (command: string) => Promise<AgentCliResolution>;
  spawnProbe?: SpawnProbe;
  stopWindowsTree?: StopWindowsTree;
  signal?: AbortSignal;
  /** Set only by the presence refresh and the harness probe, which share Windows lookups with each other. */
  shareLookup?: boolean;
}>;

type BoundedRun =
  | Readonly<{ kind: "exited"; code: number | null; stdout: string; stderr?: string }>
  | Readonly<{ kind: "spawn-error"; code: string | undefined; message: string }>
  | Readonly<{ kind: "expired" }>
  | Readonly<{ kind: "overflow" }>;

type RunContext = KillContext & Readonly<{
  deadlineMs: number;
  env: NodeJS.ProcessEnv;
  cwd: string | undefined;
  spawnProbe?: SpawnProbe | undefined;
  signal?: AbortSignal | undefined;
}>;

function reportKillFailure(context: KillContext, pid: number, error: unknown): void {
  if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
    context.onDiagnostic(`could not stop ${context.label ?? "codex"} process tree ${String(pid)}: ${String(error)}`);
  }
}

export type KillContext = Readonly<{
  timer: UplinkTimer;
  platform: NodeJS.Platform;
  onDiagnostic: (message: string) => void;
  stopWindowsTree?: StopWindowsTree | undefined;
  label?: string | undefined;
  onChild?: ((child: ProbeExit) => void) | undefined;
}>;

async function stopWindowsCodexTree(child: ProbeExit, pid: number, context: KillContext): Promise<void> {
  const cleanup = new AbortController();
  const { signal } = cleanup;
  const graceElapsed = once(signal, "abort").then(() => "failed" as const);
  const grace = context.timer.setTimeout(() => cleanup.abort(), CODEX_CATALOG_KILL_GRACE_MS);
  try {
    const exited = child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve(true)
      : once(child, "exit", { signal }).then(() => true, () => false);
    const stop = context.stopWindowsTree ?? killWindowsTree;
    let outcome: TreeKillOutcome;
    try {
      outcome = await Promise.race([stop(pid, signal), graceElapsed]);
    } catch {
      outcome = "failed";
    }
    if (outcome === "failed") {
      context.onDiagnostic(`could not stop ${context.label ?? "codex"} process tree ${String(pid)}: taskkill failed`);
    } else if (!(await exited)) {
      context.onDiagnostic(`could not stop ${context.label ?? "codex"} process tree ${String(pid)}: child exit not observed`);
    }
  } finally {
    context.timer.clearTimeout(grace);
    cleanup.abort();
  }
}

/** A shell or npm shim leaves grandchildren holding the pipes, so the whole tree is killed. */
export function killCodexTree(child: ProbeExit, context: KillContext): Promise<void> | undefined {
  const pid = child.pid;
  if (pid === undefined) {
    return undefined;
  }
  if (context.platform === "win32") {
    return stopWindowsCodexTree(child, pid, context);
  }
  const signalGroup = (signal: NodeJS.Signals): void => {
    try {
      process.kill(-pid, signal);
    } catch (error: unknown) {
      reportKillFailure(context, pid, error);
    }
  };
  signalGroup("SIGTERM");
  context.timer.setTimeout(() => signalGroup("SIGKILL"), CODEX_CATALOG_KILL_GRACE_MS);
  return undefined;
}

/** Bounds both the command and the Windows cleanup that can hold its working directory open. */
function runBounded(
  command: string,
  args: readonly string[],
  shell: boolean,
  context: RunContext,
): Promise<BoundedRun> {
  if (context.signal?.aborted === true) return Promise.resolve({ kind: "expired" });
  return new Promise((resolve) => {
    let settled = false;
    const child = context.spawnProbe?.(command, args) ?? spawn(command, args, {
      shell,
      env: withoutMuseKeys(context.env, context.platform),
      cwd: context.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group on POSIX, so the deadline can signal every descendant at once.
      detached: context.platform !== "win32",
      windowsHide: true,
    });
    context.onChild?.(child);
    const deadline = context.timer.setTimeout(() => {
      settle({ kind: "expired" });
    }, context.deadlineMs);
    const abort = (): void => { settle({ kind: "expired" }); };
    context.signal?.addEventListener("abort", abort, { once: true });
    const settle = (run: BoundedRun): void => {
      if (settled) return;
      settled = true;
      context.timer.clearTimeout(deadline);
      context.signal?.removeEventListener("abort", abort);
      if (run.kind === "expired" || run.kind === "overflow") {
        child.stdout.destroy();
        child.stderr.destroy();
        const stopped = killCodexTree(child, context);
        if (stopped !== undefined) {
          // Cleanup diagnostics cannot replace the outcome already chosen for the probe.
          const finish = (): void => { resolve(run); };
          void stopped.then(finish, finish);
          return;
        }
      }
      resolve(run);
    };
    const chunks: Buffer[] = [];
    const errorChunks: Buffer[] = [];
    let byteCount = 0;
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      byteCount += chunk.length;
      if (byteCount > CODEX_CATALOG_MAX_BYTES) {
        settle({ kind: "overflow" });
        return;
      }
      into.push(chunk);
    };
    child.stdout.on("data", collect(chunks));
    child.stderr.on("data", collect(errorChunks));
    child.on("error", (error: NodeJS.ErrnoException) => {
      settle({ kind: "spawn-error", code: error.code, message: error.message });
    });
    child.on("close", (code: number | null) => {
      settle({ kind: "exited", code, stdout: Buffer.concat(chunks).toString("utf8"), stderr: Buffer.concat(errorChunks).toString("utf8") });
    });
  });
}

function catalogRunOf(run: BoundedRun): CodexCatalogRun {
  switch (run.kind) {
    case "exited":
      return run.code === 0
        ? { kind: "output", stdout: run.stdout }
        : { kind: "failed", reason: `exited with code ${String(run.code)}` };
    case "spawn-error":
      return run.code === "ENOENT"
        ? { kind: "missing", reason: run.message }
        : { kind: "failed", reason: run.message };
    case "expired":
      return { kind: "failed", reason: CODEX_CATALOG_TIMEOUT_REASON };
    case "overflow":
      return { kind: "failed", reason: `printed more than ${String(CODEX_CATALOG_MAX_BYTES)} bytes` };
  }
}

export function codexCatalogRunner(options: CodexCatalogRunnerOptions = {}): RunCodexCatalog {
  return codexCommandRunner(["debug", "models"], options);
}

function agyCatalogRunner(options: CodexCatalogRunnerOptions): RunCodexCatalog {
  const run = nativeAgentCommandRunner("gemini", ["models"], options, { sharedDeadline: true });
  return async () => catalogRunOf(await run());
}

/** Muse's own skill list, under the catalog's deadline and output cap. */
export function museSkillsRunner(options: CodexCatalogRunnerOptions): RunCodexCatalog {
  const run = nativeAgentCommandRunner("muse", ["skills", "list", "--source", "all", "--json"],
    { ...options, env: childEnvironment(options.env ?? process.env, MUSE_LIST_LAUNCH.env, [], options.platform) }, { sharedDeadline: true });
  return async () => catalogRunOf(await run());
}

function parseAgyCatalog(stdout: string): readonly string[] | undefined {
  const models = new Set<string>();
  for (const line of stdout.replace(/^\uFEFF/u, "").split(/\r?\n/u)) {
    const fields = line.split("\t");
    const [id, label] = fields;
    if (fields.length === 2 && id !== undefined && /^[a-z0-9][a-z0-9._-]*$/iu.test(id) && label?.trim()) {
      models.add(id);
    }
  }
  return models.size === 0 ? undefined : [...models];
}

/** Runs one fixed Codex subcommand under the catalog's deadline and output cap. */
export function codexCommandRunner(
  subcommand: readonly string[],
  options: CodexCatalogRunnerOptions = {},
): RunCodexCatalog {
  const run = agentCommandRunner("codex", subcommand, options);
  return async () => catalogRunOf(await run());
}

function agentRunContext(
  options: CodexCatalogRunnerOptions,
  platform: NodeJS.Platform,
  baseEnv: NodeJS.ProcessEnv,
): RunContext {
  return {
    timer: options.timer ?? systemTimer,
    deadlineMs: options.deadlineMs ?? CODEX_CATALOG_DEADLINE_MS,
    platform,
    cwd: options.cwd,
    // Without this, cmd.exe and where.exe look in the working directory before PATH.
    env: platform === "win32" ? withWindowsAgentPath(baseEnv, baseEnv.PATH ?? baseEnv.Path ?? "") : baseEnv,
    onDiagnostic: options.onDiagnostic ?? (() => undefined),
    spawnProbe: options.spawnProbe,
    stopWindowsTree: options.stopWindowsTree,
    signal: options.signal,
  };
}

type SharedLookup = Readonly<{ lookup: AgentCliResolution; failure: BoundedRun | undefined }>;
/** Lookups in flight, scoped as the resolver scopes its cache: the environment object and its PATH. */
const runningLookups = new WeakMap<NodeJS.ProcessEnv, Map<string, Promise<SharedLookup>>>();

/** Undefined once this caller is aborted. Every sharer has one deadline, so the starter's always passes first. */
async function waitUnlessAborted(running: Promise<SharedLookup>, signal: AbortSignal | undefined): Promise<SharedLookup | undefined> {
  if (signal?.aborted === true) return undefined;
  const aborted = Promise.withResolvers<undefined>();
  const giveUp = (): void => { aborted.resolve(undefined); };
  signal?.addEventListener("abort", giveUp, { once: true });
  try {
    return await Promise.race([running, aborted.promise]);
  } finally {
    signal?.removeEventListener("abort", giveUp);
  }
}

/** A caller that finds a lookup running takes its result, expiry included, and never starts another. */
async function shareRunningLookup(environment: NodeJS.ProcessEnv, command: string, signal: AbortSignal | undefined,
  lookUp: () => Promise<SharedLookup>): Promise<SharedLookup | undefined> {
  const paths = Object.keys(environment).filter(name => name.toUpperCase() === "PATH").map(name => environment[name]);
  const key = JSON.stringify([command, paths]);
  const running = runningLookups.get(environment) ?? new Map<string, Promise<SharedLookup>>();
  runningLookups.set(environment, running);
  const other = running.get(key);
  if (other !== undefined) return await waitUnlessAborted(other, signal);
  const own = lookUp().finally(() => { running.delete(key); });
  running.set(key, own);
  return await own;
}

function agentCommandRunner(
  kind: SupportedAgentKind,
  subcommand: readonly string[],
  options: CodexCatalogRunnerOptions,
): () => Promise<BoundedRun> {
  if (kind !== "claude" && kind !== "codex") return nativeAgentCommandRunner(kind, subcommand, options);
  const platform = options.platform ?? process.platform;
  const baseEnv = options.env ?? process.env;
  return async () => {
    const context = agentRunContext(options, platform, baseEnv);
    const now = options.now ?? (() => performance.now());
    const deadline = now() + context.deadlineMs;
    const capture = (program: string, args: readonly string[], environment?: NodeJS.ProcessEnv) => {
      const remaining = Math.ceil(deadline - now());
      if (remaining <= 0) return Promise.resolve({ kind: "expired" as const });
      return options.run?.(program, args, false)
        ?? runBounded(program, args, false, { ...context, env: environment ?? context.env, deadlineMs: remaining });
    };
    let lookupFailure: BoundedRun | undefined;
    // The normal Windows probes share a cache across per-call launch environments.
    const windowsCacheEnvironment = platform === "win32" && options.cwd === undefined && options.run === undefined ? baseEnv : undefined;
    // A POSIX lookup runs its own login shell, so this caller's limit reaches it as a signal.
    const loginLimit = new AbortController();
    const loginSignal = context.signal === undefined ? loginLimit.signal : AbortSignal.any([context.signal, loginLimit.signal]);
    const loginExpired = () => platform !== "win32" && loginSignal.aborted;
    const resolveCli = options.resolveCli ?? createAgentCliResolver(platform, { windows: async (program, args, environment) => {
      const result = await capture(program, args, environment);
      if (result.kind === "exited") return { exitCode: result.code ?? 2, stdout: result.stdout, stderr: result.stderr ?? "" };
      lookupFailure = result.kind === "spawn-error" ? { ...result, code: undefined } : result;
      return { exitCode: 2, stdout: "", stderr: "" };
    } }, context.env, "login", windowsCacheEnvironment, loginSignal);
    try {
      const lookUp = async (): Promise<SharedLookup> => {
        const limit = platform === "win32" ? undefined : context.timer.setTimeout(() => { loginLimit.abort(); }, context.deadlineMs);
        try {
          const lookup = await resolveCli(kind);
          return { lookup, failure: loginExpired() ? { kind: "expired" } : lookupFailure };
        } finally {
          if (limit !== undefined) context.timer.clearTimeout(limit);
        }
      };
      const shared = options.shareLookup !== true || windowsCacheEnvironment === undefined ? await lookUp()
        : await shareRunningLookup(windowsCacheEnvironment, kind, context.signal, lookUp);
      if (shared === undefined) return { kind: "expired" };
      const { lookup, failure } = shared;
      if (!lookup.found) return failure ?? { kind: "spawn-error", code: lookup.absent ? "ENOENT" : undefined, message: lookup.detail };
      return await runResolvedAgentCli(lookup, subcommand, platform, capture);
    } catch (error) {
      if (loginExpired()) return { kind: "expired" };
      return { kind: "spawn-error", code: undefined, message: error instanceof Error ? error.message : String(error) };
    }
  };
}

async function runWindowsNative(
  kind: "gemini" | "muse", executable: string, subcommand: readonly string[], environment: NodeJS.ProcessEnv,
  run: (command: string, args: readonly string[], shell: boolean) => Promise<BoundedRun>,
): Promise<BoundedRun> {
  const lookup = await run("where.exe", [executable], false);
  if (lookup.kind === "exited" && lookup.code === 1) {
    return { kind: "spawn-error", code: "ENOENT", message: `where.exe found no ${executable} on PATH` };
  }
  if (lookup.kind !== "exited") return lookup.kind === "spawn-error" ? { ...lookup, code: undefined } : lookup;
  if (lookup.code !== 0) return { kind: "spawn-error", code: undefined, message: `where.exe lookup for ${executable} exited with code ${String(lookup.code)}` };
  if (kind === "muse") {
    const resolved = lookup.stdout.split(/\r?\n/u).find((line) => line.trim().length > 0)?.trim();
    if (resolved === undefined) return { kind: "spawn-error", code: undefined, message: "where.exe returned no Muse executable" };
    return runResolvedAgentCli({ found: true, command: executable, directory: "", executable: resolved, environment }, subcommand, "win32",
      (program, args) => run(program, args, false));
  }
  const launched = await run([executable, ...subcommand].join(" "), [], true);
  return launched.kind === "spawn-error" ? { ...launched, code: undefined } : launched;
}

function nativeAgentCommandRunner(
  kind: "gemini" | "muse",
  subcommand: readonly string[],
  options: CodexCatalogRunnerOptions,
  bounds?: { sharedDeadline: true },
): () => Promise<BoundedRun> {
  const platform = options.platform ?? process.platform;
  const baseEnv = options.env ?? process.env;
  let running = false;
  let activeChild: ProbeExit | undefined;
  return async () => {
    if (kind === "muse" && (running || activeChild !== undefined)) {
      return { kind: "spawn-error", code: undefined, message: "previous Muse skills process has not exited" };
    }
    running = true;
    try {
      const now = options.now ?? (() => performance.now());
      const deadline = bounds === undefined ? undefined : now() + (options.deadlineMs ?? CODEX_CATALOG_DEADLINE_MS);
      const run = async (command: string, args: readonly string[], shell: boolean): Promise<BoundedRun> => {
        const context = agentRunContext(options, platform, baseEnv);
        const remaining = deadline === undefined ? context.deadlineMs : Math.ceil(deadline - now());
        if (remaining <= 0 && deadline !== undefined) return { kind: "expired" };
        const onChild = kind !== "muse" ? undefined : (child: ProbeExit) => {
          activeChild = child;
          const release = () => { if (activeChild === child) activeChild = undefined; };
          child.once("exit", release);
          child.once("error", () => { if (child.pid === undefined) release(); });
          child.once("close", release);
        };
        const result = await (options.run?.(command, args, shell)
          ?? runBounded(command, args, shell, { ...context, deadlineMs: remaining, label: kind, onChild }));
        return deadline !== undefined && now() >= deadline ? { kind: "expired" } : result;
      };
      const configuredAgy = kind === "gemini" && typeof baseEnv[AGY_PATH_KEY] === "string" && baseEnv[AGY_PATH_KEY].length > 0
        ? baseEnv[AGY_PATH_KEY] : undefined;
      const executable = configuredAgy ?? agentCliExecutableFor(kind);
      if (platform !== "win32") {
        return await run(executable, subcommand, false);
      }
      if (configuredAgy !== undefined) {
        const launched = await run(configuredAgy, subcommand, false);
        return launched.kind === "spawn-error" ? { ...launched, code: undefined } : launched;
      }
      return await runWindowsNative(kind, executable, subcommand, agentRunContext(options, platform, baseEnv).env, run);
    } catch (error) {
      return { kind: "spawn-error", code: undefined, message: error instanceof Error ? error.message : String(error) };
    } finally {
      running = false;
    }
  };
}

/** A CLI's `--version`, shared by setup, readiness, and presence checks. */
export async function readAgentVersion(
  kind: SupportedAgentKind,
  options: CodexCatalogRunnerOptions = {},
): Promise<HarnessReading<HarnessVersion>> {
  return versionReadingOf(await agentCommandRunner(kind, ["--version"], options)());
}

/** One copy's `--version` by path: null stdin, its own deadline, and its process group stopped on expiry or abort. */
export async function readExecutableVersion(executable: string, options: CodexCatalogRunnerOptions = {}): Promise<HarnessReading<HarnessVersion>> {
  const platform = options.platform ?? process.platform;
  const context = agentRunContext(options, platform, options.env ?? process.env);
  return versionReadingOf(await (options.run?.(executable, ["--version"], false) ?? runBounded(executable, ["--version"], false, context)));
}

function versionReadingOf(run: BoundedRun): HarnessReading<HarnessVersion> {
  switch (run.kind) {
    case "exited": {
      if (run.code === 127) return { status: "unknown", reason: "not-installed" };
      if (run.code !== 0) return { status: "unknown", reason: "command-failed" };
      const version = harnessVersionIn(run.stdout);
      return version === undefined ? { status: "unknown", reason: "unparsed" } : { status: "read", value: { version } };
    }
    case "spawn-error":
      return { status: "unknown", reason: run.code === "ENOENT" ? "not-installed" : "command-failed" };
    case "expired":
      return { status: "unknown", reason: "timed-out" };
    case "overflow":
      return { status: "unknown", reason: "unparsed" };
  }
}

export async function probeAgentCliKindPresence(
  kind: SupportedAgentKind,
  options: CodexCatalogRunnerOptions = {},
): Promise<"present" | "missing" | undefined> {
  const reading = await readAgentVersion(kind, options);
  if (reading.status === "read") return "present";
  if (reading.reason === "not-installed") return "missing";
  options.onDiagnostic?.(`${kind} CLI presence unreported: ${reading.reason}`);
  return undefined;
}

/** Only a clean status answer of signed out refuses a start; every failure to read it is unknown. */
export async function readAgentSignIn(
  kind: "claude" | "codex",
  options: CodexCatalogRunnerOptions = {},
): Promise<Readonly<{ reading: AgentSignIn; cause?: string }>> {
  const args = kind === "claude" ? ["auth", "status", "--json"] : ["login", "status"];
  const run = await agentCommandRunner(kind, args, options)();
  if (run.kind !== "exited" || run.code === null) return { reading: "unknown", cause: run.kind === "exited" ? "killed" : run.kind };
  const reading = parseAgentSignIn(kind, { exitCode: run.code, stdout: run.stdout, stderr: run.stderr ?? "" });
  return reading === "unknown" ? { reading, cause: `unread status, exit ${String(run.code)}` } : { reading };
}

/** A Windows pane cannot be probed, but it inherits the connector's environment. */
export function claudePaneKeyAbsent(platform: NodeJS.Platform, environment: NodeJS.ProcessEnv, probed: string): boolean {
  return platform === "win32" ? !environment.ANTHROPIC_API_KEY : probed === "absent";
}

/** A machine that does not use its own Claude login has its own refusal to give, not "run claude once". */
export async function claudeStopsAtFirstStart(ownSignIn: boolean, neverOpened: () => Promise<boolean>): Promise<boolean> {
  return ownSignIn && await neverOpened();
}

/** Only an agent's own login is read: a route, or a key the panes may hold, can sign it in without one. */
export async function agentSignedOut(
  kind: "claude" | "codex",
  waitMs: number,
  options: CodexCatalogRunnerOptions & Readonly<{
    ownSignIn: () => boolean;
    route: (kind: "claude" | "codex") => LaunchRoute["route"] | undefined;
    paneKeyAbsent: (kind: "claude" | "codex") => boolean;
    observeSignIn?: () => ((reading: AgentSignIn) => void) | undefined;
  }>,
): Promise<boolean> {
  if (!options.ownSignIn() || options.route(kind) !== "none" || !options.paneKeyAbsent(kind)) return false;
  const observe = options.observeSignIn?.();
  const signIn = await readAgentSignIn(kind, { ...options, deadlineMs: Math.min(waitMs, CODEX_CATALOG_DEADLINE_MS) })
    .catch((error: unknown) => ({ reading: "unknown" as const, cause: error instanceof Error ? error.message : String(error) }));
  observe?.(signIn.reading);
  if (signIn.cause !== undefined) options.onDiagnostic?.(`agent.start: ${kind} sign-in unread (${signIn.cause}); starting anyway`);
  return signIn.reading === "signed-out";
}

export type AgentCliPresenceOptions = CodexCatalogRunnerOptions & Readonly<{
  installedAgentKinds?: readonly SetupAgentKind[];
}>;

const MISSING_CLI_RETRY_MS = 60_000;

export async function probeAgentCliPresence(options: AgentCliPresenceOptions = {}): Promise<AgentCliPresence | undefined> {
  const probe = new AgentCliPresenceProbe(options);
  await probe.refresh();
  return probe.reading();
}

export class AgentCliPresenceProbe {
  readonly #options: AgentCliPresenceOptions;
  readonly #installed: readonly SetupAgentKind[];
  readonly #readings: Partial<Record<SupportedAgentKind, "present" | "missing">> = {};
  readonly #missingAt: Partial<Record<SupportedAgentKind, number>> = {};
  #inFlight: Promise<void> | undefined;

  public constructor(options: AgentCliPresenceOptions) {
    this.#options = options;
    this.#installed = options.installedAgentKinds ?? ["claude", "codex"];
  }

  public current(): AgentCliPresence | undefined {
    void this.refresh();
    return this.reading();
  }

  public reading(): AgentCliPresence | undefined {
    const onlyGemini = this.#installed.length > 0 && this.#installed.every((kind) => kind === "gemini");
    const known = Object.entries(this.#readings)
      .filter(([kind, reading]) => (kind !== "muse" && kind !== "gemini") || reading === "present" || kind === "gemini" && onlyGemini);
    return known.length === 0 && this.#installed.length > 0 ? undefined : Object.fromEntries(known);
  }

  public async probe(kind: SupportedAgentKind): Promise<"present" | "missing" | undefined> {
    if (kind !== "muse" && kind !== "gemini" && !this.#installed.includes(kind)) return "missing";
    return await this.#probe(kind, this.#options);
  }

  async #probe(kind: SupportedAgentKind, options: CodexCatalogRunnerOptions): Promise<"present" | "missing" | undefined> {
    if (this.#readings[kind] === "missing") this.#missingAt[kind] = (this.#options.now ?? (() => performance.now()))();
    const reading = await probeAgentCliKindPresence(kind, options);
    if (reading !== undefined) this.#readings[kind] = reading;
    if (reading === "missing") this.#missingAt[kind] = (this.#options.now ?? (() => performance.now()))();
    return reading;
  }

  public async refresh(): Promise<void> {
    const optional = ["muse", "gemini"] as const;
    this.#inFlight ??= Promise.all([...new Set([...this.#installed, ...optional])]
      .filter((kind) => this.#readings[kind] === undefined || ((this.#installed as readonly SupportedAgentKind[]).includes(kind) && this.#readings[kind] === "missing"
        && (this.#options.now ?? (() => performance.now()))() - (this.#missingAt[kind] ?? 0) >= MISSING_CLI_RETRY_MS))
      .map((kind) => this.#probe(kind, { ...this.#options, shareLookup: true })))
      .then(() => undefined).finally(() => { this.#inFlight = undefined; });
    await this.#inFlight;
  }
}

const AGY_REFRESH_MS = 10 * 60_000;
const MUSE_RETRY_MS = 60_000;
const GEMINI_GATEWAY_MODEL_SET = new Set<string>(GEMINI_GATEWAY_MODELS);

/** Helium only starts through the Gemini gateway, so both the fleet route and local gateway must be ready. */
export function geminiGatewayOffersHelium(
  start: Readonly<{ route: "gateway" | "own-sign-in" }> | Readonly<{ route: "refused"; reason: string }>,
  report: LaunchRoute | undefined,
): boolean {
  return start.route === "gateway" && report?.route === "configured";
}
const agyRefreshTimer: UplinkTimer = {
  setTimeout: (callback, delay) => setTimeout(callback, delay).unref(),
  clearTimeout: systemTimer.clearTimeout,
};

/** Maps agy's catalog to the IDs the Gemini gateway serves, preserving order with Helium first. */
function gatewayGeminiModels(listed: readonly string[]): readonly string[] {
  const models = new Set<string>([GEMINI_HELIUM_MODEL]);
  for (const model of listed) {
    if (GEMINI_GATEWAY_MODEL_SET.has(model)) {
      models.add(model);
      continue;
    }
    const base = GEMINI_MODEL_EFFORT_SUFFIX.exec(model)?.[1];
    if (base !== undefined && geminiEffortsInModelName(base) === undefined && GEMINI_GATEWAY_MODEL_SET.has(base)) {
      models.add(base);
    }
  }
  return [...models];
}

export function gatewayGeminiModelListed(model: string, listed: readonly string[]): boolean {
  const heliumModels: readonly string[] = GEMINI_HELIUM_MODELS;
  return heliumModels.includes(model) || gatewayGeminiModels(listed).includes(model);
}

/** Writes a problem's line when it begins or changes, not at every read while it lasts. */
function oncePerProblem(write: (line: string) => void): (problem: string | undefined) => void {
  let last: string | undefined;
  return (problem) => {
    if (problem !== undefined && problem !== last) write(problem);
    last = problem;
  };
}

/** Codex refreshes at startup and hello. Gemini and Muse refresh at most once per interval. */
export class LaunchModelProbe {
  #codexFastModels = new Set<string>();
  readonly #runCodex: RunCodexCatalog;
  readonly #runAgy: RunCodexCatalog | undefined;
  readonly #onDiagnostic: (message: string) => void;
  readonly #agyTimer: UplinkTimer;
  #codex: readonly string[] | undefined;
  #codexEfforts: CodexModelEfforts | undefined;
  #gemini: readonly string[] | undefined;
  #geminiReadAtMs = -Infinity;
  readonly #nowMs: () => number;
  #inFlight: Promise<void> | undefined;
  #agyInFlight: Promise<void> | undefined;
  #agyTimeout: unknown;
  readonly #agyProblem: (problem: string | undefined) => void;
  readonly #museProblem: (problem: string | undefined) => void;
  readonly #readMuse: ((waitMs: number) => Promise<readonly string[] | undefined>) | undefined;
  readonly #readGeminiGateway: ((waitMs: number) => Promise<readonly string[] | undefined>) | undefined;
  readonly #geminiOffersHelium: (() => boolean) | undefined;
  #muse: readonly string[] | undefined;
  #museRead = false;
  #museInFlight: Promise<void> | undefined;
  #museTimeout: unknown;
  #geminiGateway: readonly string[] | undefined;
  #geminiGatewayInFlight: Promise<void> | undefined;
  #geminiGatewayTimeout: unknown;
  readonly #geminiGatewayProblem: (problem: string | undefined) => void;
  #stopped = false;

  public constructor(options: {
    runCodex?: RunCodexCatalog;
    agy?: CodexCatalogRunnerOptions;
    agyRefreshTimer?: UplinkTimer;
    nowMs?: () => number;
    /** The gateway's Muse models; undefined while this machine's gateway serves none. */
    readMuse?: (waitMs: number) => Promise<readonly string[] | undefined>;
    /** The gateway's Gemini models; undefined while this machine's gateway serves none. */
    readGeminiGateway?: (waitMs: number) => Promise<readonly string[] | undefined>;
    /** Whether new Gemini starts use the gateway, which is required for Helium. */
    geminiOffersHelium?: () => boolean;
    onDiagnostic: (message: string) => void;
  }) {
    this.#onDiagnostic = options.onDiagnostic;
    this.#agyProblem = oncePerProblem(options.onDiagnostic);
    this.#museProblem = oncePerProblem(options.onDiagnostic);
    this.#geminiGatewayProblem = oncePerProblem(options.onDiagnostic);
    this.#agyTimer = options.agyRefreshTimer ?? agyRefreshTimer;
    this.#nowMs = options.nowMs ?? (() => performance.now());
    this.#runCodex = options.runCodex ?? codexCatalogRunner({ onDiagnostic: options.onDiagnostic });
    this.#runAgy = options.agy === undefined ? undefined : agyCatalogRunner({ ...options.agy, onDiagnostic: options.onDiagnostic });
    this.#readMuse = options.readMuse;
    this.#readGeminiGateway = options.readGeminiGateway;
    this.#geminiOffersHelium = options.geminiOffersHelium;
  }

  public current(): LaunchModels {
    void this.refresh();
    return this.reading();
  }

  public codexEfforts(): CodexModelEfforts | undefined {
    return this.#codexEfforts;
  }

  public codexOffersFast(model: string): boolean {
    return this.#codexFastModels.has(model);
  }

  public museCatalogRead(): boolean { return this.#museRead; }

  public reading(): LaunchModels {
    // Asked from here, not at startup: the gateway opens after the connector is built.
    void this.#refreshMuse();
    void this.#refreshGeminiGateway();
    const gemini = this.#gemini === undefined ? undefined
      : this.#geminiOffersHelium?.() === true
        ? gatewayGeminiModels(this.#gemini)
        : this.#gemini;
    return {
      claude: claudeLaunchModels(),
      ...(this.#codex === undefined ? {} : { codex: this.#codex }),
      ...(gemini === undefined ? {} : { gemini }),
      ...(this.#muse === undefined ? {} : { muse: this.#muse }),
    };
  }

  /** The Gemini models of each route whose list could be read; absent never means empty. */
  public geminiRouteModels(): GeminiRouteModels | undefined {
    void this.#refreshGeminiGateway();
    const ownLogin = this.#gemini !== undefined && this.#gemini.length > 0 ? this.#gemini : undefined;
    const filteredGateway = this.#geminiGateway === undefined ? undefined
      : ownLogin === undefined ? this.#geminiGateway
        : this.#geminiGateway.filter((model) => gatewayGeminiModelListed(model, ownLogin));
    const gateway = filteredGateway !== undefined && filteredGateway.length > 0 ? filteredGateway : undefined;
    if (gateway === undefined && ownLogin === undefined) return undefined;
    return {
      ...(gateway === undefined ? {} : { gateway }),
      ...(ownLogin === undefined ? {} : { "own-login": ownLogin }),
    };
  }

  /**
   * agy's list as read in the last ten minutes, reading once where it is missing or older. Undefined where that
   * read gave none; the run has the catalog's own deadline.
   */
  public async freshGeminiModels(): Promise<readonly string[] | undefined> {
    const runAgy = this.#runAgy;
    const fresh = () => this.#nowMs() - this.#geminiReadAtMs <= AGY_REFRESH_MS ? this.#gemini : undefined;
    if (fresh() !== undefined || runAgy === undefined || this.#stopped) return fresh();
    this.#agyInFlight ??= this.#probeAgy(runAgy).finally(() => { this.#agyInFlight = undefined; });
    await this.#agyInFlight;
    return fresh();
  }

  public async refresh(): Promise<void> {
    if (this.#stopped) return;
    this.#inFlight ??= this.#probe().finally(() => {
      this.#inFlight = undefined;
    });
    await Promise.all([this.#inFlight, this.#refreshAgy(), this.#refreshGeminiGateway()]);
  }

  public stop(): void {
    this.#stopped = true;
    if (this.#agyTimeout !== undefined) this.#agyTimer.clearTimeout(this.#agyTimeout);
    if (this.#museTimeout !== undefined) this.#agyTimer.clearTimeout(this.#museTimeout);
    if (this.#geminiGatewayTimeout !== undefined) this.#agyTimer.clearTimeout(this.#geminiGatewayTimeout);
  }

  #refreshGeminiGateway(): Promise<void> | undefined {
    const read = this.#readGeminiGateway;
    if (this.#stopped || read === undefined || this.#geminiGatewayTimeout !== undefined || this.#geminiGatewayInFlight !== undefined) {
      return this.#geminiGatewayInFlight;
    }
    let problem: string | undefined;
    this.#geminiGatewayInFlight = read(CODEX_CATALOG_DEADLINE_MS)
      .catch((error: unknown) => {
        problem = `Gemini gateway models unavailable (${error instanceof Error ? error.message : String(error)}); gateway list absent`;
        return undefined;
      })
      .then((models) => {
        this.#geminiGatewayInFlight = undefined;
        if (this.#stopped) return;
        this.#geminiGatewayProblem(problem);
        const list = models !== undefined && models.length > 0
          ? models.includes(GEMINI_HELIUM_MODEL)
            ? [GEMINI_HELIUM_MODEL, ...models.filter((model) => model !== GEMINI_HELIUM_MODEL)]
            : [...models]
          : undefined;
        this.#geminiGateway = list;
        this.#geminiGatewayTimeout = this.#agyTimer.setTimeout(() => { this.#geminiGatewayTimeout = undefined; },
          list === undefined ? MUSE_RETRY_MS : AGY_REFRESH_MS);
      });
    return this.#geminiGatewayInFlight;
  }

  #refreshMuse(): Promise<void> | undefined {
    const readMuse = this.#readMuse;
    if (this.#stopped || readMuse === undefined || this.#museTimeout !== undefined || this.#museInFlight !== undefined) {
      return this.#museInFlight;
    }
    let problem: string | undefined;
    this.#museInFlight = readMuse(CODEX_CATALOG_DEADLINE_MS)
      .catch((error: unknown) => {
        problem = `Muse models unavailable (${error instanceof Error ? error.message : String(error)}); Muse launch list absent`;
        return undefined;
      })
      .then((models) => {
        this.#museInFlight = undefined;
        if (this.#stopped) return;
        this.#museProblem(problem);
        this.#muse = models;
        this.#museRead = true;
        this.#museTimeout = this.#agyTimer.setTimeout(() => { this.#museTimeout = undefined; },
          models === undefined ? MUSE_RETRY_MS : AGY_REFRESH_MS);
      });
    return this.#museInFlight;
  }

  #refreshAgy(): Promise<void> | undefined {
    const runAgy = this.#runAgy;
    if (this.#stopped || runAgy === undefined || this.#agyTimeout !== undefined) return this.#agyInFlight;
    this.#agyTimeout = this.#agyTimer.setTimeout(() => {
      this.#agyTimeout = undefined;
      void this.#refreshAgy();
    }, AGY_REFRESH_MS);
    // A switch may be reading now; the next read is timed all the same.
    this.#agyInFlight ??= this.#probeAgy(runAgy).finally(() => { this.#agyInFlight = undefined; });
    return this.#agyInFlight;
  }

  async #probeAgy(runAgy: RunCodexCatalog): Promise<void> {
    const run = await runAgy();
    if (this.#stopped) return;
    const listed = run.kind === "output" ? parseAgyCatalog(run.stdout) : undefined;
    // Without agy there is no list. A failed read keeps the last one; its age says whether a switch may still go by it.
    if (run.kind === "missing") this.#gemini = undefined;
    if (listed !== undefined) {
      this.#gemini = listed;
      this.#geminiReadAtMs = this.#nowMs();
    }
    const reason = listed !== undefined ? undefined : run.kind === "output" ? "unrecognised catalog" : run.reason;
    const kept = this.#gemini === undefined ? "Gemini launch list absent" : "keeping the last Gemini launch list";
    this.#agyProblem(reason === undefined ? undefined : `agy models unavailable (${reason}); ${kept}`);
  }

  #takeCodexEfforts(efforts: CodexModelEfforts | undefined): void {
    if (efforts !== undefined) {
      this.#codexEfforts = efforts;
      return;
    }
    const kept = this.#codexEfforts === undefined ? "codex effort levels absent" : "keeping the last codex effort levels";
    this.#onDiagnostic(`codex debug models named no effort levels; ${kept}`);
  }

  async #probe(): Promise<void> {
    const run = await this.#runCodex();
    const listed = run.kind === "output" ? parseCodexCatalog(run.stdout) : undefined;
    if (run.kind === "output" && listed !== undefined) {
      this.#codexFastModels = new Set((catalogModels(run.stdout) ?? []).flatMap(model => {
        const { slug, service_tiers: tiers } = (model ?? {}) as { slug?: unknown; service_tiers?: unknown };
        return typeof slug === "string" && /^gpt-6(?:[.-]|$)/u.test(slug)
          && Array.isArray(tiers) && tiers.some((tier: unknown) => typeof tier === "object" && tier !== null
            && "id" in tier && tier.id === "priority") ? [slug] : [];
      }));
      this.#codex = listed;
      this.#takeCodexEfforts(parseCodexEfforts(run.stdout));
      return;
    }
    if (run.kind === "missing") {
      this.#codex = undefined;
      this.#codexEfforts = undefined;
      this.#codexFastModels.clear();
      this.#onDiagnostic(`codex not found (${run.reason}); codex launch list absent`);
      return;
    }
    const kept = this.#codex === undefined ? "codex launch list absent" : "keeping the last codex launch list";
    this.#onDiagnostic(run.kind === "failed"
      ? `codex debug models failed (${run.reason}); ${kept}`
      : `codex debug models printed an unrecognised catalog; ${kept}`);
  }
}

/** taskkill's exit code when no process has the pid: that part of the tree is already gone. */
const TASKKILL_NOT_FOUND = 128;

export type TreeKillOutcome = "killed" | "not-found" | "failed";

/** Runs `taskkill /PID <pid> /T /F` and settles with its own result, so the caller can verify. */
export function killWindowsTree(pid: number, signal?: AbortSignal): Promise<TreeKillOutcome> {
  return new Promise((resolve) => {
    const taskkill = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", signal, windowsHide: true });
    taskkill.once("error", () => resolve("failed"));
    taskkill.once("exit", (code) => {
      resolve(code === 0 ? "killed" : code === TASKKILL_NOT_FOUND ? "not-found" : "failed");
    });
  });
}
