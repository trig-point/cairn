import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { accountCacheFolder, accountConfigFolder, accountStateFolder, cairnFolder, CODEX_PROFILE_FOLDER_NAME, CONFIG_DIRECTORY_NAME, CONFIG_HOME_FALLBACK_SEGMENTS, corpusWriteLockPath, CORPUS_STAGING_FOLDER_PREFIX, SESSION_CLAIM_LOCK_FOLDER_NAME, SESSION_MOVE_JOURNAL_FOLDER_NAME, SESSION_MOVE_STAGING_FOLDER_NAME, STATE_HOME_FALLBACK_SEGMENTS, WINDOWS_PNPM_SHIM_FOLDER_NAME, windowsDataFolder } from "./cairn-folders.ts";
import {
  configSchema,
  configSchemaForHome,
  isReviewHistoryDatabasePath,
  type CairnConfig,
} from "./config-schema.ts";
import { machineNameSchema } from "./fleet/join.ts";
import { GITHUB_API_ORIGIN, GITHUB_WEB_ORIGIN, HERDR_SIGNING_DIRECTORY_NAME, HERDR_SIGNING_ROLLBACK_RECORD_PREFIX } from "./config-values.ts";
import { LANE_TEMPLATES_FILE_NAME } from "./lane-templates.ts";
import { isLoopbackBind } from "./protocol.ts";

export { absentPathIdentity, reviewRoundTokenDirectoryAllowed, reviewRoundTokenHome, validLocalDirectoryPath } from "./review-round-token-directory.ts";

export { ownReleasePath, runningRelease } from "./own-release.ts";
export { readConnectorRuntimeDigest, readSidecarRuntimeDigest, readSidecarRuntimeDigestParallel, readReleaseDigests, readNotificationRuntimeDigest, readModelRelayRuntimeDigest, type ReleaseDigests } from "./runtime-release.ts";

