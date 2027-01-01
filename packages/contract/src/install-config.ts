import { dirname, isAbsolute, join, posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { CLIPROXYAPI_HOST_PORT, CODEX_LB_HOST_PORT, TEAMCLAUDE_HOST_PORT } from "./balancer-pages.ts";
import { cairnFolder } from "./cairn-folders.ts";
import {
  ConfigResolutionError,
  resolveConfigFilePath,
  resolveFleetStatePath,
  type ConfigEnvironment,
} from "./config.ts";
import { HOST_INSTALL_MODES, MODEL_BALANCER_IDS, type CairnConfigInput, type HostInstallMode, type ModelBalancerId } from "./config-schema.ts";
export { HOST_INSTALL_MODES, type HostInstallMode };
import { CONNECTOR_UPLINK_PATH } from "./config-values.ts";

export const DEFAULT_INSTALL_CONNECTOR_REDIAL_MS = 250;
export const DEFAULT_INSTALL_FEED = {
  heartbeatSilenceMilliseconds: 10_000,
  heartbeatIntervalMilliseconds: 2_000,
} as const;

export { parseInstallLockHolder } from "./fleet/install-lock-holder.ts";

export function installLockDiagnosticPaths(lockPath: string): Readonly<{ holderPath: string; witnessPath: string }> {
  return { holderPath: `${lockPath}.holder.json`, witnessPath: `${lockPath}.holder.db` };
}

/** The loopback ports a host listens on; each defaults to the port the operator's fleet runs. */
export type InstallPorts = Readonly<{ sidecar?: number; uplink?: number }>;

export type InstallConfigInputs =
  | Readonly<{
      role: "host";
      hostMode?: "web-address";
      nodeId: string;
      /** The browser hostname's origin, the only origin the host's sidecar accepts. */
      browserOrigin: string;
      tunnelName: string;
      environment: ConfigEnvironment;
      ports?: InstallPorts;
    }>
  | Readonly<{
      role: "host";
      hostMode: "local";
      nodeId: string;
      environment: ConfigEnvironment;
      ports?: InstallPorts;
    }>
  | Readonly<{
      role: "member";
      nodeId: string;
      /** The host's uplink address, a ws: or wss: URL. */
      uplinkUrl: string;
      environment: ConfigEnvironment;
    }>;

export const DEFAULT_INSTALL_TUNNEL_NAME = "cairn";
export const HOST_INSTALL_SERVICE_PREFIX = "cairn.";
export const HOST_INSTALL_READINESS_CEILING_MILLISECONDS = 60_000;
export const SNAPSHOT_PRODUCER_LABEL = `${HOST_INSTALL_SERVICE_PREFIX}corpus-snapshot`;
/** Legacy recognition only: the producer's label before CAI-2830. Install, uninstall and the loader still find a job under it. */
export const LEGACY_SNAPSHOT_PRODUCER_LABEL = "com.aidb.corpus.install";
export const SNAPSHOT_PRODUCER_MODULES = [
  "cleanup.mts", "config.mts", "credentials.mts", "current-pointer.mts", "fetch-status.mts",
  "install.mts", "installer-lock.mts", "load-agent.mts", "setup-credentials.mts", "snapshot.mts",
] as const;
export const SNAPSHOT_PRODUCER_TEMPLATE = `launchagents/${SNAPSHOT_PRODUCER_LABEL}.plist`;
export const HOST_INSTALL_BUILT_FILES = [
  "packages/sidecar/dist/bin.js",
  "packages/connector/dist/bin.js",
  "packages/cli/dist/bin.js",
  "packages/cli/dist/setup-plane-check.js",
  "packages/mcp/dist/server.mjs",
  "apps/web/dist/index.html",
] as const;
/**
 * The schema requires a tunnel block on every machine, but only the host runs a tunnel, so a member
 * records this name, which no member process reads.
 */
export const MEMBER_TUNNEL_NAME_PLACEHOLDER = "cairn-member-no-tunnel";
/**
 * Fills the schema's required `tunnel.name` on a local-only host; nothing reads meaning from it
 * (host mode comes solely from `sidecar.hostMode`).
 */
export const LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER = "cairn-host-no-tunnel";

export const HOST_INSTALL_COMPLETION = {
  local: {
    requiredServices: ["sidecar", "herdr", "connector"],
    requiresCloudflared: false,
    requiresCloudflareCleanup: false,
    requiredSetupParts: ["install", "agents"],
    expectedAccessVerification: "local",
  },
  "web-address": {
    requiredServices: ["sidecar", "herdr", "connector", "tunnel"],
    requiresCloudflared: true,
    requiresCloudflareCleanup: true,
    requiredSetupParts: ["install", "connect", "agents"],
    expectedAccessVerification: "on",
  },
} as const satisfies Record<HostInstallMode, {
  readonly requiredServices: readonly ("sidecar" | "herdr" | "connector" | "tunnel")[];
  readonly requiresCloudflared: boolean;
  readonly requiresCloudflareCleanup: boolean;
  readonly requiredSetupParts: readonly ("install" | "connect" | "agents")[];
  readonly expectedAccessVerification: "local" | "on";
}>;

export type HostCompletion = (typeof HOST_INSTALL_COMPLETION)[HostInstallMode];

/** Reads only `sidecar.hostMode`; absent means `"web-address"`. */
export function hostInstallMode(config: Readonly<{ sidecar: Readonly<{ hostMode?: HostInstallMode | undefined }> }>): HostInstallMode {
  return config.sidecar.hostMode ?? "web-address";
}

/** What a finished host install of this mode requires, shared by install, setup, health and uninstall. */
export function expectedHostCompletion(mode: HostInstallMode): HostCompletion {
  return HOST_INSTALL_COMPLETION[mode];
}

export const LOOPBACK_BIND_HOST = "127.0.0.1";
export const DEFAULT_INSTALL_SIDECAR_PORT = 8420;
export const DEFAULT_INSTALL_UPLINK_PORT = 8422;
export const DEFAULT_MODEL_RELAY_PORT = 8424;
export const DEFAULT_INSTALL_WEBHOOK_PORT = 8426;
export { CLIPROXYAPI_HOST_PORT, CODEX_LB_HOST_PORT, TEAMCLAUDE_HOST_PORT };
export const CLIPROXY_AUTH_DIR = "/data/auth";
export const CODEX_LB_OAUTH_HOST_PORT = 1455;
/** A client's loopback listeners sit apart from the balancers' own ports, so one machine can hold both. */
export const DEFAULT_GATEWAY_CLIENT_PORTS: Readonly<Record<ModelBalancerId, number>> = { claude: 13456, codex: 12455, gemini: 18317 };

type PortHolder = Readonly<{ port?: number | undefined }>;
type ListenerPortConfig = Readonly<{
  sidecar: PortHolder & Readonly<{ fleet?: Readonly<{ uplink?: PortHolder | undefined }> | undefined }>;
  connector?: Readonly<{ uplink?: PortHolder | undefined; modelGateway?: Readonly<Partial<Record<ModelBalancerId, PortHolder | undefined>>> | undefined }> | undefined;
  modelRelay?: (PortHolder & Readonly<{ balancers?: readonly ModelBalancerId[] | undefined }>) | undefined;
}>;

/**
 * Every loopback port the model gateway can hold on this machine. A gateway machine holds all its balancer ports
 * (a dropped kind's container keeps publishing); a client holds a port only for each kind its block configures.
 */
export function gatewayListenerPorts(config: Pick<ListenerPortConfig, "connector" | "modelRelay">, gatewayMachine: boolean): number[] {
  const client = config.connector?.modelGateway;
  if (config.modelRelay === undefined && client === undefined) return [];
  if (!gatewayMachine) return MODEL_BALANCER_IDS.flatMap(kind => client?.[kind] === undefined ? [] : [client[kind].port ?? DEFAULT_GATEWAY_CLIENT_PORTS[kind]]);
  const gemini = client?.gemini?.port ?? (config.modelRelay?.balancers?.includes("gemini") ? CLIPROXYAPI_HOST_PORT : undefined);
  return [TEAMCLAUDE_HOST_PORT, CODEX_LB_HOST_PORT, CODEX_LB_OAUTH_HOST_PORT, ...(gemini === undefined ? [] : [gemini])];
}

/** The one list of every loopback port a host's listeners hold; the installer and the webhook startup gate both read it. */
export function hostListenerPorts(config: ListenerPortConfig, options: Readonly<{ gatewayMachine: boolean; notificationsPort?: number | undefined }>): number[] {
  return [
    config.sidecar.port, config.sidecar.fleet?.uplink?.port, config.connector?.uplink?.port, options.notificationsPort,
    config.modelRelay?.port ?? DEFAULT_MODEL_RELAY_PORT, ...gatewayListenerPorts(config, options.gatewayMachine),
  ].filter((port) => port !== undefined);
}
/** The lowest port an install accepts. This is install policy: the config schema allows lower ports. */
export const MINIMUM_INSTALL_PORT = 1024;
const HERDR_DIRECTORY_NAME = "herdr";
const HERDR_STATE_FEED_SOCKET_NAME = "herdr.sock";
const HERDR_CLIENT_SOCKET_NAME = "herdr-client.sock";
/** herdr v0.9.0's wire layout, and the short SHA of its release tag, which the hello records. */
const INSTALL_HERDR_PROTOCOL_VERSION = 22;
const INSTALL_HERDR_SOURCE_REVISION = "cca4af8dfad1";

/** One Herdr session's state-feed and client sockets; herdr's default session keeps them in the Herdr folder itself. */
export function herdrSocketPaths(herdrDirectory: string, session: string | undefined): Readonly<{ stateFeed: string; client: string }> {
  const sockets = session === undefined ? herdrDirectory : join(herdrDirectory, "sessions", session);
  return { stateFeed: join(sockets, HERDR_STATE_FEED_SOCKET_NAME), client: join(sockets, HERDR_CLIENT_SOCKET_NAME) };
}

export class InstallInputError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "InstallInputError";
  }
}

