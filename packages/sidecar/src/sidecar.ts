import { SOURCE_REVISION_URL_PATH } from "@cairn/contract/config";
import type { GitHubAccessRoutes } from "./github-access.ts";
import type { GitHubAppRoutes } from "./github-app.ts";
import type { LinearConnectionRoutes } from "./linear-connections-route.ts";
import { keepBrowserSocketAlive } from "./browser-socket-keepalive.ts";
import { logPageConnectionEnd } from "./page-connection-log.ts";
import { createLaneTemplatesHandler } from "./lane-templates.ts";
import { reviewModelSettingsRoute } from "./review-model-settings-routes.ts";
import type { createReviewModelSettings } from "./review-model-settings.ts";
import { laneModelSettingsRoute, type createLaneModelSettings } from "./lane-model-settings.ts";
import { createProviderAccountsHandler, type ProviderAccountsDispatch } from "./provider-accounts.ts";
import { createGrokModelsHandler, type GrokModelsDispatch } from "./paid-codex-model.ts";
import { createProviderEndpointsHandler, type ProviderEndpointsDispatch } from "./provider-endpoints.ts";
import { providerKeysRoute, type ProviderKeysDispatch } from "./provider-keys.ts";
import { createLinearTeamKeysHandler } from "./linear-team-keys.ts";
import { createRepositoryLayoutHandler, createRepositoryMapHandler, createRepositoryOnboardingHandler, type RepositoryLayoutSave, type RepositoryMapRead } from "./architecture-map-route.ts";
import type { OnboardingStarts } from "./architecture-onboarding.ts";
import { createRepositoryListHandler, type RepositoryRecordRead } from "./architecture-repositories.ts";
import { createCommitHandler, type CommitRoute } from "./github-commit-lookup.ts";
import { createPullRequestHandler, type PullRequestRoute } from "./github-pull-request-lookup.ts";
import { createLinearTicketHandler, type TicketRoute } from "./linear-ticket-lookup.ts";
import { createRecentLanesHandler } from "./recent-lanes.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import type { Duplex } from "node:stream";
import {
  isLoopbackBind,
  JOIN_REQUESTS_CAPABILITY,
  JOIN_ANSWER_CAPABILITY,
  JOIN_ANSWER_ROLE_CAPABILITY,
  GEMINI_KIND_CAPABILITY,
  AGENT_COMPACT_CAPABILITY,
  RAIL_GROUPS_CAPABILITY,
  TRACKED_WORK_SLICES_CAPABILITY,
  LEASE_RENEW_CAPABILITY,
  REPORT_QUEUED_CAPABILITY,
  MAX_CLIENT_FRAME_BYTES,
  PROMPT_ATTACHMENTS_CAPABILITY,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_HEALTHZ_PATH,
  SIDECAR_WEBSOCKET_PATH,
  UPDATE_NOTICE_CAPABILITY,
  type LinearTeamKeysResponse,
  type RecentLaneHistory,
} from "@cairn/contract";
import {
  ConfigResolutionError,
  configSchema,
  configuredPageOrigin,
  ownReleasePath,
  resolveWebBuildDirectory,
  runningRelease,
  type CairnConfig,
} from "@cairn/contract/config";
import { decodeMachineSubprotocol, LANE_MESSAGE_TYPES, MACHINE_TOKEN_SUBPROTOCOL_PREFIX, RELEASE_BUILD_UNKNOWN } from "@cairn/contract/fleet";
import { SIDECAR_OPERATOR_EMAIL_MISSING, TRANSPORT_DROP_CAPABILITY } from "@cairn/contract/protocol";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { authorizeUpgrade, type UpgradeAuthDecision } from "./auth.ts";
import type { AgentProfileRoutes } from "./agent-profile.ts";
import {
  createAccessAssertionVerifier,
  canReportTransportDrop,
  isLiveOperator,
  type AccessAssertionVerifier,
  type VerifiedOperatorAccess,
} from "./access/index.ts";
import { SESSION_COMMAND_CAPABILITY } from "@cairn/contract/fleet";
import { LOCAL_SIGN_IN_CAPABILITY, LOCAL_SIGN_IN_HEADER, LOCAL_SIGN_IN_LIST_CAPABILITY, LOCAL_SIGN_IN_PATH, type ServerMessage, type SignInReading } from "@cairn/contract";
import { hostInstallMode, type HostInstallMode } from "@cairn/contract/install-config";
import { runServerHello, type HelloIdentity } from "./handshake/hello.ts";
import type { FleetOccupancyReport, LaneCounts } from "./feed/lane-counts.ts";
import type { HostMoveRoute } from "./host-move.ts";
import type { WorkflowChangeRoute } from "./workflow-change-route.ts";
import { directLoopbackRequest, FLEET_OCCUPANCY_PATH, LANE_COUNT_PATH, loopbackPageNavigation, serveLoopbackReading } from "./lane-count-http.ts";
import { replySettings } from "./settings-http.ts";
import { createStaticWebHandler } from "./static-web.ts";
import { openPersonChecks } from "./person-check.ts";
import { openLocalSignIns, type LocalSignIn, type LocalSignInOptions, type LocalSignIns } from "./local-sign-in.ts";
import { personCheckEnabled, requirePersonForCaller, servePersonCheck, webPersonCaller, type PersonWriteCheck } from "./person-check-http.ts";
import { createSentImageHandler, type SentImageRoute } from "./sent-image-route.ts";
import { SIDECAR_CLOSE_HANDSHAKE_MS } from "./shutdown.ts";
import { APP_PATH, APP_SETTINGS_PATH, appError, appHeaders, parseRequestTarget, type MountAppSurface } from "./app-surface/request.ts";
import { createAppListener } from "./app-surface/app-listener.ts";
import { APP_KEY_PREFIX } from "@cairn/contract/app-surface";

export const SIDECAR_VERSION = "0.1.0";

const ACCESS_REFUSAL_CLOSE_CODE = 1008;
/** Carried on the upgrade request so the connection handler can read the identity Access proved. */
const ACCESS_EMAIL_PROPERTY = Symbol("cairnAccessEmail");
const AUTOMATION_EXPIRY_PROPERTY = Symbol("cairnAutomationExpiry");
const OPERATOR_ACCESS_PROPERTY = Symbol("cairnOperatorAccess");
const LOCAL_SIGN_IN_PROPERTY = Symbol("cairnLocalSignIn");
const SETUP_HOST_PROPERTY = Symbol("cairnSetupHost");
/** A lane is told the host answers summary and slice reads exactly when it may send them. */
const LANE_READS_SLICES = LANE_MESSAGE_TYPES.has("tracked-work.summary.get") && LANE_MESSAGE_TYPES.has("tracked-work.slice.get");

export type SidecarConfig = CairnConfig["sidecar"];

