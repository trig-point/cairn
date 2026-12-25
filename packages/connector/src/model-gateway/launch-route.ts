import { createHmac, randomBytes } from "node:crypto";
import type { CodexGatewayRoute } from "@cairn/critic-harness";
import { type CairnConfig } from "@cairn/contract/config";
import { type RawAgentSnapshot, GATEWAY_ROUTE_LABEL, GEMINI_GATEWAY_REFUSALS, sameManagedRoute, type GeminiGatewayRefusalReason, type ManagedRoute } from "@cairn/contract/fleet";
import { lstatSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { PAID_KEY_PREFIX, paidKeyName, SUPPORTED_AGENT_KINDS, type LaunchRoute, type LaunchRouteUnusableReason, type SupportedAgentKind } from "@cairn/contract";
import { GEMINI_GATEWAY_SETTINGS, type LaunchRouteOutcome } from "../actions/launch-flags.ts";
import { writeFileDurably } from "../durable-write.ts";
import { geminiRefusal } from "../gemini-refusal.ts";
import { paidAccount, recordPaidConversation, type LaunchAccount } from "../paid-conversations.ts";
import { geminiChildEnvironment, type AgyProblem } from "../gemini-launch-env.ts";
import type { HerdrRestoreGate } from "./herdr-restore-gate.ts";
import { readClientKey, type ClientKeyRead } from "./client-key.ts";
import { powershellPrivacy, type WindowsPrivacy } from "./windows-privacy.ts";
import { ClaudeSettingsFiles } from "./claude-settings-files.ts";
import { codexProviderSettings } from "./codex-default.ts";
import { openLaneIngress, type LaneIngress, type LaneIngressOptions } from "./lane-ingress.ts";
import { codexLbVerdict, teamClaudeTunnel, type TunnelReply } from "./acceptance.ts";

/** Names a paid key in a lane's settings file, outside `env`, so a restarted connector reopens the port as it was. */
const PAID_KEY_SETTING = "cairnPaidKey";

/** Loopback stays direct, as the Mac's claude shim leaves it. */
const LOCAL_PROXY_BYPASS = "localhost,127.0.0.1,::1";
const PROXY_VARIABLES = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"] as const;
/** The state-root folder where standalone Claude profile launches keep their files. */
export const PROFILE_LAUNCH_FOLDER = "claude-profile-launch";

/** One Claude review round's way through the pool: the seats' environment, or why there is none. */
export type ReviewClaudeRoute =
  | Readonly<{ env: Readonly<Record<string, string>>; release: () => void }>
  | Readonly<{ refusal: string }>;

export type ReviewClaudeRouteOptions = Readonly<{
  platform?: NodeJS.Platform; signal?: AbortSignal; timeoutMs?: number; windowsPrivacy?: WindowsPrivacy;
}>;

/** One Codex review seat's way to the pool: its launch flags, or why there is none. */
export type ReviewCodexRoute =
  | Readonly<{ route: CodexGatewayRoute; release: () => void }>
  | Readonly<{ refusal: string }>;

const UNSAFE_REVIEW_KEY = "The pool route is unusable: gateway-key-unsafe";
export const CODEX_ROUTE_STOPPED = "The round stopped before the Codex gateway answered";
export const CLAUDE_ROUTE_STOPPED = "The round stopped before the gateway answered";

/** For a local seat: the login route alone, opened only once the gateway accepts this machine's key. */
export async function openReviewCodexRoute(
  connector: Parameters<typeof openReviewClaudeRoute>[0],
  options: ReviewClaudeRouteOptions = {},
): Promise<ReviewCodexRoute> {
  const gateway = connector.modelGateway;
  if (gateway?.codex === undefined) return { refusal: "This machine's config has no Codex gateway route" };
  const platform = options.platform ?? process.platform;
  return await new GatewayLaunchRoute({
    ...(platform === "win32" && { windowsPrivacy: options.windowsPrivacy ?? powershellPrivacy() }),
    ports: { codex: gateway.codex.port }, clientKeyPath: gateway.clientKeyPath,
    routeDirectory: gatewayRouteDirectories(connector.paths.stateRoot).profile, platform,
  }).openLocalReviewCodexRoute(options);
}

/** Writes nothing: the route directory is never created, so a restarted connector has nothing to adopt. */
export async function openReviewClaudeRoute(
  connector: Readonly<{ modelGateway?: GatewayConfig | undefined; paths: Readonly<{ stateRoot: string }> }>,
  options: ReviewClaudeRouteOptions = {},
): Promise<ReviewClaudeRoute> {
  const gateway = connector.modelGateway;
  if (gateway?.claude === undefined) return { refusal: "This machine's config has no Claude gateway route" };
  const platform = options.platform ?? process.platform;
  return await new GatewayLaunchRoute({
    ...(platform === "win32" && { windowsPrivacy: options.windowsPrivacy ?? powershellPrivacy() }),
    ports: { claude: gateway.claude.port }, clientKeyPath: gateway.clientKeyPath, claudeCaCertPath: gateway.claude.caCertPath,
    routeDirectory: gatewayRouteDirectories(connector.paths.stateRoot).profile, platform,
  }).openReviewClaudeRoute(options);
}

/** Where each production Claude gateway route writes its settings files. */
export function gatewayRouteDirectories(stateRoot: string): Readonly<{ connector: string; profile: string }> {
  return { connector: join(stateRoot, "gateway-routes"), profile: join(stateRoot, PROFILE_LAUNCH_FOLDER, "gateway-routes") };
}

type GatewayConfig = NonNullable<NonNullable<CairnConfig["connector"]>["modelGateway"]>;

export type GatewayLaunchRouteOptions = Readonly<{
  /** The loopback port each CLI's traffic enters: the client listener, or the balancer itself on the gateway machine. */
  ports: Readonly<Partial<Record<SupportedAgentKind, number>>>;
  clientKeyPath: string;
  claudeCaCertPath?: string;
  claudeHome?: string;
  /** Owner-only directory under the connector's state root holding one settings file per Claude agent. */
  routeDirectory: string;
  /** Stores the Codex ingress port, so a Codex lane that outlives a connector restart keeps its route. */
  codexIngressPortPath?: string;
  geminiIngressPortPath?: string;
  /** Names the port of the one Claude listener kept open for programs started by hand. */
  claudeIngressPortPath?: string;
  geminiRestoreGate?: HerdrRestoreGate;
  /** Why this machine's agy cannot take a start, or undefined when it can. */
  agyProblem?: () => AgyProblem | undefined;
  platform?: NodeJS.Platform;
  /** Required on Windows, where owner-only is an ACL rather than a mode. */
  windowsPrivacy?: WindowsPrivacy;
  readKey?: (path: string) => ClientKeyRead;
  now?: () => number;
  /** The list a new session in a paid pane is added to. */
  paidConversationsPath?: string;
  /** Receives a line when a recovered lane's proxy port cannot be reopened. */
  onDiagnostic?: (message: string) => void;
  /** Other route directories where recovery retires keyed files; their key-free files belong to another process. */
  retireKeyedIn?: readonly string[];
}>;

/**
 * The route each spawned agent takes to the gateway, built on its own launch line and never in the
 * connector's environment. Claude Code gets a per-agent settings file whose proxy is a key-free
 * loopback port the connector opens for that launch and authenticates upstream; Codex gets a
 * provider at one connector-owned loopback port that adds the key to each request.
 */
export class GatewayLaunchRoute extends ClaudeSettingsFiles {
  private readonly gatewayOptions: GatewayLaunchRouteOptions;
  private readonly gatewayPlatform: NodeJS.Platform;
  private readonly readKey: (path: string) => ClientKeyRead;
  /** The key file identity whose Windows ACL was last judged, and the verdict. */
  private windowsKeyVerdict: Readonly<{ identity: string; private: boolean }> | undefined;
  private windowsKeyCheck: Promise<void> | undefined;
  private readonly reopening: Promise<void>[] = [];
  private codexIngress: Promise<LaneIngress> | undefined;
  private geminiIngress: Promise<LaneIngress> | undefined;
  private claudeIngress: Promise<LaneIngress> | undefined;
  private geminiPort: number | undefined;
  private readProcessInfo: ((paneId: string) => Promise<unknown>) | undefined;
  /** Pane and session pairs whose process has been read, so each is read once. */
  private readonly judged = new Set<string>();
  /** Paid sessions not yet on disk, by session ID; each listing retries them, even after their pane has gone. */
  private readonly unwritten = new Map<string, string>();
  private writingPaid = false;
  private paidFailure: string | undefined;

  public constructor(options: GatewayLaunchRouteOptions) {
    super(options);
    this.gatewayOptions = options;
    this.gatewayPlatform = options.platform ?? process.platform;
    this.readKey = options.readKey ?? ((path) => readClientKey(path, this.gatewayPlatform));
  }

  private readonly revisionKey = randomBytes(32);

  public managedRoute(kind: SupportedAgentKind): ManagedRoute | undefined {
    const key = this.readKey(this.gatewayOptions.clientKeyPath);
    return key.kind === "read" ? this.routeRevision(kind, key.key) : undefined;
  }

  private routeRevision(kind: SupportedAgentKind, credential: string): ManagedRoute {
    return { label: kind === "gemini" ? "Gemini gateway" : GATEWAY_ROUTE_LABEL,
      revision: createHmac("sha256", this.revisionKey).update(JSON.stringify([kind, credential])).digest("hex") };
  }

  /** The CLIs this route replaces any configured launch route for. */
  public covers(kind: string): kind is SupportedAgentKind {
    return SUPPORTED_AGENT_KINDS.some((candidate) => candidate === kind) && this.gatewayOptions.ports[kind as SupportedAgentKind] !== undefined;
  }

  /** Judges the key file's ACL once at start on Windows, so the first report is not a guess. */
  public async prepare(): Promise<void> {
    const key = this.readKey(this.gatewayOptions.clientKeyPath);
    if (key.kind === "read") await this.windowsKeyIsPrivate(key.identity);
    await Promise.all(this.reopening.splice(0));
  }

  public override recover(): void {
    super.recover();
    for (const directory of this.gatewayOptions.retireKeyedIn ?? []) {
      try {
        for (const name of readdirSync(directory)) {
          const path = join(directory, name);
          if (carriesKey(settingsEnv(path))) rmSync(path, { force: true });
        }
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.gatewayOptions.onDiagnostic?.("model gateway: a Claude profile route directory could not be checked for keyed settings");
        }
      }
    }
  }

  /**
   * A recovered file whose proxy carries a key predates the key-free route and is removed. Any
   * other gets its lane's port back, so an agent that outlived a connector restart keeps its route.
   */
  protected override adopt(path: string): "retire" | (() => void) | undefined {
    const env = settingsEnv(path);
    if (env === undefined) return undefined;
    if (carriesKey(env)) return "retire";
    const port = Number(typeof env["HTTPS_PROXY"] === "string" ? new URL(env["HTTPS_PROXY"]).port : Number.NaN);
    const upstreamPort = this.gatewayOptions.ports.claude;
    if (!Number.isInteger(port) || port <= 0 || upstreamPort === undefined) return undefined;
    const paidKey = settingsPaidKey(path, this.gatewayOptions.onDiagnostic);
    // Reopened without its key, the port would bill the subscriptions.
    if (paidKey === null) {
      this.gatewayOptions.onDiagnostic?.("model gateway: a paid Claude lane's key name is invalid, so its proxy port stays closed");
      return undefined;
    }
    let ingress: LaneIngress | undefined;
    let removed = false;
    this.reopening.push(this.openIngress(upstreamPort, port, undefined, paidKey).then((opened) => {
      if (removed) opened.close();
      else ingress = opened;
    }, () => this.gatewayOptions.onDiagnostic?.("model gateway: a running Claude lane's proxy port could not be reopened")));
    return () => {
      removed = true;
      ingress?.close();
    };
  }

  protected override filePaidKey(path: string): string | undefined {
    return settingsPaidKey(path) ?? undefined;
  }

  /** How a listed Claude's command line is read; without it no new session in a paid pane is recorded. */
  public readsProcessesWith(readProcessInfo: (paneId: string) => Promise<unknown>): void {
    this.readProcessInfo = readProcessInfo;
  }

  protected override agentsListed(agents: readonly RawAgentSnapshot[]): void {
    const listed = new Set<string>();
    const read = this.hasPaidFile() ? this.readProcessInfo : undefined;
    for (const agent of agents) {
      if (read === undefined || agent.agent !== "claude" || agent.agent_session?.kind !== "id") continue;
      const pair = JSON.stringify([agent.pane_id, agent.agent_session.value]);
      listed.add(pair);
      if (!this.judged.has(pair)) void this.judge(read, pair, agent.pane_id, agent.agent_session.value);
    }
    for (const pair of this.judged) if (!listed.has(pair)) this.judged.delete(pair);
    this.writePaid();
  }

  /**
   * A session is paid only when its own process was started with a paid port's settings file, which Cairn's
   * launch passes and a typed claude does not. A process that cannot be read is asked again, never assumed.
   */
  private async judge(read: (paneId: string) => Promise<unknown>, pair: string, paneId: string, sessionId: string): Promise<void> {
    this.judged.add(pair);
    try {
      const commands = paneCommandLines(await read(paneId), paneId);
      if (commands === undefined) {
        this.judged.delete(pair);
        return;
      }
      const paidKey = commands.flatMap(settingsArguments).map((path) => this.paidKeyOfSettings(path)).find((key) => key !== undefined);
      if (paidKey === undefined) return;
      this.unwritten.set(sessionId, paidKey);
      this.writePaid();
    } catch (error: unknown) {
      this.judged.delete(pair);
      this.tellPaidFailure(`a paid pane's process could not be read (${errorCode(error)})`);
    }
  }

  private writePaid(): void {
    const path = this.gatewayOptions.paidConversationsPath;
    if (path === undefined || this.writingPaid) return;
    for (const [sessionId, paidKey] of this.unwritten) if (paidAccount(path, sessionId) === paidKey) this.unwritten.delete(sessionId);
    const [next] = this.unwritten;
    if (next === undefined) return;
    this.writingPaid = true;
    void recordPaidConversation(path, ...next, (message) => this.tellPaidFailure(message)).then((written) => {
      this.writingPaid = false;
      if (!written) return;
      this.paidFailure = undefined;
      this.writePaid();
    });
  }

  /** One line per cause, not one per listing. */
  private tellPaidFailure(message: string): void {
    if (message === this.paidFailure) return;
    this.paidFailure = message;
    this.gatewayOptions.onDiagnostic?.(`model gateway: ${message}`);
  }

  /** On Windows this reports the last ACL verdict for the key file as it is now, and rechecks a changed file. */
  public report(kind: SupportedAgentKind): LaunchRoute {
    const reason = this.unusable(kind) ?? this.cachedWindowsKeyReason()
      ?? (kind === "gemini" ? this.geminiRouteProblem() ?? this.geminiRestoreProblem() : undefined);
    return reason === undefined ? { route: "configured", label: kind === "gemini" ? "Gemini gateway" : GATEWAY_ROUTE_LABEL } : { route: "unusable", reason };
  }

  public async launchArgs(
    account: LaunchAccount, kind: SupportedAgentKind, paneId: string, workingDirectory?: string, profileSettings?: Readonly<Record<string, unknown>>, managed?: boolean,
  ): Promise<LaunchRouteOutcome> {
    const refuse = (reason: LaunchRouteUnusableReason): LaunchRouteOutcome => ({ accepted: false, reason: `the ${kind} launch route is unusable: ${reason}` });
    if (kind === "gemini") return this.geminiLaunchArgs();
    const port = this.gatewayOptions.ports[kind];
    const unusable = this.unusable(kind);
    if (port === undefined || unusable !== undefined) return refuse(unusable ?? "missing-route-key");
    const key = this.readKey(this.gatewayOptions.clientKeyPath);
    if (key.kind !== "read") return refuse(key.reason);
    if (!await this.windowsKeyIsPrivate(key.identity)) return refuse("gateway-key-unsafe");
    const routeField = (credential: string) => managed === true ? { managedRoute: this.routeRevision(kind, credential) } : {};
    if (kind === "codex") {
      try {
        return { accepted: true, flags: this.codexFlags((await this.openCodexIngress()).port), ...routeField(key.key) };
      } catch {
        return refuse("route-target-unreadable");
      }
    }
    if (!await this.ensurePrivateDirectory()) return refuse("route-target-unreadable");
    let ingress: LaneIngress;
    try {
      ingress = await this.openIngress(port, undefined, undefined, account ?? undefined);
    } catch {
      return refuse("route-target-unreadable");
    }
    const settings = { ...profileSettings, ...this.claudeSettings(ingress.port), ...(account === null ? {} : { [PAID_KEY_SETTING]: account }) };
    let name: string | undefined;
    try {
      name = this.writeSettingsFile(paneId, settings, ingress.close, account ?? undefined);
    } finally {
      if (name === undefined) ingress.close();
    }
    if (name === undefined) return refuse("route-target-invalid");
    const outcome = await this.settingsOutcome(name, profileSettings === undefined ? undefined : settings);
    return outcome === undefined ? refuse("route-target-unreadable") : { ...outcome, ...routeField(key.key) };
  }

  private geminiRouteProblem(): LaunchRouteUnusableReason | undefined {
    if (this.gatewayPlatform !== "darwin" && this.gatewayPlatform !== "linux") return "gemini-marked-platform-unsupported";
    return this.geminiBaseUrl === undefined ? "route-target-unreadable" : undefined;
  }

  private geminiRestoreProblem(): LaunchRouteUnusableReason | undefined {
    const gate = this.gatewayOptions.geminiRestoreGate;
    return gate === undefined ? "herdr-config-unverified" : gate.report();
  }

  /** What this machine itself can refuse a Gemini start for; only the port check waits for the connector. */
  public async geminiLocalRefusal(waitForPort?: () => Promise<void>): Promise<LaunchRouteOutcome | undefined> {
    if (this.gatewayPlatform !== "darwin" && this.gatewayPlatform !== "linux") return this.refuseGemini("gemini-marked-platform-unsupported");
    const agy = this.gatewayOptions.agyProblem?.();
    if (agy !== undefined) return this.refuseGemini(agy === "never-opened" ? "agy-never-opened" : "agy-unregistered");
    const unusable = this.unusable("gemini");
    if (unusable !== undefined) return this.refuseGemini(unusable);
    const gate = this.gatewayOptions.geminiRestoreGate;
    if (gate === undefined) return this.refuseGemini("herdr-config-unverified");
    const restore = await gate.verify();
    if (restore !== undefined) return this.refuseGemini(this.restoreRefusal(restore));
    await waitForPort?.();
    return this.geminiBaseUrl === undefined ? this.refuseGemini("port-not-ready") : undefined;
  }

  public refuseGemini(reason: GeminiGatewayRefusalReason, detail?: string): LaunchRouteOutcome {
    this.gatewayOptions.onDiagnostic?.(`Gemini gateway start refused: ${reason}${detail === undefined ? "" : ` (${detail})`}`);
    return geminiRefusal(reason);
  }

  private async geminiLaunchArgs(): Promise<LaunchRouteOutcome> {
    const local = await this.geminiLocalRefusal();
    if (local !== undefined) return local;
    const gate = this.gatewayOptions.geminiRestoreGate!;
    const baseUrl = this.geminiBaseUrl;
    const route = this.managedRoute("gemini");
    if (baseUrl === undefined) return this.refuseGemini("port-not-ready");
    if (route === undefined) return this.refuseGemini("gateway-key-unsafe");
    const settings = join(dirname(this.gatewayOptions.routeDirectory), "agy-gateway-settings.json");
    if (!writeFileDurably(settings, GEMINI_GATEWAY_SETTINGS, 0o600).written) return this.refuseGemini("route-target-unreadable");
    return { accepted: true, flags: ["--no-server", "--settings", settings], managedRoute: route, childEnv: geminiChildEnvironment(baseUrl),
      verify: async () => {
        const restore = await gate.verify();
        const problem = (restore === undefined ? undefined : this.restoreRefusal(restore)) ?? this.unusable("gemini") ?? this.geminiRouteProblem()
          ?? (baseUrl !== this.geminiBaseUrl ? "route-target-unreadable" : undefined);
        if (problem !== undefined) return this.refusedAtLaunch(problem);
        if (!sameManagedRoute(this.managedRoute("gemini"), route)) return this.refusedAtLaunch("route-changed");
        try {
          const file = lstatSync(settings);
          if (file.isFile() && file.uid === process.getuid?.() && file.nlink === 1 && (file.mode & 0o777) === 0o600
            && file.size === GEMINI_GATEWAY_SETTINGS.length && readFileSync(settings, "utf8") === GEMINI_GATEWAY_SETTINGS) return undefined;
        } catch { /* A missing or replaced file cannot supply the provider setting. */ }
        return this.refusedAtLaunch("route-target-invalid");
      } };
  }

  /** The gate's own code also covers a check that could not be made, which a person must not read as restore being on. */
  private restoreRefusal(reason: "herdr-config-unverified" | "herdr-native-restore-unverified") {
    return reason === "herdr-native-restore-unverified" && this.gatewayOptions.geminiRestoreGate?.restoring !== true
      ? "herdr-config-unverified" : reason;
  }

  private refusedAtLaunch(reason: GeminiGatewayRefusalReason): (typeof GEMINI_GATEWAY_REFUSALS)[GeminiGatewayRefusalReason] {
    this.gatewayOptions.onDiagnostic?.(`Gemini gateway start refused: ${reason}`);
    return GEMINI_GATEWAY_REFUSALS[reason];
  }

  /** The key is read on every model request, so a replaced or unsafe key file takes effect at once. */
  private readonly ingressKey = (): string | undefined => {
    const current = this.readKey(this.gatewayOptions.clientKeyPath);
    return current.kind === "read" && this.cachedWindowsKeyReason() === undefined ? current.key : undefined;
  };

  private async openIngress(upstreamPort: number, port?: number, onUnreachable?: () => void, paidKey?: string): Promise<LaneIngress> {
    return await openLaneIngress({ upstreamPort, ...(port === undefined ? {} : { port }), readKey: this.ingressKey,
      ...(paidKey === undefined ? {} : { row: `${PAID_KEY_PREFIX}${paidKey}` }),
      ...(onUnreachable && { onUnreachable }) });
  }

  /** One listener for every Codex lane, opened at gateway start or by the first Codex launch. */
  public openCodexIngress(): Promise<LaneIngress> {
    const upstreamPort = this.gatewayOptions.ports.codex;
    if (upstreamPort === undefined) return Promise.reject(new Error("no Codex gateway port"));
    this.codexIngress ??= this.listenRemembered("Codex", { upstreamPort, protocol: "codex", readKey: this.ingressKey },
      this.gatewayOptions.codexIngressPortPath).catch((error: unknown) => {
      this.codexIngress = undefined;
      throw error;
    });
    return this.codexIngress;
  }

  /** Only the connector's gateway start opens this: a lane or a review round gets a port of its own. */
  public async openClaudeIngress(): Promise<void> {
    const upstreamPort = this.gatewayOptions.ports.claude;
    const portPath = this.gatewayOptions.claudeIngressPortPath;
    if (upstreamPort === undefined || portPath === undefined) return;
    this.claudeIngress ??= this.listenRemembered("Claude", { upstreamPort, protocol: "connect", readKey: this.ingressKey }, portPath);
    try {
      await this.claudeIngress;
    } catch (error: unknown) {
      this.claudeIngress = undefined;
      removeClaudePortFile(portPath, this.gatewayOptions.onDiagnostic);
      throw error;
    }
  }

  public async openLocalReviewCodexRoute(options: ReviewClaudeRouteOptions = {}): Promise<ReviewCodexRoute> {
    if (await this.reviewKeyFileIsUnsafe()) return { refusal: UNSAFE_REVIEW_KEY };
    const target = this.codexReviewTarget();
    if ("refusal" in target) return target;
    // Asked of the gateway itself: the seat's own listener answers 403 outside the seat's path. No model request is made.
    const verdict = await codexLbVerdict(target.upstreamPort, target.key, options.timeoutMs, options.signal);
    if (options.signal?.aborted) return { refusal: CODEX_ROUTE_STOPPED };
    if (verdict === "rejected") return { refusal: "The Codex gateway refused this machine's key" };
    if (verdict !== "accepted") return { refusal: "The Codex gateway gave no usable answer on its configured port" };
    return await this.openCodexReviewListener(target.upstreamPort);
  }

  private codexReviewTarget(): Readonly<{ upstreamPort: number; key: string }> | Readonly<{ refusal: string }> {
    const upstreamPort = this.gatewayOptions.ports.codex;
    const unusable = this.unusable("codex");
    if (upstreamPort === undefined || unusable !== undefined) {
      return { refusal: `The pool route is unusable: ${unusable ?? "missing-route-key"}` };
    }
    const key = this.ingressKey();
    return key === undefined ? { refusal: UNSAFE_REVIEW_KEY } : { upstreamPort, key };
  }

  private async openCodexReviewListener(upstreamPort: number): Promise<ReviewCodexRoute> {
    try {
      const ingress = await openLaneIngress({ upstreamPort, protocol: "codex", readKey: this.ingressKey });
      return { route: { flags: this.codexFlags(ingress.port) }, release: ingress.close };
    } catch (error: unknown) {
      return { refusal: listenerRefusal(error) };
    }
  }

  public async openReviewClaudeRoute(options: ReviewClaudeRouteOptions = {}): Promise<ReviewClaudeRoute> {
    const upstreamPort = this.gatewayOptions.ports.claude;
    const unusable = this.unusable("claude");
    if (upstreamPort === undefined || unusable !== undefined) {
      return { refusal: `The pool route is unusable: ${unusable ?? "missing-route-key"}` };
    }
    if (await this.reviewKeyFileIsUnsafe()) return { refusal: UNSAFE_REVIEW_KEY };
    let ingress: LaneIngress;
    let unreachable = false;
    try { ingress = await this.openIngress(upstreamPort, undefined, () => { unreachable = true; }); }
    catch (error: unknown) { return { refusal: listenerRefusal(error) }; }
    const { env } = this.claudeSettings(ingress.port);
    // A bound port proves nothing: only an accepted tunnel does. No model request is made.
    const reply = await teamClaudeTunnel(ingress.port, env.ANTHROPIC_AUTH_TOKEN, options.timeoutMs, options.signal);
    if (reply === 200) return { env, release: ingress.close };
    ingress.close();
    return { refusal: unreachable ? "This machine's gateway listener is not reachable" : tunnelRefusal(reply) };
  }

  /** The key is handed out only once a verdict is cached, so a review route judges the file before any use of it. */
  private async reviewKeyFileIsUnsafe(): Promise<boolean> {
    const key = this.readKey(this.gatewayOptions.clientKeyPath);
    return key.kind === "read" && !await this.windowsKeyIsPrivate(key.identity);
  }

  /** A saved number is reused, so a program that outlived a connector restart keeps its route. */
  private async listenRemembered(
    name: "Claude" | "Codex" | "Gemini", options: Omit<LaneIngressOptions, "port">, portPath: string | undefined,
  ): Promise<LaneIngress> {
    const remembered = portPath === undefined ? undefined : rememberedPort(portPath);
    let ingress: LaneIngress;
    try {
      ingress = await openLaneIngress({ ...options, ...(remembered === undefined ? {} : { port: remembered }) });
    } catch (error: unknown) {
      if (remembered === undefined) throw error;
      this.gatewayOptions.onDiagnostic?.(`${name} ingress could not reopen its saved port (${errorCode(error)})`);
      ingress = await openLaneIngress(options);
    }
    if (portPath === undefined || ingress.port === remembered) return ingress;
    const saved = writeFileDurably(portPath, `${String(ingress.port)}\n`, 0o600);
    if (saved.written) return ingress;
    ingress.close();
    throw new Error(`The ${name} ingress port file could not be written: ${saved.error}`);
  }

  public get geminiBaseUrl(): string | undefined {
    return this.geminiPort === undefined ? undefined : `http://127.0.0.1:${this.geminiPort}`;
  }

  public async startGeminiIngress(signal?: AbortSignal): Promise<void> {
    const upstreamPort = this.gatewayOptions.ports.gemini;
    const portPath = this.gatewayOptions.geminiIngressPortPath;
    if (upstreamPort === undefined || portPath === undefined || signal?.aborted) return;
    this.geminiIngress ??= this.listenRemembered("Gemini", { protocol: "gemini", upstreamPort, readKey: this.ingressKey }, portPath);
    const opening = this.geminiIngress;
    try {
      const ingress = await opening;
      if (this.geminiIngress !== opening) return;
      if (signal?.aborted) {
        this.geminiIngress = undefined;
        ingress.close();
        return;
      }
      this.geminiPort = ingress.port;
    } catch {
      if (this.geminiIngress === opening) {
        this.geminiIngress = undefined;
        this.gatewayOptions.onDiagnostic?.("Gemini ingress port unavailable");
      }
    }
  }

  /** Claude settings files and remembered ports stay for the next start. */
  public override stop(): void {
    super.stop();
    for (const opening of [this.codexIngress, this.claudeIngress]) void opening?.then((ingress) => ingress.close(), () => undefined);
    this.codexIngress = undefined;
    this.claudeIngress = undefined;
    const geminiOpening = this.geminiIngress;
    this.geminiIngress = undefined;
    this.geminiPort = undefined;
    void geminiOpening?.then((ingress) => ingress.close(), () => undefined);
  }

  private unusable(kind: SupportedAgentKind): LaunchRouteUnusableReason | undefined {
    if (this.gatewayOptions.ports[kind] === undefined) return "missing-route-key";
    const key = this.readKey(this.gatewayOptions.clientKeyPath);
    if (key.kind === "unusable") return key.reason;
    if (kind === "codex" || kind === "gemini") return undefined;
    const caCertPath = this.gatewayOptions.claudeCaCertPath;
    if (caCertPath === undefined) return "missing-route-key";
    try {
      return statSync(caCertPath).isFile() ? undefined : "route-target-not-file";
    } catch {
      return "route-target-missing";
    }
  }

  private cachedWindowsKeyReason(): LaunchRouteUnusableReason | undefined {
    if (this.gatewayPlatform !== "win32") return undefined;
    const key = this.readKey(this.gatewayOptions.clientKeyPath);
    if (key.kind !== "read") return key.reason;
    if (this.windowsKeyVerdict?.identity === key.identity) return this.windowsKeyVerdict.private ? undefined : "gateway-key-unsafe";
    this.windowsKeyCheck ??= this.windowsKeyIsPrivate(key.identity).then(() => undefined, () => undefined);
    return "gateway-key-unsafe";
  }

  private async windowsKeyIsPrivate(identity: string): Promise<boolean> {
    if (this.gatewayPlatform !== "win32") return true;
    if (this.windowsKeyVerdict?.identity === identity) return this.windowsKeyVerdict.private;
    const privacy = this.gatewayOptions.windowsPrivacy;
    const verdict = privacy === undefined ? false : await privacy.fileIsPrivate(this.gatewayOptions.clientKeyPath);
    this.windowsKeyVerdict = { identity, private: verdict };
    this.windowsKeyCheck = undefined;
    return verdict;
  }

  // Lanes always use the default renderer: fullscreen leaves Herdr no scrollback to read (CAI-5695).
  private claudeSettings(ingressPort: number) {
    const proxyUrl = `http://127.0.0.1:${String(ingressPort)}`;
    const env = {
      // TeamClaude replaces this placeholder with its inference credential.
      ANTHROPIC_AUTH_TOKEN: "cairn-gateway-placeholder",
      DISABLE_AUTOUPDATER: "1",
      NODE_EXTRA_CA_CERTS: this.gatewayOptions.claudeCaCertPath ?? "",
      ...Object.fromEntries(PROXY_VARIABLES.map((name) => [name, proxyUrl])),
      NO_PROXY: LOCAL_PROXY_BYPASS,
      no_proxy: LOCAL_PROXY_BYPASS,
    };
    return { env, tui: "default" };
  }

  private codexFlags(ingressPort: number): readonly string[] {
    return codexProviderSettings(ingressPort).flatMap(([key, value]) => ["-c", `${key}=${value}`]);
  }
}

