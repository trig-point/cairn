import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";

import { CodexAppServerError, isRecord, type CodexAppServer } from "../transcript/codex/app-server.ts";
import { CODEX_HOOK_TRUST_BYPASS_FLAG } from "./launch-flags.ts";

const HOOKS_LIST_METHOD = "hooks/list";
const HOME_HOOKS_FILE = "hooks.json";
const HOME_CONFIG_FILE = "config.toml";
const PROJECT_HOOK_PATHS = [".codex/config.toml", ".codex/hooks.json", ".codex/hooks"];
const CODEX_DIRECTORY = ".codex";
const GIT_ROOT_MARKER = ".git";
const USER_SOURCE = "user";
const PROJECT_SOURCE = "project";
const PLUGIN_SOURCE = "plugin";
const HOOK_STATE_CONFIG_KEY = "hooks.state";
export const CODEX_HOOK_LIST_TIMEOUT_MS = 2_000;

export type CodexHookLaunchContext = Readonly<{
  executable: string;
  cwd: string;
  environment: NodeJS.ProcessEnv & { CODEX_HOME: string };
}>;

type HookDecision = Readonly<{ flags: readonly string[]; message: string; reviewNotNeeded?: true; unread?: true }>;

export function noHookTrustBypass(reason: string): HookDecision {
  return { flags: [], message: `Codex hook trust: no flag, ${reason}` };
}

/** The listing was not read, so there is nothing for a person to decide yet. */
function unreadHookTrust(reason: string): HookDecision {
  return { ...noHookTrustBypass(reason), unread: true };
}

type HookSource = Readonly<{ layer: string; path: string; keySource: string }>;

function hookSource(key: string, layer: string): string | undefined {
  const source = /^(.+):[a-z_]+:\d+:\d+$/u.exec(key)?.[1];
  if (source === undefined || isAbsolute(source) || source.startsWith("plugin:")) return source;
  // Native plugin keys use plugin@marketplace:relative-file before the event and position.
  return layer === PLUGIN_SOURCE && /^[^@:/\\]+@[^@:/\\]+:[^:/\\].*$/u.test(source) ? source : undefined;
}

function hooksNeedingReview(hooks: readonly unknown[]): readonly HookSource[] | HookDecision {
  const sources: HookSource[] = [];
  for (const hook of hooks) {
    if (!isRecord(hook) || typeof hook.key !== "string" || typeof hook.enabled !== "boolean"
      || typeof hook.source !== "string" || typeof hook.sourcePath !== "string" || !isAbsolute(hook.sourcePath)) {
      return unreadHookTrust("malformed hook entry");
    }
    const keySource = hookSource(hook.key, hook.source);
    if (keySource === undefined) return unreadHookTrust("invalid hook key");
    const status = hook.trustStatus;
    if (status === "trusted" || status === "managed") continue;
    if (status !== "untrusted" && status !== "modified") return noHookTrustBypass("unknown hook trust status");
    if (hook.enabled) sources.push({ layer: hook.source, path: hook.sourcePath, keySource });
  }
  return sources;
}

// Codex words this when hooks.json and config.toml both define hooks; both files still loaded, so the
// listing is complete. Without this the bypass never fires on a home that keeps both (CAI-5654).
const BOTH_FILES_WARNING = /^loading hooks from both .+[\\/]hooks\.json and .+[\\/]config\.toml; prefer a single representation for this layer$/u;

function isBothFilesWarning(warning: unknown): boolean {
  return typeof warning === "string" && BOTH_FILES_WARNING.test(warning);
}