export type SidecarAddress = Readonly<{
  host: string;
  port: number;
}>;

export type SidecarHandle = Readonly<{
  address: SidecarAddress;
  appAddress?: SidecarAddress | undefined;
  close(): Promise<void>;
}>;

export type SidecarConnection = Readonly<{
  socket: WebSocket;
  version: number;
  peerCapabilities: readonly string[];
  /** Absent only for a connection built without a handshake, which no client ever sees. */
  ownerId?: string;
  operatorAccess?: VerifiedOperatorAccess;
  personWriteCheck?: PersonWriteCheck | undefined;
  automationExpiresAt?: number;
  operatorEmailMissing?: boolean;
  /** How the upgrade authenticated. Absent means automation. */
  inputOrigin?: InputOrigin;
  browserSocket?: boolean;
  setupHostCurrent?: () => boolean;
  joinRequestsEligible?: boolean;
  /**
   * The machine whose admitted credential opened this socket on the uplink's lane path. Present
   * limits the socket to the lane messages and tags its prompts with this node (CAI-3275).
   */
  laneNodeId?: string;
  laneCredentialCurrent?: () => boolean;
  laneAskOwner?: string | undefined;
  /** A lane's credential revocation; once aborted, no frame from the socket is dispatched. */
  revoked?: AbortSignal;
}>;

type InputOrigin = "operator" | "automation";

export type LiftedStopsRoute = (request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined) => boolean;

export type StartSidecarOptions = Readonly<{
  /** The real release this sidecar runs from; defaults to the folder above its own built module. */
  releaseRoot?: string;
  railGroupsHosted?: boolean;
  sessionCommandsHosted?: boolean;
  compactHosted?: boolean;
  transportDropsHosted?: boolean;
  agentProfile?: AgentProfileRoutes;
  hostMove?: HostMoveRoute | undefined;
  liftedStops?: LiftedStopsRoute | undefined;
  workflowChanges?: WorkflowChangeRoute | undefined;
  githubAccess?: GitHubAccessRoutes | undefined;
  personWebOrigin?: string | undefined;
  githubApps?: GitHubAppRoutes | undefined;
  linearConnections?: LinearConnectionRoutes | undefined;
  laneTemplatesPath?: string | undefined;
  reviewModelSettings?: ReturnType<typeof createReviewModelSettings> | undefined;
  laneModelSettings?: ReturnType<typeof createLaneModelSettings> | undefined;
  providerAccounts?: Readonly<{ dispatch: ProviderAccountsDispatch; onDiagnostic: (message: string) => void }> | undefined;
  grokModels?: GrokModelsDispatch | undefined;
  providerEndpoints?: Readonly<{ dispatch: ProviderEndpointsDispatch; onDiagnostic: (message: string) => void }> | undefined;
  providerKeys?: Readonly<{ dispatch: ProviderKeysDispatch; onDiagnostic: (message: string) => void }> | undefined;
  readRecentLanes?: (() => RecentLaneHistory) | undefined;
  readTeamKeys?: (() => LinearTeamKeysResponse) | undefined;
  readRepositories?: RepositoryRecordRead | undefined;
  readRepositoryMap?: RepositoryMapRead | undefined;
  saveRepositoryLayout?: RepositoryLayoutSave | undefined;
  /** Without it, the onboarding routes answer that onboarding is not available. */
  onboardingStarts?: Pick<OnboardingStarts, "start" | "release"> | undefined;
  linearTickets?: TicketRoute | undefined;
  sentImages?: SentImageRoute | undefined;
  githubPullRequests?: PullRequestRoute | undefined;
  githubCommits?: CommitRoute | undefined;
  authenticateSetupHost?: (secret: string) => (() => boolean) | undefined;
  onConnection?: (connection: SidecarConnection) => void | Promise<void>;
  readFleetOccupancy?: () => FleetOccupancyReport;
  readLaneCounts?: () => LaneCounts;
  nodeId?: string | undefined;
  resolveIdentity?: (presentedResumeToken: string | undefined) => HelloIdentity;
  /** Supplied by tests; production reads the team's rotating key set over the network. */
  accessKeySet?: Parameters<typeof createAccessAssertionVerifier>[0]["keySet"];
  /** Where local sign-ins are kept; used only without sidecar.access. */
  localSignIns?: LocalSignInOptions;
  /** The release's source sha, the value the web bundle serves as /source-sha.txt. */
  build?: string | undefined;
  /** Whether lanes are served; /healthz answers 503 while this is false. Absent means always. */
  readReady?: () => boolean;
  afterOpen?: ((start: () => void) => void) | undefined;
  appSurface?: MountAppSurface | undefined;
  readUpdateHold?: () => { unreadableReason?: string } | undefined;
}>;