export {
  configSchema,
  notificationConfigSchema,
  readNotificationConfig,
  standaloneNotificationConfigSchema,
  DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS,
  DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS,
  DEFAULT_CONNECTOR_UPLINK_MAX_BUDGET_MILLISECONDS,
  DEFAULT_CONNECTOR_UPLINK_MAX_OUTSTANDING_ACTIONS,
  DEFAULT_CONNECTOR_UPLINK_MAX_OBSERVATION_ACTIONS,
  DEFAULT_CONNECTOR_PROCESS_TABLE_MAX_BUFFER_BYTES,
  DEFAULT_KILL_CAPTURE_CAP_MILLISECONDS,
  DEFAULT_KILL_MAX_CAPTURED_PROCESSES,
  DEFAULT_KILL_OBSERVATION_BUDGET_MILLISECONDS,
  MAXIMUM_TIMER_DELAY_MILLISECONDS,
  DEFAULT_UPLINK_MAX_OBSERVATION_ACTIONS,
  DEFAULT_CONNECTOR_SESSION_MAX_PENDING_BYTES,
  DEFAULT_CONNECTOR_SESSION_MAX_PENDING_FRAMES,
  DEFAULT_CORPUS_PUBLISHER_CONFIG_RELATIVE_PATH,
  DEFAULT_CLAUDE_HOME_RELATIVE_PATH,
  DEFAULT_CODEX_APP_SERVER_IDLE_STOP_MILLISECONDS,
  DEFAULT_CODEX_HOME_RELATIVE_PATH,
  DEFAULT_GEMINI_HOME_RELATIVE_PATH,
  DEFAULT_TRANSCRIPT_DEPARTED_SESSION_GRACE_MILLISECONDS,
  DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES,
  MAX_TRANSCRIPT_INLINE_CLIP_BYTES,
  MAX_TRANSCRIPT_REPLY_FRAME_BYTES,
  MIN_TRANSCRIPT_INLINE_CLIP_BYTES,
  DEFAULT_LEASE_RESUME_WINDOW_MILLISECONDS,
  DEFAULT_PANE_READ_LINES,
  externalizedConfigPaths,
  DEFAULT_RECENT_READ_DEADLINE_MILLISECONDS,
  DEFAULT_UPLINK_INITIAL_TRANSIT_ALLOWANCE_MS,
  DEFAULT_UPLINK_LATE_REPLY_GRACE_MS,
  DEFAULT_UPLINK_MAXIMUM_TRANSIT_ALLOWANCE_MS,
  DEFAULT_UPLINK_MINIMUM_ACTION_BUDGET_MS,
  DEFAULT_UPLINK_MAX_PENDING_ACTIONS,
  identityBearingConfigPaths,
  DEFAULT_MODEL_BALANCER_IDS,
  HOST_INSTALL_MODES,
  MODEL_BALANCER_IDS,
  getLocalProviderUsage,
  getProviderUsageSource,
  getProviderUsageSourceNodeId,
  MAX_PANE_RESIZE_DIMENSION,
  MAX_WINDOW_SAMPLES,
  MIN_PANE_RESIZE_DIMENSION,
  PANE_RESIZE_CONFIRM_INTERVAL_MS,
  PANE_RESIZE_CONFIRM_WINDOW_MS,
  PANE_RESIZE_DEBOUNCE_MS,
  READINESS_SAMPLE_INTERVAL_MS,
  READINESS_STABLE_WINDOW_MS,
  REDACTED_CONFIG_VALUE,
  SecretValue,
  gatewayDockerEndpointSchema,
  APP_SETTINGS_SCHEMAS,
  isOperatorEmail,
  isCorpusSectionPrefix,
  webhookSettingsSchema,
} from "./config-schema.ts";
export {
  HERDR_SIGNING_IDENTITY_NAME,
  HERDR_SIGNING_IDENTIFIER,
  HERDR_SIGNING_LOCK_NAME,
  HERDR_SIGNING_CREATION_MARKER_NAME,
  HERDR_SIGNING_SWAP_MARKER_NAME,
  HERDR_SIGNING_ROLLBACK_SUFFIX,
  HERDR_SIGNING_TOOL_CEILING_MS,
  HERDR_SIGNING_KEYCHAIN_DUMP_CEILING_MS,
  HERDR_SIGNING_KEYCHAIN_DUMP_OUTPUT_LIMIT_BYTES,
  HERDR_SIGNING_SECURITY_PROGRAM,
  HERDR_SIGNING_CODESIGN_PROGRAM,
  HERDR_SIGNING_OPENSSL_PROGRAM,
  HERDR_SIGNING_OSASCRIPT_PROGRAM,
  HERDR_SIGNING_PLUTIL_PROGRAM,
  HERDR_SIGNING_TOOL_PATH,
  CONNECTOR_RESTART_COMMAND,
  CONNECTOR_SUPERVISOR_EXECUTABLES,
  DEFAULT_CONNECTOR_RESTART_TIMEOUT_MILLISECONDS,
  DEFAULT_CONNECTOR_SUPERVISOR_TARGETS,
  LEGACY_CONNECTOR_LAUNCHD_LABEL,
  SYSTEMD_UNIT_TYPE_SUFFIX_PATTERN,
  SYSTEMD_USER_UNIT_NAME_MAX_LENGTH,
  SYSTEMD_USER_UNIT_NAME_PATTERN,
  SOURCE_REVISION_FILE_NAME,
  SOURCE_REVISION_INPUT_FILE_NAME,
  SOURCE_REVISION_URL_PATH,
  DEFAULT_NEGLECT_DAYS,
  LINEAR_CONFIG_KEY,
  SETUP_GITHUB_ED25519_PIN,
  WEBHOOK_LISTENER_LIMITS,
} from "./config-values.ts";
export { describeHerdrSession, HERDR_DEFAULT_SESSION_LABEL, HERDR_SESSION_NAME_PATTERN } from "./herdr-session.ts";
export { BUILD_CAPABILITIES_FILE } from "./config-values.ts";
export { commitCountOf, processReleaseBuild, readBootstrapUrl, readCommitCount, readReleaseBuild, releaseReadsRegistryV2 } from "./release-build.ts";
export { isReleaseBuild } from "./fleet/uplink-wire.ts";
export type { AppListenerConfig, CairnConfig, CairnConfigInput, HostInstallMode, ModelBalancerId, NotificationConfig, NotificationConfigResult, NotificationSettings } from "./config-schema.ts";
export type { LocalProviderUsage } from "./config-schema.ts";

/** A single router per service account, even when a second config names another state directory. */
export function resolveNotificationLockPath(accountHome: string = userInfo().homedir): string {
  return join(accountStateFolder(accountHome), "notification-lock.db");
}

