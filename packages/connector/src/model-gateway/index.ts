import type { GatewayRecordGate } from "./record-gate.ts";
import { GEMINI_GATEWAY_ROUTE_LABEL, isNativeGeminiRoute, MODEL_BALANCER_IDS, MUSE_LIMITS_FILE, type AgentPaidModelReadResult, type GeminiGatewayRefusalReason, type ManagedRoutes } from "@cairn/contract/fleet";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { homedir } from "node:os";
import { resolveClaudeHome } from "../transcript/claude/mapping.ts";
import { isGrokAccount, SUPPORTED_AGENT_KINDS, type LaunchRoute, type LaunchRoutes, type SupportedAgentKind } from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { DaemonFeedSource } from "@cairn/contract/fleet";
import { systemClock, type RelayClock } from "@cairn/model-relay";
import { mergeClaudeExtraSettings, type LaunchRouteOutcome } from "../actions/launch-flags.ts";
import { HerdrRestoreGate } from "./herdr-restore-gate.ts";
import type { LaunchRouteTable } from "../launch-routes.ts";
import { describeRefusal } from "./bridge.ts";
import { repairCodexDefault, writeCodexDefault, type CodexDefaultWrite } from "./codex-default.ts";
import { readFleetModeRecord, fleetModeRecordPath } from "../fleet-mode-record.ts";
import { isMissingFileError } from "../trust/shared.ts";
import { BalancerKeyAdmin, type BalancerKeyAdminOptions } from "./balancer-keys.ts";
import { GatewayClientPorts, type ClientPortsOptions } from "./client-ports.ts";
import { readPrivateClientKey } from "./client-key.ts";
import { systemDockerRunner } from "./docker-exec.ts";
import { installedGeminiKeys, installedGeminiManagement, installedMuseReader, readGeminiUpdateRefusal } from "./gemini-keys.ts";
import { createGatewayEndpoints, type GatewayEndpointsPort } from "../uplink/gateway-endpoints.ts";
import { createGatewayPaidKeys, createGatewayProviderKeys, type BalancerKeys } from "../uplink/gateway-provider-keys.ts";
import { createGoogleAccounts, type GoogleAccountsPort } from "../uplink/google-accounts.ts";
import type { createCliproxyGrok } from "@cairn/host-service/cliproxy-grok";
import { machineGatewayKeys, type GatewayKeyActions } from "./key-actions.ts";
import { GatewayStreamPool } from "./gateway-pool.ts";
import { ClaudeSettingsFiles } from "./claude-settings-files.ts";
import { paidConversationsPath, type LaunchAccount } from "../paid-conversations.ts";
import { gatewayRouteDirectories, GatewayLaunchRoute, removeClaudePortFile } from "./launch-route.ts";
import type { AgyProblem } from "../gemini-launch-env.ts";
import { geminiRefusal } from "../gemini-refusal.ts";
import { GEMINI_CATALOG, GEMINI_KEY_REJECTED, GEMINI_NO_UPSTREAM, MUSE_CATALOG, MUSE_KEY_REJECTED, MUSE_NO_UPSTREAM, probeBalancerPort, probeModelCatalog, probeRelayStream, type GatewayReach, type ModelCatalog } from "./probe.ts";
import type { GatewayHealth } from "@cairn/contract/fleet";
import { powershellPrivacy, type WindowsPrivacy } from "./windows-privacy.ts";

type ModelGatewayConfig = NonNullable<NonNullable<CairnConfig["connector"]>["modelGateway"]>;
const GEMINI_INGRESS_RETRY_DELAYS_MS = [0, 250, 500, 1_000];

export type ModelGatewayOptions = Readonly<{
  config: ModelGatewayConfig;
  /** The machine credential's secret, which the relay admits this machine by. */
  secret: string;
  nodeId: string;
  /** connector.codexGatewayImage, which stands beside the modelGateway block. */
  codexImage?: string;
  /** Overrides for the gateway machine's key minting, for tests and the smoke harness. */
  keyAdmin?: Partial<Omit<BalancerKeyAdminOptions, "ports" | "clock" | "keyRecords" | "codexImage">>;
  stateRoot: string;
  installRecordPath?: string;
  claudeHome?: string;
  clock?: RelayClock;
  platform?: NodeJS.Platform;
  geminiRestoreGate?: HerdrRestoreGate;
  agyProblem?: () => AgyProblem | undefined;
  windowsPrivacy?: WindowsPrivacy;
  /** A gateway machine's reading of the operator's record; a member has none. */
  recordGate?: GatewayRecordGate;
  onDiagnostic: (message: string) => void;
}>;