/**
 * The config a fresh install writes for one role. Tunables carry the values the operator's fleet
 * runs; every machine-specific path derives from the same environment the loader reads, so the
 * written file resolves the way the processes that load it will.
 */
export function buildInstallConfig(inputs: InstallConfigInputs): CairnConfigInput {
  if (inputs.nodeId.trim().length === 0 || inputs.nodeId !== inputs.nodeId.trim()) {
    throw new InstallInputError("the node id must be non-empty and carry no surrounding spaces");
  }
  const directories = resolveInstallDirectories(inputs.environment);
  if (inputs.role === "host") {
    const ports = requireInstallPorts(inputs.ports);
    if (inputs.hostMode === "local") {
      return {
        ...sharedMachineConfig(inputs.nodeId, directories, ports.sidecar),
        sidecar: {
          ...loopbackSidecar([`http://localhost:${ports.sidecar}`], ports.sidecar),
          hostMode: "local",
          fleet: {
            machines: [],
            uplink: { bindHost: LOOPBACK_BIND_HOST, port: ports.uplink },
          },
        },
        tunnel: { name: LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER },
      };
    }
    return {
      ...sharedMachineConfig(inputs.nodeId, directories, ports.sidecar),
      sidecar: {
        ...loopbackSidecar([requireBrowserOrigin(inputs.browserOrigin)], ports.sidecar),
        fleet: {
          machines: [],
          uplink: { bindHost: LOOPBACK_BIND_HOST, port: ports.uplink },
        },
      },
      tunnel: { name: requireTunnelName(inputs.tunnelName) },
    };
  }
  return {
    ...sharedMachineConfig(inputs.nodeId, directories, DEFAULT_INSTALL_SIDECAR_PORT),
    // A member serves no browser; the block exists because the schema requires one on every machine.
    sidecar: loopbackSidecar([`http://${LOOPBACK_BIND_HOST}:${DEFAULT_INSTALL_SIDECAR_PORT}`], DEFAULT_INSTALL_SIDECAR_PORT),
    tunnel: { name: MEMBER_TUNNEL_NAME_PLACEHOLDER },
    connector: {
      paths: { stateRoot: join(directories.cairnState, "connector") },
      uplink: {
        url: requireUplinkUrl(inputs.uplinkUrl),
        bindHost: LOOPBACK_BIND_HOST,
        port: DEFAULT_INSTALL_UPLINK_PORT,
        credentialPath: join(directories.cairnState, "credentials", `${inputs.nodeId}.json`),
        helloTimeoutMilliseconds: 5_000,
        keepaliveIntervalMilliseconds: 25_000,
        keepaliveTimeoutMilliseconds: 10_000,
        reconnectInitialDelayMilliseconds: DEFAULT_INSTALL_CONNECTOR_REDIAL_MS,
        reconnectMaxDelayMilliseconds: 4_000,
      },
      daemon: {
        clientSocketUrl: unixSocketUrl(join(directories.herdr, HERDR_CLIENT_SOCKET_NAME)),
        protocolVersion: INSTALL_HERDR_PROTOCOL_VERSION,
        forkCommit: INSTALL_HERDR_SOURCE_REVISION,
        helloTimeoutMilliseconds: 5_000,
        maxFrameBytes: 4_194_304,
      },
      session: {
        defaultGeometryWidth: 120,
        defaultGeometryHeight: 40,
        maxPendingFrames: 256,
        maxPendingBytes: 1_048_576,
        reobserveBudget: 64,
        reobserveWindowMilliseconds: 60_000,
        baselineTimeoutMilliseconds: 10_000,
      },
    },
  };
}