export async function startSidecar(
  config: SidecarConfig,
  options: StartSidecarOptions = {},
): Promise<SidecarHandle> {
  const validatedConfig = validateConfig(config);
  const appTls = await createAppListener(validatedConfig.appListener, options.appSurface !== undefined, (request, response, target) => {
    if (appSurface === undefined || (request.method !== "OPTIONS" && options.readUpdateHold?.() !== undefined)) return appError(response, "not_found");
    appSurface.appTls(request, response, target);
  });
  const configuredToken =
    !validatedConfig.authToken.isConfigured()
      ? undefined
      : validatedConfig.authToken;
  if (configuredToken === undefined && !isLoopbackBind(validatedConfig.bindHost)) {
    throw new ConfigResolutionError(
      "Tokenless sidecar configuration requires a literal loopback bind host.",
    );
  }
  const cloudflareVerifier = buildAccessVerifier(validatedConfig, options);
  const accessConfigured = cloudflareVerifier !== undefined;
  // Set once the first listener has its port.
  const local: { host?: ReturnType<typeof localhostListeners> | undefined } = {};
  const hostMode = hostInstallMode({ sidecar: validatedConfig });
  const localHost = hostMode === "local";
  const localSignIns = await localSignInsWithoutAccess(accessConfigured, options.localSignIns,
    { authToken: configuredToken, hostMode, requirePersonAtSignIn: localHost, afterOpen: options.afterOpen,
      withoutAuthenticator: validatedConfig.localPersonCheckWithoutAuthenticator,
      origin: () => local.host?.origin(), address: () => local.host?.address, claim: () => local.host?.claim() ?? Promise.resolve("The host is still starting") });
  const accessVerifier = cloudflareVerifier ?? localSignIns?.verifier;
  const appSurface = options.appSurface?.(appAccessVerifier(validatedConfig, options.accessKeySet), accessVerifier, validatedConfig.allowedOrigins);
  const laneTemplates = options.laneTemplatesPath === undefined ? undefined
    : createLaneTemplatesHandler(validatedConfig, options.laneTemplatesPath, accessVerifier);
  const reviewModelSettings = reviewModelSettingsRoute(options.reviewModelSettings, validatedConfig);
  const laneModelSettings = options.laneModelSettings === undefined ? undefined
    : laneModelSettingsRoute(options.laneModelSettings, validatedConfig);
  const providerAccounts = options.providerAccounts === undefined ? undefined
    : createProviderAccountsHandler(validatedConfig, options.providerAccounts.dispatch, accessVerifier, options.providerAccounts.onDiagnostic);
  const grokModels = createGrokModelsHandler(validatedConfig, options.grokModels, accessVerifier);
  const providerEndpoints = options.providerEndpoints === undefined ? undefined
    : createProviderEndpointsHandler(validatedConfig, options.providerEndpoints.dispatch, accessVerifier, options.providerEndpoints.onDiagnostic);
  const providerKeys = providerKeysRoute(validatedConfig, options.providerKeys, accessVerifier);
  const recentLanes = options.readRecentLanes === undefined ? undefined
    : createRecentLanesHandler(options.readRecentLanes, accessVerifier);
  const teamKeys = options.readTeamKeys === undefined ? undefined
    : createLinearTeamKeysHandler(options.readTeamKeys, accessVerifier);
  const repositories = options.readRepositories === undefined ? undefined
    : createRepositoryListHandler(options.readRepositories, accessVerifier);
  const repositoryMap = options.readRepositoryMap === undefined ? undefined
    : createRepositoryMapHandler(options.readRepositoryMap, accessVerifier, message => process.stderr.write(`${message}\n`));
  const repositoryLayout = options.saveRepositoryLayout === undefined ? undefined
    : createRepositoryLayoutHandler(validatedConfig, options.saveRepositoryLayout, accessVerifier, message => process.stderr.write(`${message}\n`));
  const repositoryOnboarding = createRepositoryOnboardingHandler(validatedConfig, options.onboardingStarts, accessVerifier, message => process.stderr.write(`${message}\n`));
  const linearTickets = options.linearTickets === undefined ? undefined
    : createLinearTicketHandler(validatedConfig, options.linearTickets, accessVerifier);
  const sentImages = options.sentImages === undefined ? undefined
    : createSentImageHandler(validatedConfig, options.sentImages, accessVerifier);
  const pullRequests = options.githubPullRequests === undefined ? undefined
    : createPullRequestHandler(validatedConfig, options.githubPullRequests, accessVerifier);
  const commits = options.githubCommits === undefined ? undefined
    : createCommitHandler(validatedConfig, options.githubCommits, accessVerifier);
  const operatorEmailMissing = validatedConfig.access !== undefined && validatedConfig.access.operatorEmail === undefined;
  const configuredWeb = resolveWebBuildDirectory(validatedConfig.webBuildDirectory);
  // A web build named through releases\current is served from this sidecar's own release.
  const staticWeb = await createStaticWebHandler(configuredWeb === undefined ? undefined : ownReleasePath(configuredWeb, options.releaseRoot ?? runningRelease(import.meta.url, 3)));
  const startedAt = performance.now();
  const webSocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_CLIENT_FRAME_BYTES,
    handleProtocols: (protocols) =>
      protocols.has(SIDECAR_AUTH_SUBPROTOCOL)
        ? SIDECAR_AUTH_SUBPROTOCOL
        : false,
  });
  webSocketServer.on("connection", (webSocket, request: IncomingMessage) => {
    const accessEmail = readAccessEmail(request);
    const { [SETUP_HOST_PROPERTY]: setupHostCurrent, [OPERATOR_ACCESS_PROPERTY]: operatorAccess, [LOCAL_SIGN_IN_PROPERTY]: localSignIn,
      [AUTOMATION_EXPIRY_PROPERTY]: automationExpiresAt } = request as AccessTaggedRequest;
    // Before the keepalive and the hello, so every close they make is seen.
    if (setupHostCurrent === undefined) {
      logPageConnectionEnd(webSocket, request.headers["user-agent"], automationExpiresAt !== undefined ? "automation"
        : accessEmail !== undefined ? "access" : configuredToken !== undefined ? "token" : "local");
    }
    // Pinged here, not in serveBrowserSocket, because lane sockets reuse that function and are not pinged.
    keepBrowserSocketAlive(webSocket);
    serveBrowserSocket(webSocket, {
      personWriteCheck: webSocketPersonCheck(webSocket, request.headers.origin, operatorAccess, accessVerifier),
      helloTimeoutMilliseconds: validatedConfig.helloTimeoutMilliseconds,
      nodeId: options.nodeId,
      ...(options.resolveIdentity === undefined || setupHostCurrent !== undefined || automationExpiresAt !== undefined ? {} : { resolveIdentity: options.resolveIdentity }),
      ...(options.onConnection === undefined ? {} : { onConnection: options.onConnection }),
      ...(accessEmail === undefined ? {} : { accessEmail }),
      ...(operatorAccess === undefined ? {} : { operatorAccess }),
      ...(automationExpiresAt === undefined ? {} : { automationExpiresAt }),
      ...signedInSocket(webSocket, localSignIn, localSignIns, request.headers.origin),
      localSignInHosted: localSignIns !== undefined,
      operatorEmailMissing: operatorEmailMissing && accessEmail !== undefined && automationExpiresAt === undefined && setupHostCurrent === undefined,
      railGroupsHosted: options.railGroupsHosted === true,
      sessionCommandsHosted: options.sessionCommandsHosted === true,
      compactHosted: options.compactHosted === true,
      transportDropsHosted: options.transportDropsHosted === true,
      browserSocket: localSignIn !== undefined || (accessConfigured && (accessEmail !== undefined || request.headers["sec-fetch-mode"] === "websocket")),
      inputOrigin: setupHostCurrent === undefined && operatorAccess !== undefined ? "operator" : "automation",
      ...(setupHostCurrent === undefined ? {} : { setupHostCurrent }),
    });
  });

  const verification = accessVerification(accessConfigured, localSignIns);
  const handleRequest = (request: IncomingMessage, response: ServerResponse): void => {
    const path = requestPath(request.url);
    if (path === LANE_COUNT_PATH) {
      serveLoopbackReading(request, response, options.readLaneCounts ?? (() => ({ machines: [], total: null })));
      return;
    }
    if (path === FLEET_OCCUPANCY_PATH && options.readFleetOccupancy !== undefined) {
      serveLoopbackReading(request, response, options.readFleetOccupancy);
      return;
    }
    if ([options.githubAccess, options.githubApps].some(routes => routes?.handleHttp(request, response, accessVerifier) === true)) return;
    if (options.linearConnections?.handleHttp(request, response, accessVerifier) === true) return;
    if (providerAccounts?.(request, response) === true || grokModels(request, response)) return;
    if (providerEndpoints?.(request, response) === true || providerKeys(request, response)) return;
    if (recentLanes?.(request, response) === true) return;
    if (teamKeys?.(request, response) === true) return;
    if (repositories?.(request, response) === true) return;
    if (repositoryMap?.(request, response) === true) return;
    if (repositoryLayout?.(request, response) === true) return;
    if (repositoryOnboarding(request, response)) return;
    if (linearTickets?.(request, response) === true) return;
    if (sentImages?.(request, response) === true) return;
    if (pullRequests?.(request, response) === true) return;
    if (commits?.(request, response) === true) return;
    if (options.agentProfile?.handleHttp(request, response, accessVerifier) === true) return;
    if ([options.hostMove, options.liftedStops, options.workflowChanges, laneModelSettings, reviewModelSettings].some((route) => route?.(request, response, accessVerifier) === true)) return;
    if (laneTemplates?.(request, response) === true) return;
    void handleHttpRequest(request, response, startedAt, { verification, operatorEmailMissing }, staticWeb, {
      build: options.build ?? RELEASE_BUILD_UNKNOWN,
      ready: options.readReady ?? (() => true),
    });
  };
  const reportSignIn = options.localSignIns?.onDiagnostic;
  const serveSignIn = signInRoutesFirst(localSignIns, cloudflareVerifier, hostMode, reportSignIn, (request, response) => {
    if (!servePersonCheck(request, response, accessVerifier, localHost, reportSignIn)) handleRequest(request, response);
  });
  const serve = (request: IncomingMessage, response: ServerResponse): void => {
    const target = parseRequestTarget(request);
    if (target === null) return appError(response, "not_found");
    const { path } = target;
    const hold = options.readUpdateHold?.();
    if (path === APP_PATH || path.startsWith(`${APP_PATH}/`)) {
      if (appSurface !== undefined && (hold === undefined || request.method === "OPTIONS")) return appSurface.app(request, response, target);
      return appError(response, request.method === "OPTIONS" ? "method_not_allowed" : "not_found");
    }
    if (hold !== undefined) return serveHeld(hold);
    function serveHeld(hold: { unreadableReason?: string }) {
      const build = options.build ?? RELEASE_BUILD_UNKNOWN;
      response.setHeader("cache-control", "no-store");
      if (request.method === "GET" && directLoopbackRequest(request)) {
        if (path === SIDECAR_HEALTHZ_PATH) return void handleHttpRequest(request, response, startedAt, { verification, operatorEmailMissing }, staticWeb,
          { build, ready: () => !closing && (options.readReady?.() ?? true), hold });
        if (path === SOURCE_REVISION_URL_PATH) {
          response.writeHead(200, { "content-type": "text/plain" }).end(`${build}\n`);
          return;
        }
      }
      return sendJson(response, 503, { error: "The host is still starting" });
    }
    if (!accessConfigured && serveLocalRequest(request, response, local.host?.origin())) return;
    if ((path === "/api/settings" || path.startsWith("/api/settings/")) &&
        request.headers.authorization?.toLowerCase().startsWith(`bearer ${APP_KEY_PREFIX}`) === true) return appError(response, "invalid_api_key");
    if (path === APP_SETTINGS_PATH || path.startsWith(`${APP_SETTINGS_PATH}/`)) {
      return appSurface === undefined ? appError(response, "not_found") : appSurface.settings(request, response, path);
    }
    serveSignIn(request, response);
  };
  let closing = false;
  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    if (options.readUpdateHold?.() !== undefined) { rejectUpgrade(socket, 503, "The host is still starting"); return; }
    void handleUpgrade(request, socket, head, validatedConfig, webSocketServer, cloudflareVerifier, localSignIns, local.host?.origin(), options.authenticateSetupHost, () => closing);
  };
  const server = createServer(serve);
  server.on("upgrade", upgrade);

  await listen(server, validatedConfig.port, validatedConfig.bindHost);
  const boundAddress = server.address();
  if (boundAddress === null || typeof boundAddress === "string") {
    await closeServers(server, webSocketServer);
    throw new Error("Sidecar did not bind to a TCP address");
  }

  local.host = localSignIns === undefined ? undefined : localhostListeners({
    config: { ...validatedConfig, port: boundAddress.port },
    handleRequest: serve, upgrade, closing: () => closing,
  });
  await reportSignInOff(local.host, options.localSignIns);

  let closePromise: Promise<void> | undefined;
  const appAddress = await bindAppListener(appTls, close);

  function close(): Promise<void> {
    closing = true;
    closePromise ??= (async () => {
      const operatorClosed = async () => {
        await local.host?.pending();
        const results = await Promise.allSettled([closeServers(server, webSocketServer, local.host?.second()), localSignIns?.close()]);
        const failure = results.find(result => result.status === "rejected");
        if (failure !== undefined) throw failure.reason;
      };
      const results = await Promise.allSettled([appTls?.close(), operatorClosed()]);
      const errors = results.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "Sidecar listeners failed to close");
    })();
    return closePromise;
  }
  return {
    address: {
      host: boundAddress.address,
      port: boundAddress.port,
    },
    appAddress,
    close,
  };
}

