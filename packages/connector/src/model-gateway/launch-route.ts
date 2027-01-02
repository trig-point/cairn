import { createHmac, randomBytes } from "node:crypto";
import { request } from "node:http";
import type { CodexGatewayRoute } from "@cairn/critic-harness";
import { type CairnConfig } from "@cairn/contract/config";
import { GATEWAY_ROUTE_LABEL, GEMINI_GATEWAY_REFUSALS, MUSE_GATEWAY_REFUSALS, sameManagedRoute, type AgentPaidModelReadResult, type GeminiGatewayRefusalReason,
  type ManagedRoute } from "@cairn/contract/fleet";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PAID_KEY_PREFIX, paidModel, SUPPORTED_AGENT_KINDS, type LaunchRoute, type LaunchRouteUnusableReason, type SupportedAgentKind } from "@cairn/contract";
import { GEMINI_GATEWAY_SETTINGS, mergeClaudeExtraSettings, type LaunchRouteOutcome } from "../actions/launch-flags.ts";
import { writeFileDurably } from "../durable-write.ts";
import { geminiRefusal } from "../gemini-refusal.ts";
import { PAID_KEY_SETTING, PAID_MARKER_SETTING, settingsPaid, type PaidPort } from "./paid-panes.ts";
import { PAID_HOOK_WAIT_MILLISECONDS, writePaidHook, type LaunchAccount } from "../paid-conversations.ts";
import { hookCommand } from "../claude-profile-probe.ts";
import { protectGeminiLaunchRoot } from "../gemini-windows-launcher.ts";
import { geminiChildEnvironment, type AgyProblem } from "../gemini-launch-env.ts";
import { museLaunch } from "../muse-launch-env.ts";
import type { HerdrRestoreGate } from "./herdr-restore-gate.ts";
import { clientKeyIdentity, readClientKey, type ClientKeyRead } from "./client-key.ts";
import { powershellPrivacy, type WindowsPrivacy } from "./windows-privacy.ts";
import { ClaudeSettingsFiles } from "./claude-settings-files.ts";
import type { RelayClock } from "@cairn/model-relay";
import { codexPaidProviderSettings, codexProviderSettings } from "./codex-default.ts";
import { readGatewayRefusal } from "./record-gate.ts";
import { openLaneIngress, type LaneIngress, type LaneIngressOptions } from "./lane-ingress.ts";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { codexLbProbe, geminiProbe, teamClaudeTunnel, type CatalogReply, type TunnelReply } from "./acceptance.ts";

/** Just above the hook's own deadline: Claude stops the prompt of a hook it had to end. */
const PAID_HOOK_TIMEOUT_SECONDS = PAID_HOOK_WAIT_MILLISECONDS / 1000 + 1;

/** Loopback stays direct, as the Mac's claude shim leaves it. */
const LOCAL_PROXY_BYPASS = "localhost,127.0.0.1,::1";
const PROXY_VARIABLES = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"] as const;
/** The state-root folder where standalone Claude profile launches keep their files. */
export const PROFILE_LAUNCH_FOLDER = "claude-profile-launch";

export type ReviewRouteRefusal = Readonly<{ refusal: string; retryable?: true }>;

/** One Claude review round's way through the pool: the seats' environment, or why there is none. */
export type ReviewClaudeRoute =
  | Readonly<{ env: Readonly<Record<string, string>>; release: () => void }>
  | ReviewRouteRefusal;

export type ReviewClaudeRouteOptions = Readonly<{
  platform?: NodeJS.Platform; signal?: AbortSignal; timeoutMs?: number; clock?: RetryClock; windowsPrivacy?: WindowsPrivacy;
  environment?: NodeJS.ProcessEnv;
  /** The connector's live gate, which knows a stop that couldn't be written. */
  held?: () => string | undefined;
}>;

/** One Codex review seat's way to the pool: its launch flags, or why there is none. */
export type ReviewCodexRoute =
  | Readonly<{ route: CodexGatewayRoute; release: () => void }>
  | ReviewRouteRefusal;

/** One Gemini review seat's way to the pool: agy's environment, or why there is none. */
export type ReviewGeminiRoute =
  | Readonly<{ env: Readonly<Record<string, string>>; release: () => void }>
  | ReviewRouteRefusal;