/** Cairn reads the user-owned file `${XDG_CONFIG_HOME:-$HOME/.config}/cairn/config.json`. */
export const CONFIG_FILE_NAME = "config.json";
export const HOST_CUTOVER_SUFFIX = ".local-cutover";
export { accountCacheFolder, accountConfigFolder, accountStateFolder, cairnFolder, CODEX_PROFILE_FOLDER_NAME, CONFIG_DIRECTORY_NAME, CONFIG_HOME_FALLBACK_SEGMENTS, corpusWriteLockPath, STATE_HOME_FALLBACK_SEGMENTS, WINDOWS_PNPM_SHIM_FOLDER_NAME, windowsDataFolder, SESSION_CLAIM_LOCK_FOLDER_NAME, SESSION_MOVE_JOURNAL_FOLDER_NAME, SESSION_MOVE_STAGING_FOLDER_NAME, CORPUS_STAGING_FOLDER_PREFIX };
export const DOCKER_DESKTOP_HOST = "host.docker.internal";

/**
 * Revocation memory is state Cairn owns, not configuration a person edits, so it defaults under
 * `${XDG_STATE_HOME:-$HOME/.local/state}/cairn/` rather than beside config.json.
 */
export const FLEET_STATE_FILE_NAME = "fleet-revocation.json";
export const DISPATCH_ROSTER_FILE_NAME = "dispatch-roster.json";
export function resolveCorpusSyncPaths(environment: ConfigEnvironment = process.env) {
  const stateDirectory = join(dirname(resolveFleetStatePath(undefined, environment)), "corpus-sync");
  return {
    stateDirectory, jobPath: join(stateDirectory, "job.json"), statusPath: join(stateDirectory, "status.json"),
    runLockPath: join(stateDirectory, "run-lock.db"), supervisorGuardPath: join(stateDirectory, "supervisor-guard.db"),
    attemptPath: join(stateDirectory, "attempt.json"), transitionPath: join(stateDirectory, "transition.json"),
    receiptPath: join(stateDirectory, "receipt.json"), knownHostsPath: join(stateDirectory, "known_hosts"),
    episodePath: join(stateDirectory, "episode.json"),
  };
}

/** All signers for an account share a lock, regardless of HOME or XDG overrides. */
export function resolveHerdrSigningStateDirectory(accountHome: string = userInfo().homedir): string {
  if (!isAbsolute(accountHome)) throw new Error("The signing account home must be absolute");
  return join(accountStateFolder(accountHome), HERDR_SIGNING_DIRECTORY_NAME);
}

export function resolveHerdrSigningRollbackRecord(stateDirectory: string, target: string): string {
  return join(stateDirectory, HERDR_SIGNING_ROLLBACK_RECORD_PREFIX + createHash("sha256").update(target).digest("hex") + ".json");
}

export type ConfigEnvironment = Readonly<{
  HOME?: string;
  XDG_CONFIG_HOME?: string;
  XDG_STATE_HOME?: string;
  MODELS_ENV?: string;
}>;

export interface ConfigIssue {
  readonly code: string;
  readonly missing: boolean;
  readonly path: string;
  readonly rule?: string;
}

/**
 * Why `loadConfig` could not produce a config, so a caller can act on the kind without parsing
 * message text: the file is absent, cannot be located or read, is not JSON, or fails the schema.
 */
export type ConfigFailure = "missing" | "unreadable" | "malformed" | "invalid";

export interface LoadConfigOptions {
  readonly configPath?: string;
  readonly environment?: ConfigEnvironment;
  /**
   * Receives each advisory line about the file, such as a retired key that was ignored. Defaults to
   * stderr, never stdout, because an MCP server's stdout is its protocol stream.
   */
  readonly onWarning?: (message: string) => void;
}

/**
 * The agent credential store removed from Cairn (CAI-2047). A config that still names it loads with
 * the key stripped and a warning, because older processes and a rollback still require the key.
 */
export const RETIRED_AGENT_CREDENTIALS_KEY = "agentRuntimeCredentials";
const STDERR_FILE_DESCRIPTOR = 2;
// Commands reread files and reporters refresh them, but the advisory belongs to the process.
const warnedRetiredConfigPaths = new Set<string>();

export class ConfigResolutionError extends Error {
  readonly configPath: string | undefined;
  readonly issues: readonly ConfigIssue[];
  /** Set on every error `loadConfig` throws; other resolvers leave it unset. */
  readonly failure: ConfigFailure | undefined;

  public constructor(
    message: string,
    options: Readonly<{
      configPath?: string;
      issues?: readonly ConfigIssue[];
      failure?: ConfigFailure;
    }> = {},
  ) {
    super(message);
    this.name = "ConfigResolutionError";
    this.configPath = options.configPath;
    this.issues = options.issues ?? [];
    this.failure = options.failure;
  }

  public toJSON(): {
    readonly name: string;
    readonly message: string;
    readonly configPath: string | undefined;
    readonly issues: readonly ConfigIssue[];
    readonly failure: ConfigFailure | undefined;
  } {
    return {
      name: this.name,
      message: this.message,
      configPath: this.configPath,
      issues: this.issues,
      failure: this.failure,
    };
  }
}