async function bindAppListener(listener: Awaited<ReturnType<typeof createAppListener>>, rollback: () => Promise<void>) {
  if (listener === undefined) return undefined;
  const { server, port, bindHost } = listener;
  server.on("upgrade", (_request, socket) => rejectUpgrade(socket, 404, "Not found"));
  try {
    await listen(server, port, bindHost);
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("App listener did not bind to a TCP address");
    return { host: address.address, port: address.port };
  } catch (error) {
    try { await rollback(); }
    catch (closeError) { throw new AggregateError([error, closeError], "App listener startup and rollback failed", { cause: closeError }); }
    throw error;
  }
}

export type BrowserSocketOptions = Readonly<{
  helloTimeoutMilliseconds: number;
  nodeId: string | undefined;
  onConnection?: (connection: SidecarConnection) => void | Promise<void>;
  /** The owner identity the hello hands out, given the resume token the client presented. */
  resolveIdentity?: (presentedResumeToken: string | undefined) => HelloIdentity;
  accessEmail?: string;
  operatorAccess?: VerifiedOperatorAccess;
  personWriteCheck?: PersonWriteCheck | undefined;
  automationExpiresAt?: number;
  operatorEmailMissing?: boolean;
  inputOrigin: InputOrigin;
  browserSocket?: boolean;
  railGroupsHosted?: boolean;
  sessionCommandsHosted?: boolean;
  compactHosted?: boolean;
  transportDropsHosted?: boolean;
  setupHostCurrent?: () => boolean;
  /** An owner this connection already proved, which overrides any resume token. */
  identity?: HelloIdentity;
  localSignInHosted?: boolean;
  onLocalSignInsChanged?: LocalSignIns["onChange"];
  laneNodeId?: string;
  laneCredentialCurrent?: () => boolean;
  laneAskOwner?: string | undefined;
  revoked?: AbortSignal;
}>;