/** A file that outlives its port sends a hand-started program to whatever listens there next. A normal stop keeps it. */
export function removeClaudePortFile(path: string, onDiagnostic?: (message: string) => void): void {
  try {
    rmSync(path, { force: true });
  } catch (error: unknown) {
    onDiagnostic?.(`model gateway: the Claude port file could not be removed (${errorCode(error)})`);
  }
}

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "unknown";
}

function listenerRefusal(error: unknown): string {
  const code = errorCode(error);
  return `The pool listener could not open (${code})`;
}

function tunnelRefusal(reply: TunnelReply): string {
  if (reply === "timeout") return "The gateway gave no answer in time";
  if (reply === "aborted") return CLAUDE_ROUTE_STOPPED;
  return reply === "closed" ? "The gateway closed the connection without answering" : `The gateway answered HTTP ${String(reply)}`;
}

function carriesKey(env: Readonly<Record<string, unknown>> | undefined): boolean {
  return env !== undefined && PROXY_VARIABLES.some((name) => { const value = env[name]; return typeof value === "string" && value.includes("@"); });
}

function settingsEnv(path: string): Readonly<Record<string, unknown>> | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined;
    const env = (JSON.parse(readFileSync(path, "utf8")) as { env?: unknown }).env;
    return typeof env === "object" && env !== null ? env as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** Undefined is a lane on the subscriptions; null is a name that cannot be trusted. */