const claudeIngressPortPath = (stateRoot: string): string => join(stateRoot, "claude-ingress-port");

/** Runs before the gateway starts, so a start that fails, or a config with no gateway at all, leaves no old port file. */
export function dropClaudePortWithoutClaude(config: Readonly<{ claude?: unknown }> | undefined, stateRoot: string, onDiagnostic: (message: string) => void): void {
  if (config?.claude === undefined) removeClaudePortFile(claudeIngressPortPath(stateRoot), onDiagnostic);
}

type RecordedCodexDefault = Readonly<{ nodeId: string; installRecordPath?: string | undefined; onDiagnostic: (message: string) => void }>;

/** Changes the block in the Codex config that this member's own install record names; never fails a start. */
async function onRecordedCodexDefault({ installRecordPath, nodeId, onDiagnostic }: RecordedCodexDefault,
  change: (configPath: string) => Promise<CodexDefaultWrite>): Promise<void> {
  try {
    const path = installRecordPath ?? resolveHostInstallPaths({ ...process.env, HOME: process.env.HOME ?? homedir() }, nodeId).recordPath;
    const record = JSON.parse(await readFile(path, "utf8")) as { member?: { nodeId?: unknown }; codexDefaultConfig?: unknown };
    if (record.member?.nodeId !== nodeId || typeof record.codexDefaultConfig !== "string") return;
    const changed = await change(record.codexDefaultConfig);
    if (typeof changed === "object") onDiagnostic(`model gateway: Codex's gateway block was not changed, ${"failed" in changed ? changed.failed : changed.skipped}`);
  } catch (error: unknown) {
    if (!isMissingFileError(error)) onDiagnostic(`model gateway: Codex's gateway block could not be checked: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Takes the block out once Codex has no gateway: the config names none, or the fleet uses own logins.
 * A port that only fails to open keeps the block, so Codex names the gateway instead of changing account.
 */
export async function dropCodexDefaultWithoutGateway(options: RecordedCodexDefault & Readonly<{
  codex: object | undefined; stateRoot: string;
}>): Promise<void> {
  const mode = readFleetModeRecord(fleetModeRecordPath(options.stateRoot));
  if (options.codex !== undefined && !(mode.kind === "record" && mode.record.mode === "own-logins")) return;
  await onRecordedCodexDefault(options, (path) => writeCodexDefault(path, undefined));
}

/**
 * This machine's part in the model gateway: in client mode the loopback ports, in gateway mode the
 * pool serving the balancers, and in both the route spawned agents take. Nothing runs until
 * `start`, which the connector calls only once it holds the node lock.
 */
export class ModelGateway {
  public readonly route: GatewayLaunchRoute;
  public readonly keys: GatewayKeyActions;
  public readonly endpoints: GatewayEndpointsPort | undefined;
  public readonly geminiUpdateRefusal: ((signal: AbortSignal) => ReturnType<typeof readGeminiUpdateRefusal>) | undefined;
  public readonly providerKeys: BalancerKeys | undefined;
  public readonly googleAccounts: GoogleAccountsPort | undefined;
  public readonly grokAccounts: Readonly<{ open(signal: AbortSignal): Promise<ReturnType<typeof createCliproxyGrok> | undefined> }> | undefined;
  private readonly options: ModelGatewayOptions;
  private clientPorts: GatewayClientPorts | undefined;
  private geminiClientPort: GatewayClientPorts | undefined;
  private geminiStartup: AbortController | undefined;
  private geminiReady: Promise<void> | undefined;
  private pool: GatewayStreamPool | undefined;
  private readonly geminiRestoreGate: HerdrRestoreGate | undefined;
  private readonly recordGate: GatewayRecordGate | undefined;

  public constructor(options: ModelGatewayOptions) {
    this.options = options;
    this.recordGate = options.recordGate;
    const config = options.config;
    const platform = options.platform ?? process.platform;
    const windowsPrivacy = platform === "win32" ? options.windowsPrivacy ?? powershellPrivacy() : undefined;
    const directories = gatewayRouteDirectories(options.stateRoot);
    if (config.gemini !== undefined) this.geminiRestoreGate = options.geminiRestoreGate ?? new HerdrRestoreGate(() => undefined, () => Promise.resolve({ problem: "no Herdr binding" }));
    this.route = new GatewayLaunchRoute({
      platform,
      ...(options.claudeHome === undefined ? {} : { claudeHome: options.claudeHome }),
      ...(windowsPrivacy === undefined ? {} : { windowsPrivacy }),
      ports: this.ports(),
      clientKeyPath: config.clientKeyPath,
      ...(config.claude === undefined ? {} : { claudeCaCertPath: config.claude.caCertPath }),
      routeDirectory: directories.connector,
      paidConversationsPath: paidConversationsPath(options.stateRoot),
      retireKeyedIn: [directories.profile],
      codexIngressPortPath: join(options.stateRoot, "codex-ingress-port"),
      ...(config.claude === undefined ? {} : { claudeIngressPortPath: claudeIngressPortPath(options.stateRoot) }),
      ...(config.gemini === undefined ? {} : { geminiIngressPortPath: join(options.stateRoot, "gemini-ingress-port"),
        paidCodexIngressPortPath: join(options.stateRoot, "paid-codex-ingress-port") }),
      ...(this.geminiRestoreGate === undefined ? {} : { geminiRestoreGate: this.geminiRestoreGate }),
      ...(options.agyProblem === undefined ? {} : { agyProblem: options.agyProblem }),
      ...(this.recordGate === undefined ? {} : { held: () => this.held() }),
      onDiagnostic: options.onDiagnostic,
    });
    const docker = options.keyAdmin?.docker ?? systemDockerRunner(platform, config.dockerHost);
    const recordPath = options.installRecordPath ??
      (() => resolveHostInstallPaths({ ...process.env, HOME: process.env.HOME ?? homedir() }, options.nodeId).recordPath);
    if (config.mode === "gateway" && config.gemini !== undefined) {
      this.geminiUpdateRefusal = signal => readGeminiUpdateRefusal(recordPath, signal);
      this.endpoints = createGatewayEndpoints({ open: installedGeminiManagement(docker, recordPath), onDiagnostic: options.onDiagnostic });
      const keyStore = { open: installedGeminiManagement(docker, recordPath), onDiagnostic: options.onDiagnostic };
      this.grokAccounts = { open: async signal => {
        const manage = await keyStore.open(signal, () => 15_000);
        if (manage === undefined) return undefined;
        return (await import("@cairn/host-service/cliproxy-grok")).createCliproxyGrok(manage);
      } };
      let museUsage: Promise<NonNullable<GoogleAccountsPort["museUsage"]>> | undefined;
      this.googleAccounts = createGoogleAccounts({ ...keyStore, limits: { path: join(options.stateRoot, "google-limits.json") },
        museUsage: async (signal, remainingMs) => (await (museUsage ??= import("../uplink/muse-limits.ts").then(({ createMuseLimits }) =>
          createMuseLimits(join(options.stateRoot, MUSE_LIMITS_FILE), installedMuseReader(recordPath, config.dockerHost), options.onDiagnostic))))(signal, remainingMs),
      });
      this.providerKeys = { gemini: createGatewayProviderKeys(keyStore), codex: createGatewayPaidKeys(keyStore) };
    }
    this.keys = machineGatewayKeys({
      nodeId: options.nodeId,
      clientKeyPath: config.clientKeyPath,
      write: { platform, ...(windowsPrivacy === undefined ? {} : { windowsPrivacy }) },
      ...(config.mode === "gateway"
        ? {
            admin: new BalancerKeyAdmin({
              docker,
              findGemini: installedGeminiKeys(docker, recordPath),
              onDiagnostic: options.onDiagnostic,
              keyRecords: { path: join(options.stateRoot, "gateway-keys", "keys.json"), platform,
                ...(windowsPrivacy === undefined ? {} : { windowsPrivacy }) },
              ...options.keyAdmin,
              ...(options.codexImage === undefined ? {} : { codexImage: options.codexImage }),
              ports: this.ports(),
              clock: options.clock ?? systemClock,
            }),
          }
        : {}),
    });
  }

  /** Why this machine's agents and seats get nothing of the gateways now; always undefined on a member. */
  public held(): string | undefined {
    return this.recordGate?.held();
  }

  /**
   * Starts what the operator's record lets this machine run, and follows its changes. Without a gate, which
   * is every member, it is `start`.
   */
  public async startRecorded(signal?: AbortSignal): Promise<void> {
    const gate = this.recordGate;
    if (gate === undefined) {
      await this.start(signal);
      return;
    }
    await gate.start(async (access) => {
      await this.close();
      if (access.kind === "serves") await this.start(signal);
      else if (access.kind === "relay-check") this.startPorts(true);
    });
  }

  /** The host's word on who carries the gateways, at each new contact. */
  public heard(announced: Readonly<{ gatewayNodeId: string; recorded?: Readonly<{ number: number }> | undefined }> | undefined): void {
    void this.recordGate?.heard(announced?.gatewayNodeId, announced?.recorded?.number);
  }

  /** Settings files are kept at stop, so running agents get their proxy ports back on restart. */
  public async start(signal?: AbortSignal): Promise<{ geminiReady: Promise<void> }> {
    signal?.throwIfAborted();
    this.route.recover();
    await this.route.prepare();
    signal?.throwIfAborted();
    this.startPorts();
    if (this.clientPorts !== undefined) await this.clientPorts.start(signal);
    if (this.options.config.codex !== undefined) await this.moveCodexDefault((await this.route.openCodexIngress()).port);
    try {
      await this.route.openClaudeIngress();
    } catch (error: unknown) {
      this.options.onDiagnostic(`model gateway: the Claude port for programs started by hand is unavailable: ${error instanceof Error ? error.message : "unknown"}`);
    }
    signal?.throwIfAborted();
    const startup = new AbortController();
    this.geminiStartup = startup;
    this.geminiReady = this.startGemini(signal === undefined ? startup.signal : AbortSignal.any([signal, startup.signal]));
    return { geminiReady: this.geminiReady };
  }

  public async readPaidModel(name: string, model: string, waitMs: number, signal: AbortSignal): Promise<AgentPaidModelReadResult> {
    await this.waitForGeminiPort(waitMs);
    return await this.route.readPaidModel(name, model, signal);
  }

  /** A start that arrives while the connector starts waits for the Gemini port, never past its own budget. */
  public async waitForGeminiPort(waitMs: number): Promise<void> {
    if (this.route.geminiBaseUrl !== undefined || this.geminiReady === undefined || waitMs <= 0) return;
    const clock = this.options.clock ?? systemClock;
    const expired = Promise.withResolvers<void>();
    const timer = clock.setTimeout(expired.resolve, waitMs);
    try { await Promise.race([this.geminiReady, expired.promise]); }
    finally { clock.clearTimeout(timer); }
  }

  /** Keeps a member install's block on this port and release. */
  private async moveCodexDefault(port: number): Promise<void> {
    // Whatever moved the connector service to this release, the block follows it.
    const entry = fileURLToPath(new URL("../../../cli/dist/bin.js", import.meta.url));
    await onRecordedCodexDefault(this.options, (path) => repairCodexDefault(path, { port, node: process.execPath, entry }));
  }

  private async startGemini(signal: AbortSignal): Promise<void> {
    if (this.options.config.gemini === undefined) return;
    try {
      await this.geminiClientPort?.start(signal);
    } catch {
      if (!signal.aborted) this.options.onDiagnostic("Gemini relay client port unavailable");
      return;
    }
    if (signal.aborted) return;
    await this.openPaidCodexPort();
    const clock = this.options.clock ?? systemClock;
    for (const delay of GEMINI_INGRESS_RETRY_DELAYS_MS) {
      if (signal.aborted) return;
      if (delay !== 0) await waitForGeminiRetry(clock, delay, signal);
      if (signal.aborted) return;
      await this.route.startGeminiIngress(signal);
      if (this.route.geminiBaseUrl !== undefined) return;
    }
  }

  /** On a member only once its Gemini port is bound: a program that holds it would be sent this machine's key. */
  private async openPaidCodexPort(): Promise<void> {
    this.route.geminiUpstreamBound();
    try {
      await this.route.openPaidCodexIngress();
    } catch (error: unknown) {
      this.options.onDiagnostic(`model gateway: the paid Codex port is unavailable: ${error instanceof Error ? error.message : "unknown"}`);
    }
  }

  public daemonGenerationChanged(generation: number | undefined): void {
    this.geminiRestoreGate?.generationChanged(generation);
  }

  public async stop(): Promise<void> {
    await this.recordGate?.stop();
    await this.close();
  }

  private async close(): Promise<void> {
    this.geminiStartup?.abort();
    this.route.stop();
    await Promise.all([this.pool?.stop(), this.clientPorts?.stop(), this.geminiClientPort?.stop()]);
  }

  /**
   * Checks every hop this machine's agents of `kind` take to the balancer, sending no model request.
   * `reachOnly` asks whether the balancer answers, without asking it for Gemini's models.
   */
  public async probe(kind: SupportedAgentKind, waitMs: number, reachOnly = false): Promise<GatewayReach> {
    const held = this.held();
    if (held !== undefined) return { reachable: false, hop: "balancer", detail: held };
    const { config, secret } = this.options;
    const clock = this.options.clock ?? systemClock;
    // Muse's paths go through the Gemini port, with a model list of its own.
    const balancer = kind === "muse" ? "gemini" : kind;
    const port = this.ports()[balancer];
    if (port === undefined) {
      return { reachable: false, hop: "balancer", detail: `${kind} has no gateway balancer` };
    }
    if (balancer === "gemini" && !reachOnly) return await this.probeGemini(port, clock, waitMs, kind === "muse" ? MUSE_CATALOG : GEMINI_CATALOG);
    if (config.mode === "gateway") return await probeBalancerPort(balancer, port, clock, waitMs);
    return await probeRelayStream({ relayUrl: config.relayUrl, secret, balancer, clock, waitMs });
  }

  private async probeGemini(port: number, clock: RelayClock, waitMs: number, catalog: ModelCatalog): Promise<GatewayReach> {
    const { config, secret, platform } = this.options;
    const start = clock.now();
    const reach = config.mode === "gateway" ? await probeBalancerPort("gemini", port, clock, waitMs, catalog.name)
      : await probeRelayStream({ relayUrl: config.relayUrl, secret, balancer: "gemini", clock, waitMs });
    if (!reach.reachable) return reach;
    if (this.route.geminiBaseUrl === undefined) {
      return { reachable: false, hop: "balancer", detail: `${catalog.name} ingress unavailable` };
    }
    const controller = new AbortController();
    const deadline = clock.setTimeout(() => controller.abort(), Math.max(0, waitMs - (clock.now() - start)));
    try {
      const key = await readPrivateClientKey(config.clientKeyPath, controller.signal, platform);
      if (controller.signal.aborted) return { reachable: false, hop: "balancer", detail: `${catalog.name} probe timed out` };
      if (key.kind !== "read") return { reachable: false, hop: "balancer", detail: `${catalog.name} client key ${key.reason === "gateway-key-missing" ? "missing" : "unsafe"}` };
      return await probeModelCatalog(catalog, port, key.key, clock, waitMs - (clock.now() - start));
    } finally {
      clock.clearTimeout(deadline);
    }
  }

  /** Passes every feed event through, removing a route file once its agent is gone. */
  public tapFeed(source: DaemonFeedSource): DaemonFeedSource {
    return this.route.tapFeed(source);
  }

  private startPorts(refuseStreams = false): void {
    const clock = this.options.clock ?? systemClock;
    const { config, secret, onDiagnostic } = this.options;
    if (config.mode === "client") {
      const { gemini, ...ports } = this.ports();
      const clientOptions: Omit<ClientPortsOptions, "ports"> = {
        relayUrl: config.relayUrl,
        secret,
        clock,
        onRefusal: (balancer, refusal) => onDiagnostic(`model gateway: ${balancer} stream refused: ${describeRefusal(refusal)}`),
        onDiagnostic,
      };
      this.clientPorts = new GatewayClientPorts({ ...clientOptions, ports });
      if (gemini !== undefined) this.geminiClientPort = new GatewayClientPorts({ ...clientOptions, ports: { gemini } });
      return;
    }
    this.pool = new GatewayStreamPool({
      relayUrl: config.relayUrl,
      secret,
      ports: this.ports(),
      clock,
      onRefusal: (refusal) => onDiagnostic(`model gateway: pool socket refused: ${describeRefusal(refusal)}`),
      onDiagnostic,
      ...(refuseStreams ? { refuseStreams } : {}),
    });
    this.pool.start();
  }

  public async sampleHealth(routes: readonly SupportedAgentKind[] = MODEL_BALANCER_IDS, publish?: (reading: GatewayHealth) => void): Promise<GatewayHealth> {
    const ports = this.ports();
    const publishAsReady = ports.gemini !== undefined && routes.includes("gemini") ? publish : undefined;
    const readings: GatewayHealth = {};
    await Promise.all(MODEL_BALANCER_IDS.filter(kind => ports[kind] !== undefined && routes.includes(kind)).map(async kind => {
      const reach = await this.probe(kind, 2_000);
      readings[kind] = { reachable: reach.reachable, ageMs: 0 };
      publishAsReady?.({ [kind]: readings[kind] });
    }));
    return readings;
  }

  private ports(): Partial<Record<SupportedAgentKind, number>> {
    const config = this.options.config;
    return {
      ...(config.claude === undefined ? {} : { claude: config.claude.port }),
      ...(config.codex === undefined ? {} : { codex: config.codex.port }),
      ...(config.gemini === undefined ? {} : { gemini: config.gemini.port }),
    };
  }
}

async function waitForGeminiRetry(clock: RelayClock, delay: number, signal: AbortSignal): Promise<void> {
  const waiting = Promise.withResolvers<void>();
  const finish = () => waiting.resolve();
  const timer = clock.setTimeout(finish, delay);
  signal.addEventListener("abort", finish, { once: true });
  try {
    if (!signal.aborted) await waiting.promise;
  } finally {
    signal.removeEventListener("abort", finish);
    clock.clearTimeout(timer);
  }
}

/** With a gateway, Claude and Codex take the gateway route; without one, each takes its configured route. */
export function launchRoutesWith(table: LaunchRouteTable, gateway: ModelGateway | undefined): LaunchRoutes;
export function launchRoutesWith(table: LaunchRouteTable, gateway: ModelGateway | undefined, managed: true): ManagedRoutes;
export function launchRoutesWith(table: LaunchRouteTable, gateway: ModelGateway | undefined, managed?: true): LaunchRoutes | ManagedRoutes {
  if (managed === true) return managedRoutesWith(table, gateway);
  if (gateway === undefined) return table.report();
  const report: Partial<Record<SupportedAgentKind, LaunchRoute>> = {};
  for (const kind of SUPPORTED_AGENT_KINDS) {
    // Antigravity runs on the machine's own login unless a start asks for the gateway.
    report[kind] = kind === "gemini" ? { route: "none" } : gateway.route.report(kind);
  }
  return report;
}

function managedRoutesWith(table: LaunchRouteTable, gateway: ModelGateway | undefined): ManagedRoutes {
  const routes: ManagedRoutes = {};
  for (const kind of ["claude", "codex"] as const) {
    const route = gateway === undefined ? table.managedSelection(kind)?.route
      : gateway.route.report(kind).route === "configured" ? gateway.route.managedRoute(kind) : undefined;
    if (route !== undefined) routes[kind] = route;
  }
  const muse = gateway?.route.report("muse").route === "configured" ? gateway.route.managedRoute("muse") : undefined;
  if (muse !== undefined) routes.muse = { ...muse, label: "Muse gateway" };
  const served = gateway?.route.report("gemini").route === "configured" ? gateway.route.managedRoute("gemini") : undefined;
  const native = table.managedSelection("gemini")?.route;
  if (served !== undefined) routes.gemini = { revision: served.revision, label: GEMINI_GATEWAY_ROUTE_LABEL };
  else if (isNativeGeminiRoute(native)) routes.gemini = native;
  return routes;
}

/** The refusal of a start that needs a gateway this machine doesn't run now. */
function heldLaunch(account: LaunchAccount, gateway: Partial<Pick<ModelGateway, "held">> | undefined, kind: string,
  requireGateway: boolean | undefined): LaunchRouteOutcome | undefined {
  const needed = kind === "claude" || kind === "codex" || kind === "muse" || account !== null || requireGateway === true;
  const held = needed ? gateway?.held?.() : undefined;
  return held === undefined ? undefined : { accepted: false, code: "gateway-unreachable", gatewayFailure: "configuration", reason: held };
}

export function launchArgsWith(
  account: LaunchAccount,
  table: LaunchRouteTable,
  gateway: (Pick<ModelGateway, "route" | "probe"> & GeminiPortWait & Partial<Pick<ModelGateway, "held">>) | undefined,
  kind: string,
  paneId: string,
  waitMs: number,
  settingsFiles: ClaudeSettingsFiles,
  claudeHome = resolveClaudeHome(undefined, process.env, homedir()).path,
  workingDirectory?: string,
  readPaneDirectory?: () => Promise<string>,
  profileSettings?: Readonly<Record<string, unknown>>,
  managed?: boolean,
  requireGateway?: boolean,
  extraSettings?: Readonly<Record<string, unknown>>,
  onDiagnostic?: (message: string) => void,
): LaunchRouteOutcome | Promise<LaunchRouteOutcome> {
  const early = heldLaunch(account, gateway, kind, requireGateway)
    ?? (account === null ? undefined
    : paidLaunch(account, gateway, kind, paneId, waitMs, workingDirectory, profileSettings, managed, extraSettings));
  if (early !== undefined) return early;
  if (kind === "gemini" && requireGateway === true) {
    if (!gateway?.route.covers(kind)) return geminiRefusal("route-missing");
    return geminiGatewayLaunchArgs(gateway, "gemini", paneId, waitMs, workingDirectory, profileSettings, managed);
  }
  if (kind === "muse") return museLaunchWith(gateway, paneId, waitMs);
  if (managed === true && (gateway === undefined || kind === "gemini")) {
    return launchManagedStatic(table, kind, paneId, settingsFiles, () =>
      launchArgsWith(account, table, gateway, kind, paneId, waitMs, settingsFiles, claudeHome, workingDirectory, readPaneDirectory, profileSettings, undefined, undefined, extraSettings, onDiagnostic),
    extraSettings);
  }
  if (gateway !== undefined && (kind === "claude" || kind === "codex")) {
    if (!gateway.route.covers(kind)) return { accepted: false, code: "gateway-unreachable",
      reason: missingGatewayBalancer(kind), gatewayFailure: "configuration" };
    if (kind === "claude" && workingDirectory === undefined && readPaneDirectory !== undefined) {
      return readPaneDirectory().then((directory) => gatewayLaunchArgs(account, gateway, kind, paneId, waitMs, directory, profileSettings, managed, extraSettings));
    }
    return gatewayLaunchArgs(account, gateway, kind, paneId, waitMs, workingDirectory, profileSettings, managed, extraSettings);
  }
  const route = table.launchArgs(kind);
  if (kind !== "claude" || !route.accepted) return route;
  return resolveStaticClaudeLaunch(route, paneId, settingsFiles, profileSettings, extraSettings, onDiagnostic);
}

function resolveStaticClaudeLaunch(
  route: Extract<LaunchRouteOutcome, { accepted: true }>,
  paneId: string,
  settingsFiles: ClaudeSettingsFiles,
  profileSettings: Readonly<Record<string, unknown>> | undefined,
  extraSettings: Readonly<Record<string, unknown>> | undefined,
  onDiagnostic?: (message: string) => void,
): LaunchRouteOutcome | Promise<LaunchRouteOutcome> {
  if (route.flags.includes("--settings")) {
    if (profileSettings !== undefined) return { accepted: false, reason: "Claude route settings cannot be composed." };
    if (extraSettings !== undefined) onDiagnostic?.("Claude static route brings its own --settings; starting lane without extra session settings.");
    return route;
  }
  // A lane never inherits the user's fullscreen renderer, which leaves Herdr no scrollback (CAI-5695).
  return settingsFiles.launch(paneId, { ...mergeClaudeExtraSettings(profileSettings, extraSettings), tui: "default" }, profileSettings !== undefined);
}

/** Muse has one way in, this machine's Gemini port; without it the start is refused. */
function museLaunchWith(gateway: (Pick<ModelGateway, "route" | "probe"> & GeminiPortWait) | undefined, paneId: string,
  waitMs: number): LaunchRouteOutcome | Promise<LaunchRouteOutcome> {
  if (!gateway?.route.covers("gemini")) return geminiRefusal("route-missing", "muse");
  return geminiGatewayLaunchArgs(gateway, "muse", paneId, waitMs);
}

async function launchManagedStatic(table: LaunchRouteTable, kind: string, paneId: string,
  files: ClaudeSettingsFiles, legacyLaunch: () => LaunchRouteOutcome | Promise<LaunchRouteOutcome>,
  extraSettings?: Readonly<Record<string, unknown>>): Promise<LaunchRouteOutcome> {
  const selected = kind === "claude" || kind === "codex" || kind === "gemini" ? table.managedSelection(kind) : undefined;
  if (selected === undefined) return { accepted: false, reason: "Launch route cannot be confirmed" };
  const settings = selected.settings === undefined ? undefined
    : extraSettings === undefined ? selected.settings : mergeClaudeExtraSettings(selected.settings, extraSettings);
  const outcome = settings === undefined ? await legacyLaunch() : await files.launch(paneId, settings);
  return outcome.accepted ? { ...outcome, managedRoute: selected.route } : outcome;
}

/** The refusal of a paid start, or a paid Codex launch; undefined lets a paid Claude start go on. */
function paidLaunch(account: string, gateway: Pick<ModelGateway, "route" | "probe"> | undefined, kind: string, paneId: string,
  waitMs: number, workingDirectory?: string, profileSettings?: Readonly<Record<string, unknown>>,
  managed?: boolean, extraSettings?: Readonly<Record<string, unknown>>): LaunchRouteOutcome | Promise<LaunchRouteOutcome> | undefined {
  const grok = isGrokAccount(account);
  if (grok && kind !== "codex") {
    return { accepted: false, code: "gateway-unreachable", gatewayFailure: "configuration", reason: GROK_CODEX_ONLY };
  }
  // A paid Codex key is in the Gemini balancer.
  const balancer = kind === "codex" ? "gemini" : kind;
  if (kind !== "claude" && kind !== "codex" || profileSettings !== undefined
    || gateway?.route.covers(balancer) !== true) {
    return { accepted: false, code: "gateway-unreachable", gatewayFailure: "configuration",
      reason: grok ? GROK_ROUTE_REFUSAL : kind === "codex" ? PAID_CODEX_ROUTE_REFUSAL : PAID_ROUTE_REFUSAL };
  }
  // Never the Codex route's own check, a configured route or the machine's login.
  return kind === "codex" ? gatewayLaunchArgs(account, gateway, kind, paneId, waitMs, workingDirectory, profileSettings, managed, extraSettings) : undefined;
}

type GeminiPortWait = Partial<Pick<ModelGateway, "waitForGeminiPort">>;

/** A Gemini or Muse start asks this machine first, so a gateway that is down never hides a reason found here. */
async function geminiGatewayLaunchArgs(
  gateway: Pick<ModelGateway, "route" | "probe"> & GeminiPortWait, kind: "gemini" | "muse", paneId: string, waitMs: number, workingDirectory?: string,
  profileSettings?: Readonly<Record<string, unknown>>, managed?: boolean,
): Promise<LaunchRouteOutcome> {
  const startedAt = systemClock.now();
  const local = await gateway.route.geminiLocalRefusal(async () => {
    await gateway.waitForGeminiPort?.(waitMs - (systemClock.now() - startedAt));
  }, kind);
  if (local !== undefined) return local;
  return await gatewayLaunchArgs(null, gateway, kind, paneId, waitMs - (systemClock.now() - startedAt),
    workingDirectory, profileSettings, managed);
}

/** Probes before building the route, so a refused spawn leaves no settings file behind. */
async function gatewayLaunchArgs(
  account: LaunchAccount, gateway: Pick<ModelGateway, "route" | "probe"> & GeminiPortWait, kind: SupportedAgentKind, paneId: string, waitMs: number,
  workingDirectory?: string, profileSettings?: Readonly<Record<string, unknown>>, managed?: boolean,
  extraSettings?: Readonly<Record<string, unknown>>,
): Promise<LaunchRouteOutcome> {
  const paidCodex = account !== null && kind === "codex";
  const startedAt = systemClock.now();
  if (paidCodex) await gateway.waitForGeminiPort?.(waitMs);
  const probeMs = waitMs - (systemClock.now() - startedAt);
  const reach = probeMs > 0 ? await (paidCodex ? gateway.probe("gemini", probeMs, true) : gateway.probe(kind, probeMs)) : { reachable: false, hop: "relay", detail: "no time left to probe" } as const;
  if (!reach.reachable) {
    if (kind === "gemini" || kind === "muse") return gateway.route.refuseGemini(geminiProbeReason(reach), `${reach.hop}: ${reach.detail}`, kind);
    if ("refusal" in reach && reach.refusal === "unknown-balancer") {
      return { accepted: false, code: "gateway-unreachable", gatewayFailure: "configuration", reason: missingGatewayBalancer(kind) };
    }
    return { accepted: false, code: "gateway-unreachable", gatewayFailure: "unavailable",
      reason: `model gateway unreachable: ${reach.hop} (${reach.detail})` };
  }
  const route = await gateway.route.launchArgs(account, kind, paneId, workingDirectory, profileSettings, managed, extraSettings);
  return route.accepted ? { ...route, gateway: true } : { ...route, code: "gateway-unreachable", gatewayFailure: "configuration" };
}

export const PAID_ROUTE_REFUSAL = "A paid key runs only on this machine's Claude gateway route.";
const PAID_CODEX_ROUTE_REFUSAL = "A paid Codex key needs this machine's Gemini gateway route.";
export const GROK_ROUTE_REFUSAL = "The Grok account needs this machine's Gemini gateway route.";
const GROK_CODEX_ONLY = "The Grok account runs Codex only.";
function geminiProbeReason(reach: Extract<GatewayReach, { reachable: false }>): GeminiGatewayRefusalReason {
  if ("refusal" in reach && reach.refusal === "unknown-balancer") return "balancer-missing";
  if (reach.detail === GEMINI_NO_UPSTREAM || reach.detail === MUSE_NO_UPSTREAM) return "model-not-served";
  return reach.detail === GEMINI_KEY_REJECTED || reach.detail === MUSE_KEY_REJECTED ? "key-rejected" : "gateway-unreachable";
}

export function missingGatewayBalancer(kind: string): string {
  return `Gateway lacks ${kind}; rerun the gateway install with ${kind}.`;
}