function localSignInCapabilities(hosted: boolean | undefined): readonly (typeof LOCAL_SIGN_IN_CAPABILITY)[] {
  return hosted === true ? [LOCAL_SIGN_IN_CAPABILITY] : [];
}

function localSignInListCapabilities(options: BrowserSocketOptions, offered: readonly string[]): readonly (typeof LOCAL_SIGN_IN_LIST_CAPABILITY)[] {
  return options.onLocalSignInsChanged !== undefined && offered.includes(LOCAL_SIGN_IN_LIST_CAPABILITY)
    ? [LOCAL_SIGN_IN_LIST_CAPABILITY] : [];
}

function updateNoticeCapabilities(options: BrowserSocketOptions, capabilities: readonly string[]): readonly (typeof UPDATE_NOTICE_CAPABILITY)[] {
  return options.browserSocket === true && capabilities.includes(UPDATE_NOTICE_CAPABILITY) ? [UPDATE_NOTICE_CAPABILITY] : [];
}

function commandCapabilities(options: BrowserSocketOptions): string[] {
  if (options.automationExpiresAt !== undefined || !isLiveOperator(options)) return [];
  return [
    ...(options.sessionCommandsHosted === true ? [SESSION_COMMAND_CAPABILITY] : []),
    ...(options.compactHosted === true ? [AGENT_COMPACT_CAPABILITY] : []),
  ];
}

/** Runs the browser hello on an authenticated socket, then hands it to the router with the frames sent meanwhile. */
export function serveBrowserSocket(webSocket: WebSocket, options: BrowserSocketOptions): void {
  webSocket.on("error", () => undefined);
  const bufferedFrames: Array<readonly [RawData, boolean, number]> = [];
  let receivedFrameCount = 0;
  const bufferPostHelloFrames = (data: RawData, isBinary: boolean): void => {
    receivedFrameCount += 1;
    if (receivedFrameCount > 1) {
      bufferedFrames.push([data, isBinary, performance.now()]);
    }
  };
  webSocket.on("message", bufferPostHelloFrames);
  let joinRequestsEligible = false;
  void runServerHello(webSocket, {
    protocolVersions: {
      min: PROTOCOL_VERSION_MIN,
      max: PROTOCOL_VERSION_MAX,
    },
    capabilities: [PROMPT_ATTACHMENTS_CAPABILITY],
    capabilitiesForHello: (hello) => {
      joinRequestsEligible = isLiveOperator(options)
        && options.laneNodeId === undefined
        && hello.capabilities.includes(JOIN_REQUESTS_CAPABILITY);
      const supported = hello.capabilities.includes(GEMINI_KIND_CAPABILITY)
        ? [PROMPT_ATTACHMENTS_CAPABILITY, GEMINI_KIND_CAPABILITY]
        : [PROMPT_ATTACHMENTS_CAPABILITY];
      if (isLiveOperator(options)
        && hello.capabilities.includes(LEASE_RENEW_CAPABILITY)) supported.push(LEASE_RENEW_CAPABILITY);
      supported.push(...commandCapabilities(options));
      if (options.transportDropsHosted === true && canReportTransportDrop(options)
        && hello.capabilities.includes(TRANSPORT_DROP_CAPABILITY)) supported.push(TRANSPORT_DROP_CAPABILITY);
      if (options.railGroupsHosted === true && isLiveOperator(options)) supported.push(RAIL_GROUPS_CAPABILITY);
      if (options.laneNodeId === undefined || LANE_READS_SLICES) supported.push(TRACKED_WORK_SLICES_CAPABILITY);
      if (options.laneNodeId !== undefined && hello.capabilities.includes(REPORT_QUEUED_CAPABILITY)) supported.push(REPORT_QUEUED_CAPABILITY);
      supported.push(...updateNoticeCapabilities(options, hello.capabilities), ...localSignInCapabilities(options.localSignInHosted),
        ...localSignInListCapabilities(options, hello.capabilities));
      return joinRequestsEligible
        ? [...supported, JOIN_REQUESTS_CAPABILITY,
          ...(hello.capabilities.includes(JOIN_ANSWER_CAPABILITY) ? [
            JOIN_ANSWER_CAPABILITY, ...(hello.capabilities.includes(JOIN_ANSWER_ROLE_CAPABILITY) ? [JOIN_ANSWER_ROLE_CAPABILITY] : []),
          ] : [])]
        : supported;
    },
    timeoutMilliseconds: options.helloTimeoutMilliseconds,
    ...(options.laneNodeId === undefined ? {} : {
      usageConnectionCurrent: () => options.revoked?.aborted === false && options.laneCredentialCurrent?.() === true,
    }),
    nodeId: options.nodeId,
    ...(options.resolveIdentity === undefined
      ? {}
      : { resolveIdentity: options.resolveIdentity }),
    ...(options.accessEmail === undefined ? {} : { identity: { ownerId: options.accessEmail } }),
    ...(options.identity === undefined ? {} : { identity: options.identity }),
  }).then(
    (helloResult) => {
      webSocket.off("message", bufferPostHelloFrames);
      if (helloResult.peerCapabilities.includes(LOCAL_SIGN_IN_LIST_CAPABILITY) && options.revoked?.aborted === false) {
        const stop = options.onLocalSignInsChanged?.(() => {
          if (options.revoked?.aborted === false && webSocket.readyState === webSocket.OPEN) {
            webSocket.send(JSON.stringify({ type: "local-sign-ins-changed" } satisfies ServerMessage));
          }
        });
        if (stop !== undefined) webSocket.once("close", stop);
      }
      const connectionResult = options.onConnection?.({
        socket: webSocket,
        version: helloResult.version,
        peerCapabilities: helloResult.peerCapabilities,
        ownerId: helloResult.ownerId,
        ...(options.operatorAccess === undefined ? {} : { operatorAccess: options.operatorAccess }),
        ...(options.personWriteCheck === undefined ? {} : { personWriteCheck: options.personWriteCheck }),
        ...(options.automationExpiresAt === undefined ? {} : { automationExpiresAt: options.automationExpiresAt }),
        operatorEmailMissing: options.operatorEmailMissing === true,
        inputOrigin: options.inputOrigin,
        browserSocket: options.browserSocket === true,
        ...(options.setupHostCurrent === undefined ? {} : { setupHostCurrent: options.setupHostCurrent }),
        joinRequestsEligible,
        ...(options.laneNodeId === undefined ? {} : { laneNodeId: options.laneNodeId }),
        ...(options.laneCredentialCurrent === undefined ? {} : { laneCredentialCurrent: options.laneCredentialCurrent }),
        ...(options.laneAskOwner === undefined ? {} : { laneAskOwner: options.laneAskOwner }),
        ...(options.revoked === undefined ? {} : { revoked: options.revoked }),
      });
      for (const [data, isBinary, receivedAt] of bufferedFrames) {
        webSocket.emit("message", data, isBinary, receivedAt);
      }
      return connectionResult;
    },
    () => {
      webSocket.off("message", bufferPostHelloFrames);
    },
  ).catch((error: unknown) => {
    webSocket.close(1011, "connection-handler-failed");
    console.error(error);
  });
}