function pathIdentity(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

async function realPathIdentity(path: string): Promise<string> {
  return pathIdentity(await realpath(path));
}

async function homeHookPath(source: string, home: string): Promise<string | undefined> {
  const name = basename(pathIdentity(source));
  const expected = join(home, name);
  // Resolve the file as well as its directory because the file can be a symlink out of the home.
  return (name === HOME_HOOKS_FILE || name === HOME_CONFIG_FILE)
    && await realPathIdentity(dirname(source)) === home && await realPathIdentity(source) === expected ? expected : undefined;
}

async function reviewHookSources(sources: readonly HookSource[], home: string, signal: AbortSignal): Promise<HookDecision> {
  try {
    for (const { layer, path, keySource } of sources) {
      signal.throwIfAborted();
      if (layer === PROJECT_SOURCE) return noHookTrustBypass("project hook needs review");
      if (layer === PLUGIN_SOURCE || keySource.startsWith("plugin:")) return noHookTrustBypass("plugin hook needs review");
      const homeFile = layer === USER_SOURCE ? await homeHookPath(keySource, home) : undefined;
      if (homeFile === undefined || (path !== keySource && await homeHookPath(path, home) !== homeFile)) {
        return noHookTrustBypass("hook outside the Codex home layer needs review");
      }
    }
  } catch {
    return unreadHookTrust("could not verify a Codex hook source");
  }
  return sources.length === 0 ? { ...noHookTrustBypass("no hooks need review"), reviewNotNeeded: true } : {
    flags: [CODEX_HOOK_TRUST_BYPASS_FLAG],
    message: `Codex hook trust: flag on, all ${sources.length} hooks needing review come from home`,
  };
}

async function inspectInventory(result: unknown, launch: CodexHookLaunchContext, signal: AbortSignal): Promise<HookDecision> {
  const data = isRecord(result) ? result.data : undefined;
  const row: unknown = Array.isArray(data) && data.length === 1 ? data[0] : undefined;
  if (!isRecord(row) || typeof row.cwd !== "string" || !isAbsolute(row.cwd)
    || !Array.isArray(row.errors) || !Array.isArray(row.warnings) || !Array.isArray(row.hooks)) {
    return unreadHookTrust("malformed listing");
  }
  if (row.errors.length || !row.warnings.every(isBothFilesWarning)) return noHookTrustBypass("listing reported errors or warnings");
  const sources = hooksNeedingReview(row.hooks);
  if ("flags" in sources) return sources;

  let home: string;
  try {
    const cwd = await realPathIdentity(launch.cwd);
    if (await realPathIdentity(row.cwd) !== cwd) return unreadHookTrust("malformed listing");
    home = await realPathIdentity(launch.environment.CODEX_HOME);
    const project = await projectHookPath(cwd, home, signal);
    if (project !== undefined) return noHookTrustBypass(`project hook configuration (${project})`);
  } catch {
    return unreadHookTrust("could not inspect project hook configuration");
  }

  return await reviewHookSources(sources, home, signal);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

async function projectHookPath(cwd: string, home: string, signal: AbortSignal): Promise<string | undefined> {
  // Codex omits project hooks from its listing when the workspace is untrusted.
  let directory = cwd;
  for (;;) {
    signal.throwIfAborted();
    const projectConfigDirectory = join(directory, CODEX_DIRECTORY);
    if (await pathExists(projectConfigDirectory) && await realPathIdentity(projectConfigDirectory) !== home) {
      for (const path of PROJECT_HOOK_PATHS) {
        if (await pathExists(join(directory, path))) return path;
      }
    }
    const parent = dirname(directory);
    if (parent === directory || await pathExists(join(directory, GIT_ROOT_MARKER))) return undefined;
    directory = parent;
  }
}

function configOverrides(argv: readonly string[]): string[] {
  const overrides: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index + 1];
    if (argv[index] === "-c" && value !== undefined) {
      overrides.push("-c", value);
      index += 1;
    }
  }
  return overrides;
}

type StartHookServer = (configArgs: readonly string[], invocation: CodexHookLaunchContext) => Pick<CodexAppServer, "call" | "stopAndWaitForExit">;

