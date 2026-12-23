import { closeSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";

import {
  RELEASE_BUILD_UNKNOWN,
  RELEASE_BUILD_UNREADABLE,
  harnessRouteReading,
  isHarnessVersion,
  type HarnessCli,
  type HarnessCliReading,
  type HarnessReading,
  type HarnessRelease,
  type HarnessReport,
  type HarnessRevision,
  type HarnessRoute,
  type HarnessVersion,
} from "@cairn/contract/fleet";
import type { SupportedAgentKind } from "@cairn/contract";
import { BUILD_CAPABILITIES_FILE } from "@cairn/contract/config";

import { generationOf, readCheckout, systemRunGit, type RunGit } from "./harness-git.ts";
import { parseClaudeRoute, parseCodexRoute } from "./harness-routing.ts";
import { mergeCliReading, readCopyVersion, readServiceCopies, type CopyVersionReader, type PaneHarness } from "./pane-harness.ts";
import type { ConfiguredRoute } from "./launch-routes.ts";
import { resolveClaudeHome } from "./transcript/claude/mapping.ts";
import { resolveCodexHome } from "./transcript/codex/app-server.ts";
import { readWindowsCopy, type WindowsHarnessPort, type WindowsHarnessReading } from "./windows-pane-harness.ts";

/** Git-backed and file-backed fields: cheap, so a restored checkout clears its badge within a minute. */
export const HARNESS_FILE_REFRESH_MS = 60_000;
/** The two `--version` runs each start a Node process, and CLI upgrades are rare. */
export const HARNESS_VERSION_REFRESH_MS = 10 * 60_000;
const CONFIG_MAX_BYTES = 1024 * 1024;
/** A pane reading outlives a missed hourly probe, such as one lost to a Herdr restart, but not two. */
export const PANE_READING_MAX_AGE_MS = 2 * 60 * 60_000;

/** Where a Cairn spawn's model traffic is pointed, as the spawn itself would resolve it. */
export type RouteSource =
  | Readonly<{ kind: "gateway"; port: number }>
  | Readonly<{ kind: "claude-settings"; settingsFile: string }>
  | Readonly<{ kind: "codex-provider"; provider: string }>
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "unusable" }>;

type IntervalTimer = Readonly<{
  setInterval: (callback: () => void, delayMs: number) => unknown;
  clearInterval: (handle: unknown) => void;
}>;

export type HarnessProbeOptions = Readonly<{
  /** The running module's directory; the release root is found by walking up from it. */
  moduleDirectory: string;
  /** The build `readReleaseBuild` found for this process. */
  releaseBuild: string;
  claudeHome: string;
  codexHome: string;
  routeSources: () => Readonly<Record<SupportedAgentKind, RouteSource>>;
  /** The service-PATH reading, used until a pane reading exists and after it expires. */
  readVersion: (kind: SupportedAgentKind, signal: AbortSignal) => Promise<HarnessReading<HarnessVersion>>;
  /** The connector's own environment on macOS and Linux, whose PATH copies are listed as alternates. */
  serviceEnvironment?: NodeJS.ProcessEnv;
  windowsHarnessPort?: WindowsHarnessPort | undefined;
  readCopyVersion?: CopyVersionReader;
  /** Asks the environment probe for a fresh pane reading. */
  requestPaneProbe?: () => void;
  now?: () => number;
  runGit?: RunGit;
  readText?: (path: string, byteLimit: number) => string;
  platform?: NodeJS.Platform;
  timer?: IntervalTimer;
  onDiagnostic: (message: string) => void;
}>;