/** The Gemini gateway and the key it accepted, for a seat that calls it directly; or why there is none. */
export type ReviewGeminiKey = Readonly<{ port: number; key: string }> | ReviewRouteRefusal;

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
  const held = await seatRefusal(gateway, options);
  if (held !== undefined) return { refusal: held };
  const platform = options.platform ?? process.platform;
  return await new GatewayLaunchRoute({
    ...(platform === "win32" && { windowsPrivacy: options.windowsPrivacy ?? powershellPrivacy() }),
    ports: { codex: gateway.codex.port }, clientKeyPath: gateway.clientKeyPath, held: () => seatRefusal(gateway, options),
    routeDirectory: gatewayRouteDirectories(connector.paths.stateRoot).profile, platform,
  }).openLocalReviewCodexRoute(options);
}

/** For a local seat: opened only once the gateway accepts this machine's key. No model request is made. */
export async function openReviewGeminiRoute(
  connector: Parameters<typeof openReviewClaudeRoute>[0],
  options: ReviewClaudeRouteOptions = {},
): Promise<ReviewGeminiRoute> {
  const gateway = connector.modelGateway;
  if (gateway?.gemini === undefined) return { refusal: "This machine's config has no Gemini gateway route" };
  const held = await seatRefusal(gateway, options);
  if (held !== undefined) return { refusal: held };
  const platform = options.platform ?? process.platform;
  return await new GatewayLaunchRoute({
    ...(platform === "win32" && { windowsPrivacy: options.windowsPrivacy ?? powershellPrivacy() }),
    ports: { gemini: gateway.gemini.port }, clientKeyPath: gateway.clientKeyPath, held: () => seatRefusal(gateway, options),
    routeDirectory: gatewayRouteDirectories(connector.paths.stateRoot).profile, platform,
  }).openLocalReviewGeminiRoute(options);
}

export async function openReviewGeminiKey(
  connector: Parameters<typeof openReviewClaudeRoute>[0],
  options: ReviewClaudeRouteOptions = {},
): Promise<ReviewGeminiKey> {
  const gateway = connector.modelGateway;
  if (gateway?.gemini === undefined) return { refusal: "This machine's config has no Gemini gateway route" };
  const held = await seatRefusal(gateway, options);
  if (held !== undefined) return { refusal: held };
  const platform = options.platform ?? process.platform;
  return await new GatewayLaunchRoute({
    ...(platform === "win32" && { windowsPrivacy: options.windowsPrivacy ?? powershellPrivacy() }),
    ports: { gemini: gateway.gemini.port }, clientKeyPath: gateway.clientKeyPath, held: () => seatRefusal(gateway, options),
    routeDirectory: gatewayRouteDirectories(connector.paths.stateRoot).profile, platform,
  }).openLocalReviewGeminiKey(options);
}

/** Writes nothing: the route directory is never created, so a restarted connector has nothing to adopt. */
export async function openReviewClaudeRoute(
  connector: Readonly<{ modelGateway?: GatewayConfig | undefined; paths: Readonly<{ stateRoot: string }> }>,
  options: ReviewClaudeRouteOptions = {},
): Promise<ReviewClaudeRoute> {
  const gateway = connector.modelGateway;
  if (gateway?.claude === undefined) return { refusal: "This machine's config has no Claude gateway route" };
  const held = await seatRefusal(gateway, options);
  if (held !== undefined) return { refusal: held };
  const platform = options.platform ?? process.platform;
  return await new GatewayLaunchRoute({
    ...(platform === "win32" && { windowsPrivacy: options.windowsPrivacy ?? powershellPrivacy() }),
    ports: { claude: gateway.claude.port }, clientKeyPath: gateway.clientKeyPath, claudeCaCertPath: gateway.claude.caCertPath, held: () => seatRefusal(gateway, options),
    routeDirectory: gatewayRouteDirectories(connector.paths.stateRoot).profile, platform,
  }).openReviewClaudeRoute(options);
}

/** A seat on a gateway machine asks the operator's record first; a member's way goes through the relay. */
async function seatRefusal(gateway: GatewayConfig, { environment, held }: ReviewClaudeRouteOptions): Promise<string | undefined> {
  return held?.() ?? (gateway.mode === "gateway" ? await readGatewayRefusal(environment) : undefined);
}