export function resolveConfigFilePath(
  environment: ConfigEnvironment = process.env,
): string {
  const configuredHome = environment.XDG_CONFIG_HOME;
  const configHome =
    configuredHome === undefined || configuredHome.length === 0
      ? resolveHomeConfigDirectory(environment)
      : configuredHome;

  if (!isAbsolute(configHome)) {
    throw new ConfigResolutionError(
      "Cairn config location must be an absolute path. Set XDG_CONFIG_HOME to an absolute directory.",
    );
  }

  return join(cairnFolder(configHome), CONFIG_FILE_NAME);
}

export function canonicalBrowserOrigin(value: string): string | undefined {
  const url = URL.parse(value);
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) return undefined;
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) return undefined;
  return url.origin;
}

export function configuredPublicBrowserOrigin(allowedOrigins: readonly string[], hostname: string | undefined): string | undefined {
  const host = URL.parse(`https://${hostname ?? ""}`)?.hostname;
  if (host === undefined || host !== hostname?.toLowerCase()) return undefined;
  const origins = new Set(allowedOrigins.map(canonicalBrowserOrigin).filter(origin =>
    origin?.startsWith("https:") === true && new URL(origin).hostname === host));
  return origins.size === 1 ? origins.values().next().value : undefined;
}

export function configuredPageOrigin(
  sidecar: Pick<CairnConfig["sidecar"], "access" | "allowedOrigins" | "bindHost" | "port">,
  hostname?: string,
): string | undefined {
  if (sidecar.access !== undefined) {
    return configuredPublicBrowserOrigin(sidecar.allowedOrigins, hostname);
  }
  if (!isLoopbackBind(sidecar.bindHost) || sidecar.port === 0) return undefined;
  return new URL(`http://localhost:${sidecar.port}`).origin;
}

export function machineNameConfigPath(environment: ConfigEnvironment): string {
  return join(dirname(resolveConfigFilePath(environment)), "machine-name.json");
}

export function resolveLaneTemplatesPath(environment: ConfigEnvironment = process.env): string {
  return join(dirname(resolveConfigFilePath(environment)), LANE_TEMPLATES_FILE_NAME);
}