type InstallDirectories = Readonly<{
  home: string;
  herdr: string;
  cairnState: string;
}>;

function resolveInstallDirectories(environment: ConfigEnvironment): InstallDirectories {
  const home = environment.HOME;
  if (home === undefined || !isAbsolute(home)) {
    throw new ConfigResolutionError("Cannot resolve the home directory. Set HOME to an absolute directory.");
  }
  // The herdr folder sits under the config home Cairn reads. On Windows, Herdr's default without XDG_CONFIG_HOME is
  // %APPDATA%\herdr, so Herdr's task sets HERDR_SOCKET_PATH and install sets the user's HERDR_SOCKET_PATH to the same socket (CAI-5773).
  const configHome = dirname(dirname(resolveConfigFilePath(environment)));
  return {
    home,
    herdr: join(configHome, HERDR_DIRECTORY_NAME),
    cairnState: dirname(resolveFleetStatePath(undefined, environment)),
  };
}

export function resolveSetupLockPath(environment: ConfigEnvironment): string {
  return join(resolveInstallDirectories(environment).cairnState, "setup-lock.db");
}

export function resolveInstallLockPath(environment?: ConfigEnvironment): string {
  return join(dirname(resolveFleetStatePath(undefined, environment)), "install-lock.db");
}

export function resolveSetupAnswersPath(environment: ConfigEnvironment): string {
  return join(dirname(resolveConfigFilePath(environment)), "setup-answers.json");
}