function validateConfig(config: SidecarConfig): SidecarConfig {
  const rawConfig = {
    bindHost: config.bindHost,
    port: config.port,
    helloTimeoutMilliseconds: config.helloTimeoutMilliseconds,
    allowedOrigins: config.allowedOrigins,
    hostMode: config.hostMode,
    localPersonCheckWithoutAuthenticator: config.localPersonCheckWithoutAuthenticator,
    authToken:
      !config.authToken.isConfigured()
        ? null
        : config.authToken.reveal(),
    ...(config.access === undefined ? {} : { access: config.access }),
    ...(config.appAccess === undefined ? {} : { appAccess: config.appAccess }),
    ...(config.appListener === undefined ? {} : { appListener: config.appListener }),
    ...(config.webBuildDirectory === undefined ? {} : { webBuildDirectory: config.webBuildDirectory }),
  };
  const validationResult = configSchema.shape.sidecar.safeParse(rawConfig);
  if (!validationResult.success) {
    throw new ConfigResolutionError(
      `Sidecar configuration is invalid: ${validationResult.error.issues
        .map((issue) => issue.path.join("."))
        .join(", ")}.`,
    );
  }
  return validationResult.data;
}

function webSocketPersonCheck(socket: WebSocket, origin: string | undefined, access: VerifiedOperatorAccess | undefined,
  verifier: AccessAssertionVerifier | undefined): PersonWriteCheck | undefined {
  if (verifier?.personWebOrigin === undefined) return undefined;
  const caller = webPersonCaller(origin, access, verifier, () => socket.readyState === socket.OPEN);
  return (action, content, proof, write) => requirePersonForCaller(verifier.personChecks, caller, action, content, proof, write);
}

/** A local sign-in's end must reach every check, as an Access session's does. */
function signedInSocket(
  webSocket: WebSocket, localSignIn: LocalSignIn | undefined, localSignIns: LocalSignIns | undefined, origin: string | undefined,
): Pick<BrowserSocketOptions, "identity" | "revoked" | "onLocalSignInsChanged" | "personWriteCheck"> {
  if (localSignIn === undefined) return {};
  closeWhenEnded(webSocket, localSignIn.revoked);
  const { verifier, onChange } = localSignIns ?? {};
  const caller = origin === undefined ? undefined : {
    origin, signIn: localSignIn.ownerId,
    live: () => verifier?.ownOrigin?.() === origin && !localSignIn.revoked.aborted
      && webSocket.readyState === webSocket.OPEN && Date.now() < localSignIn.operatorAccess.expiresAt,
  };
  const personWriteCheck: PersonWriteCheck = (action, content, proof, write) =>
    requirePersonForCaller(verifier?.personChecks, caller, action, content, proof, write);
  return { identity: { ownerId: localSignIn.ownerId }, revoked: localSignIn.revoked,
    personWriteCheck: personCheckEnabled(verifier) ? personWriteCheck : undefined,
    ...(onChange === undefined ? {} : { onLocalSignInsChanged: onChange }) };
}

/** Answers how a host without local sign-in signs people in, so the page asks every host the same question. */
function answeredSignInReading(request: IncomingMessage, response: ServerResponse, cloudflareVerifier: AccessAssertionVerifier | undefined, hostMode: HostInstallMode, report: ((message: string) => void) | undefined): boolean {
  if (requestPath(request.url) !== LOCAL_SIGN_IN_PATH || request.method !== "GET") return false;
  void Promise.resolve(cloudflareVerifier?.verify(request.headers)).then(identity => {
    const operatorAccess = identity?.kind === "identity" ? identity.operatorAccess : undefined;
    replySettings(response, 200, { mode: cloudflareVerifier === undefined ? "local" : "access", person: operatorAccess !== undefined && isLiveOperator({ operatorAccess }), hostMode } satisfies SignInReading);
  }).catch((error: unknown) => {
    report?.(`Sign-in reading failed: ${String(error)}`);
    if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: "Sign-in unavailable" });
  });
  return true;
}

/** Local sign-in exists only on a host that Cloudflare Access does not guard. */
function localSignInsWithoutAccess(
  accessConfigured: boolean,
  options: LocalSignInOptions | undefined,
  host: Pick<Parameters<typeof openLocalSignIns>[0], "hostMode" | "authToken" | "origin" | "address" | "claim" | "requirePersonAtSignIn" | "withoutAuthenticator" | "afterOpen">,
): Promise<LocalSignIns | undefined> {
  if (accessConfigured || options === undefined) return Promise.resolve(undefined);
  return openLocalSignIns({ ...options, ...host });
}

function accessVerification(accessConfigured: boolean, localSignIns: LocalSignIns | undefined): "on" | "off" | "local" {
  if (accessConfigured) return "on";
  return localSignIns === undefined ? "off" : "local";
}

function signInRoutesFirst(
  localSignIns: LocalSignIns | undefined,
  cloudflareVerifier: AccessAssertionVerifier | undefined,
  hostMode: HostInstallMode,
  report: ((message: string) => void) | undefined,
  handleRequest: (request: IncomingMessage, response: ServerResponse) => void,
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request, response) => {
    if (!(localSignIns?.handleHttp(request, response) ?? answeredSignInReading(request, response, cloudflareVerifier, hostMode, report))) handleRequest(request, response);
  };
}

function serveLocalRequest(
  request: IncomingMessage,
  response: ServerResponse,
  origin: string | undefined,
): boolean {
  const navigation = loopbackPageNavigation(request);
  const ownSignInPost = request.method === "POST" && requestPath(request.url) === LOCAL_SIGN_IN_PATH
    && origin !== undefined && request.headers.origin === origin;
  if (!directLoopbackRequest(request, { pageNavigation: navigation, exactAuthority: true, originCheckedSeparately: ownSignInPost })) {
    replySettings(response, 403, { error: "Loopback only" });
    return true;
  }
  if (request.headers[LOCAL_SIGN_IN_HEADER] !== undefined && !ownSignInPost && !isOwnPage(request, origin)) {
    replySettings(response, 403, { error: "Use the host's own page" });
    return true;
  }
  const target = request.url;
  if (navigation && origin !== undefined && request.headers.host !== new URL(origin).host
    && target?.startsWith("/") === true && !target.startsWith("//") && !target.includes("\\")) {
    response.writeHead(307, { location: origin + target, "cache-control": "no-store" }).end();
    return true;
  }
  return false;
}