export function readMachineName(environment: ConfigEnvironment): string | undefined {
  try {
    return machineNameSchema.parse(JSON.parse(readFileSync(machineNameConfigPath(environment), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function resolveDispatchRosterPath(
  configuredPath: string | undefined,
  environment: ConfigEnvironment = process.env,
): string {
  if (configuredPath !== undefined && configuredPath.length > 0) {
    if (!isAbsolute(configuredPath)) {
      throw new ConfigResolutionError(
        `Cairn dispatch roster path must be an absolute path, but "${configuredPath}" is relative. Set fleet.dispatchRosterPath to an absolute file path.`,
      );
    }
    return configuredPath;
  }
  return join(resolveConfigDirectory(environment), DISPATCH_ROSTER_FILE_NAME);
}

/**
 * Where this sidecar keeps revocation memory. A configured path wins so one machine can run two
 * sidecars against two state files; otherwise the state home supplies it. Absolute either way,
 * because the sidecar resolves it once at startup and then holds it across a working-directory
 * change it does not control.
 */
export function resolveFleetStatePath(
  configuredStatePath: string | undefined,
  environment: ConfigEnvironment = process.env,
): string {
  if (configuredStatePath !== undefined && configuredStatePath.length > 0) {
    if (!isAbsolute(configuredStatePath)) {
      throw new ConfigResolutionError(
        `Cairn fleet state path must be an absolute path, but "${configuredStatePath}" is relative. Set sidecar.fleet.statePath to an absolute file path.`,
      );
    }
    return configuredStatePath;
  }
  return join(cairnFolder(resolveStateHomeDirectory(environment)), FLEET_STATE_FILE_NAME);
}

export function resolveRegistryReloadPaths(environment: ConfigEnvironment, attemptId: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(attemptId)) {
    throw new ConfigResolutionError("Invalid admission attempt identity.");
  }
  const root = join(dirname(resolveFleetStatePath(undefined, environment)), "install-admission");
  const directory = join(root, attemptId);
  return { root, directory, requestPath: join(root, "request.json"), resultPath: join(directory, "result.json"), repairPath: join(directory, "original.json"), candidatePath: join(directory, "candidate.json") };
}

export function resolveWebBuildDirectory(configuredDirectory: string | undefined): string | undefined {
  if (configuredDirectory === undefined) return undefined;
  if (!isAbsolute(configuredDirectory)) {
    throw new ConfigResolutionError(
      `Cairn web build directory must be an absolute path, but "${configuredDirectory}" is relative. Set sidecar.webBuildDirectory to an absolute directory.`,
    );
  }
  return configuredDirectory;
}

/**
 * The locks beside the state document. Derived rather than configured: two sidecars pointed at one
 * state file must contend for one lock, which a second config key would let an operator defeat.
 * `textLockPath` is the file earlier releases wrote, which nothing reads now.
 */
export function resolveFleetStateLockPaths(statePath: string): Readonly<{ runLockPath: string; textLockPath: string }> {
  return { runLockPath: `${statePath}.run-lock.db`, textLockPath: `${statePath}.lock` };
}

/** The host's record of the repositories the fleet works in, beside the state document. */
export function resolveArchitectureStorePath(statePath: string): string {
  return `${statePath}.architecture.json`;
}

/** What the host remembers of each machine's operating system and Cairn build, beside the state document. */
export function resolveMachineReportsPath(statePath: string): string {
  return `${statePath}.machine-reports.json`;
}

/** The host's last answer about newer builds, beside the state document. */
export function resolveProvenBuildsPath(statePath: string): string {
  return `${statePath}.proven-builds.json`;
}

export function resolveAgentConfigToolingDirectory(accountHome = userInfo().homedir): string {
  if (!isAbsolute(accountHome)) throw new Error("Agent config requires an absolute account home");
  return join(accountHome, "Developer", "agent-config", "codex", "cairn-tooling");
}

export function resolveTaskLedgerPath(
  environment: ConfigEnvironment = process.env,
): string {
  return join(cairnFolder(resolveStateHomeDirectory(environment)), "tasks.sqlite");
}

/** Each backup role keeps its job file, run lock, known-hosts file and status under this directory. */
export const BACKUP_DIRECTORY_NAME = "backup";

/** `<state home>/cairn/backup/<role>`; the role names one scheduled backup job on this machine. */
export function resolveBackupRoleDirectory(
  role: string,
  environment: ConfigEnvironment = process.env,
): string {
  return join(cairnFolder(resolveStateHomeDirectory(environment)), BACKUP_DIRECTORY_NAME, role);
}

/**
 * The backup job's only remote is a GitHub repository over SSH (`git@github.com:<owner>/<repo>.git`).
 * The HTTPS origin answers the anonymous visibility probe, and the meta endpoint publishes the SSH
 * host keys the job pins in its own known-hosts file.
 */
export const BACKUP_GITHUB_SSH_HOST = "github.com";
export const BACKUP_GITHUB_SSH_USER = "git";
export const BACKUP_GITHUB_HTTPS_ORIGIN = GITHUB_WEB_ORIGIN;
export const BACKUP_GITHUB_META_URL = "https://api.github.com/meta";
export { GITHUB_API_ORIGIN };
export const GITHUB_GRAPHQL_ENDPOINT = `${GITHUB_API_ORIGIN}/graphql`;
export const LINEAR_GRAPHQL_ENDPOINT = "https://api.linear.app/graphql";
export const GITHUB_HOST = "github.com";
export const GITHUB_TOKEN_EXPIRATION_HEADER = "github-authentication-token-expiration";
export const GITHUB_AWS_OIDC_AUDIENCE = "sts.amazonaws.com";

export const SETUP_CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
export const SETUP_CLOUDFLARE_TOKEN_PAGE = "https://dash.cloudflare.com/profile/api-tokens";
export const SETUP_CLOUDFLARE_ADD_SITE = "https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/";
export const SETUP_CLOUDFLARE_ONE_ORIGIN = "https://one.dash.cloudflare.com";
export const SETUP_CLOUDFLARE_ACCESS_SUFFIX = ".cloudflareaccess.com";
export const SETUP_CLOUDFLARE_TUNNEL_SUFFIX = ".cfargotunnel.com";

function resolveStateHomeDirectory(environment: ConfigEnvironment): string {
  const configuredStateHome = environment.XDG_STATE_HOME;
  const stateHome =
    configuredStateHome === undefined || configuredStateHome.length === 0
      ? join(
          resolveHomeDirectory(
            environment,
            "Cannot resolve the Cairn state directory. Set XDG_STATE_HOME or HOME first.",
          ),
          ...STATE_HOME_FALLBACK_SEGMENTS,
        )
      : configuredStateHome;
  if (!isAbsolute(stateHome)) {
    throw new ConfigResolutionError(
      "Cairn state location must be an absolute path. Set XDG_STATE_HOME to an absolute directory.",
    );
  }
  return stateHome;
}

function resolveConfigDirectory(environment: ConfigEnvironment): string {
  return dirname(resolveConfigFilePath(environment));
}

// A config that cannot be located (no home, a relative XDG_CONFIG_HOME) cannot be read either.
function locateConfigFile(environment: ConfigEnvironment | undefined): string {
  try {
    return resolveConfigFilePath(environment);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigResolutionError(message, { failure: "unreadable" });
  }
}

export async function loadConfig(
  options: LoadConfigOptions = {},
): Promise<CairnConfig> {
  const configPath = options.configPath ?? locateConfigFile(options.environment);
  const fileContents = await readConfigFile(configPath);
  return parseExistingConfig(fileContents, configPath, options);
}

// Corpus path resolvers stay synchronous while sharing the install config's schema and warnings.
export function loadConfigSync(options: LoadConfigOptions = {}): CairnConfig {
  const configPath = options.configPath ?? locateConfigFile(options.environment);
  let fileContents: string;
  try {
    fileContents = readFileSync(configPath, "utf8");
  } catch (error: unknown) {
    throw new ConfigResolutionError(
      `Unable to read Cairn config file "${configPath}": ${readFailureReason(error)}.`,
      { configPath, failure: errorCode(error) === "ENOENT" ? "missing" : "unreadable" },
    );
  }
  return parseExistingConfig(fileContents, configPath, options);
}

function readReviewDatabaseIdentity(path: string) {
  const filename = realpathSync.native(path);
  const expected = statSync(filename, { bigint: true });
  if (!expected.isFile() || expected.nlink !== 1n) throw new Error("Expected a regular file with one link");

  const descriptor = openSync(filename, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== expected.dev || opened.ino !== expected.ino) {
      throw new Error("The file changed during preflight");
    }
    return { filename, device: opened.dev, inode: opened.ino };
  } finally {
    closeSync(descriptor);
  }
}

export function requireReviewHistoryDatabase(config: CairnConfig, legacyDatabasePath: string, configPath: string): string {
  const fail = (message: string): ConfigResolutionError => new ConfigResolutionError(
    `${message} Check "reviewHistory.databasePath" in Cairn config file "${configPath}".`,
    { configPath, failure: "invalid" },
  );
  const review = config.reviewHistory;
  if (review?.dataHostNodeId !== config.daemon.nodeId || review.databasePath === undefined) {
    throw fail("The review database is available only on the configured data host.");
  }
  if (!isReviewHistoryDatabasePath(legacyDatabasePath)) throw fail("The legacy review database path must be absolute and local.");

  let configured: ReturnType<typeof readReviewDatabaseIdentity>;
  let legacy: ReturnType<typeof readReviewDatabaseIdentity>;
  try {
    configured = readReviewDatabaseIdentity(review.databasePath);
    legacy = readReviewDatabaseIdentity(legacyDatabasePath);
  } catch {
    throw fail("Both review database paths must name a readable regular file with one link.");
  }
  if (configured.filename !== legacy.filename || configured.device !== legacy.device || configured.inode !== legacy.inode) {
    throw fail("Cairn and the legacy service resolve different review databases.");
  }
  return configured.filename;
}

export function requireCorpusDataPath(config: CairnConfig, key: "authoringRoot" | "databasePath", configPath: string): string {
  const value = config.corpus[key];
  if (value === undefined) {
    throw new ConfigResolutionError(`Missing "corpus.${key}" in Cairn config file "${configPath}".`, {
      configPath, failure: "invalid", issues: [{ code: "invalid_type", missing: true, path: `corpus.${key}` }],
    });
  }
  if (!isAbsolute(value)) {
    throw new ConfigResolutionError(`"corpus.${key}" in Cairn config file "${configPath}" must be an absolute path.`, {
      configPath, failure: "invalid",
    });
  }
  return value;
}

export function loadCorpusDataPath(key: "authoringRoot" | "databasePath", environment: ConfigEnvironment = process.env): string {
  const configPath = resolveConfigFilePath(environment);
  try {
    return requireCorpusDataPath(loadConfigSync({ environment, configPath }), key, configPath);
  } catch (error) {
    if (!(error instanceof ConfigResolutionError)) throw error;
    throw new ConfigResolutionError(`Cannot resolve "corpus.${key}": ${error.message}`, {
      configPath, ...(error.failure === undefined ? {} : { failure: error.failure }), issues: error.issues,
    });
  }
}

/** Validates existing config text without rewriting the file or retaining the retired key. */
export function parseExistingConfig(
  fileContents: string,
  configPath: string,
  options: Pick<LoadConfigOptions, "environment" | "onWarning"> = {},
): CairnConfig {
  const parsedConfig = parseConfigFile(fileContents, configPath);
  if (stripRetiredAgentCredentials(parsedConfig) && !warnedRetiredConfigPaths.has(resolve(configPath))) {
    warnedRetiredConfigPaths.add(resolve(configPath));
    deliverWarning(
      `config ${configPath}: "${RETIRED_AGENT_CREDENTIALS_KEY}" is ignored by this release; keep it for older Cairn processes and rollback until a wipe and reinstall`,
      options.onWarning ?? writeConfigWarningToStderr,
    );
  }
  const home = options.environment?.HOME;
  const validationResult = (home ? configSchemaForHome(home) : configSchema).safeParse(parsedConfig);

  if (!validationResult.success) {
    const issues = validationResult.error.issues.map(toConfigIssue);
    throw new ConfigResolutionError(formatValidationError(configPath, issues), {
      configPath,
      issues,
      failure: "invalid",
    });
  }

  return validationResult.data;
}

/**
 * Writes one config warning line to stderr synchronously, so a closed stderr pipe throws here, where
 * the caller can catch it, instead of as an asynchronous stream error that ends the process.
 */
export function writeConfigWarningToStderr(message: string): void {
  writeSync(STDERR_FILE_DESCRIPTOR, `${message}\n`);
}

// Only the key is removed, whatever its value; the value is never read, so it cannot reach a message.
function stripRetiredAgentCredentials(parsedConfig: unknown): boolean {
  if (!namesRetiredAgentCredentials(parsedConfig)) return false;
  delete parsedConfig[RETIRED_AGENT_CREDENTIALS_KEY];
  return true;
}

export function namesRetiredAgentCredentials(config: unknown): config is Record<string, unknown> {
  return typeof config === "object" && config !== null && !Array.isArray(config)
    && Object.hasOwn(config, RETIRED_AGENT_CREDENTIALS_KEY);
}

function deliverWarning(message: string, onWarning: (message: string) => void): void {
  try {
    onWarning(message);
  } catch {
    // The warning is advisory; the stripped config is the result, so a failed delivery never fails the load.
  }
}

// Windows does not set HOME, and a child process with a filtered environment (an MCP server under
// codex) may not inherit one, so the config home falls back to the OS home directory.
export function withSystemHome(environment: ConfigEnvironment): ConfigEnvironment {
  const configuredHome = environment.HOME;
  return configuredHome === undefined || configuredHome.length === 0 ? { ...environment, HOME: homedir() } : environment;
}

function resolveHomeConfigDirectory(environment: ConfigEnvironment): string {
  return join(
    resolveHomeDirectory(
      withSystemHome(environment),
      "Cannot resolve the Cairn config file. Set XDG_CONFIG_HOME or HOME first.",
    ),
    ...CONFIG_HOME_FALLBACK_SEGMENTS,
  );
}

// The caller supplies the message because the two homes fail for different reasons and name
// different environment variables, and a shared message would send the reader to the wrong one.
function resolveHomeDirectory(environment: ConfigEnvironment, failure: string): string {
  const homeDirectory = environment.HOME;
  if (homeDirectory === undefined || homeDirectory.length === 0) {
    throw new ConfigResolutionError(failure);
  }
  return homeDirectory;
}

async function readConfigFile(configPath: string): Promise<string> {
  try {
    return await readFile(configPath, "utf8");
  } catch (error: unknown) {
    throw new ConfigResolutionError(
      `Unable to read Cairn config file "${configPath}": ${readFailureReason(error)}.`,
      { configPath, failure: errorCode(error) === "ENOENT" ? "missing" : "unreadable" },
    );
  }
}

function parseConfigFile(fileContents: string, configPath: string): unknown {
  try {
    return JSON.parse(fileContents) as unknown;
  } catch {
    throw new ConfigResolutionError(
      `Cairn config file "${configPath}" is not valid JSON.`,
      { configPath, failure: "malformed" },
    );
  }
}

function toConfigIssue(issue: { code: string; message: string; path: PropertyKey[]; params?: Record<string, unknown> | undefined }): ConfigIssue {
  return {
    code: issue.code,
    missing: issue.code === "invalid_type" && issue.message.endsWith("received undefined"),
    path: formatConfigPath(issue.path),
    ...(typeof issue.params?.rule === "string" ? { rule: issue.params.rule } : {}),
  };
}

function formatConfigPath(path: readonly PropertyKey[]): string {
  if (path.length === 0) {
    return "<root>";
  }
  return path.map((pathSegment) => String(pathSegment)).join(".");
}

function formatValidationError(configPath: string, issues: readonly ConfigIssue[]): string {
  const missingPaths = issues
    .filter((issue) => issue.missing)
    .map((issue) => `"${issue.path}"`);
  const invalidPaths = issues
    .filter((issue) => !issue.missing)
    .map((issue) => issue.rule === undefined ? `"${issue.path}"` : `"${issue.path}" (${issue.rule})`);

  const errorParts: string[] = [];
  if (missingPaths.length > 0) {
    errorParts.push(`missing required key${missingPaths.length === 1 ? "" : "s"}: ${missingPaths.join(", ")}`);
  }
  if (invalidPaths.length > 0) {
    errorParts.push(`invalid key${invalidPaths.length === 1 ? "" : "s"}: ${invalidPaths.join(", ")}`);
  }

  return `Cairn config file "${configPath}" is invalid, ${errorParts.join("; ")}.`;
}

function readFailureReason(error: unknown): string {
  const code = errorCode(error);
  if (code === "ENOENT") {
    return "file not found";
  }
  if (code === "EACCES" || code === "EPERM") {
    return "permission denied";
  }
  return "read failed";
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

export function resolveFleetDefaultsSourcePath(configuredPath: string): string {
  if (!isAbsolute(configuredPath)) throw new ConfigResolutionError("Fleet defaults source path must be absolute");
  return configuredPath;
}

export function resolveModelSettingsPaths(stateRoot: string | undefined, environment: ConfigEnvironment = process.env, platform: string = process.platform) {
  const installedPath = environment.MODELS_ENV || join(resolveConfigDirectory(environment), "models.env");
  if (!isAbsolute(installedPath)) throw new ConfigResolutionError("Models registry path must be absolute");
  const root = stateRoot ?? join(dirname(resolveFleetStatePath(undefined, environment)), "connector");
  if (!isAbsolute(root)) throw new ConfigResolutionError("Connector state root must be absolute");
  const resetSocketPath = platform === "win32"
    ? `\\\\.\\pipe\\cairn-settings-${createHash("sha256").update(root).digest("hex").slice(0, 24)}`
    : join(root, "settings-reset.sock");
  return { installedPath, recordPath: installedPath + ".installed.json", lockPath: installedPath + ".lock", resetSocketPath };
}

/** Where this machine's connector listens for corpus writes to relay; the MCP host connects here. */
export function resolveCorpusRelaySocketPath(stateRoot: string, platform: string = process.platform): string {
  if (!isAbsolute(stateRoot)) throw new ConfigResolutionError("Connector state root must be absolute");
  return platform === "win32"
    ? `\\\\.\\pipe\\cairn-corpus-relay-${createHash("sha256").update(stateRoot).digest("hex").slice(0, 24)}`
    : join(stateRoot, "corpus-relay.sock");
}

export function resolveSpawnRelaySocketPath(stateRoot: string, platform: string = process.platform): string {
  if (!isAbsolute(stateRoot)) throw new ConfigResolutionError("Connector state root must be absolute");
  return platform === "win32"
    ? `\\\\.\\pipe\\cairn-spawn-relay-${createHash("sha256").update(stateRoot).digest("hex").slice(0, 24)}`
    : join(stateRoot, "spawn-relay.sock");
}

export const DEFAULT_SETTINGS_RESET_TIMEOUT_MILLISECONDS = 5_000;
export const SETUP_MAC_BROWSER_PROGRAM = "open";
export const SETUP_WINDOWS_BROWSER_PROGRAM = "rundll32.exe";
export const SETUP_WINDOWS_BROWSER_ARGUMENT = "url.dll,FileProtocolHandler";

export function resolveSelfRevokeSocketPath(stateRoot: string, platform: string = process.platform): string {
  if (!isAbsolute(stateRoot)) throw new ConfigResolutionError("Connector state root must be absolute");
  return platform === "win32"
    ? `\\\\.\\pipe\\cairn-self-revoke-${createHash("sha256").update(stateRoot).digest("hex").slice(0, 24)}`
    : join(stateRoot, "self-revoke.sock");
}

export { GITHUB_FINE_GRAINED_TOKEN_PREFIX, scheduledReviewRepositorySchema, githubAccessChangeSchema, githubAccessVaultSchema, type GitHubAccessVaultRows } from "./config-schema.ts";
