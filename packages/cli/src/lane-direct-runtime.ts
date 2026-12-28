import { access, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { agentCliExecutableFor } from "@cairn/contract";
import {
  DEFAULT_GEMINI_HOME_RELATIVE_PATH, HERDR_DEFAULT_SESSION_LABEL, loadConfig, resolveDispatchRosterPath,
} from "@cairn/contract/config";
import {
  ClaudeSettingsFiles, claudeSettingsDirectory, codexDefaultsToCairn, LaunchRouteTable, createAgentIdentities, createCodexAppServer, createGeminiAcpClient, createMuseServeClient,
  geminiSettingsFlags, launchArgsWith, nativeLaunchTarget, powershellPrivacy, prepareWindowsLaneEnvironment,
  registerAgentIdentity, resolveAgentIdentitiesPath, resolveClaudeHome, readPosixProcessStartedAtMs, readWindowsProcessStartedAtMs, resolveCodexHome, seedClaudeTrust, seedCodexTrust,
  type AgentIdentityPort, type AgentIdentityRecord, type LaunchIdentityRequest, type LaunchRouteOutcome, type ProviderTuple,
} from "@cairn/connector";
import { HerdrDaemonClient, decodeUnixSocketPath, isInsideRoot, monotonicNowMs, type DaemonRequestOptions } from "@cairn/herdr-client";
import { AGY_PATH_KEY, createWindowsAgentCliResolver, resolveServiceAgentCli } from "@cairn/host-service";
import { installProgressClock, installWait, type InstallProgress } from "./install-progress.ts";

type WireRow = Readonly<Record<string, unknown>>;
export type DirectStart = Readonly<{
  kind: "claude" | "codex" | "gemini"; cwd?: string; paneId?: string;
  name: string; args: readonly string[]; bypass: boolean; flags: readonly string[];
  settings: NonNullable<LaunchIdentityRequest["settings"]>;
}>;
export type DirectOptions = Readonly<{
  environment: NodeJS.ProcessEnv; signal?: AbortSignal; runtime?: DirectRuntime; progress?: InstallProgress;
  print(line: string): void; warn(line: string): void;
}>;
export type DirectRuntime = Readonly<{
  allowBypass: boolean; socket: string; now(): number; wait(milliseconds: number): Promise<void>;
  request(method: string, params: WireRow, type: string, options?: DaemonRequestOptions): Promise<WireRow>;
  startedAtMs(pid: number): Promise<number | undefined>;
  identities: Pick<AgentIdentityPort, "herdrSession" | "read" | "record" | "newClaudeSessionId" | "forget" | "archiveCodexThread">;
  register(record: AgentIdentityRecord, otherTuples: readonly ProviderTuple[], observedLaunchId: string | undefined,
    observedPid: number | undefined): Promise<AgentIdentityRecord>;
  prepareStart(command: DirectStart): Promise<Readonly<{
    trust(cwd: string): Promise<void>;
    workspaceEnv(cwd: string): Promise<Readonly<Record<string, string>> | undefined>;
    settings(paneId: string): Promise<LaunchRouteOutcome>;
    routeFlags: readonly string[];
    openThread: LaunchIdentityRequest["openThread"];
    openGemini: NonNullable<LaunchIdentityRequest["openGeminiSession"]>;
  }>>;
}>;

const PROVIDER_SESSION_MILLISECONDS = 25_000;

export function directWait<Result>(options: DirectOptions, label: string, operation: () => Promise<Result>): Promise<Result> {
  return installWait({ ...options, heartbeat: true }, label, installProgressClock, operation);
}

function directRoute(connector: NonNullable<Awaited<ReturnType<typeof loadConfig>>["connector"]>,
  kind: DirectStart["kind"], print: DirectOptions["print"], codexBlock: boolean) {
  const { modelGateway } = connector;
  const table = new LaunchRouteTable(modelGateway === undefined ? connector.agentRoutes : undefined);
  if (modelGateway === undefined) return { table, route: table.launchArgs(kind) };
  if (modelGateway[kind] !== undefined) {
    print(`Using local ${agentCliExecutableFor(kind)} login in place of the gateway.`);
  } else if (kind !== "gemini") {
    throw new Error(`Gateway has no ${kind} route.`);
  }
  // Cairn's block makes the gateway this Codex's default, so a local login has to be named; a person's own choice stays.
  return { table, route: { accepted: true as const, flags: kind === "codex" && codexBlock ? ["-c", "model_provider='openai'"] : [] } };
}

async function resolveExecutable(command: string, configured: string | undefined, environment: NodeJS.ProcessEnv): Promise<string> {
  if (configured) {
    if (!isAbsolute(configured)) throw new Error(`Configure an absolute path for ${command}.`);
    await access(configured);
    return configured;
  }
  const result = process.platform === "win32" ? await createWindowsAgentCliResolver(undefined, environment, "provided-path")(command)
    : resolveServiceAgentCli(command, environment);
  if (!result.found) throw new Error(`${command} is unavailable (${result.detail}).`);
  return result.executable;
}

async function codexThreadExecutable(executable: string): Promise<string> {
  if (process.platform !== "win32") return executable;
  const native = await nativeLaunchTarget(executable, true);
  if (native?.kind !== "native" || basename(native.executable).toLowerCase() !== "codex.exe") throw new Error("Native codex.exe is required.");
  return native.executable;
}

export async function openDirectRuntime(options: DirectOptions): Promise<DirectRuntime> {
  const { environment, print, warn } = options;
  const config = await loadConfig({ environment, onWarning: warn });
  const connector = config.connector;
  if (connector === undefined) throw new Error("Cairn config has no connector section.");
  const stateRoot = connector.paths.stateRoot;
  const path = resolveAgentIdentitiesPath(resolveDispatchRosterPath(config.fleet.dispatchRosterPath, environment));
  if (!isAbsolute(path) || !isAbsolute(stateRoot)) throw new Error("Cairn state or identity store path is unavailable.");
  print(`State root ${stateRoot}`);
  print(`Identity store ${path}`);
  const client = new HerdrDaemonClient({
    nodeId: config.daemon.nodeId, stateFeedUrl: config.daemon.stateFeedUrl,
    callDeadlineMs: config.spawn.daemonCallTimeoutMilliseconds, maxReplyFrameBytes: connector.daemon.maxFrameBytes,
  });
  client.setFeedGeneration(1);
  const timer = { setTimeout, clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>) };
  const home = homedir();
  const { transcript } = connector;
  const claudeHome = resolveClaudeHome(transcript.claudeHome, environment, home);
  const codexHome = resolveCodexHome(transcript.codexHome, environment, home).path;
  const geminiHome = transcript.geminiHome ?? join(home, DEFAULT_GEMINI_HOME_RELATIVE_PATH);
  let codexExecutablePath = transcript.codexExecutablePath;
  let geminiExecutable = environment[AGY_PATH_KEY];
  const { port: identities } = createAgentIdentities({
    path, herdrSession: config.daemon.session ?? HERDR_DEFAULT_SESSION_LABEL, timer, onDiagnostic: warn,
    startCodexThreadServer: (args, invocation, diagnostic = warn) => createCodexAppServer(
      { ...transcript, ...(codexExecutablePath === undefined ? {} : { codexExecutablePath }) }, diagnostic, timer, args, invocation, environment),
    startMuseSessionServer: (cwd, muse) => createMuseServeClient(cwd, warn, muse),
    startGeminiSessionServer: cwd => createGeminiAcpClient(cwd, warn, { ...environment, [AGY_PATH_KEY]: geminiExecutable }, undefined),
  });
  return {
    allowBypass: connector.allowBypass, identities, socket: decodeUnixSocketPath(config.daemon.stateFeedUrl),
    now: monotonicNowMs, wait: async milliseconds => await wait(milliseconds, undefined,
      options.signal === undefined ? {} : { signal: options.signal }),
    request: async (method, params, type, bounds) => await client.request(config.daemon.nodeId, method, params, type, bounds),
    startedAtMs: async pid => process.platform === "win32"
      ? await readWindowsProcessStartedAtMs(pid, config.spawn.daemonCallTimeoutMilliseconds)
      : await readPosixProcessStartedAtMs({ pid, timeoutMs: config.spawn.daemonCallTimeoutMilliseconds,
        maxBufferBytes: connector.uplink.processTableMaxBufferBytes }),
    register: async (record, listed, observedLaunchId, observedPid) => await registerAgentIdentity(path, record, listed, observedLaunchId, observedPid),
    prepareStart: async (command: DirectStart) => {
      const kind = command.kind;
      const { table, route } = directRoute(connector, kind, print, kind === "codex" && await codexDefaultsToCairn(join(codexHome, "config.toml")));
      if (!route.accepted) throw new Error(route.reason);
      const staticClaude = kind === "claude" && route.flags.length > 0;
      const staticSettings = staticClaude ? table.managedSelection("claude")?.settings : undefined;
      if (staticClaude && staticSettings === undefined) throw new Error("Claude route settings are unavailable.");
      const executable = await resolveExecutable(agentCliExecutableFor(kind),
        kind === "codex" ? codexExecutablePath : kind === "gemini" ? geminiExecutable : undefined, environment);
      if (kind === "codex") {
        codexExecutablePath = await codexThreadExecutable(executable);
        print("Skipped Codex corpus MCP.");
      }
      if (kind === "gemini") geminiExecutable = executable;
      if (kind !== "gemini") {
        print("Skipped hook trust.");
        print("Skipped profile pins.");
      }
      const vendorHome = kind === "claude" ? claudeHome.path : kind === "codex" ? codexHome : geminiHome;
      print(`Executable ${executable}${codexExecutablePath !== undefined && kind === "codex" && codexExecutablePath !== executable ? ` (app-server ${codexExecutablePath})` : ""}`);
      print(`Agent home ${vendorHome}`);
      const files = new ClaudeSettingsFiles({ routeDirectory: claudeSettingsDirectory(stateRoot),
        ...(process.platform === "win32" ? { windowsPrivacy: powershellPrivacy() } : {}) });
      const workspaceEnv = async (cwd: string) => {
        const prepared = await prepareWindowsLaneEnvironment(cwd, options.signal ?? new AbortController().signal);
        if (prepared.kind === "refused") throw new Error(prepared.reason ?? `Node ${prepared.requiredNodeVersion ?? "pin"} is unavailable.`);
        if (prepared.warning !== undefined) warn(prepared.warning);
        const inherited = prepared.environment?.PATH ?? environment.PATH ?? environment.Path ?? "";
        return { ...prepared.environment, PATH: [dirname(executable), inherited].join(delimiter),
          ...(kind === "codex" ? { CODEX_HOME: codexHome } : {}),
          ...(kind === "claude" && claudeHome.source !== "default" ? { CLAUDE_CONFIG_DIR: claudeHome.path } : {}) };
      };
      const trust = async (cwd: string) => {
        if (kind === "gemini") return;
        const workingDirectory = await realpath(cwd);
        const homeDirectory = await realpath(home);
        if (kind === "claude" && isInsideRoot(workingDirectory, homeDirectory)) throw new Error("Claude needs a folder below or outside home.");
        const trust = { kind, workingDirectory, homeDirectory, spawnRoot: connector.paths.spawnRoot };
        const outcome = kind === "claude" ? await seedClaudeTrust({ ...trust, acceptBypass: command.bypass,
          ...(claudeHome.source === "default" ? {} : { configDirectory: claudeHome.path }) })
          : await seedCodexTrust({ ...trust, configDirectory: codexHome });
        if (kind === "claude" && outcome === "not-applicable") throw new Error("Claude needs a folder below or outside home.");
        if (outcome !== "seeded" && outcome !== "already-trusted") print("Answer workspace trust in Terminal.");
      };
      return {
        routeFlags: staticClaude ? [] : route.flags, workspaceEnv, trust,
        settings: async paneId => kind !== "claude" ? geminiSettingsFlags(kind, stateRoot)
          : staticSettings === undefined ? await launchArgsWith(null, table, undefined, kind, paneId, 0, files, claudeHome.path)
          : await files.launch(paneId, { ...staticSettings, tui: "default" }),
        openThread: async cwd => {
          const signal = providerSignal(options);
          return await identities.openCodexThread({ cwd, configArgs: route.flags, signal,
            remainingMs: remainingProviderTime(),
            invocation: { cwd, executable: codexExecutablePath!, environment: { ...environment, CODEX_HOME: codexHome } } });
        },
        openGemini: async cwd => await identities.openGeminiSession!({ cwd, signal: providerSignal(options), remainingMs: remainingProviderTime(), gatewayRoute: undefined }),
      };
    },
  };
}

function providerSignal(options: DirectOptions): AbortSignal {
  const timeout = AbortSignal.timeout(PROVIDER_SESSION_MILLISECONDS);
  return options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
}

function remainingProviderTime(): () => number {
  const deadline = monotonicNowMs() + PROVIDER_SESSION_MILLISECONDS;
  return () => Math.max(0, deadline - monotonicNowMs());
}