const GEMINI_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["darwin", "linux", "win32"]);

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
  /** Running paid Codex agents hold this number, so no other is ever used in its place. */
  paidCodexIngressPortPath?: string;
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
  paidConversationsPath?: string;
  clock?: RelayClock;
  /** Why no port to the gateway may open now, or undefined. Asked right before each port opens. */
  held?: () => string | undefined | Promise<string | undefined>;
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
  private paidCodexIngress: Promise<LaneIngress> | undefined;
  private geminiUpstreamIsOurs = false;
  private geminiPort: number | undefined;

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

  /** A paid Codex key is part of its route, so a start cannot take another account's. */
  private routeRevision(kind: SupportedAgentKind, credential: string, account: LaunchAccount = null): ManagedRoute {
    const paid = kind === "codex" ? account ?? undefined : undefined;
    const gateway = kind === "gemini" ? "Gemini gateway" : kind === "muse" ? "Muse gateway" : GATEWAY_ROUTE_LABEL;
    return { label: paid === undefined ? gateway : `${PAID_KEY_PREFIX}${paid}`,
      revision: createHmac("sha256", this.revisionKey).update(JSON.stringify(paid === undefined ? [kind, credential] : [kind, credential, paid])).digest("hex") };
  }

  /** Read through the paid port, the way a start on the key reaches it. */
  public async readPaidModel(name: string, model: string, signal: AbortSignal): Promise<AgentPaidModelReadResult> {
    // Judged here as a launch judges it: the port serves no key it has not judged.
    const key = this.readKey(this.gatewayOptions.clientKeyPath);
    const problem = key.kind !== "read" ? key.reason : await this.windowsKeyIsPrivate(key.identity) ? undefined : "gateway-key-unsafe";
    if (key.kind !== "read" || problem !== undefined) return this.unreadablePaidModels(String(problem));
    try {
      const { port } = await this.openPaidCodexIngress();
      if (!(await paidModelIds(port, name, signal)).includes(paidModel(name, model))) return { answer: "not-served" };
    } catch (error: unknown) {
      return this.unreadablePaidModels(errorReason(error));
    }
    return { answer: "served", route: this.routeRevision("codex", key.key, name) };
  }

  private unreadablePaidModels(reason: string): AgentPaidModelReadResult {
    this.gatewayOptions.onDiagnostic?.(`model gateway: the paid model list is unreadable (${reason})`);
    return { answer: "unreadable" };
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
  protected override adopt(path: string): "retire" | ((removed?: boolean) => void) | undefined {
    const env = settingsEnv(path);
    if (env === undefined) return undefined;
    if (carriesKey(env)) return "retire";
    const port = Number(typeof env["HTTPS_PROXY"] === "string" ? new URL(env["HTTPS_PROXY"]).port : Number.NaN);
    const upstreamPort = this.gatewayOptions.ports.claude;
    if (!Number.isInteger(port) || port <= 0 || upstreamPort === undefined) return undefined;
    let paid: PaidPort | undefined;
    // Reopened without its key, the port would bill the subscriptions.
    try {
      paid = settingsPaid(path);
      if (paid !== undefined && this.gatewayOptions.paidConversationsPath !== undefined) writePaidHook(this.gatewayOptions.paidConversationsPath);
    } catch (error: unknown) {
      this.gatewayOptions.onDiagnostic?.(`model gateway: a paid Claude lane's proxy port stays closed (${error instanceof Error ? error.message : String(error)})`);
      return undefined;
    }
    let ingress: LaneIngress | undefined;
    let removed = false;
    this.reopening.push(this.openIngress(upstreamPort, port, undefined, paid).then((opened) => {
      if (removed) return opened.close();
      ingress = opened;
    }, () => this.gatewayOptions.onDiagnostic?.("model gateway: a running Claude lane's proxy port could not be reopened")));
    return (gone) => {
      removed = true;
      ingress?.close();
      if (gone === true) removeMarker(paid);
    };
  }

  /** On Windows this reports the last ACL verdict for the key file as it is now, and rechecks a changed file. */
  public report(kind: SupportedAgentKind): LaunchRoute {
    if (kind === "muse") {
      const problem = this.museProblem();
      return problem === undefined ? { route: "configured", label: "Muse gateway" } : { route: "unusable", reason: problem };
    }
    const reason = this.unusable(kind) ?? this.cachedWindowsKeyReason()
      ?? (kind === "gemini" ? this.geminiRouteProblem() ?? this.geminiAgyProblem() ?? this.geminiRestoreProblem() : undefined);
    return reason === undefined ? { route: "configured", label: kind === "gemini" ? "Gemini gateway" : GATEWAY_ROUTE_LABEL } : { route: "unusable", reason };
  }

  public async launchArgs(
    account: LaunchAccount, kind: SupportedAgentKind, paneId: string, workingDirectory?: string, profileSettings?: Readonly<Record<string, unknown>>, managed?: boolean,
    extraSettings?: Readonly<Record<string, unknown>>,
  ): Promise<LaunchRouteOutcome> {
    const refuse = (reason: LaunchRouteUnusableReason): LaunchRouteOutcome => ({ accepted: false, reason: `the ${kind} launch route is unusable: ${reason}` });
    if (kind === "gemini") return this.geminiLaunchArgs();
    if (kind === "muse") return this.museLaunchArgs();
    // A paid Codex key is in the Gemini balancer, so that route carries it.
    const balancer = kind === "codex" && account !== null ? "gemini" : kind;
    const port = this.gatewayOptions.ports[balancer];
    const unusable = this.unusable(balancer);
    if (port === undefined || unusable !== undefined) return refuse(unusable ?? "missing-route-key");
    const key = this.readKey(this.gatewayOptions.clientKeyPath);
    if (key.kind !== "read") return refuse(key.reason);
    if (!await this.windowsKeyIsPrivate(key.identity)) return refuse("gateway-key-unsafe");
    const routeField = (credential: string) => managed === true ? { managedRoute: this.routeRevision(kind, credential, account) } : {};
    if (kind === "codex") {
      const flags = await this.codexLaneFlags(account);
      return flags === undefined ? refuse("route-target-unreadable") : { accepted: true, flags, ...routeField(key.key) };
    }
    const outcome = await this.claudeLaneLaunch(port, account, paneId, profileSettings, refuse, extraSettings);
    return outcome.accepted ? { ...outcome, ...routeField(key.key) } : outcome;
  }

  private async claudeLaneLaunch(
    port: number, account: LaunchAccount, paneId: string, profileSettings: Readonly<Record<string, unknown>> | undefined,
    refuse: (reason: LaunchRouteUnusableReason) => LaunchRouteOutcome,
    extraSettings?: Readonly<Record<string, unknown>>,
  ): Promise<LaunchRouteOutcome> {
    if (!await this.ensurePrivateDirectory()) return refuse("route-target-unreadable");
    const file = this.settingsName(paneId);
    const paid = account === null ? undefined : { key: account, marker: join(`${this.gatewayOptions.routeDirectory}.ran`, file) };
    const folder = this.gatewayOptions.paidConversationsPath;
    if (paid !== undefined && folder === undefined) return refuse("route-target-invalid");
    let ingress: LaneIngress;
    let paidFields = {};
    try {
      if (paid !== undefined) paidFields = paidSettings(folder!, paid);
      ingress = await this.openIngress(port, undefined, undefined, paid);
    } catch (error: unknown) {
      this.gatewayOptions.onDiagnostic?.(`model gateway: no lane port (${errorReason(error)})`);
      return error instanceof HeldPort ? { accepted: false, reason: error.message } : refuse("route-target-unreadable");
    }
    const settings = { ...mergeClaudeExtraSettings(profileSettings, extraSettings), ...this.claudeSettings(ingress.port), ...paidFields };
    let name: string | undefined;
    try {
      name = this.writeSettingsFile(paneId, settings, (gone) => {
        ingress.close();
        if (gone === true) removeMarker(paid);
      }, file);
    } finally {
      if (name === undefined) ingress.close();
    }
    if (name === undefined) return refuse("route-target-invalid");
    const outcome = await this.settingsOutcome(name, profileSettings === undefined ? undefined : settings);
    if (outcome === undefined) return refuse("route-target-unreadable");
    return { ...outcome, ...(paid === undefined ? {} : { resumesRecorded: () => leaveMarker(paid.marker) }) };
  }

  private async codexLaneFlags(account: LaunchAccount): Promise<readonly string[] | undefined> {
    try {
      return account === null ? this.codexFlags((await this.openCodexIngress()).port)
        : toFlags(codexPaidProviderSettings((await this.openPaidCodexIngress()).port, account));
    } catch (error: unknown) {
      this.gatewayOptions.onDiagnostic?.(`model gateway: no Codex port (${errorReason(error)})`);
      return undefined;
    }
  }

  private geminiRouteProblem(): LaunchRouteUnusableReason | undefined {
    if (!GEMINI_PLATFORMS.has(this.gatewayPlatform)) return "gemini-marked-platform-unsupported";
    return this.geminiBaseUrl === undefined ? "route-target-unreadable" : undefined;
  }

  /** Muse's paths go through this machine's Gemini port, with the same client key. */
  private museProblem(): LaunchRouteUnusableReason | undefined {
    return this.unusable("gemini") ?? this.cachedWindowsKeyReason() ?? this.geminiRouteProblem() ?? this.geminiRestoreProblem();
  }

  private async museLaunchArgs(): Promise<LaunchRouteOutcome> {
    const local = await this.geminiLocalRefusal(undefined, "muse");
    if (local !== undefined) return local;
    const refuse = (reason: GeminiGatewayRefusalReason) => this.refuseGemini(reason, undefined, "muse");
    const key = this.readKey(this.gatewayOptions.clientKeyPath);
    if (key.kind === "read" && !await this.windowsKeyIsPrivate(key.identity)) return refuse("gateway-key-unsafe");
    const baseUrl = this.geminiBaseUrl;
    const route = this.managedRoute("muse");
    if (baseUrl === undefined) return refuse("port-not-ready");
    if (route === undefined) return refuse("gateway-key-unsafe");
    const muse = museLaunch(baseUrl);
    return { accepted: true, flags: muse.flags, muse, managedRoute: route,
      verify: async () => {
        const restore = await this.geminiRestoreRefusal();
        // The record can hold the gateways before their ports have closed.
        const held = await this.gatewayOptions.held?.() === undefined ? undefined : "gateway-unreachable" as const;
        const problem = held ?? restore ?? this.unusable("gemini") ?? (baseUrl !== this.geminiBaseUrl ? "port-not-ready" as const : undefined)
          ?? (sameManagedRoute(this.managedRoute("muse"), route) ? undefined : "route-changed" as const);
        return problem === undefined ? undefined : this.refusedAtLaunch(problem, "muse");
      } };
  }

  private geminiAgyProblem(): "agy-never-opened" | "agy-unregistered" | undefined {
    const agy = this.gatewayOptions.agyProblem?.();
    return agy === undefined ? undefined : agy === "never-opened" ? "agy-never-opened" : "agy-unregistered";
  }

  private geminiRestoreProblem(): LaunchRouteUnusableReason | undefined {
    const gate = this.gatewayOptions.geminiRestoreGate;
    return gate === undefined ? "herdr-config-unverified" : gate.report();
  }

  /** What this machine itself can refuse a Gemini or Muse start for; only the port check waits for the connector. */
  public async geminiLocalRefusal(waitForPort?: () => Promise<void>, kind: "gemini" | "muse" = "gemini"): Promise<LaunchRouteOutcome | undefined> {
    const refuse = (reason: GeminiGatewayRefusalReason) => this.refuseGemini(reason, undefined, kind);
    if (!GEMINI_PLATFORMS.has(this.gatewayPlatform)) return refuse("gemini-marked-platform-unsupported");
    const agy = kind === "gemini" ? this.geminiAgyProblem() : undefined;
    if (agy !== undefined) return refuse(agy);
    const unusable = this.unusable("gemini");
    if (unusable !== undefined) return refuse(unusable);
    // Herdr resumes agy and Muse by itself, and would do it without the gateway's settings.
    const restore = await this.geminiRestoreRefusal();
    if (restore !== undefined) return refuse(restore);
    await waitForPort?.();
    return this.geminiBaseUrl === undefined ? refuse("port-not-ready") : undefined;
  }

  private async geminiRestoreRefusal(): Promise<GeminiGatewayRefusalReason | undefined> {
    const gate = this.gatewayOptions.geminiRestoreGate;
    if (gate === undefined) return "herdr-config-unverified";
    const restore = await gate.verify();
    return restore === undefined ? undefined : this.restoreRefusal(restore);
  }

  public refuseGemini(reason: GeminiGatewayRefusalReason, detail?: string, kind: "gemini" | "muse" = "gemini"): LaunchRouteOutcome {
    const name = kind === "muse" ? "Muse" : "Gemini";
    this.gatewayOptions.onDiagnostic?.(`${name} gateway start refused: ${reason}${detail === undefined ? "" : ` (${detail})`}`);
    return geminiRefusal(reason, kind);
  }

  private async geminiLaunchArgs(): Promise<LaunchRouteOutcome> {
    const local = await this.geminiLocalRefusal();
    if (local !== undefined) return local;
    const gate = this.gatewayOptions.geminiRestoreGate!;
    const baseUrl = this.geminiBaseUrl;
    const route = this.managedRoute("gemini");
    if (baseUrl === undefined) return this.refuseGemini("port-not-ready");
    if (route === undefined) return this.refuseGemini("gateway-key-unsafe");
    const root = await this.geminiSettingsRoot();
    if (root === undefined) return this.refuseGemini("route-target-unreadable");
    const settings = join(root, "agy-gateway-settings.json");
    if (!writeFileDurably(settings, GEMINI_GATEWAY_SETTINGS, 0o600).written) return this.refuseGemini("route-target-unreadable");
    return { accepted: true, flags: ["--no-server", "--settings", settings], managedRoute: route, childEnv: geminiChildEnvironment(baseUrl),
      ...(this.gatewayPlatform === "win32" ? { launchRoot: root } : {}),
      verify: async () => {
        const restore = await gate.verify();
        const problem = (restore === undefined ? undefined : this.restoreRefusal(restore)) ?? this.unusable("gemini") ?? this.geminiRouteProblem()
          ?? (baseUrl !== this.geminiBaseUrl ? "route-target-unreadable" : undefined);
        if (problem !== undefined) return this.refusedAtLaunch(problem);
        if (!sameManagedRoute(this.managedRoute("gemini"), route)) return this.refusedAtLaunch("route-changed");
        return await this.geminiSettingsIntact(settings) ? undefined : this.refusedAtLaunch("route-target-invalid");
      } };
  }

  /** On Windows the settings sit in the folder the launcher protects, never among the recovered routes. */
  private async geminiSettingsRoot(): Promise<string | undefined> {
    const stateRoot = dirname(this.gatewayOptions.routeDirectory);
    if (this.gatewayPlatform !== "win32") return stateRoot;
    const privacy = this.gatewayOptions.windowsPrivacy;
    return privacy === undefined ? undefined : await protectGeminiLaunchRoot(stateRoot, privacy);
  }

  private async geminiSettingsIntact(settings: string): Promise<boolean> {
    try {
      const file = lstatSync(settings);
      if (!file.isFile() || file.nlink !== 1 || file.size !== GEMINI_GATEWAY_SETTINGS.length
        || readFileSync(settings, "utf8") !== GEMINI_GATEWAY_SETTINGS) return false;
      // Windows has no owner or mode bits to read; the access list answers both.
      return this.gatewayPlatform === "win32" ? await this.gatewayOptions.windowsPrivacy?.fileIsPrivate(settings) === true
        : file.uid === process.getuid?.() && (file.mode & 0o777) === 0o600;
    } catch (error: unknown) {
      // A missing or replaced file cannot supply the provider setting.
      this.gatewayOptions.onDiagnostic?.(`Gemini gateway settings could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown"})`);
      return false;
    }
  }

  /** The gate's own code also covers a check that could not be made, which a person must not read as restore being on. */
  private restoreRefusal(reason: "herdr-config-unverified" | "herdr-native-restore-unverified") {
    return reason === "herdr-native-restore-unverified" && this.gatewayOptions.geminiRestoreGate?.restoring !== true
      ? "herdr-config-unverified" : reason;
  }

  private refusedAtLaunch(reason: GeminiGatewayRefusalReason,
    kind: "gemini" | "muse" = "gemini"): (typeof GEMINI_GATEWAY_REFUSALS | typeof MUSE_GATEWAY_REFUSALS)[GeminiGatewayRefusalReason] {
    this.gatewayOptions.onDiagnostic?.(`${kind === "muse" ? "Muse" : "Gemini"} gateway start refused: ${reason}`);
    return (kind === "muse" ? MUSE_GATEWAY_REFUSALS : GEMINI_GATEWAY_REFUSALS)[reason];
  }

  /** The key is read on every model request, so a replaced or unsafe key file takes effect at once. */
  private readonly ingressKey = (): string | undefined => {
    const current = this.readKey(this.gatewayOptions.clientKeyPath);
    return current.kind === "read" && this.cachedWindowsKeyReason() === undefined ? current.key : undefined;
  };

  private async openIngress(upstreamPort: number, port?: number, onUnreachable?: () => void, paid?: PaidPort): Promise<LaneIngress> {
    return await this.openPort({ upstreamPort, ...(port === undefined ? {} : { port }), readKey: this.ingressKey,
      ...(paid === undefined ? {} : { row: `${PAID_KEY_PREFIX}${paid.key}`, marker: paid.marker }),
      ...(this.gatewayOptions.clock === undefined ? {} : { clock: this.gatewayOptions.clock }),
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

  /**
   * On a member the connector itself now holds the Gemini port, so its relay answers there. On the gateway machine the
   * balancer holds it and nothing checks that, as with that machine's Claude and Codex ports.
   */
  public geminiUpstreamBound(): void {
    this.geminiUpstreamIsOurs = true;
  }

  /** One listener for every paid Codex lane, on the number its file holds or not at all. */
  public openPaidCodexIngress(): Promise<LaneIngress> {
    const upstreamPort = this.gatewayOptions.ports.gemini;
    const portPath = this.gatewayOptions.paidCodexIngressPortPath;
    if (upstreamPort === undefined || portPath === undefined) return Promise.reject(new Error("no paid Codex port"));
    if (!this.geminiUpstreamIsOurs) return Promise.reject(new Error("this machine's Gemini port is not bound"));
    this.paidCodexIngress ??= this.listenRemembered("paid Codex", { upstreamPort, protocol: "paid-codex", readKey: this.ingressKey }, portPath, true)
      .catch((error: unknown) => {
        this.paidCodexIngress = undefined;
        throw error;
      });
    return this.paidCodexIngress;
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
    const reply = await codexLbProbe(target.upstreamPort, target.key, options.timeoutMs, options.signal, options.clock);
    if (options.signal?.aborted) return { refusal: CODEX_ROUTE_STOPPED };
    if (typeof reply !== "number" || reply < 200 || reply >= 300) return catalogRefusal("Codex", reply, CODEX_ROUTE_STOPPED);
    return await this.openCodexReviewListener(target.upstreamPort);
  }

  public async openLocalReviewGeminiRoute(options: ReviewClaudeRouteOptions = {}): Promise<ReviewGeminiRoute> {
    const accepted = await this.openLocalReviewGeminiKey(options);
    if ("refusal" in accepted) return accepted;
    try {
      const ingress = await this.openPort({ upstreamPort: accepted.port, protocol: "gemini", readKey: this.ingressKey });
      return { env: geminiChildEnvironment(`http://127.0.0.1:${ingress.port}`).set, release: ingress.close };
    } catch (error: unknown) {
      return { refusal: listenerRefusal(error) };
    }
  }

  public async openLocalReviewGeminiKey(options: ReviewClaudeRouteOptions = {}): Promise<ReviewGeminiKey> {
    const upstreamPort = this.gatewayOptions.ports.gemini;
    if (await this.reviewKeyFileIsUnsafe()) return { refusal: UNSAFE_REVIEW_KEY };
    const unusable = this.unusable("gemini");
    if (upstreamPort === undefined || unusable !== undefined) {
      return { refusal: `The pool route is unusable: ${unusable ?? "missing-route-key"}` };
    }
    const key = this.ingressKey();
    if (key === undefined) return { refusal: UNSAFE_REVIEW_KEY };
    const reply = await geminiProbe(upstreamPort, key, options.timeoutMs, options.signal, options.clock);
    if (options.signal?.aborted) return { refusal: CLAUDE_ROUTE_STOPPED };
    if (typeof reply !== "number" || reply < 200 || reply >= 300) return catalogRefusal("Gemini", reply, CLAUDE_ROUTE_STOPPED);
    // The seat calls the port itself, so this is the last step that can refuse it.
    const held = await this.gatewayOptions.held?.();
    return held === undefined ? { port: upstreamPort, key } : { refusal: held };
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
      const ingress = await this.openPort({ upstreamPort, protocol: "codex", readKey: this.ingressKey });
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
    const reply = await teamClaudeTunnel(ingress.port, env.ANTHROPIC_AUTH_TOKEN, options.timeoutMs, options.signal, options.clock);
    if (reply === 200) return { env, release: ingress.close };
    ingress.close();
    if (reply === "aborted" || options.signal?.aborted) return { refusal: CLAUDE_ROUTE_STOPPED };
    if (unreachable) return { refusal: "This machine's gateway listener is not reachable", retryable: true };
    return reply === "timeout" || reply === "closed"
      ? { refusal: tunnelRefusal(reply), retryable: true }
      : { refusal: tunnelRefusal(reply) };
  }

  /** A review route judges the file before it reads the key in it. */
  private async reviewKeyFileIsUnsafe(): Promise<boolean> {
    const identity = clientKeyIdentity(this.gatewayOptions.clientKeyPath);
    return identity !== undefined && !await this.windowsKeyIsPrivate(identity);
  }

  /** Every port to the gateway opens here, so a start that lost the race with a closing is refused. */
  private async openPort(options: LaneIngressOptions): Promise<LaneIngress> {
    const held = await this.gatewayOptions.held?.();
    if (held !== undefined) throw new HeldPort(held);
    return await openLaneIngress(options);
  }

  /** A saved number is reused, so a program that outlived a connector restart keeps its route. */
  private async listenRemembered(
    name: "Claude" | "Codex" | "Gemini" | "paid Codex", options: Omit<LaneIngressOptions, "port">, portPath: string | undefined,
    onlySaved = false,
  ): Promise<LaneIngress> {
    const remembered = portPath === undefined ? undefined : rememberedPort(portPath);
    if (onlySaved && remembered === undefined && portPath !== undefined && existsSync(portPath)) {
      throw new Error(`The ${name} port file cannot be read`);
    }
    let ingress: LaneIngress;
    try {
      ingress = await this.openPort({ ...options, ...(remembered === undefined ? {} : { port: remembered }) });
    } catch (error: unknown) {
      if (remembered === undefined || onlySaved) throw error;
      this.gatewayOptions.onDiagnostic?.(`${name} ingress could not reopen its saved port (${errorCode(error)})`);
      ingress = await this.openPort(options);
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
    for (const opening of [this.codexIngress, this.claudeIngress, this.paidCodexIngress]) void opening?.then((ingress) => ingress.close(), () => undefined);
    this.codexIngress = undefined;
    this.claudeIngress = undefined;
    this.paidCodexIngress = undefined;
    this.geminiUpstreamIsOurs = false;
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
    return toFlags(codexProviderSettings(ingressPort));
  }
}

function toFlags(settings: readonly (readonly [string, string])[]): string[] {
  return settings.flatMap(([key, value]) => ["-c", `${key}=${value}`]);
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

/** The code, or the words of an error made here, which has none. */
function errorReason(error: unknown): string {
  const code = errorCode(error);
  return code === "unknown" && error instanceof Error ? error.message : code;
}

class HeldPort extends Error {}

function listenerRefusal(error: unknown): string {
  if (error instanceof HeldPort) return error.message;
  const code = errorCode(error);
  return `The pool listener could not open (${code})`;
}

function tunnelRefusal(reply: TunnelReply): string {
  if (reply === "timeout") return "The gateway gave no answer in time";
  if (reply === "aborted") return CLAUDE_ROUTE_STOPPED;
  return reply === "closed" ? "The gateway closed the connection without answering" : `The gateway answered HTTP ${String(reply)}`;
}

function catalogRefusal(name: "Codex" | "Gemini", reply: CatalogReply, stopped: string): ReviewRouteRefusal {
  if (reply === "aborted") return { refusal: stopped };
  if (reply === "timeout" || reply === "closed" || reply === "unreachable") {
    return { refusal: `The ${name} gateway gave no usable answer on its configured port`, retryable: true };
  }
  if (reply === 401) return { refusal: `The ${name} gateway refused this machine's key` };
  if (typeof reply === "number" && reply >= 400 && reply < 500) {
    return { refusal: `The ${name} gateway answered HTTP ${String(reply)}` };
  }
  return { refusal: `The ${name} gateway gave no usable answer on its configured port` };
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


/**
 * The hooks that keep a paid port's marker true and stop a prompt whose session is not on record. Claude
 * runs the command through a POSIX shell; the program's own exit 2 has already said why.
 */
function paidSettings(folder: string, { key, marker }: PaidPort) {
  const program = hookCommand(process.execPath, writePaidHook(folder), folder, key, marker);
  const command = `${program} || { [ $? = 2 ] || echo "Cairn: resume this agent" >&2; exit 2; }`;
  const hooks = [{ hooks: [{ type: "command", command, timeout: PAID_HOOK_TIMEOUT_SECONDS, onFailure: "block" }] }];
  return { [PAID_KEY_SETTING]: key, [PAID_MARKER_SETTING]: marker, disableAllHooks: false, disableAgentView: true,
    hooks: { SessionStart: hooks, UserPromptSubmit: hooks, PreCompact: hooks } };
}

function removeMarker(paid: PaidPort | undefined): void {
  if (paid !== undefined) rmSync(paid.marker, { force: true });
}

function leaveMarker(marker: string): void {
  mkdirSync(dirname(marker), { recursive: true, mode: 0o700 });
  writeFileSync(marker, "");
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

/** The model ids of a clean list. Any other answer throws. */
async function paidModelIds(port: number, name: string, signal: AbortSignal): Promise<readonly unknown[]> {
  return await new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path: `/paid/${name}/v1/models`, agent: false, signal }, (response) => {
      const chunks: Buffer[] = [];
      response.on("error", reject).on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("end", () => {
        // A refusal's text is the port's own and names the cause; the balancer's body never reaches it.
        if (response.statusCode !== 200) return reject(new Error(Buffer.concat(chunks).toString("utf8")));
        try {
          const { data } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { data?: unknown };
          if (!Array.isArray(data)) throw new Error("no data");
          resolve((data as { id?: unknown }[]).map(model => model.id));
        } catch (error: unknown) {
          reject(new Error("unreadable model list", { cause: error }));
        }
      });
    }).on("error", reject).end();
  });
}