async function listHooks(launch: CodexHookLaunchContext, configArgs: readonly string[], signal: AbortSignal,
  deadline: Deadline, startServer: StartHookServer): Promise<{ listing: unknown } | HookDecision> {
  const server = startServer(configArgs, launch);
  let listing: unknown;
  try {
    listing = await server.call({ method: HOOKS_LIST_METHOD, params: { cwds: [launch.cwd] },
      remainingMs: () => deadline.remainingMs(), signal });
  } catch (error) {
    await server.stopAndWaitForExit(deadline.remainingMs());
    const reason = error instanceof CodexAppServerError ? error.reason : "unknown error";
    return reason === "deadline" || reason === "start-timeout" ? unreadHookTrust("listing timed out")
      : unreadHookTrust(`listing failed (${reason})`);
  }
  const stopped = await server.stopAndWaitForExit(deadline.remainingMs());
  if (!stopped || signal.aborted || deadline.expired()) return unreadHookTrust("listing did not finish within the launch budget");
  return { listing };
}

function pluginHooksToSwitchOff(listing: unknown): readonly string[] {
  const data = isRecord(listing) ? listing.data : undefined;
  const row: unknown = Array.isArray(data) && data.length === 1 ? data[0] : undefined;
  if (!isRecord(row) || !Array.isArray(row.hooks)) return [];
  return row.hooks.flatMap(hook => isRecord(hook) && hook.source === PLUGIN_SOURCE && hook.enabled === true
    && typeof hook.key === "string" && (hook.trustStatus === "untrusted" || hook.trustStatus === "modified") ? [hook.key] : []);
}

// Codex 0.175 ignores a dotted -c path to a hook key that contains "hooks.json", but merges an inline
// table into the saved hook state, for this launch only (CAI-5718).
function switchOffOverride(keys: readonly string[]): readonly string[] {
  return ["-c", `${HOOK_STATE_CONFIG_KEY}={${keys.map(key => `${JSON.stringify(key)}={enabled=false}`).join(",")}}`];
}

function withSwitchedOff(decision: HookDecision, keys: readonly string[]): HookDecision {
  // A refusal keeps Codex's own prompt, which reviews these hooks along with the rest.
  if (decision.flags.length === 0 && decision.reviewNotNeeded !== true) return decision;
  return { ...decision, flags: [...switchOffOverride(keys), ...decision.flags],
    message: `${decision.message}; switched off plugin hooks needing review: ${keys.join(" ")}` };
}

export async function checkCodexHookTrust(
  launch: CodexHookLaunchContext,
  argv: readonly string[],
  signal: AbortSignal,
  budgetMs: number,
  startServer: StartHookServer,
  clock: MonotonicClock = monotonicNowMs,
): Promise<HookDecision> {
  if (budgetMs <= 0 || signal.aborted) return unreadHookTrust("listing budget expired");
  const deadline = Deadline.after(Math.min(CODEX_HOOK_LIST_TIMEOUT_MS, budgetMs), clock);
  const configArgs = configOverrides(argv);
  let listed = await listHooks(launch, configArgs, signal, deadline, startServer);
  if (!("listing" in listed)) return listed;
  const switchOff = pluginHooksToSwitchOff(listed.listing);
  // List again with the hooks off, so the inspection below sees what the launch will run.
  if (switchOff.length > 0) {
    listed = await listHooks(launch, [...configArgs, ...switchOffOverride(switchOff)], signal, deadline, startServer);
    if (!("listing" in listed)) return listed;
  }
  const timer = new AbortController();
  const inspectionSignal = AbortSignal.any([signal, timer.signal]);
  try {
    const decision = await Promise.race([
      inspectInventory(listed.listing, launch, inspectionSignal),
      delay(Math.ceil(deadline.remainingMs()), undefined, { signal: timer.signal, ref: false }),
    ]);
    if (decision === undefined || signal.aborted || deadline.expired()) return unreadHookTrust("hook inspection timed out");
    return switchOff.length === 0 ? decision : withSwitchedOff(decision, switchOff);
  } finally {
    timer.abort();
  }
}