function readTextAtMost(path: string, byteLimit: number): string {
  const descriptor = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(byteLimit + 1);
    let filled = 0;
    while (filled <= byteLimit) {
      const read = readSync(descriptor, buffer, filled, byteLimit + 1 - filled, null);
      if (read === 0) break;
      filled += read;
    }
    if (filled > byteLimit) throw new Error("file over the read limit");
    return buffer.subarray(0, filled).toString("utf8");
  } finally {
    closeSync(descriptor);
  }
}

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** The workspace root above the running module: its package.json names the release version. */
function releaseRootOf(moduleDirectory: string): string | undefined {
  let directory = moduleDirectory;
  for (;;) {
    if (exists(join(directory, "pnpm-workspace.yaml"))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** The homes the report reads, resolved as the transcript readers resolve them. */
export function harnessHomes(
  transcript: Readonly<{ claudeHome?: string | undefined; codexHome?: string | undefined }>,
  environment: NodeJS.ProcessEnv,
  homeDirectory: string,
): Readonly<{ claudeHome: string; codexHome: string }> {
  return {
    claudeHome: resolveClaudeHome(transcript.claudeHome, environment, homeDirectory).path,
    codexHome: resolveCodexHome(transcript.codexHome, environment, homeDirectory).path,
  };
}

/**
 * Starts the first read without waiting for it, so a slow CLI never holds back the hello: the
 * hello omits the report until the first sample lands, and the next heartbeat carries it.
 */
export function startHarnessReport(
  probe: Pick<HarnessProbe, "refresh" | "sample" | "start" | "stop">,
): Readonly<{ current(): HarnessReport | undefined; refresh(): void; stop(): Promise<void> }> {
  void probe.refresh();
  probe.start();
  return { current: () => probe.sample(), refresh: () => { void probe.refresh(); }, stop: () => probe.stop() };
}

const GATEWAY_HOST = "127.0.0.1";
type PaneReportReading =
  | { kind: "posix"; reading: PaneHarness }
  | { kind: "windows"; reading: WindowsHarnessReading };
type PaneReport = PaneReportReading & { observedAt: number; versionsFresh: boolean };

/**
 * Reads, on two cadences, the versions and revisions a machine's agents run on. The cached sample
 * is what every hello and heartbeat carries; reads never block a frame.
 */
export class HarnessProbe {
  private readonly options: HarnessProbeOptions;
  private readonly runGit: RunGit;
  private readonly readText: (path: string, byteLimit: number) => string;
  private readonly platform: NodeJS.Platform;
  private cairn: HarnessReading<HarnessRelease> | undefined;
  private versions: Pick<HarnessReport, "claudeCode" | "codex" | "muse" | "agy"> | undefined;
  private files: Pick<HarnessReport, "claudeConfig" | "codexConfig" | "routing"> | undefined;
  private filesInFlight: Promise<void> | undefined;
  private versionsInFlight: Promise<void> | undefined;
  private versionsFollowUp = false;
  private pane: PaneReport | undefined;
  private timers: unknown[] = [];
  private stopping = new AbortController();

  public constructor(options: HarnessProbeOptions) {
    this.options = options;
    const runGit = options.runGit ?? systemRunGit;
    this.runGit = (directory, command) => runGit(directory, command, this.stopping.signal);
    this.readText = options.readText ?? readTextAtMost;
    this.platform = options.platform ?? process.platform;
  }

  /** Undefined until the first full read lands. */
  public sample(): HarnessReport | undefined {
    if (this.cairn === undefined || this.versions === undefined || this.files === undefined) return undefined;
    return { cairn: this.cairn, ...this.versions, ...this.files };
  }

  public async refresh(): Promise<void> {
    await Promise.all([this.refreshFiles(), this.refreshVersions()]);
  }

  public refreshFiles(): Promise<void> {
    this.filesInFlight ??= this.readFiles().finally(() => { this.filesInFlight = undefined; });
    return this.filesInFlight;
  }

  public refreshVersions(): Promise<void> {
    this.versionsInFlight ??= this.readVersions().finally(() => {
      this.versionsInFlight = undefined;
      if (this.versionsFollowUp && !this.stopping.signal.aborted) void this.refreshVersions();
      this.versionsFollowUp = false;
    });
    return this.versionsInFlight;
  }

  /** Publishes a completed pane probe at once; one that lands during a read queues one follow-up. */
  public acceptPaneReading(reading: PaneHarness): void {
    this.acceptPane({ kind: "posix", reading });
  }

  public acceptWindowsPaneReading(reading: WindowsHarnessReading): void {
    this.acceptPane({ kind: "windows", reading });
  }

  private acceptPane(result: PaneReportReading): void {
    this.pane = { ...result, observedAt: (this.options.now ?? Date.now)(), versionsFresh: true };
    if (this.versionsInFlight === undefined) void this.refreshVersions();
    else this.versionsFollowUp = true;
  }

  public start(): void {
    const timer = this.options.timer ?? {
      setInterval: (callback: () => void, delayMs: number) => setInterval(callback, delayMs).unref(),
      clearInterval: (handle: unknown) => { clearInterval(handle as ReturnType<typeof setInterval>); },
    };
    this.clearTimers();
    if (this.stopping.signal.aborted) this.stopping = new AbortController();
    this.timers = [
      timer.setInterval(() => { void this.refreshFiles(); }, HARNESS_FILE_REFRESH_MS),
      timer.setInterval(() => { void this.refreshVersions(); }, HARNESS_VERSION_REFRESH_MS),
    ];
  }

  /** Resolves once no git or `--version` started by a refresh is left running. */
  public async stop(): Promise<void> {
    this.clearTimers();
    this.stopping.abort();
    await Promise.allSettled([this.filesInFlight, this.versionsInFlight]);
  }

  private clearTimers(): void {
    const timer = this.options.timer;
    for (const handle of this.timers) {
      if (timer === undefined) clearInterval(handle as ReturnType<typeof setInterval>);
      else timer.clearInterval(handle);
    }
    this.timers = [];
  }

  private async readVersions(): Promise<void> {
    const signal = this.stopping.signal;
    const pane = this.pane !== undefined && (this.options.now ?? Date.now)() - this.pane.observedAt <= PANE_READING_MAX_AGE_MS ? this.pane : undefined;
    const fresh = pane?.versionsFresh === true;
    if (pane !== undefined) pane.versionsFresh = false;
    const readCopy = this.options.readCopyVersion ?? readCopyVersion;
    const read = async (cli: HarnessCli): Promise<HarnessCliReading> => {
      if (pane === undefined) return await this.options.readVersion(cli === "agy" ? "gemini" : cli, signal);
      const copies = pane.reading.clis[cli];
      const primaryPath = copies.primary.kind === "file" && !fresh ? copies.primary.path : undefined;
      let rerun: HarnessReading<HarnessVersion> | undefined;
      if (primaryPath !== undefined) {
        const port = this.options.windowsHarnessPort;
        rerun = pane.kind === "windows"
          ? port === undefined ? undefined : await readWindowsCopy(port, primaryPath, pane.reading.context, signal)
          : await readCopy(primaryPath, { ...process.env, PATH: pane.reading.path }, signal);
        if (rerun?.status === "unknown" && rerun.reason === "not-installed") this.options.requestPaneProbe?.();
      }
      if (pane.kind === "windows") {
        const service = pane.reading.service?.[cli] ?? [];
        return mergeCliReading(cli, copies, rerun, service, service[0]);
      }
      const environment = this.options.serviceEnvironment;
      return mergeCliReading(cli, copies, rerun, environment === undefined ? [] : await readServiceCopies(cli, environment, signal, readCopy));
    };
    const [claudeCode, codex, muse, agy] = await Promise.all([read("claude"), read("codex"), read("muse"), read("agy")]);
    if (!signal.aborted) this.versions = { claudeCode, codex, muse, agy };
  }

  private async readFiles(): Promise<void> {
    this.cairn ??= await this.readCairn();
    const [claudeConfig, codexConfig] = await Promise.all([
      this.readConfigCheckout(this.options.claudeHome, true),
      this.readCodexConfig(),
    ]);
    const sources = this.options.routeSources();
    this.files = { claudeConfig, codexConfig, routing: { claude: this.claudeRoute(sources.claude), codex: this.codexRoute(sources.codex) } };
  }

  /** The running release does not change under a process, so this is read once. */
  private async readCairn(): Promise<HarnessReading<HarnessRelease>> {
    const build = this.options.releaseBuild;
    if (build === RELEASE_BUILD_UNKNOWN) return { status: "unknown", reason: "not-a-release" };
    if (build === RELEASE_BUILD_UNREADABLE) return { status: "unknown", reason: "unparsed" };
    const root = releaseRootOf(this.options.moduleDirectory);
    if (root === undefined) return { status: "unknown", reason: "not-a-release" };
    let version: unknown;
    try {
      version = (JSON.parse(this.readText(join(root, "package.json"), CONFIG_MAX_BYTES)) as Record<string, unknown>).version;
    } catch {
      return { status: "unknown", reason: "unparsed" };
    }
    if (!isHarnessVersion(version)) return { status: "unknown", reason: "unparsed" };
    const generation = exists(join(root, ".git"))
      ? generationOf(await this.runGit(root, { kind: "count", revision: { commit: build } }))
      : this.packedCommitCount(root, build);
    return { status: "read", value: { version, build, generation } };
  }

  /** An installed release has no history to count, so the count was written when it was packed. */
  private packedCommitCount(root: string, build: string): number | null {
    try {
      const stamp = JSON.parse(this.readText(join(root, BUILD_CAPABILITIES_FILE), CONFIG_MAX_BYTES)) as { build?: unknown; commitCount?: unknown } | null;
      const count = stamp?.commitCount;
      return stamp?.build === build && typeof count === "number" && Number.isSafeInteger(count) && count > 0 ? count : null;
    } catch (error: unknown) {
      this.options.onDiagnostic(`${BUILD_CAPABILITIES_FILE} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private async readConfigCheckout(directory: string, ownRoot: boolean): Promise<HarnessReading<HarnessRevision>> {
    const reading = await readCheckout(directory, this.runGit, { ownRoot, platform: this.platform });
    // Config directories do not need version control to be usable.
    return reading.status === "unknown" && (reading.reason === "not-a-checkout" || reading.reason === "not-installed")
      ? { status: "unknown", reason: "not-tracked" }
      : reading;
  }

  /** Reads the config checkout, or the repository containing a linked instructions file. */
  private async readCodexConfig(): Promise<HarnessReading<HarnessRevision>> {
    const direct = await this.readConfigCheckout(this.options.codexHome, true);
    if (direct.status === "read" || direct.reason !== "not-tracked") return direct;
    const agentsFile = join(this.options.codexHome, "AGENTS.md");
    let target: string;
    try {
      target = realpathSync.native(agentsFile);
      // Trailing separators dereference links; filesystem roots must retain their separator.
      const { root, base } = parse(this.options.codexHome);
      const inspectionPath = base === "" ? root : resolve(this.options.codexHome);
      const directoryLinked = lstatSync(inspectionPath).isSymbolicLink();
      if (!directoryLinked && dirname(target) === realpathSync.native(this.options.codexHome)) return direct;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      return { status: "unknown", reason: code === "ENOENT" || code === "ENOTDIR" ? "not-tracked" : "command-failed" };
    }
    return await this.readConfigCheckout(dirname(target), false);
  }

  /** Undefined when the file is absent, null when it is present but cannot be read. */
  private readOptional(path: string): string | undefined | null {
    try {
      return this.readText(path, CONFIG_MAX_BYTES);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR" ? undefined : null;
    }
  }

  private claudeRoute(source: RouteSource): HarnessReading<HarnessRoute> {
    if (source.kind === "gateway") return { status: "read", value: { kind: "endpoint", host: GATEWAY_HOST, port: source.port } };
    if (source.kind === "unusable" || source.kind === "codex-provider") return { status: "unknown", reason: "unparsed" };
    const configured = source.kind === "claude-settings";
    const text = this.readOptional(configured ? source.settingsFile : join(this.options.claudeHome, "settings.json"));
    if (text === null) return { status: "unknown", reason: "command-failed" };
    // Only the default settings file may be absent; one that Cairn's route names must exist.
    if (text === undefined) return configured ? { status: "unknown", reason: "not-installed" } : harnessRouteReading({ outcome: "not-set" });
    return harnessRouteReading(parseClaudeRoute(text));
  }

  private codexRoute(source: RouteSource): HarnessReading<HarnessRoute> {
    if (source.kind === "gateway") return { status: "read", value: { kind: "endpoint", host: GATEWAY_HOST, port: source.port } };
    if (source.kind === "unusable" || source.kind === "claude-settings") return { status: "unknown", reason: "unparsed" };
    const configuredProvider = source.kind === "codex-provider" ? source.provider : undefined;
    const text = this.readOptional(join(this.options.codexHome, "config.toml"));
    if (text === null) return { status: "unknown", reason: "command-failed" };
    if (text === undefined) {
      return configuredProvider === undefined ? harnessRouteReading({ outcome: "not-set" }) : { status: "unknown", reason: "not-installed" };
    }
    return harnessRouteReading(parseCodexRoute(text, configuredProvider));
  }
}

/** Resolves each CLI's route source the way a spawn does: the gateway first, then the configured route. */
export function routeSourcesFrom(
  table: Readonly<{ configuredTarget(kind: SupportedAgentKind): ConfiguredRoute | "none" | "unusable" }>,
  gatewayPorts: Readonly<Partial<Record<SupportedAgentKind, number>>>,
): Readonly<Record<SupportedAgentKind, RouteSource>> {
  const sourceFor = (kind: SupportedAgentKind): RouteSource => {
    const port = gatewayPorts[kind];
    if (port !== undefined) return { kind: "gateway", port };
    const target = table.configuredTarget(kind);
    if (target === "none" || target === "unusable") return { kind: target };
    return target.kind === "claude"
      ? { kind: "claude-settings", settingsFile: target.settingsFile }
      : { kind: "codex-provider", provider: target.modelProvider };
  };
  return { claude: sourceFor("claude"), codex: sourceFor("codex"), muse: sourceFor("muse"), gemini: { kind: "none" } };
}