function isOwnPage(request: IncomingMessage, origin: string | undefined): boolean {
  return origin !== undefined && request.headers.host === new URL(origin).host;
}

async function reportSignInOff(localhost: ReturnType<typeof localhostListeners> | undefined, options: LocalSignInOptions | undefined): Promise<void> {
  const reason = await localhost?.claim();
  if (reason !== undefined) options?.onDiagnostic?.(`Local sign-in is off: ${reason}`);
}

/** A browser may try either loopback address for localhost, so another program on the other one would get the sign-in code. */
function localhostListeners(host: Readonly<{
  config: SidecarConfig;
  handleRequest: (request: IncomingMessage, response: ServerResponse) => void;
  upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
  closing: () => boolean;
}>): Readonly<{
  claim: () => Promise<string | undefined>;
  origin: () => string | undefined;
  address: string | undefined;
  pending: () => Promise<unknown> | undefined;
  second: () => Server | undefined;
}> {
  const { bindHost, port } = host.config;
  const address = configuredPageOrigin(host.config);
  let origin: string | undefined;
  let second: Server | undefined;
  const other = bindHost === "127.0.0.1" ? "::1" : bindHost === "::1" ? "127.0.0.1" : undefined;
  const takeOther = async (): Promise<string | undefined> => {
    if (origin !== undefined) return undefined;
    if (other === undefined || address === undefined) return "Sign-in needs the host on 127.0.0.1 or ::1";
    const server = createServer(host.handleRequest);
    server.on("upgrade", host.upgrade);
    try {
      await listen(server, port, other);
      if (host.closing()) {
        server.close();
        return "The host is stopping";
      }
      second = server;
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EADDRINUSE") return "Another program answers on this port at localhost";
      if (code !== "EADDRNOTAVAIL" && code !== "EAFNOSUPPORT") return `Sign-in could not listen at localhost (${code ?? "unknown"})`;
    }
    origin = address;
    return undefined;
  };
  let taking: Promise<string | undefined> | undefined;
  return {
    claim: () => host.closing() ? Promise.resolve("The host is stopping")
      : taking ??= takeOther().finally(() => { taking = undefined; }),
    origin: () => origin,
    address,
    pending: () => taking,
    second: () => second,
  };
}

/** An ended sign-in stops an open page at once. */
export function closeWhenEnded(webSocket: WebSocket, ended: AbortSignal): void {
  const close = (): void => webSocket.close(1008, "signed-out");
  // An abort that already happened fires no event.
  if (ended.aborted) return close();
  ended.addEventListener("abort", close, { once: true });
  webSocket.once("close", () => ended.removeEventListener("abort", close));
}

async function handleHttpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  startedAt: number,
  access: Readonly<{ verification: "on" | "off" | "local"; operatorEmailMissing: boolean }>,
  staticWeb: Awaited<ReturnType<typeof createStaticWebHandler>>,
  serving: Readonly<{ build: string; ready: () => boolean; hold?: { unreadableReason?: string } }>,
): Promise<void> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    sendJson(response, 404, { error: "not found" });
    return;
  }
  if (request.method === "HEAD" && requestPath(request.url) === SIDECAR_HEALTHZ_PATH) {
    sendJson(response, 404, { error: "not found" });
    return;
  }
  if (requestPath(request.url) !== SIDECAR_HEALTHZ_PATH) {
    if (parseRequestTarget(request)?.path === SIDECAR_WEBSOCKET_PATH) return sendJson(response, 404, { error: "not found" });
    await staticWeb(request, response);
    return;
  }
  const ready = serving.ready();
  sendJson(response, access.operatorEmailMissing || !ready ? 503 : 200, {
    status: access.operatorEmailMissing ? "error" : ready ? "ok" : "unavailable",
    version: SIDECAR_VERSION,
    build: serving.build,
    ready,
    uptimeSeconds: Math.floor((performance.now() - startedAt) / 1_000),
    // Deploy checks use this to distinguish a local host from a host behind Access.
    accessVerification: access.verification,
    ...(serving.hold === undefined ? {} : { updateHold: true, updateHoldReason: serving.hold.unreadableReason }),
    ...(access.operatorEmailMissing ? { error: SIDECAR_OPERATOR_EMAIL_MISSING } : {}),
  });
}

async function handleUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  config: SidecarConfig,
  webSocketServer: WebSocketServer,
  accessVerifier: AccessAssertionVerifier | undefined,
  localSignIns: LocalSignIns | undefined,
  localOrigin: string | undefined,
  authenticateSetupHost: StartSidecarOptions["authenticateSetupHost"],
  closing: () => boolean,
): Promise<void> {
  socket.on("error", () => undefined);
  if (parseRequestTarget(request)?.path !== SIDECAR_WEBSOCKET_PATH) return rejectUpgrade(socket, 404, "WebSocket path not found");
  if (accessVerifier === undefined && !directLoopbackRequest(request, { originCheckedSeparately: true, exactAuthority: true })) {
    rejectUpgrade(socket, 403, "Loopback only");
    return;
  }
  if (closing()) {
    rejectUpgrade(socket, 503, "Sidecar is restarting");
    return;
  }
  const authDecision = await authorizeUpgrade(request.headers, request.url ?? "", {
    allowedOrigins: localOrigin === undefined ? config.allowedOrigins : [...config.allowedOrigins, localOrigin],
    authToken: config.authToken.isConfigured() ? config.authToken : undefined,
    accessVerifier,
    localSignIns,
    localOrigin: isOwnPage(request, localOrigin) ? localOrigin : undefined,
  }, request.rawHeaders);
  // Checked again: close may have started while the Access check was in flight.
  if (closing()) {
    rejectUpgrade(socket, 503, "Sidecar is restarting");
    return;
  }
  if (!authDecision.accepted && "refusedAssertion" in authDecision) {
    webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
      logPageConnectionEnd(webSocket, request.headers["user-agent"], "refused sign-in");
      refuseAssertion(webSocket);
    });
    return;
  }
  if (!authDecision.accepted) {
    rejectUpgrade(socket, authDecision.statusCode, authDecision.message);
    return;
  }
  recordUpgradeAuth(request, authDecision, authenticateSetupHost);
  webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
    webSocketServer.emit("connection", webSocket, request);
  });
}