export function resolveHostInstallPaths(environment: ConfigEnvironment, nodeId: string) {
  const directories = resolveInstallDirectories(environment);
  const configHome = dirname(dirname(resolveConfigFilePath(environment)));
  return {
    ...directories,
    configHome,
    stateHome: dirname(directories.cairnState),
    configPath: resolveConfigFilePath(environment),
    lockPath: resolveInstallLockPath(environment),
    recordPath: join(directories.cairnState, "install-record.json"),
    corpusBootstrapPath: join(directories.cairnState, "corpus-bootstrap.json"),
    corpusKnownHostsPath: join(directories.cairnState, "corpus-bootstrap-known-hosts"),
    credentialPath: join(directories.cairnState, "credentials", `${nodeId}.json`),
    keyPath: join(directories.cairnState, "keys", `cairn-${nodeId}-corpus`),
    publisherConfigPath: join(directories.home, ".config", "aidb-corpus", "config.json"),
    authoringRoot: join(directories.cairnState, "authoring"),
    // The producer publishes the pointer where the installed sidecar reads it.
    corpusHome: join(directories.cairnState, "corpus"),
    historicalCorpusHome: join(directories.home, ".local", "share", "aidb-corpus"),
    tunnelConfigPath: join(cairnFolder(configHome), "cloudflared.yml"),
    logDirectory: join(directories.cairnState, "logs"),
  };
}