/** The command lines of a pane's foreground processes; undefined when the daemon gives none for this pane. */
function paneCommandLines(processInfo: unknown, paneId: string): readonly (readonly string[])[] | undefined {
  const info = processInfo as { pane_id?: unknown; foreground_processes?: unknown } | null | undefined;
  if (info?.pane_id !== paneId || !Array.isArray(info.foreground_processes)) return undefined;
  const commands = info.foreground_processes.map((entry) => (entry as { argv?: unknown } | null)?.argv)
    .filter((argv): argv is string[] => Array.isArray(argv) && argv.every((token) => typeof token === "string"));
  return commands.length === 0 ? undefined : commands;
}

function settingsArguments(argv: readonly string[]): readonly string[] {
  return argv.flatMap((token, index) => token === "--settings" ? argv.slice(index + 1, index + 2)
    : token.startsWith("--settings=") ? [token.slice("--settings=".length)] : []);
}

function settingsPaidKey(path: string, onDiagnostic?: (message: string) => void): string | null | undefined {
  try {
    const name = (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)[PAID_KEY_SETTING];
    if (name === undefined) return undefined;
    const parsed = paidKeyName.safeParse(name);
    return parsed.success ? parsed.data : null;
  } catch (error: unknown) {
    onDiagnostic?.(`model gateway: a Claude settings file could not be read for its paid key (${errorCode(error)})`);
    return null;
  }
}

/** Trusted as the launch shim reads it: a regular file this user owns, holding one port number. */
function rememberedPort(path: string): number | undefined {
  try {
    const file = lstatSync(path);
    if (!file.isFile() || (process.getuid !== undefined && file.uid !== process.getuid())) return undefined;
    const port = Number(/^([1-9]\d{0,4})\r?\n?$/u.exec(readFileSync(path, "utf8"))?.[1]);
    return port <= 65_535 ? port : undefined;
  } catch {
    return undefined;
  }
}