function recordUpgradeAuth(
  request: AccessTaggedRequest,
  decision: Extract<UpgradeAuthDecision, { accepted: true }>,
  authenticateSetupHost: StartSidecarOptions["authenticateSetupHost"],
): void {
  if (decision.accessEmail !== undefined) {
    writeAccessEmail(request, decision.accessEmail);
  }
  if (decision.automationExpiresAt !== undefined) request[AUTOMATION_EXPIRY_PROPERTY] = decision.automationExpiresAt;
  if (decision.operatorAccess !== undefined) request[OPERATOR_ACCESS_PROPERTY] = decision.operatorAccess;
  if (decision.localSignIn !== undefined) request[LOCAL_SIGN_IN_PROPERTY] = decision.localSignIn;
  if (decision.tokenVerified && authenticateSetupHost !== undefined && directLoopbackRequest(request, { originCheckedSeparately: true })) {
    const protocols = request.headers["sec-websocket-protocol"];
    const candidates = typeof protocols === "string"
      ? protocols.split(",").map(protocol => protocol.trim()).filter(protocol => protocol.startsWith(MACHINE_TOKEN_SUBPROTOCOL_PREFIX))
      : [];
    if (candidates.length === 1) {
      const secret = decodeMachineSubprotocol(candidates[0]!);
      if (secret !== undefined) {
        const current = authenticateSetupHost(secret);
        if (current !== undefined) request[SETUP_HOST_PROPERTY] = current;
      }
    }
  }
}

function appAccessVerifier({ appAccess, access }: SidecarConfig, keySet: StartSidecarOptions["accessKeySet"]) {
  return appAccess && createAccessAssertionVerifier({ ...appAccess, excludedAudienceTag: access?.audienceTag, keySet });
}
function buildAccessVerifier(
  config: SidecarConfig,
  { accessKeySet: keySet, personWebOrigin, localSignIns }: StartSidecarOptions,
): AccessAssertionVerifier | undefined {
  const access = config.access;
  if (access === undefined) {
    return undefined;
  }
  const verifier = createAccessAssertionVerifier({
    teamDomain: access.teamDomain,
    audienceTag: access.audienceTag,
    ...(access.operatorEmail === undefined ? {} : { operatorEmail: access.operatorEmail }),
    ...(config.appAccess === undefined ? {} : { excludedAudienceTag: config.appAccess.audienceTag }),
    ...(keySet === undefined ? {} : { keySet }),
  });
  if (personWebOrigin === undefined) return verifier;
  const path = localSignIns?.personCheckPath;
  return { ...verifier, personWebOrigin, ...(path === undefined ? {} : {
    personChecks: openPersonChecks(path, localSignIns?.now, localSignIns?.onDiagnostic, false, personWebOrigin),
  }) };
}

type AccessTaggedRequest = IncomingMessage & { [ACCESS_EMAIL_PROPERTY]?: string; [OPERATOR_ACCESS_PROPERTY]?: VerifiedOperatorAccess; [AUTOMATION_EXPIRY_PROPERTY]?: number; [SETUP_HOST_PROPERTY]?: () => boolean; [LOCAL_SIGN_IN_PROPERTY]?: LocalSignIn };

function writeAccessEmail(request: IncomingMessage, email: string): void {
  (request as AccessTaggedRequest)[ACCESS_EMAIL_PROPERTY] = email;
}

function readAccessEmail(request: IncomingMessage | undefined): string | undefined {
  return request === undefined ? undefined : (request as AccessTaggedRequest)[ACCESS_EMAIL_PROPERTY];
}

function refuseAssertion(webSocket: WebSocket): void {
  webSocket.on("error", () => undefined);
  webSocket.send(
    JSON.stringify({
      type: "error",
      code: "access-assertion-invalid",
      message: "Your Cloudflare sign-in was not accepted.",
    }),
    () => {
      webSocket.close(ACCESS_REFUSAL_CLOSE_CODE, "access-assertion-invalid");
    },
  );
}

function requestPath(requestTarget: string | undefined): string {
  if (requestTarget === undefined) {
    return "";
  }
  const queryStart = requestTarget.indexOf("?");
  return queryStart === -1 ? requestTarget : requestTarget.slice(0, queryStart);
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  body: Readonly<Record<string, unknown>>,
): void {
  const payload = JSON.stringify(body);
  response.writeHead(statusCode, {
    "content-length": Buffer.byteLength(payload),
    "content-type": "application/json",
  });
  response.end(payload);
}

function rejectUpgrade(socket: Duplex, statusCode: number, message: string): void {
  const statusText = statusCode === 400 ? "Bad Request" : statusCode === 403 ? "Forbidden"
    : statusCode === 503 ? "Service Unavailable" : "Not Found";
  const payload = JSON.stringify({ error: message });
  const headers = Object.entries(appHeaders).map(([name, value]) => `${name}: ${value}\r\n`).join("");
  socket.on("error", () => socket.destroy());
  socket.end(
    `HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Type: application/json\r\n${headers}Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
    () => socket.destroy(),
  );
}

async function listen(
  server: Server | import("node:https").Server,
  port: number,
  host: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const handleError = (error: Error): void => {
      server.off("listening", handleListening);
      reject(error);
    };
    const handleListening = (): void => {
      server.off("error", handleError);
      resolve();
    };
    server.once("error", handleError);
    server.once("listening", handleListening);
    server.listen(port, host);
  });
}

/** Sends 1012 and waits for the peer's close, so an immediate terminate does not drop the frame. */
function closeWithRestart(webSocket: WebSocket): Promise<void> {
  if (webSocket.readyState === webSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    const backstop = setTimeout(() => webSocket.terminate(), SIDECAR_CLOSE_HANDSHAKE_MS);
    backstop.unref();
    webSocket.once("close", () => {
      clearTimeout(backstop);
      resolve();
    });
    try {
      if (webSocket.readyState === webSocket.OPEN) webSocket.close(1012, "service-restart");
    } catch {
      // A socket that cannot send its close frame is cut; the "close" listener still resolves.
      webSocket.terminate();
    }
  });
}

async function closeServers(
  server: ReturnType<typeof createServer>,
  webSocketServer: WebSocketServer,
  second?: Server,
): Promise<void> {
  // Listening stops before the close handshakes, so nothing new connects while open sockets finish.
  const serversClosed = Promise.all([
    new Promise<void>((resolve, reject) => {
      webSocketServer.close((error) => {
        if (error === undefined) {
          resolve();
          return;
        }
        reject(error);
      });
    }),
    new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) {
          resolve();
          return;
        }
        reject(error);
      });
    }),
  ]);
  const secondClosed = second === undefined ? undefined : new Promise<void>((resolve) => { second.close(() => resolve()); });
  // Marked handled while the handshakes run; the await below still rethrows the failure.
  serversClosed.catch(() => undefined);
  await Promise.all([...webSocketServer.clients].map(closeWithRestart));
  await serversClosed;
  await secondClosed;
}