export function resolveSnapshotProducerPaths(paths: Pick<ReturnType<typeof resolveHostInstallPaths>, "home" | "publisherConfigPath">, platform: NodeJS.Platform) {
  const path = platform === "win32" ? win32 : posix;
  const directory = path.dirname(paths.publisherConfigPath);
  const bin = path.join(directory, "bin");
  return {
    directory, bin,
    key: path.join(directory, "id_ed25519"),
    publicKey: path.join(directory, "id_ed25519.pub"),
    installer: path.join(bin, "install.mts"),
    savedPlist: path.join(paths.home, "Library", "LaunchAgents", `${SNAPSHOT_PRODUCER_LABEL}.plist`),
    legacySavedPlist: path.join(paths.home, "Library", "LaunchAgents", `${LEGACY_SNAPSHOT_PRODUCER_LABEL}.plist`),
  };
}

export function buildSnapshotProducerInvocation(inputs: Readonly<{
  platform: NodeJS.Platform; node: string; home: string; publisherConfigPath: string;
  owner: string; fetchIntervalMinutes: number; freshnessWindowMinutes: number;
}>) {
  const paths = resolveSnapshotProducerPaths(inputs, inputs.platform);
  return {
    platform: inputs.platform, executable: inputs.node, argv: [paths.installer], scriptArguments: [],
    home: inputs.home, unsetEnvironment: ["AIDB_CORPUS_CONFIG"], owner: inputs.owner,
    intervalSeconds: Math.round(inputs.fetchIntervalMinutes * 60), freshnessWindowMinutes: inputs.freshnessWindowMinutes,
  };
}

type SharedHostInstallConfigInputs = Readonly<{
  nodeId: string;
  reviewResearchHostNodeId: string;
  environment: ConfigEnvironment;
  repositoryRoot: string;
  nodeProgram: string;
  connectorLabel: string;
  session?: string;
  ports?: InstallPorts;
}>;

export type HostInstallConfigInputs =
  | (SharedHostInstallConfigInputs & Readonly<{
      hostMode?: "web-address";
      browserOrigin: string;
      uplinkHostname: string;
      tunnelName: string;
    }>)
  | (SharedHostInstallConfigInputs & Readonly<{
      hostMode: "local";
    }>);

export function buildHostInstallConfig(inputs: HostInstallConfigInputs): CairnConfigInput {
  const host = buildInstallConfig(inputs.hostMode === "local"
    ? { role: "host", hostMode: "local", nodeId: inputs.nodeId, environment: inputs.environment, ...(inputs.ports === undefined ? {} : { ports: inputs.ports }) }
    : { role: "host", nodeId: inputs.nodeId, browserOrigin: inputs.browserOrigin, tunnelName: inputs.tunnelName, environment: inputs.environment, ...(inputs.ports === undefined ? {} : { ports: inputs.ports }) });
  const uplinkPort = host.sidecar.fleet!.uplink!.port;
  const member = buildInstallConfig({
    role: "member", nodeId: inputs.nodeId, environment: inputs.environment,
    uplinkUrl: `ws://${LOOPBACK_BIND_HOST}:${uplinkPort}${CONNECTOR_UPLINK_PATH}`,
  });
  const paths = resolveHostInstallPaths(inputs.environment, inputs.nodeId);
  // herdr's default session uses unscoped sockets and has no session field.
  const session = inputs.session === "default" ? undefined : inputs.session;
  const sockets = herdrSocketPaths(paths.herdr, session);
  if (member.connector === undefined) throw new InstallInputError("missing host connector template");
  return {
    ...host,
    daemon: {
      ...host.daemon,
      stateFeedUrl: unixSocketUrl(sockets.stateFeed),
      ...(session === undefined ? {} : { session }),
    },
    sidecar: {
      ...host.sidecar,
      webBuildDirectory: join(inputs.repositoryRoot, "apps", "web", "dist"),
      fleet: { machines: [{ nodeId: inputs.nodeId, credentialPath: paths.credentialPath }], uplink: host.sidecar.fleet!.uplink },
    },
    fleet: { reviewResearchHostNodeId: inputs.reviewResearchHostNodeId },
    tunnel: inputs.hostMode === "local"
      ? { name: LOCAL_HOST_TUNNEL_NAME_PLACEHOLDER }
      : {
          name: inputs.tunnelName,
          browserHostname: new URL(inputs.browserOrigin).hostname,
          uplinkHostname: inputs.uplinkHostname,
        },
    connector: {
      ...member.connector,
      uplink: { ...member.connector.uplink, port: uplinkPort },
      daemon: { ...member.connector.daemon, clientSocketUrl: unixSocketUrl(sockets.client) },
      supervisor: { kind: "launchd", label: inputs.connectorLabel },
      corpusMcpHost: { nodePath: inputs.nodeProgram, serverPath: join(inputs.repositoryRoot, "packages", "mcp", "dist", "server.mjs") },
    },
  };
}

function sharedMachineConfig(
  nodeId: string,
  directories: InstallDirectories,
  sidecarPort: number,
): Omit<CairnConfigInput, "sidecar" | "tunnel"> {
  return {
    daemon: {
      baseUrl: `http://${LOOPBACK_BIND_HOST}:${sidecarPort}`,
      stateFeedUrl: unixSocketUrl(join(directories.herdr, HERDR_STATE_FEED_SOCKET_NAME)),
      nodeId,
    },
    lease: { ttlMilliseconds: 60_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 10_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 2_000,
      maxReplyFrameBytes: 65_536,
      deliveryTimeoutMilliseconds: 5_000,
      pollIntervalMilliseconds: 50,
      observationLines: 40,
    },
    spawn: {
      startTimeoutMilliseconds: 120_000,
      readinessTimeoutMilliseconds: 120_000,
      daemonCallTimeoutMilliseconds: 10_000,
    },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { ...DEFAULT_INSTALL_FEED },
    paths: {
      sessionRoot: join(directories.cairnState, "sessions"),
      corpusRoot: join(directories.cairnState, "corpus"),
      spawnRoot: directories.home,
    },
    corpus: {
      authoringRoot: join(directories.cairnState, "authoring"),
      databasePath: join(directories.cairnState, "corpus.db"),
    },
  };
}

function loopbackSidecar(allowedOrigins: string[], port: number): CairnConfigInput["sidecar"] {
  return {
    bindHost: LOOPBACK_BIND_HOST,
    port,
    helloTimeoutMilliseconds: 5_000,
    allowedOrigins,
    // The passphrase is minted by the host install step that prints it once; nothing mints it here.
    authToken: null,
  };
}

// Percent-encodes the path the way the herdr client decodes it, so a space or a percent sign survives.
function unixSocketUrl(socketPath: string): string {
  return `unix://${pathToFileURL(socketPath).pathname}`;
}

/** Each port defaults; a chosen one must be a whole number the schema accepts, and no two may share. */
function requireInstallPorts(ports: InstallPorts | undefined): Required<InstallPorts> {
  const chosen = { sidecar: ports?.sidecar ?? DEFAULT_INSTALL_SIDECAR_PORT, uplink: ports?.uplink ?? DEFAULT_INSTALL_UPLINK_PORT };
  for (const [name, port] of Object.entries(chosen)) requireInstallPort(port, `the ${name} port`);
  if (chosen.sidecar === chosen.uplink) throw new InstallInputError("the sidecar and uplink ports must differ");
  return chosen;
}

export function requireInstallPort(port: number, name: string): number {
  if (!Number.isInteger(port) || port < MINIMUM_INSTALL_PORT || port > 65_535) {
    throw new InstallInputError(`${name} must be a whole number from ${MINIMUM_INSTALL_PORT} to 65535`);
  }
  return port;
}

function requireBrowserOrigin(value: string): string {
  const parsed = parseUrl(value, "the browser origin");
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new InstallInputError(`the browser origin must be an http or https origin, not ${parsed.protocol}`);
  }
  if (parsed.pathname !== "/" || parsed.search.length > 0 || parsed.hash.length > 0 || parsed.username.length > 0) {
    throw new InstallInputError("the browser origin must be an origin only, with no path, query or credentials");
  }
  return parsed.origin;
}

function requireUplinkUrl(value: string): string {
  const parsed = parseUrl(value, "the uplink URL");
  if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
    throw new InstallInputError(`the uplink URL must be a ws or wss URL, not ${parsed.protocol}`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new InstallInputError("the uplink URL (--uplink-url) must carry no credentials; the machine credential authenticates it");
  }
  // The connector presents its secret as a WebSocket subprotocol, so a query or fragment has no
  // legitimate use here and may hold a token; the message never echoes it.
  if (value.includes("?") || value.includes("#")) {
    throw new InstallInputError(
      "the uplink URL (--uplink-url) must carry no query string or fragment; the machine credential goes to the host as a WebSocket subprotocol, never in the URL",
    );
  }
  return value;
}

function requireTunnelName(value: string): string {
  if (value.trim().length === 0 || value !== value.trim()) {
    throw new InstallInputError("the tunnel name must be non-empty and carry no surrounding spaces");
  }
  return value;
}

function parseUrl(value: string, inputName: string): URL {
  if (!URL.canParse(value)) {
    throw new InstallInputError(`${inputName} is not a URL`);
  }
  return new URL(value);
}

export const MEMBER_INSTALL_SERVICE_PREFIX = "cairn.";
export const MEMBER_INSTALL_ADMISSION_CEILING_MILLISECONDS = 60_000;
export const MEMBER_INSTALL_POLL_MILLISECONDS = 500;
export const MEMBER_HANDOFF_CEILING_MILLISECONDS = 180_000;
export const MEMBER_INSTALL_BUILT_FILES = [
  "packages/connector/dist/bin.js",
  "packages/cli/dist/bin.js", "packages/mcp/dist/server.mjs",
] as const;

export function resolveMemberInstallPaths(environment: ConfigEnvironment, nodeId: string) {
  const paths = resolveHostInstallPaths(environment, nodeId);
  return {
    home: paths.home, herdr: paths.herdr, cairnState: paths.cairnState,
    configHome: paths.configHome, stateHome: paths.stateHome, configPath: paths.configPath,
    lockPath: paths.lockPath, recordPath: paths.recordPath, credentialPath: paths.credentialPath,
    keyPath: paths.keyPath, logDirectory: paths.logDirectory,
  };
}

export type MemberInstallConfigInputs = Readonly<{
  nodeId: string; uplinkUrl: string; environment: ConfigEnvironment;
  browserOrigin?: string | undefined;
  repositoryRoot: string; nodeProgram: string; connectorLabel: string; session?: string;
}>;

export function buildMemberInstallConfig(inputs: MemberInstallConfigInputs): CairnConfigInput {
  const member = buildInstallConfig({ ...inputs, role: "member" });
  const paths = resolveMemberInstallPaths(inputs.environment, inputs.nodeId);
  const session = inputs.session === "default" ? undefined : inputs.session;
  const sockets = herdrSocketPaths(paths.herdr, session);
  if (member.connector === undefined) throw new InstallInputError("missing member connector template");
  return {
    ...member,
    daemon: { ...member.daemon, stateFeedUrl: unixSocketUrl(sockets.stateFeed), ...(session === undefined ? {} : { session }) },
    connector: {
      ...member.connector,
      uplink: { ...member.connector.uplink, ...(inputs.browserOrigin === undefined ? {} : { browserOrigin: requireBrowserOrigin(inputs.browserOrigin) }) },
      daemon: { ...member.connector.daemon, clientSocketUrl: unixSocketUrl(sockets.client) },
      supervisor: { kind: "launchd", label: inputs.connectorLabel },
      corpusMcpHost: { nodePath: inputs.nodeProgram, serverPath: join(inputs.repositoryRoot, "packages", "mcp", "dist", "server.mjs") },
    },
  };
}
