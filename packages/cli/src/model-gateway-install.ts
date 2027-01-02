import { LOCAL_TOOL_HANG_CEILING_MS, WSL_HOLDER_START_MILLISECONDS } from "./outside-command-limits.ts";
import { ConfigPublicationError, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { spawn } from "node:child_process";
import { createDockerBackendSelector, securePrivateDirectory } from "@cairn/host-service";
import { randomUUID, X509Certificate } from "node:crypto";
import { addAbortListener } from "node:events";
import { existsSync } from "node:fs";
import { chmod, lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createInterface } from "node:readline/promises";
import { readGatewayMoveRefusal, readGatewayStanding } from "@cairn/contract/host-record";
import { findGatewayPin, MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES, MODEL_GATEWAY_VOLUME_NAMES, MODEL_GATEWAY_STOP_SECONDS, TEAMCLAUDE_ACCOUNT_PREDICATES_SCRIPT, TEAMCLAUDE_PLACEHOLDER_ACCOUNT } from "@cairn/contract/fleet";
import { DEFAULT_MODEL_BALANCER_IDS, MODEL_BALANCER_IDS, type ModelBalancerId } from "@cairn/contract/config";
import { CLIPROXY_AUTH_DIR, CLIPROXYAPI_HOST_PORT, CODEX_LB_HOST_PORT, CODEX_LB_OAUTH_HOST_PORT, TEAMCLAUDE_HOST_PORT } from "@cairn/contract/install-config";
import type { InstallRecord } from "./install-shared-types.ts";
import { endpointLine, GEMINI_VOLUME, recordedGeminiImage } from "./uninstall-gateway-warnings.ts";
import { IMAGE_ID, receiptPath, type ReceiptItem } from "@cairn/contract/install-receipt";
import { markInstallReceipt, receiptSite, recordInstallWrite, type ReceiptSite } from "./install-receipt-writes.ts";
import { ADD_ACCOUNTS_WITH, ADD_GEMINI_KEY_WITH, CAIRN_CREATED_LABEL, cancelGeminiRemoval, CODEX_SIGN_IN_OWED, GATEWAY_LOGIN_COMMAND, GATEWAY_SIGN_IN_COMPLETE, gatewayMoveKind, gatewayMoveOpen, gatewayPartlyCheckedLine, earlierGatewayPinLine, geminiSettingWarning, openGatewayMove, resolveInstalledGemini, type ModelGatewayContainerRecord, type ModelGatewayInstallRecord, type ModelGatewayResourceRecord } from "./model-gateway-record.ts";
import { runDockerStream } from "./model-gateway-stream.ts";
import type { FilterProof, ModelGatewayRuntime, DockerCommandResult, DockerOutputMode, DockerProgramRunner, DockerArgumentPrivacy, ModelGatewayDockerAdapter, ModelGatewayPlanOverride } from "./model-gateway-runtime.ts";
import { readCodexAccountPresence, readCodexDashboardAnswer, readCodexDashboardSetup, withinGatewayReadiness, type DashboardSessionTransport } from "./model-gateway-dashboard.ts";
import { CODEX_LB_CONTAINER_PORT, CODEX_LB_VOLUME, CodexLoginsProblem, codexSignInStep, ensureCodexLogins, untriedCodexSignIn, type CodexSignIn } from "./codex-lb-logins.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { installWait, type InstallProgress } from "./install-progress.ts";
import { removeContainer, removeVolume } from "./uninstall-docker.ts";
import { showBrowserPage, type DashboardBrowser } from "./dashboard-browser.ts";
import { discardTypedAhead } from "./terminal-typed-ahead.ts";
import { desktopPasteFiles, readPastedValue, WindowsPasteCancelled, type PasteFiles } from "./setup-handoffs.ts";
import { readHiddenPassword } from "./herdr-signing/password.ts";
import { publicSetupFailureReason, SetupCancelled } from "./setup-types.ts";
import { wslDockerPermissionHint } from "./setup-prerequisites.ts";
import { companyAccountFailures, companyApiKey, companyModelMap, companyName, companyOrder, companyUrl, TEAMCLAUDE_COMPANY_ACCOUNT_SCRIPT, type CompanyAccount } from "./teamclaude-company-account.ts";
export type { DockerCommandResult, DockerOutputMode, DockerProgramRunner, ModelGatewayDockerAdapter, ModelGatewayPlanOverride } from "./model-gateway-runtime.ts";

export const TEAMCLAUDE_IMAGE = MODEL_GATEWAY_IMAGES.claude.reference;
export const CODEX_LB_IMAGE = MODEL_GATEWAY_IMAGES.codex.reference;
const CLIPROXY_LOG_TMPFS_MB = 16;
export { CAIRN_CREATED_LABEL } from "./model-gateway-record.ts";

export function teamClaudeCaPath(stateDirectory: string): string {
  return join(stateDirectory, "model-gateway", "teamclaude-ca.pem");
}

type PortMapping = Readonly<{ hostPort: number; containerPort: number }>;
export type ContainerPlan = Readonly<{
  kind: "teamclaude" | "codex-lb" | "cliproxyapi";
  name: string;
  image: string;
  volume: string;
  mountPath: string;
  ports: readonly PortMapping[];
  command: readonly string[];
  restartPolicy: "no" | "always";
  environment?: Readonly<Record<string, string>>;
  entrypoint?: string;
  readOnlyVolume?: boolean;
  /** One that Docker is removing or could not remove is still read, so that the run can remove it. */
  leftover?: true;
  tmpfs?: Readonly<{ path: string; options: string }>;
}>;
const BALANCER_OF: Readonly<Record<ContainerPlan["kind"], ModelBalancerId>> = { teamclaude: "claude", "codex-lb": "codex", cliproxyapi: "gemini" };
type ImageSettings = Readonly<{ command: readonly string[] | null; entrypoint: readonly string[] | null; repoDigests: readonly string[] }>;
type ModelGatewayPlan = Readonly<{
  balancers: readonly ModelBalancerId[];
  teamClaude: ContainerPlan;
  teamClaudeLogin: ContainerPlan;
  codexLb: ContainerPlan;
  cliproxy: ContainerPlan;
  publicCaPath: string;
}>;
type ModelGatewayResourceInputs = Readonly<{
  adapter: ModelGatewayDockerAdapter;
  /** connector.codexGatewayImage; required, so a caller cannot forget that codex-lb runs its owner's image. */
  codexGatewayImage: string | undefined;
  /** Whether this run may ask a person to sign in. */
  askForSignIn: boolean;
  /** The sign-in command works on every kind; an install leaves the running ones alone while it adds or finishes another. */
  everyKind?: boolean;
  /** The person ordered it: without `gemini` in `balancers`, delete its container and keys. Otherwise a deselected Gemini stays. */
  removeGemini?: boolean;
  signal?: AbortSignal;
  balancers?: readonly ModelBalancerId[];
  sidecarPort?: number;
  stateDirectory: string;
  rerunCommand: string;
  platform: NodeJS.Platform;
  record: InstallRecord;
  persist: () => Promise<void>;
  print: (line: string) => void;
  planOverride?: ModelGatewayPlanOverride;
  healthPolling?: ModelGatewayHealthPolling;
  clock?: AdmissionClock;
  progress?: InstallProgress;
  confirmTeamClaudeLogin?: () => Promise<boolean>;
  confirmTeamClaudeCompany?: () => Promise<boolean>;
  confirmCodexLogin?: (signal?: AbortSignal) => Promise<boolean>;
  /** A sign-in that reads ready now counts without a person's saved confirmation. */
  confirmExistingCodexLogin?: (signal?: AbortSignal) => Promise<boolean>;
  loginPrompt?: (question: string, signal?: AbortSignal) => Promise<string>;
  stdoutIsTerminal?: boolean;
  dashboardSessionTransport?: DashboardSessionTransport;
  dashboardBrowser?: DashboardBrowser;
  /** Where the TeamClaude code is pasted when the adapter can supply stdin; defaults to the desktop editor when there is one. */
  pasteFiles?: PasteFiles;
  /** Reads the TeamClaude code when no editor opens; defaults to a hidden terminal prompt. */
  readCode?: (prompt: string, signal: AbortSignal) => Promise<string>;
  /** Makes the CA folder private on Windows; a test injects a replacement instead of calling PowerShell. */
  createPrivateDirectories?: (directories: readonly string[]) => Promise<void>;
  /** Writes codex-lb's login files; on Windows production callers pass the private writer. */
  writeOperations?: ConfigWriteOperations | undefined;
  /** Where each Docker object Cairn creates is recorded for uninstall; production callers always pass it. */
  receipt?: ReceiptSite;
}>;
type ExistingContainer = Readonly<{ exists: false }> | Readonly<{ exists: true; id: string; running: boolean; restarting: boolean }>;
type EnsuredContainer = Readonly<{ id: string; created: boolean; needsStart?: boolean; restartWas?: string }>;
type VolumeInventory = Readonly<{ exists: boolean }>;
type TeamClaudeCaResult = Readonly<{ certificate: string; initializedCa: boolean }> | Readonly<{ reason: string; initializedCa: boolean }>;
type TeamClaudeAccountPreflight = Readonly<{
  accountState: ClaudeAccountState | undefined;
  certificate?: string;
  initializeCaInContainerId?: string;
  needsVolumeProbe?: boolean;
}>;
type TeamClaudeAccountPreflightResult = TeamClaudeAccountPreflight | Readonly<{ reason: string }>;
type ModelGatewayInstallPreflight = Readonly<{
  plan: ModelGatewayPlan;
  /** The kinds to mark unfinished before the first write: each one that is not recorded and running. */
  starting: readonly ModelBalancerId[];
  existingContainers: ReadonlyMap<string, ExistingContainer>;
  accountState: ClaudeAccountState | undefined;
  certificate?: string;
  initializeCaInContainerId?: string;
}>;
type ModelGatewayInstallPreflightResult = ModelGatewayInstallPreflight | Readonly<{ reason: string }>;
type GatewayPreflightInputs = Pick<ModelGatewayResourceInputs, "adapter" | "codexGatewayImage" | "askForSignIn" | "everyKind" | "record" | "healthPolling" | "clock" | "progress" | "signal" | "dashboardSessionTransport">;

export type ModelGatewayHealthPolling = Readonly<{
  now: () => number;
  wait: (milliseconds: number) => Promise<void>;
}>;

// Docker leaves an empty Tmpfs out of its answer and refuses a template that names a missing field; `index` reads null.
const CONTAINER_INSPECT_FORMAT = '{{.Id}}|{{.Config.Image}}|{{.HostConfig.RestartPolicy.Name}}|{{.HostConfig.NetworkMode}}|{{json .NetworkSettings.Ports}}|{{json .Mounts}}|{{.State.Running}}|{{.State.Restarting}}|{{json .Config.Cmd}}|{{json .Config.Entrypoint}}|{{json .HostConfig.PortBindings}}|{{.Image}}|{{json (index .HostConfig "Tmpfs")}}|{{.State.Status}}';
const IMAGE_INSPECT_FORMAT = "{{json .Config.Entrypoint}}|{{json .Config.Cmd}}|{{json .RepoDigests}}";
const TEAMCLAUDE_HEALTH_INSPECT_FORMAT = "{{.State.Running}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}";
const TEAMCLAUDE_CA_IN_CONTAINER = "/data/teamclaude-ca.pem";
const TEAMCLAUDE_ACCOUNT_STATE_IN_CONTAINER = "/data/teamclaude.json";
/** Docker waits longer before each restart, so a server that keeps ending is seen waiting well within this. */
const RESTART_NOTICE_MILLISECONDS = 5_000;
/** `held`: only Cairn's placeholder keeps the server running. `empty`: no row at all. `missing`: rows, but none that can sign in. */
type ClaudeAccountState = "configured" | "paid-only" | "held" | "empty" | "missing";
/** `unread`: nobody could tell; only a run that asks nobody continues with it. */
type ClaudeReading = ClaudeAccountState | "unread";
const CLAUDE_ACCOUNT_STATES: readonly string[] = ["configured", "paid-only", "held", "empty", "missing"] satisfies readonly ClaudeAccountState[];
function hasServerCredential(state: ClaudeReading | undefined): boolean {
  return state === "configured" || state === "paid-only";
}

// TeamClaude 1.1.21 resolves only OAuth entries with accessToken or API-key entries with apiKey.
const TEAMCLAUDE_ACCOUNT_STATE_FUNCTION = TEAMCLAUDE_ACCOUNT_PREDICATES_SCRIPT + String.raw`
function accountState(accounts) {
  if (accounts.some((account) => account === null || typeof account !== "object" || Array.isArray(account)
    || !["oauth", "apikey"].includes(account.type))) return "unverifiable";
  const credentials = accounts.filter((account) => {
    const credential = account.type === "oauth" ? account.accessToken : account.apiKey;
    return typeof credential === "string" && credential.trim().length > 0 && !account.importFrom && !isPlaceholderAccount(account);
  });
  if (credentials.some((account) => !isPaidKeyAccount(account))) return "configured";
  if (credentials.length > 0) return "paid-only";
  if (accounts.some((account) => account.importFrom)) return "unverifiable";
  return accounts.length === 0 ? "empty" : accounts.some(isPlaceholderAccount) ? "held" : "missing";
}
`;
const TEAMCLAUDE_ACCOUNT_STATE_SCRIPT = TEAMCLAUDE_ACCOUNT_STATE_FUNCTION + String.raw`
const fs = require("node:fs");
let state = "unverifiable";
let descriptor;
try {
  descriptor = fs.openSync("${TEAMCLAUDE_ACCOUNT_STATE_IN_CONTAINER}", fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  const details = fs.fstatSync(descriptor);
  const limit = 1048576;
  if (!details.isFile() || details.size > limit) throw new Error();
  const buffer = Buffer.alloc(limit + 1);
  let size = 0;
  while (size <= limit) {
    const count = fs.readSync(descriptor, buffer, size, buffer.length - size, size);
    if (count === 0) break;
    size += count;
  }
  if (size > limit) throw new Error();
  const bytes = buffer.subarray(0, size);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error();
  const config = JSON.parse(text);
  if (config === null || typeof config !== "object" || Array.isArray(config) || !Array.isArray(config.accounts)) throw new Error();
  state = accountState(config.accounts);
} catch (error) {
  if (descriptor === undefined && error.code === "ENOENT") state = "empty";
} finally {
  if (descriptor !== undefined) {
    try { fs.closeSync(descriptor); } catch { state = "unverifiable"; }
  }
}
process.stdout.write(state + "\n");
`;
// TeamClaude's own documented example (docs/quota.md). Its default is off.
const TEAMCLAUDE_QUOTA_PROBE_SECONDS = 300;
/** Not part of any account name: Settings blanks a name that contains a stored key, and would then not recognise the placeholder. */
const TEAMCLAUDE_PLACEHOLDER_KEY = "switched-off";
/**
 * Prepares a volume before its server starts, because TeamClaude exits at once without an account row, and prints the account
 * state. An absent interval means nobody chose; any value, 0 included, is a person's choice. Killing the Docker client
 * leaves this running in the container, so it takes the limit and ends itself.
 */
const TEAMCLAUDE_PREPARE_SCRIPT = TEAMCLAUDE_ACCOUNT_STATE_FUNCTION + String.raw`
const [budget, placeholder, probe] = process.argv.slice(1);
const limit = setTimeout(() => process.exit(1), Number(budget));
(async () => {
  let state = "unverifiable";
  await require("/app/src/config.js").atomicConfigUpdate((config) => {
    if (probe === "probe" && !("quotaProbeSeconds" in config)) config.quotaProbeSeconds = ${TEAMCLAUDE_QUOTA_PROBE_SECONDS};
    if (placeholder === "placeholder" && config.accounts.length === 0) {
      config.accounts.push({ name: "${TEAMCLAUDE_PLACEHOLDER_ACCOUNT}", type: "apikey", apiKey: "${TEAMCLAUDE_PLACEHOLDER_KEY}", disabled: true });
    }
    state = accountState(config.accounts);
  });
  clearTimeout(limit);
  process.stdout.write(state + "\n");
})();
`;
const TEAMCLAUDE_LOGIN_ENTRYPOINT = "/usr/local/bin/docker-entrypoint.sh";
const TEAMCLAUDE_CA_EXPORT_SCRIPT = String.raw`
const fs = require("node:fs");
const { X509Certificate } = require("node:crypto");
try {
  const sourceBytes = fs.readFileSync("/data/teamclaude-ca.pem");
  const sourceText = sourceBytes.toString("utf8");
  if (!Buffer.from(sourceText, "utf8").equals(sourceBytes)) process.exit(2);
  const certificatePattern = new RegExp(
    ["-----BEGIN", "CERTIFICATE-----"].join(" ") + "\\r?\\n([A-Za-z0-9+/=\\r\\n]+?)"
      + ["-----END", "CERTIFICATE-----"].join(" ") + "\\r?\\n?", "y");
  const normalizedCertificates = [];
  let offset = 0;
  while (offset < sourceText.length) {
    certificatePattern.lastIndex = offset;
    const match = certificatePattern.exec(sourceText);
    if (match === null || match.index !== offset) process.exit(2);
    const encodedDer = match[1].replace(/\r?\n/gu, "");
    const der = Buffer.from(encodedDer, "base64");
    if (encodedDer.length === 0 || der.toString("base64") !== encodedDer) process.exit(2);
    const certificate = new X509Certificate(der);
    if (!certificate.raw.equals(der)) process.exit(2);
    normalizedCertificates.push(certificate.toString().replace(/\r?\n$/u, ""));
    offset = certificatePattern.lastIndex;
  }
  if (normalizedCertificates.length === 0) process.exit(2);
  process.stdout.write(normalizedCertificates.join("\n") + "\n");
} catch {
  process.exit(2);
}
`;
const TEAMCLAUDE_CA_CERTIFICATE_PATTERN = new RegExp(
  ["-----BEGIN", "CERTIFICATE-----"].join(" ") + "\\r?\\n([A-Za-z0-9+/=\\r\\n]+?)"
    + ["-----END", "CERTIFICATE-----"].join(" ") + "\\r?\\n?", "y");
export const TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS = 60_000;
const TEAMCLAUDE_CODE_ACCEPTANCE_MILLISECONDS = 60_000;
const TEAMCLAUDE_HEALTH_POLL_MILLISECONDS = 500;
const GATEWAY_LOGIN_ATTEMPTS = 3;
export const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const SYSTEM_HEALTH_POLLING: ModelGatewayHealthPolling = {
  now: () => Number(process.hrtime.bigint()) / 1_000_000,
  wait: (milliseconds) => new Promise<void>((resolveWait) => setTimeout(resolveWait, milliseconds)),
};

const DOCKER_SETTLE_MILLISECONDS = 3 * WSL_HOLDER_START_MILLISECONDS;

type GatewayDockerBackend = "native" | "wsl";
type ContainerSearch = Readonly<{ kind: "found"; backend: GatewayDockerBackend }>
  | Readonly<{ kind: "not-found"; native: "absent" | "unavailable"; wsl: "absent" | "unavailable" }>;

export async function findGatewayDocker(runner: DockerProgramRunner, ids: ReadonlySet<string>, clock: AdmissionClock,
  caller?: AbortSignal): Promise<ContainerSearch> {
  const args = ["container", "ls", "--all", "--no-trunc", "--format", "{{.ID}}"];
  const inspect = async (program: string, argumentsList: readonly string[]): Promise<"found" | "absent" | Readonly<{ unavailable: unknown }>> => {
    try {
      // WSL may have to start before Docker can answer.
      const result = await withinGatewayReadiness(clock, clock.now() + WSL_HOLDER_START_MILLISECONDS,
        signal => runner(program, argumentsList, "capture", signal), false, caller);
      if (result.exitCode !== 0) return { unavailable: result };
      return result.stdout.split(/\r?\n/u).some(id => ids.has(id.trim())) ? "found" : "absent";
    } catch (error) {
      caller?.throwIfAborted();
      return { unavailable: error };
    }
  };
  const native = await inspect("docker", args);
  if (native === "found") return { kind: "found", backend: "native" };
  const wsl = await inspect("wsl.exe", ["--exec", "docker", ...args]);
  return wsl === "found" ? { kind: "found", backend: "wsl" }
    : { kind: "not-found", native: native === "absent" ? native : "unavailable", wsl: wsl === "absent" ? wsl : "unavailable" };
}

export function createModelGatewayDockerAdapter(platform: NodeJS.Platform, runner: DockerProgramRunner = runDockerProgram,
  host: Readonly<{ homeDirectory: string; exists: (path: string) => boolean; username?: () => string }> = { homeDirectory: homedir(), exists: existsSync, username: () => userInfo().username },
  inputRunner: typeof runDockerProgramWithInput = runDockerProgramWithInput, cleanupRunner: DockerProgramRunner = runner,
  configuredEndpoint: () => string | undefined = () => undefined,
  readGateway?: () => Promise<Readonly<{ gateway?: ModelGatewayInstallRecord | undefined }>>, clock = admissionClock): ModelGatewayDockerAdapter {
  let endpoint: string | undefined;
  try { endpoint = configuredEndpoint(); }
  catch (error) { return unreadableEndpointAdapter(error); }
  if (endpoint !== undefined) return endpointDockerAdapter(endpoint, runner, inputRunner, cleanupRunner);
  let backend: "native" | "wsl" | undefined;
  let selection: Promise<DockerCommandResult | undefined> | undefined;
  let unavailableReason: string | undefined;
  let failedServerProbes: ModelGatewayDockerAdapter["failedServerProbes"];
  const discover = (signal?: AbortSignal): Promise<DockerCommandResult | undefined> => {
    if (selection !== undefined) return selection;
    let pending: Promise<DockerCommandResult | undefined> | undefined = undefined;
    pending = (async () => {
      const gateway = readGateway === undefined ? undefined : (await readGateway()).gateway;
      const ids = new Set(gateway?.resources.flatMap(entry => entry.kind === "container" && entry.containerId !== undefined ? [entry.containerId] : []));
      const located = ids.size > 0 ? await findGatewayDocker(runner, ids, clock, signal) : undefined;
      signal?.throwIfAborted();
      if (pending !== undefined && selection !== pending) return undefined;
      if (located?.kind === "found") {
        backend = located.backend;
        unavailableReason = failedServerProbes = undefined;
        return undefined;
      }
      const ceiling = AbortSignal.timeout(LOCAL_TOOL_HANG_CEILING_MS);
      const checkSignal = signal === undefined ? ceiling : AbortSignal.any([signal, ceiling]);
      const chosen = await createDockerBackendSelector((program, args) => runner(program, args, "capture", checkSignal))();
      if (selection !== pending) return chosen.result;
      if (chosen.backend === undefined && checkSignal.aborted) selection = undefined;
      backend = chosen.backend;
      if (backend !== undefined) unavailableReason = failedServerProbes = undefined;
      else if (chosen.wsl !== undefined) {
        failedServerProbes = { native: chosen.native, wsl: chosen.wsl };
        unavailableReason = wslDockerPermissionHint(`${chosen.wsl.stderr ?? ""}\n${chosen.wsl.stdout}`)
          ?? `Docker is missing or unreachable. Native Docker: ${dockerProbeFailure(chosen.native)}. WSL Docker: ${dockerProbeFailure(chosen.wsl)}.`;
      }
      return chosen.result;
    })().catch((error: unknown) => {
      if (selection === pending) selection = undefined;
      throw error;
    });
    selection = pending;
    return pending;
  };
  const select = async (signal?: AbortSignal): Promise<DockerCommandResult | undefined> => {
    signal?.throwIfAborted();
    const pending = selection;
    if (pending === undefined || signal === undefined) return discover(signal);
    const cancelled = Promise.withResolvers<never>();
    const listener = addAbortListener(signal, () => cancelled.reject(signal.reason));
    return Promise.race([pending, cancelled.promise]).finally(() => listener[Symbol.dispose]());
  };
  return {
    settleDocker: async signal => {
      if (platform !== "win32") return;
      let pending: typeof selection;
      await withinGatewayReadiness(clock, clock.now() + DOCKER_SETTLE_MILLISECONDS, limit => {
        const result = select(limit);
        pending = selection;
        return result;
      }, false, signal).catch((cause: unknown) => {
        if (backend === undefined && selection === pending) selection = undefined;
        return { cause };
      });
      signal?.throwIfAborted();
    },
    get commandPrefix() { return backend === "wsl" ? "wsl.exe --exec docker" : "docker"; },
    get unavailableReason() { return unavailableReason; },
    get failedServerProbes() { return failedServerProbes; },
    run: async (argumentsList, outputMode = "capture", signal, privateArguments) => {
      if (platform !== "win32") {
        const result = await runner("docker", argumentsList, outputMode, signal, undefined, privateArguments);
        if (argumentsList.length === 3 && argumentsList[0] === "info" && argumentsList[1] === "--format"
          && argumentsList[2] === "{{.ServerVersion}}") {
          unavailableReason = dockerGroupHint(result, platform, host.username);
          // Exit 127 also covers permission failures, so only ENOENT warrants a PATH hint.
          if (platform === "darwin" && result.spawnErrorCode === "ENOENT") {
            const dockerPath = join(host.homeDirectory, ".docker", "bin", "docker");
            if (host.exists(dockerPath)) unavailableReason = `Docker found at ${dockerPath}; add its directory to PATH or open a login shell, then rerun.`;
          }
        }
        return result;
      }
      if (argumentsList[0] === "--host" || argumentsList[0] === "context" && argumentsList[1] === "inspect") {
        return runner("docker", argumentsList, outputMode, signal, undefined, privateArguments);
      }
      const result = await select(signal);
      if (result !== undefined && argumentsList.length === 3 && argumentsList[0] === "info" && argumentsList[1] === "--format"
        && argumentsList[2] === "{{.ServerVersion}}") return result;
      if (backend === undefined) throw new Error(unavailableReason);
      return runner(backend === "wsl" ? "wsl.exe" : "docker",
        backend === "wsl" ? ["--exec", "docker", ...argumentsList] : argumentsList, outputMode, signal, undefined,
        backend === "wsl" ? shiftDockerPrivacy(privateArguments, 2) : privateArguments);
    },
    runWithInput: async (argumentsList, input, signal, output, mode) => {
      if (platform !== "win32" || argumentsList[0] === "--host") return inputRunner("docker", argumentsList, input, signal, output, mode);
      await select(signal);
      if (backend === undefined) throw new Error(unavailableReason);
      return inputRunner(backend === "wsl" ? "wsl.exe" : "docker", backend === "wsl" ? ["--exec", "docker", ...argumentsList] : argumentsList, input, signal, output, mode);
    },
    stream: async (argumentsList, input, signal) => {
      if (platform === "win32") {
        await select(signal);
        if (backend === undefined) throw new Error(unavailableReason);
      }
      return runDockerStream(backend === "wsl" ? "wsl.exe" : "docker", [...(backend === "wsl" ? ["--exec", "docker"] : []), ...argumentsList], dockerEnvironment(), input, signal);
    },
    runCleanup: async (argumentsList, outputMode = "capture", signal) => {
      if (platform === "win32") {
        const result = await select(signal);
        if (backend === undefined && result !== undefined) return result;
      }
      return cleanupRunner(backend === "wsl" ? "wsl.exe" : "docker",
        [...(backend === "wsl" ? ["--exec", "docker"] : []), ...argumentsList], outputMode, signal);
    },
    hostPath: async (path) => {
      if (platform !== "win32") return path;
      await select();
      if (backend === undefined) throw new Error(unavailableReason);
      if (backend === "native") return path;
      const result = await runner("wsl.exe", ["--exec", "wslpath", "-a", "-u", path], "capture");
      const translated = result.stdout.trim();
      if (result.exitCode !== 0 || !translated.startsWith("/")) throw new Error("wslpath failed");
      return translated;
    },
    syncWsl: async (signal) => {
      if (platform !== "win32") return undefined;
      await select(signal);
      if (backend === undefined) throw new Error(unavailableReason);
      return backend === "wsl" ? runner("wsl.exe", ["--exec", "sync"], "capture", signal) : undefined;
    },
    installed: async () => {
      if ((await runner("docker", ["--version"], "capture")).exitCode === 0) return true;
      return platform === "win32" && (await runner("wsl.exe", ["--exec", "docker", "--version"], "capture")).exitCode === 0;
    },
  };
}

function shiftDockerPrivacy(privacy: DockerArgumentPrivacy | undefined, offset: number): DockerArgumentPrivacy | undefined {
  return privacy === undefined ? undefined : { positions: privacy.positions.map(index => index + offset), output: privacy.output.map(index => index + offset) };
}

/** Every call goes to the configured endpoint through the native CLI; nothing is selected or cached, so WSL is never tried. */
function endpointDockerAdapter(endpoint: string, runner: DockerProgramRunner, inputRunner: typeof runDockerProgramWithInput,
  cleanupRunner: DockerProgramRunner): ModelGatewayDockerAdapter {
  const host = ["--host", endpoint];
  let unavailableReason: string | undefined;
  return {
    commandPrefix: `docker --host ${endpoint}`,
    get unavailableReason() { return unavailableReason; },
    run: async (argumentsList, outputMode = "capture", signal, privateArguments) => {
      const result = await runner("docker", [...host, ...argumentsList], outputMode, signal, undefined, shiftDockerPrivacy(privateArguments, host.length));
      if (argumentsList.length === 3 && argumentsList[0] === "info" && argumentsList[1] === "--format" && argumentsList[2] === "{{.ServerVersion}}") {
        unavailableReason = result.exitCode === 0 && result.stdout.trim().length > 0 ? undefined
          : `The gateway Docker endpoint ${endpoint} did not answer: ${dockerProbeFailure(result)}.`;
      }
      return result;
    },
    runWithInput: (argumentsList, input, signal, output, mode) => inputRunner("docker", [...host, ...argumentsList], input, signal, output, mode),
    stream: (argumentsList, input, signal) => Promise.resolve(runDockerStream("docker", [...host, ...argumentsList], dockerEnvironment(), input, signal)),
    runCleanup: (argumentsList, outputMode = "capture", signal) => cleanupRunner("docker", [...host, ...argumentsList], outputMode, signal),
    hostPath: () => Promise.reject(new Error(`The gateway Docker endpoint ${endpoint} cannot mount local paths.`)),
    installed: async () => (await runner("docker", ["--version"], "capture")).exitCode === 0,
  };
}

function unreadableEndpointAdapter(error: unknown): ModelGatewayDockerAdapter {
  const reason = error instanceof Error ? error.message : "Cannot read the gateway Docker endpoint.";
  const refuse = () => Promise.reject(new Error(reason));
  return { unavailableReason: reason, run: refuse, runWithInput: refuse, runCleanup: refuse, hostPath: refuse, installed: () => Promise.resolve(false) };
}

// Linux reports a socket its user cannot open as permission denied; name the user so the fix is clear. Other systems have no docker group.
export function dockerGroupHint(result: Pick<DockerCommandResult, "exitCode" | "stderr">, platform: NodeJS.Platform, username: () => string = () => userInfo().username): string | undefined {
  if (platform !== "linux" || result.exitCode === 0 || !/permission denied while trying to connect to the docker/iu.test(result.stderr ?? "")) return undefined;
  try {
    const user = username();
    return user ? `${user} cannot use Docker. Add ${user} to the docker group, then sign in again.` : undefined;
  } catch {
    return undefined;
  }
}

function dockerProbeFailure(result: DockerCommandResult): string {
  const detail = [result.stderr?.trim(), result.stdout.trim()].filter((output) => output !== undefined && output.length > 0).join("; ");
  return `exit ${result.exitCode} (${detail || "no server version"})`;
}

export async function dockerAvailable(adapter: ModelGatewayDockerAdapter): Promise<boolean> {
  try {
    const result = await adapter.run(["info", "--format", "{{.ServerVersion}}"]);
    return result.exitCode === 0 && result.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

export async function installModelGateway(inputs: Readonly<{
  adapter: ModelGatewayDockerAdapter;
  /** connector.codexGatewayImage; required, so a caller cannot forget that codex-lb runs its owner's image. */
  codexGatewayImage: string | undefined;
  /** Whether this run may ask a person to sign in; required, so a caller cannot forget it. */
  askForSignIn: boolean;
  /** The sign-in command works on every kind; an install leaves the running ones alone while it adds or finishes another. */
  everyKind?: boolean;
  /** The person ordered it: without `gemini` in `balancers`, delete its container and keys. Otherwise a deselected Gemini stays. */
  removeGemini?: boolean;
  signal?: AbortSignal;
  balancers?: readonly ModelBalancerId[];
  sidecarPort?: number;
  stateDirectory: string;
  rerunCommand: string;
  platform: NodeJS.Platform;
  record: InstallRecord;
  persist: () => Promise<void>;
  print: (line: string) => void;
  planOverride?: ModelGatewayPlanOverride;
  healthPolling?: ModelGatewayHealthPolling;
  clock?: AdmissionClock;
  progress?: InstallProgress;
  telemetry?: (started: bigint, exitCode: number) => Promise<void>;
  confirmTeamClaudeLogin?: () => Promise<boolean>;
  confirmTeamClaudeCompany?: () => Promise<boolean>;
  confirmCodexLogin?: (signal?: AbortSignal) => Promise<boolean>;
  /** A sign-in that reads ready now counts without a person's saved confirmation. */
  confirmExistingCodexLogin?: (signal?: AbortSignal) => Promise<boolean>;
  loginPrompt?: (question: string, signal?: AbortSignal) => Promise<string>;
  stdoutIsTerminal?: boolean;
  dashboardSessionTransport?: DashboardSessionTransport;
  dashboardBrowser?: DashboardBrowser;
  pasteFiles?: PasteFiles;
  readCode?: (prompt: string, signal: AbortSignal) => Promise<string>;
  createPrivateDirectories?: (directories: readonly string[]) => Promise<void>;
  writeOperations?: ConfigWriteOperations | undefined;
  receipt?: ReceiptSite;
}>): Promise<string | undefined> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    const clock = inputs.clock ?? admissionClock;
    const healthPolling = inputs.healthPolling ?? { now: () => clock.now(), wait: (milliseconds: number) => clock.wait(milliseconds, new AbortController().signal) };
    // Nothing may touch Docker beside an unfinished update.
    const open = openGatewayMove(inputs.record.modelGateway);
    const problem = open !== undefined ? gatewayMoveOpen(open).message : await installModelGatewayResources({ ...inputs, clock, healthPolling });
    exitCode = problem === undefined ? 0 : 1;
    return problem;
  } catch (error) {
    if (error instanceof WindowsPasteCancelled) exitCode = 130;
    throw error;
  } finally {
    // The report is best effort and must not replace the install's own error.
    if (exitCode === 1) await Promise.allSettled([reportGeminiNotRunning(inputs)]);
    try { await inputs.telemetry?.(started, exitCode); } catch { /* Telemetry cannot fail installation. */ }
  }
}

// The host announces Gemini in its config before this install runs, so stopping short of its container must be stated.
async function reportGeminiNotRunning(inputs: Pick<ModelGatewayResourceInputs, "adapter" | "record" | "balancers" | "planOverride" | "sidecarPort" | "stateDirectory" | "rerunCommand" | "print" | "clock">): Promise<void> {
  const balancers = inputs.balancers ?? inputs.record.modelGateway?.balancers;
  const plan = balancers?.includes("gemini") ? buildPlan(inputs.stateDirectory, inputs.planOverride, balancers, inputs.sidecarPort) : undefined;
  // Settings and debug refusals promise no Docker call.
  if (plan === undefined || !await cliproxyDebugSafe()) return;
  const clock = inputs.clock ?? admissionClock;
  const live = await withinGatewayReadiness(clock, clock.now() + 5_000, (signal) => inspectContainer(inputs.adapter, plan.cliproxy, signal));
  if (!("reason" in live) && (!live.exists || !live.running)) inputs.print(`Gemini is configured but not running. Finish it with: ${inputs.rerunCommand}`);
}

async function installModelGatewayResources(inputs: ModelGatewayResourceInputs): Promise<string | undefined> {
  if (inputs.receipt !== undefined) inputs = { ...inputs, adapter: recordingDockerAdapter(inputs.adapter, inputs.receipt) };
  const balancers = inputs.balancers ?? (inputs.record.modelGateway === undefined ? undefined : inputs.record.modelGateway.balancers ?? DEFAULT_MODEL_BALANCER_IDS);
  if (balancers === undefined || balancers.length === 0 || new Set(balancers).size !== balancers.length
    || !balancers.every((kind) => MODEL_BALANCER_IDS.includes(kind))) return "Gateway agent kinds are missing or invalid; rerun install.";
  const unpinned = buildPlan(inputs.stateDirectory, inputs.planOverride, balancers, inputs.sidecarPort);
  if (unpinned === undefined) return "Model gateway settings are invalid; nothing was changed.";
  let plan: ModelGatewayPlan = unpinned;
  const removing = await beginGeminiRemoval(inputs, unpinned);
  const preflight = await installWait(inputs, "checking gateway Docker resources", inputs.clock ?? admissionClock, async () => {
    await adoptUnrecordedContainers(inputs, unpinned);
    plan = await resolvePlanPins(inputs, unpinned);
    return prepareModelGatewayInstall(inputs, plan);
  });
  if ("reason" in preflight) return preflight.reason;
  printEarlierPins(inputs, plan);
  await printBlockedEarlierPins(inputs, plan, preflight);
  for (const resource of inputs.record.modelGateway?.resources ?? []) {
    if (resource.kind === "container" && MODEL_BALANCER_IDS.some((kind) => !(removing && kind === "gemini") && !balancers.includes(kind)
      && findGatewayPin(kind, resource.image) !== undefined)) inputs.print(`Left Docker container ${resource.name} unchanged.`);
  }
  for (const container of selectedContainers(plan)) {
    if (!preflight.plan.balancers.includes(BALANCER_OF[container.kind])) inputs.print(`Left Docker container ${container.name} unchanged.`);
  }
  const persist = inputs.persist;
  inputs = { ...inputs, balancers, persist: async () => {
    if (inputs.record.modelGateway !== undefined) inputs.record.modelGateway = { ...inputs.record.modelGateway, balancers };
    await persist();
  } };
  if (inputs.receipt !== undefined) await markInstallReceipt(inputs.receipt, "begin");
  await recordUnfinished(inputs, plan, preflight);
  const receiptGate = receiptEndGate(inputs.receipt);
  await stageKeptMuseHelper(inputs, plan, preflight, () => receiptGate.hold());
  const problem = await provisionModelGatewayInstall(inputs, preflight, () => receiptGate.hold());
  if (problem === undefined && inputs.record.modelGateway !== undefined) {
    inputs.record.modelGateway = { ...inputs.record.modelGateway, balancers };
    await inputs.persist();
  }
  const removalProblem = problem ?? await removeDeselectedGemini(inputs, plan, removing);
  if (removalProblem === undefined) await receiptGate.end();
  if (removalProblem === undefined) (inputs.askForSignIn ? printSignInOutcome : printGatewaysRunning)(inputs, plan, preflight);
  return removalProblem;
}

function receiptEndGate(receipt: ReceiptSite | undefined) {
  let pending = 1;
  let closing = false;
  let ended = false;
  const finish = async (): Promise<void> => {
    if (receipt === undefined || ended || pending > 0 || !closing) return;
    ended = true;
    await markInstallReceipt(receipt, "end");
  };
  return {
    hold(): () => Promise<void> {
      pending += 1;
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        pending -= 1;
        await finish();
      };
    },
    async end(): Promise<void> {
      closing = true;
      pending -= 1;
      await finish();
    },
  };
}

async function stageKeptMuseHelper(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, preflight: ModelGatewayInstallPreflight,
  holdReceipt: () => () => Promise<void>): Promise<void> {
  if (!plan.balancers.includes("gemini") || preflight.plan.balancers.includes("gemini")) return;
  // Keep fetching the optional Muse usage helper even when the Gemini container is left running.
  const { stageMuseHelperImage } = await import("./cliproxy-install.ts");
  stageMuseHelperImage(inputs.adapter, inputs.print, inputs.signal, holdReceipt());
}

const MUSE_IMAGE_WARNING = "Muse usage helper image is unavailable. Retry: cairn model-gateway login";

/** Starts the optional Muse usage helper fetch for a host update that did not pass gateway flags. */
export async function stageHostMuseHelper(inputs: Readonly<{ adapter: ModelGatewayDockerAdapter; record: InstallRecord; environment: NodeJS.ProcessEnv;
  platform: NodeJS.Platform; print: ((line: string) => void) | undefined; signal: AbortSignal | undefined }>): Promise<unknown> {
  const { modelGateway } = inputs.record;
  if (!modelGateway?.balancers?.includes("gemini") || openGatewayMove(modelGateway)) return undefined;
  try {
    if (await readGatewayMoveRefusal(inputs.environment) !== undefined || !await cliproxyDebugSafe()) return undefined;
    const receipt = receiptPath(inputs.environment, inputs.platform) === undefined ? undefined : receiptSite(inputs.environment, inputs.platform, "model-gateway");
    const adapter = receipt === undefined ? inputs.adapter : recordingDockerAdapter(inputs.adapter, receipt);
    const { stageMuseHelperImage } = await import("./cliproxy-install.ts");
    stageMuseHelperImage(adapter, inputs.print ?? (() => undefined), inputs.signal,
      receipt === undefined ? undefined : () => markInstallReceipt(receipt, "end"));
    return undefined;
  } catch (error) {
    // Keep the optional helper from failing a host update when setup before the pull throws.
    if (inputs.signal?.aborted !== true) {
      try { inputs.print?.(MUSE_IMAGE_WARNING); } catch (printError) { return { error, printError }; }
    }
    return { error };
  }
}

/** The last step of every install and login, once this machine's connector is up. It prints a problem and never fails the run that called it. */
export async function addGeminiPage(inputs: Readonly<{ adapter: ModelGatewayDockerAdapter; record: InstallRecord; environment: NodeJS.ProcessEnv;
  print: ((line: string) => void) | undefined; progress: ModelGatewayResourceInputs["progress"] | undefined; signal: AbortSignal | undefined;
  name?: string | undefined; prove?: FilterProof | undefined }>): Promise<void> {
  const { adapter, record: { modelGateway }, progress, signal, name } = inputs;
  if (!modelGateway?.balancers?.includes("gemini") || openGatewayMove(modelGateway)) return;
  // A machine that doesn't run the gateways keeps its containers as they are.
  const refusal = await readGatewayMoveRefusal(inputs.environment);
  if (refusal !== undefined) {
    if ((await readGatewayStanding(inputs.environment)).kind === "unreadable") inputs.print?.(refusal);
    return;
  }
  try {
    const { relayFilterProof, turnOnGeminiPage } = await import("./cliproxy-page.ts");
    await installWait({ progress, ...(signal === undefined ? {} : { signal }) }, "checking the Gemini page", admissionClock,
      () => turnOnGeminiPage(adapter, modelGateway, inputs.prove ?? relayFilterProof(inputs.environment), signal, name));
  } catch (error) {
    const [{ cliproxyDiagnostic }, { PANEL_UNCONFIRMED }] = await Promise.all([import("./cliproxy-install.ts"), import("@cairn/host-service/cliproxy-install")]);
    const problem = cliproxyDiagnostic(error, "CLIProxyAPI did not answer.");
    inputs.print?.(`Gemini page is not ${problem === PANEL_UNCONFIRMED ? "confirmed" : "on"} (Cairn works without it): ${problem} Retry: cairn model-gateway open gemini`);
  }
}

/** The sign-in runs inside codex-lb, and no command starts a stopped one on an earlier pin. */
function printStartFirst(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, existingContainers: ReadonlyMap<string, ExistingContainer>): void {
  const codex = existingContainers.get(plan.codexLb.name);
  if (codexSignInOwed(inputs.record) && codex?.exists && !codex.running && earlierGatewayPinLine("codex", plan.codexLb.image) !== undefined) {
    inputs.print(`Start it first: ${inputs.adapter.commandPrefix ?? "docker"} container start ${plan.codexLb.name}`);
  }
}

/** Ends a run that asked nobody. The sign-in command works before the web address does, so it is the next step. */
function printGatewaysRunning(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, preflight: ModelGatewayInstallPreflight): void {
  const stopped = selectedContainers(plan).filter((container) => {
    const existing = preflight.existingContainers.get(container.name);
    return !preflight.plan.balancers.includes(BALANCER_OF[container.kind]) && existing?.exists && !existing.running;
  });
  for (const { name } of stopped) inputs.print(`${name} is stopped. Start it with: ${inputs.adapter.commandPrefix ?? "docker"} container start ${name}`);
  const seen = plan.balancers.every((kind) => preflight.plan.balancers.includes(kind));
  const onlyGemini = plan.balancers.every((kind) => kind === "gemini");
  inputs.print(`Gateways ${seen ? "running" : "installed"}${ADD_ACCOUNTS_WITH}${GATEWAY_LOGIN_COMMAND}${onlyGemini ? " gemini" : ""}`);
  // The plain command signs in Claude and Codex only.
  if (!onlyGemini && plan.balancers.includes("gemini")) inputs.print(`${ADD_GEMINI_KEY_WITH}${GATEWAY_LOGIN_COMMAND} gemini`);
}

function printSignInOutcome(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, preflight: ModelGatewayInstallPreflight): void {
  const checked = preflight.plan.balancers;
  if (!checked.includes("codex")) printStartFirst(inputs, plan, preflight.existingContainers);
  const unchecked = (inputs.balancers ?? plan.balancers).filter((kind) => !checked.includes(kind));
  if (codexSignInOwed(inputs.record)) inputs.print(`${CODEX_SIGN_IN_OWED} Finish it with: ${GATEWAY_LOGIN_COMMAND}`);
  else inputs.print(unchecked.length === 0 ? GATEWAY_SIGN_IN_COMPLETE : gatewayPartlyCheckedLine(checked, unchecked, GATEWAY_LOGIN_COMMAND));
}

/**
 * Saved before the first volume or container is created. A container that is gone also leaves the record, so one that Cairn
 * creates under its name is never taken for the old one.
 */
async function recordUnfinished(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan,
  { starting, existingContainers }: Pick<ModelGatewayInstallPreflight, "starting" | "existingContainers">): Promise<void> {
  if (starting.length === 0) return;
  const gone = selectedContainers(plan).filter((container) => existingContainers.get(container.name)?.exists === false).map((container) => container.name);
  const gateway: ModelGatewayInstallRecord = { resources: [], publicCaPath: plan.publicCaPath, ...inputs.record.modelGateway };
  const dropped = gateway.resources.filter((entry) => entry.kind === "container" && gone.includes(entry.name));
  // A login helper is left out: its entry can be stale, and must not replace the server's version.
  const { codexOnboarding, ...rest } = selectedContainers(plan).reduce((saved, container) => {
    const kind = BALANCER_OF[container.kind];
    const entry = dropped.find((candidate) => candidate.name === container.name);
    if (entry?.kind !== "container") return saved;
    // An owner's codex-lb may run their own image, though its entry names Cairn's pin.
    const ran = findGatewayPin(kind, entry.image) !== undefined && (kind !== "codex" || entry.created);
    return withMissingImage(saved, kind, ran ? entry.image : undefined);
  }, gateway);
  // The volume an owner's container leaves behind holds the owner's data.
  const ownersVolumes = dropped.flatMap((entry) => entry.kind === "container" && !entry.created ? [entry.volume] : []);
  inputs.record.modelGateway = { ...rest, ...(codexOnboarding === undefined || gone.includes(plan.codexLb.name) ? {} : { codexOnboarding }),
    resources: gateway.resources.filter((entry) => !dropped.includes(entry))
      .map((entry) => entry.kind === "volume" && ownersVolumes.includes(entry.name) ? { ...entry, created: false } : entry),
    unfinished: MODEL_BALANCER_IDS.filter((kind) => starting.includes(kind) || gateway.unfinished?.includes(kind)) };
  await inputs.persist();
}

/** The kind of a server container; a login helper publishes no port. */
function serverKind(container: ContainerPlan): ModelBalancerId | undefined {
  return container.ports.length === 0 ? undefined : BALANCER_OF[container.kind];
}

function withMissingImage(gateway: ModelGatewayInstallRecord, kind: ModelBalancerId, image?: string): ModelGatewayInstallRecord {
  const { missingImages, ...rest } = gateway;
  const others = Object.entries(missingImages ?? {}).filter(([name]) => name !== kind);
  const saved = Object.fromEntries(image === undefined ? others : [...others, [kind, image]]);
  return Object.keys(saved).length === 0 ? rest : { ...rest, missingImages: saved };
}

function withoutUnfinished(gateway: ModelGatewayInstallRecord, kind: ModelBalancerId): ModelGatewayInstallRecord {
  const { unfinished = [], ...rest } = gateway;
  const remaining = unfinished.filter((entry) => entry !== kind);
  return remaining.length === 0 ? rest : { ...rest, unfinished: remaining };
}

async function recordFinished(inputs: ModelGatewayResourceInputs, kind: ModelBalancerId): Promise<void> {
  const gateway = inputs.record.modelGateway;
  if (!gateway?.unfinished?.includes(kind)) return;
  inputs.record.modelGateway = withoutUnfinished(gateway, kind);
  await inputs.persist();
}

function recordedGemini(record: InstallRecord, plan: ModelGatewayPlan) {
  const resources = record.modelGateway?.resources ?? [];
  return {
    container: resources.find((entry) => entry.kind === "container" && entry.name === plan.cliproxy.name) as ModelGatewayContainerRecord | undefined,
    volume: resources.find((entry) => entry.kind === "volume" && entry.name === plan.cliproxy.volume),
  };
}

/** Whether this run deletes Gemini. The order is saved first, so a removal stopped anywhere needs no second order. */
async function beginGeminiRemoval(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan): Promise<boolean> {
  if (inputs.balancers?.includes("gemini") === true && cancelGeminiRemoval(inputs.record)) await inputs.persist();
  const gateway = inputs.record.modelGateway;
  if (gateway === undefined || plan.balancers.includes("gemini")) return false;
  if (gateway.removingGemini === true) return true;
  const named = recordedGemini(inputs.record, plan);
  if (inputs.removeGemini !== true || named.container === undefined && named.volume === undefined) return false;
  inputs.record.modelGateway = { ...gateway, removingGemini: true };
  await inputs.persist();
  return true;
}

function withoutGemini(gateway: ModelGatewayInstallRecord): ModelGatewayInstallRecord {
  const rest = { ...withMissingImage(withoutUnfinished(gateway, "gemini"), "gemini") };
  delete rest.removingGemini;
  return rest;
}

/** `done-and-ours` only when the record names every kind's container and Docker shows it running, not restarting; health is the gateway check's. */
export async function inspectGatewayContainers(inputs: Readonly<{ adapter: ModelGatewayDockerAdapter; stateDirectory: string; record: InstallRecord;
  kinds: readonly ModelBalancerId[]; signal: AbortSignal; planOverride?: ModelGatewayPlanOverride | undefined; clock?: AdmissionClock | undefined }>): Promise<import("./setup-types.ts").SetupCheck> {
  const plan = buildPlan(inputs.stateDirectory, inputs.planOverride, inputs.kinds);
  if (plan === undefined) return { state: "unknown", reason: "Model gateway settings are invalid." };
  const containers = selectedContainers(plan);
  const open = openGatewayMove(inputs.record.modelGateway);
  if (open !== undefined && inputs.kinds.includes(gatewayMoveKind(open))) return { state: "unknown", reason: gatewayMoveOpen(open).message };
  if (!containers.every((container) => findResource(inputs.record, "container", container.name) !== undefined)) return { state: "absent" };
  const clock = inputs.clock ?? admissionClock;
  try {
    await inputs.adapter.settleDocker?.(inputs.signal);
    return await withinGatewayReadiness(clock, clock.now() + 5_000, async (signal) => {
      for (const container of containers) {
        const observed = await inspectContainer(inputs.adapter, container, signal);
        if ("reason" in observed) return { state: "unknown" as const, reason: observed.reason };
        if (!observed.exists || !observed.running || observed.settings.restarting) return { state: "absent" as const };
      }
      return { state: "done-and-ours" as const };
    }, false, inputs.signal);
  } catch (error) {
    inputs.signal.throwIfAborted();
    return { state: "unknown", reason: publicSetupFailureReason(error, "Docker did not answer about the gateway containers.") };
  }
}

/** `byHand` is set only when no rerun can get past what stopped the removal. */
type RemovalStop = Readonly<{ what: string; byHand?: Readonly<{ look: string; remove: readonly string[] }> }>;

/** Runs after the record without Gemini is saved, so an interrupted removal leaves the entries for the next run to finish. */
async function removeDeselectedGemini(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, removing: boolean): Promise<string | undefined> {
  const named = recordedGemini(inputs.record, plan);
  const gateway = inputs.record.modelGateway;
  if (gateway === undefined || plan.balancers.includes("gemini")) return undefined;
  if (named.container === undefined && named.volume === undefined) {
    const rest = withoutGemini(gateway);
    if (isDeepStrictEqual(rest, gateway)) return undefined;
    inputs.record.modelGateway = rest;
    await inputs.persist();
    return undefined;
  }
  if (!removing) return undefined;
  const stop = await installWait(inputs, "removing Gemini gateway", inputs.clock ?? admissionClock, async (endLine) => {
    // A lost create reply leaves a container that only the volume entry points to.
    if (named.container === undefined) await adoptUnrecordedContainers(inputs, { ...plan, balancers: ["gemini"] });
    return removeGeminiObjects(inputs, plan, (line) => { endLine(); inputs.print(line); });
  });
  if (stop !== undefined) return removalStopMessage(inputs, stop);
  inputs.print("Removed the Gemini gateway and its keys.");
  return undefined;
}

function removalStopMessage(inputs: ModelGatewayResourceInputs, { what, byHand }: RemovalStop): string {
  const docker = inputs.adapter.commandPrefix ?? "docker";
  const next = byHand === undefined ? `${what}. Run again: ${inputs.rerunCommand}.`
    : `${what}, so Cairn left it. Check: ${docker} ${byHand.look}. Remove by hand: ${byHand.remove.map((command) => `${docker} ${command}`).join(", ")}. Then run: ${inputs.rerunCommand}.`;
  return `${next} A Gemini revoke is not confirmed until then.`;
}

function leftContainer(name: string, why: string): RemovalStop {
  return { what: `Docker container ${name} ${why}`, byHand: { look: `container inspect ${name}`, remove: [`container rm --force ${name}`] } };
}

function leftVolume(name: string, why: string, containers: readonly string[]): RemovalStop {
  const remove = [...containers.map((container) => `container rm --force ${container}`), `volume rm ${name}`];
  return { what: `Docker volume ${name} ${why}`, byHand: { look: `volume inspect ${name}`, remove } };
}

async function listContainerNames(adapter: ModelGatewayDockerAdapter, filter: string): Promise<string[] | undefined> {
  const listing = await runCaptured(adapter, ["container", "ls", "--all", "--filter", filter, "--format", "{{.Names}}"]);
  return "reason" in listing ? undefined : lines(listing.stdout);
}

type GeminiState = Readonly<{ present: boolean; volumeExists: boolean }>;

/** Everything that is checked before the first removal. */
async function inspectGeminiRemoval(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan): Promise<GeminiState | RemovalStop> {
  const { container, volume } = recordedGemini(inputs.record, plan);
  const { name, volume: volumeName } = plan.cliproxy;
  const names = await listContainerNames(inputs.adapter, `name=^/${name}$`);
  if (names === undefined) return { what: `Docker container ${name} could not be listed` };
  const present = names.includes(name);
  if (present && container === undefined) return leftContainer(name, "is not confirmed as Cairn's");
  if (present && container?.created === false) return leftContainer(name, "was not created by the install");
  if (present && container?.containerId === undefined) return leftContainer(name, "has no recorded ID");
  const inventory = volume === undefined ? { exists: false } : await inspectVolume(inputs.adapter, volumeName);
  if ("reason" in inventory) return { what: `Docker volume ${volumeName} could not be listed` };
  if (!inventory.exists) return { present, volumeExists: false };
  const users = present ? [name] : [];
  if (volume?.created === false) return leftVolume(volumeName, "was not created by the install", users);
  const label = await volumeLabelState(inputs.adapter, volumeName);
  if (label === "unread") return { what: `Docker volume ${volumeName} could not be inspected` };
  if (label === "other") return leftVolume(volumeName, "does not carry Cairn's label", users);
  return { present, volumeExists: true };
}

async function removeGeminiObjects(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan,
  print: (line: string) => void): Promise<RemovalStop | undefined> {
  const state = await inspectGeminiRemoval(inputs, plan);
  if ("what" in state) return state;
  const { container, volume } = recordedGemini(inputs.record, plan);
  print("Removing Gemini deletes its Google keys, Google account, Grok account, paid OpenAI keys and endpoints, and every machine's access to Gemini.");
  if (state.volumeExists) await warnOfEndpoints(inputs, { ...plan.cliproxy, image: recordedGeminiImage(inputs.record.modelGateway, plan.cliproxy.volume) }, print);
  const problems: string[] = [];
  if (container !== undefined && !await removeContainer(inputs.adapter, container, print, problems)) {
    return problems[0] === undefined ? leftContainer(container.name, "was replaced") : { what: problems[0] };
  }
  if (state.volumeExists) await removeVolume(inputs.adapter, plan.cliproxy.volume, print, problems);
  if (problems[0] !== undefined) return volumeRemovalStop(inputs.adapter, plan.cliproxy.volume, problems[0]);
  const gateway = inputs.record.modelGateway!;
  inputs.record.modelGateway = { ...withoutGemini(gateway), resources: gateway.resources.filter((entry) => entry !== container && entry !== volume) };
  await inputs.persist();
  return undefined;
}

async function warnOfEndpoints(inputs: ModelGatewayResourceInputs, target: Readonly<{ name: string; volume: string; image: string | undefined }>, print: (line: string) => void): Promise<void> {
  if (target.image === undefined) {
    print(endpointLine(new Error("CLIProxyAPI image is not recorded.")));
    return;
  }
  const { readCliproxyEndpointNames } = await import("@cairn/host-service/cliproxy-endpoints");
  const line = endpointLine(await readCliproxyEndpointNames(inputs.adapter, { name: target.name, volume: target.volume, image: target.image }, inputs.signal));
  if (line !== undefined) print(line);
}

// Docker keeps a volume any container mounts, so a rerun cannot get past another container's mount.
async function volumeRemovalStop(adapter: ModelGatewayDockerAdapter, name: string, problem: string): Promise<RemovalStop> {
  const users = await listContainerNames(adapter, `volume=${name}`);
  return users === undefined || users.length === 0 ? { what: problem } : leftVolume(name, `is used by ${users.join(", ")}`, users);
}

/**
 * Records each Docker object just before the command that creates it; a temporary `--rm` container is never kept. An image is
 * recorded before its pull and given the ID Docker reports after it, and only an image install found missing is ever pulled.
 */
export function recordingDockerAdapter(adapter: ModelGatewayDockerAdapter, receipt: ReceiptSite): ModelGatewayDockerAdapter {
  const run: ModelGatewayDockerAdapter["run"] = async (argumentsList, outputMode, signal, privateArguments) => {
    const item = createdDockerObject(argumentsList);
    if (item !== undefined) await recordInstallWrite(receipt, item, "created");
    const result = await adapter.run(argumentsList, outputMode, signal, privateArguments);
    return item?.kind === "docker" && item.object === "image" ? recordImageId(adapter, receipt, item.name, result, signal) : result;
  };
  return Object.create(adapter, { run: { value: run, enumerable: true } }) as ModelGatewayDockerAdapter;
}

/**
 * Uninstall removes an image only by its ID, so a pull whose ID Docker does not report, through a failed or thrown inspect or
 * malformed output, fails the install; the entry then has no ID and uninstall only names the image.
 */
async function recordImageId(adapter: ModelGatewayDockerAdapter, receipt: ReceiptSite, image: string, pulled: DockerCommandResult, signal?: AbortSignal): Promise<DockerCommandResult> {
  if (pulled.exitCode !== 0) return pulled;
  const inspected = await adapter.run(["image", "inspect", "--format", "{{.Id}}", image], "capture", signal).catch(() => undefined);
  const id = inspected?.exitCode === 0 ? inspected.stdout.trim() : "";
  if (!IMAGE_ID.test(id)) throw new Error(`Docker pulled ${image} but its image ID could not be read; rerun the install, and after an uninstall remove the image by hand.`);
  await recordInstallWrite(receipt, { kind: "docker", object: "image", name: image, id }, "created");
  return pulled;
}

function createdDockerObject(argumentsList: readonly string[]): ReceiptItem | undefined {
  const [command, subcommand, third] = argumentsList;
  if (command === "volume" && subcommand === "create" && third !== undefined) return { kind: "docker", object: "volume", name: third };
  if (command === "pull" && subcommand !== undefined) return { kind: "docker", object: "image", name: subcommand };
  const name = argumentsList[argumentsList.indexOf("--name") + 1];
  if ((command === "create" || command === "run" && !argumentsList.includes("--rm")) && argumentsList.includes("--name") && name !== undefined) return { kind: "docker", object: "container", name };
  return undefined;
}

/**
 * With `check`, the run writes nothing: it pulls no image and starts no probe container, so absent images pass.
 * The returned plan holds only the kinds this run works on, so no later step reaches one that is left alone.
 */
async function prepareModelGatewayInstall(inputs: GatewayPreflightInputs, selected: ModelGatewayPlan, check = false): Promise<ModelGatewayInstallPreflightResult> {
  const geminiProblem = await checkCliproxyOwnership(inputs, selected);
  if (geminiProblem !== undefined) return { reason: geminiProblem };
  const recordedCaPath = inputs.record.modelGateway?.publicCaPath;
  if (selected.balancers.includes("claude") && recordedCaPath !== undefined && recordedCaPath !== selected.publicCaPath) {
    return { reason: "Model gateway install record names a different TeamClaude CA path." };
  }
  const inspected = await inspectPlannedContainers(inputs, selected, check);
  if ("reason" in inspected) return inspected;
  const { plan, starting, existingContainers } = inspected;
  const claude = plan.balancers.includes("claude");
  const caPathProblem = claude ? await checkCaPath(plan.publicCaPath, recordedCaPath === plan.publicCaPath) : undefined;
  if (caPathProblem !== undefined) return { reason: caPathProblem };
  const pinProblem = await preparePinnedImages(inputs.adapter, plan, existingContainers, check);
  if (pinProblem !== undefined) return { reason: pinProblem };
  if (!claude) return { plan, starting, existingContainers, accountState: undefined };
  const loginOwnershipProblem = unownedLoginHelperProblem(inputs.record, plan.teamClaudeLogin,
    existingContainers.get(plan.teamClaudeLogin.name));
  if (loginOwnershipProblem !== undefined) return { reason: loginOwnershipProblem };
  const volumes = await inspectPlannedVolumes(inputs.adapter, plan);
  if ("reason" in volumes) return { reason: volumes.reason };
  const accountPreflight = await prepareTeamClaudeBeforeProvisioning(inputs, plan, existingContainers,
    volumes.get(plan.teamClaude.volume) === true, check);
  if ("reason" in accountPreflight) return { reason: accountPreflight.reason };
  const server = existingContainers.get(plan.teamClaude.name);
  if (server?.exists && !server.running && leavesTeamClaude(inputs, plan, server, accountPreflight.accountState)) {
    const others = (kinds: readonly ModelBalancerId[]) => kinds.filter((kind) => kind !== "claude");
    return { plan: { ...plan, balancers: others(plan.balancers) }, starting: others(starting), existingContainers, accountState: undefined };
  }
  return { plan, starting, existingContainers, ...accountPreflight };
}

/** Pulls each absent pin this run may start a container from. With Claude, the account preflight decides which digests to verify. */
async function preparePinnedImages(adapter: ModelGatewayDockerAdapter, plan: ModelGatewayPlan, existingContainers: ReadonlyMap<string, ExistingContainer>, check: boolean): Promise<string | undefined> {
  // An existing codex-lb was checked by the image it runs, so this run needs no pin for it.
  const pins = new Set(selectedContainers(plan, true)
    .filter((container) => container.kind !== "codex-lb" || existingContainers.get(container.name)?.exists !== true).map((container) => container.image));
  if (!check) for (const image of pins) {
    const available = await inspectImageSettings(adapter, image, true);
    if ("reason" in available) return available.reason;
  }
  if (plan.balancers.includes("claude")) return undefined;
  for (const image of pins) {
    const digestProblem = await verifyPinnedImageDigest(adapter, image, check);
    if (digestProblem !== undefined) return digestProblem;
  }
  return undefined;
}

async function checkCliproxyOwnership(inputs: GatewayPreflightInputs, plan: ModelGatewayPlan): Promise<string | undefined> {
  if (!plan.balancers.includes("gemini")) return undefined;
  const { cliproxyDeadline, CLIPROXY_DEBUG_REFUSAL } = await import("@cairn/host-service/cliproxy-management");
  if (!await cliproxyDebugSafe()) return CLIPROXY_DEBUG_REFUSAL;
  const { adapter, record, signal } = inputs;
  const target = plan.cliproxy;
  const digest = await verifyPinnedImageDigest(adapter, target.image, true);
  if (digest !== undefined) return digest;
  const volume = await inspectVolume(adapter, target.volume);
  if ("reason" in volume) return volume.reason;
  if (volume.exists && !await volumeCarriesLabel(adapter, target.volume)) return "CLIProxyAPI volume is not Cairn-owned.";
  const container = await inspectContainer(adapter, target);
  if ("reason" in container) return container.reason;
  if (container.exists) {
    if (!await resolveInstalledGemini(record.modelGateway, adapter, cliproxyDeadline(signal), target.name)) {
      return "CLIProxyAPI container is not recorded as Cairn-owned.";
    }
  }
  return undefined;
}

async function provisionModelGatewayInstall(inputs: ModelGatewayResourceInputs,
  preflight: ModelGatewayInstallPreflight, holdReceipt: () => () => Promise<void>): Promise<string | undefined> {
  const { plan, existingContainers } = preflight;
  const initializeCaInContainerId = preflight.initializeCaInContainerId;
  if (initializeCaInContainerId !== undefined) {
    const caResult = await installWait(inputs, "preparing TeamClaude certificate", inputs.clock ?? admissionClock, () => readTeamClaudeCa(inputs.adapter, initializeCaInContainerId, undefined, true));
    if ("reason" in caResult) {
      const removeProblem = caResult.initializedCa
        ? await installWait(inputs, "removing incomplete TeamClaude certificate", inputs.clock ?? admissionClock, () => removeNewTeamClaudeCa(inputs.adapter, initializeCaInContainerId))
        : undefined;
      return removeProblem ?? caResult.reason;
    }
    preflight = { ...preflight, certificate: caResult.certificate };
  }
  const volumeProblem = await installWait(inputs, "preparing gateway volumes", inputs.clock ?? admissionClock, () => ensureGatewayVolumes(inputs, plan));
  if (volumeProblem !== undefined) return volumeProblem;
  const codexContainer = plan.balancers.includes("codex")
    ? await installWait(inputs, "starting codex-lb", inputs.clock ?? admissionClock, endLine => ensureGatewayContainer(inputs, plan.codexLb, existingContainers.get(plan.codexLb.name), plan.publicCaPath, endLine)) : undefined;
  if (codexContainer !== undefined && "reason" in codexContainer) return codexContainer.reason;
  const claude: ClaudeSetup = plan.balancers.includes("claude")
    ? await provisionTeamClaude(inputs, preflight) : {};
  if (claude.problem !== undefined) return claude.problem;
  const codexProblem = codexContainer === undefined ? undefined : await guideCodexLogin(inputs, plan, codexContainer.id);
  if (codexProblem !== undefined) return codexProblem;
  if (codexContainer !== undefined) await recordFinished(inputs, "codex");
  if (!plan.balancers.includes("gemini")) return claude.signIn;
  const geminiProblem = await installWait(inputs, "checking CLIProxyAPI", inputs.clock ?? admissionClock,
    endLine => provisionCliproxy(inputs, plan, existingContainers.get(plan.cliproxy.name), endLine, holdReceipt));
  if (geminiProblem === undefined) await recordFinished(inputs, "gemini");
  // Reported last, so it never hides a failure of another kind.
  return geminiProblem ?? claude.signIn;
}

async function provisionCliproxy(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, existing: ExistingContainer | undefined,
  endLine: () => void, holdReceipt: () => () => Promise<void>): Promise<string | undefined> {
  const { adapter, record, signal } = inputs;
  const target = plan.cliproxy;
  const { cliproxyDiagnostic, ensureCliproxyHelperImage, openInstalledGeminiPool, prepareCliproxyVolume, refreshGeminiModels, retryCliproxyReadiness, stageMuseHelperImage } =
    await import("./cliproxy-install.ts");
  const { assertCliproxyDebugSafe, cliproxyDeadline } = await import("@cairn/host-service/cliproxy-management");
  let lastRetry: unknown;
  try {
    assertCliproxyDebugSafe();
    const digest = await verifyPinnedImageDigest(adapter, target.image);
    if (digest !== undefined) return digest;
    if (existing?.exists && !await resolveInstalledGemini(record.modelGateway, adapter, cliproxyDeadline(signal), target.name)) {
      return "CLIProxyAPI container is not recorded as Cairn-owned.";
    }
    await prepareCliproxyVolume(adapter, target, existing?.exists === true, signal);
    await ensureCliproxyHelperImage(adapter, signal);
    stageMuseHelperImage(adapter, line => { endLine(); inputs.print(line); }, signal, holdReceipt());
    const container = await ensureGatewayContainer(inputs, target, existing, plan.publicCaPath, endLine);
    if ("reason" in container) return container.reason;
    const clock = inputs.clock ?? admissionClock;
    await withinGatewayReadiness(clock, clock.now() + 25_000, async readiness => {
      while (!readiness.aborted) {
        try {
          const pool = await openInstalledGeminiPool(adapter, record.modelGateway, readiness, target.name);
          await pool.list(readiness);
          return;
        }
        catch (error) {
          readiness.throwIfAborted();
          if (!retryCliproxyReadiness(error)) throw error;
          lastRetry = error;
          await clock.wait(200, readiness);
        }
      }
      readiness.throwIfAborted();
    }, true, signal);
    await refreshGeminiModels(await openInstalledGeminiPool(adapter, record.modelGateway, signal, target.name), signal, label => {
      endLine();
      inputs.print(geminiSettingWarning(label, inputs.rerunCommand));
    });
    return undefined;
  } catch (error) {
    if (error instanceof ConfigPublicationError) throw error;
    signal?.throwIfAborted();
    return cliproxyDiagnostic(error, cliproxyDiagnostic(lastRetry, "CLIProxyAPI setup incomplete."));
  }
}

/** `problem` ends the run. `signIn` is a sign-in still owed: the server runs, so the other kinds are finished first. */
type ClaudeSetup = Readonly<{ problem?: string | undefined; signIn?: string | undefined }>;

async function provisionTeamClaude(inputs: ModelGatewayResourceInputs, preflight: ModelGatewayInstallPreflight): Promise<ClaudeSetup> {
  const { existingContainers, certificate } = preflight;
  // A login container left by an older run keeps its own version; a new one takes the server's.
  const plan = { ...preflight.plan, teamClaudeLogin: onPin(preflight.plan.teamClaudeLogin, preflight.plan.teamClaude.image) };
  const server = existingContainers.get(plan.teamClaude.name);
  const helper = existingContainers.get(plan.teamClaudeLogin.name);
  const directoryProblem = await installWait(inputs, "preparing gateway directories", inputs.clock ?? admissionClock, () => createCaDirectory(inputs, plan.publicCaPath));
  if (directoryProblem !== undefined) return { problem: directoryProblem };
  const helperId = helper?.exists ? helper.id : undefined;
  const helperLeft = helperId !== undefined || findResource(inputs.record, "container", plan.teamClaudeLogin.name) !== undefined;
  const helperProblem = helperLeft ? await installWait(inputs, "removing TeamClaude login container", inputs.clock ?? admissionClock, () => removeLoginHelper(inputs, plan, helperId)) : undefined;
  if (helperProblem !== undefined) return { problem: helperProblem };
  const leaves = leavesTeamClaude(inputs, plan, server, preflight.accountState);
  const account = await prepareTeamClaudeVolume(inputs, plan, server, preflight.accountState);
  if ("reason" in account) return { problem: account.reason };
  const start = async (state: ClaudeReading): Promise<EnsuredContainer | Readonly<{ reason: string }>> => {
    const started = await startTeamClaude(inputs, plan, server, certificate, leaves);
    if ("reason" in started) return started;
    inputs.print(teamClaudeLine(inputs, state));
    await recordFinished(inputs, "claude");
    return started;
  };
  // Without a row that Cairn may add, the server cannot start before somebody signs in.
  const running = account.serves ? await start(account.state) : undefined;
  if (running !== undefined && "reason" in running) {
    const needsAccount = !inputs.askForSignIn && (account.state === "missing" || account.state === "empty");
    return { problem: needsAccount ? `${running.reason} Sign in with: ${GATEWAY_LOGIN_COMMAND}` : running.reason };
  }
  if (!inputs.askForSignIn) return {};
  const signIn = await signInToTeamClaude(inputs, plan, account.state, running?.id);
  if (running !== undefined || signIn !== undefined) return { signIn };
  const started = await start("configured");
  return "reason" in started ? { problem: started.reason } : {};
}

/** A run that asks nobody only sees the saved accounts, not whether Claude still accepts them. */
function teamClaudeLine({ askForSignIn }: Pick<ModelGatewayResourceInputs, "askForSignIn">, state: ClaudeReading): string {
  if (state === "unread") return "TeamClaude is running. Its accounts could not be checked.";
  if (state === "paid-only") return "TeamClaude is running with paid keys.";
  if (state !== "configured") return "TeamClaude is running without a Claude account.";
  return askForSignIn ? "TeamClaude is serving." : "TeamClaude is running.";
}

/** Creates or starts the server, waits until a started one is healthy, and saves its certificate. */
async function startTeamClaude(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, server: ExistingContainer | undefined,
  known: string | undefined, leaves: boolean): Promise<EnsuredContainer | Readonly<{ reason: string }>> {
  const container = await installWait(inputs, "starting TeamClaude server", inputs.clock ?? admissionClock, endLine => ensureGatewayContainer(inputs, plan.teamClaude, server, plan.publicCaPath, endLine, leaves));
  if ("reason" in container) return container;
  const polling = inputs.healthPolling ?? SYSTEM_HEALTH_POLLING;
  const read = known === undefined ? await readTeamClaudeCa(inputs.adapter, container.id, polling, !leaves, inputs) : { certificate: known };
  if ("reason" in read) return { reason: read.reason };
  // Reading the certificate waits for health itself.
  if (known !== undefined) {
    const unhealthy = await installWait(inputs, "waiting for model gateway", inputs.clock ?? admissionClock, () => waitForTeamClaudeHealth(inputs.adapter, container.id, polling));
    if (unhealthy !== undefined) return { reason: unhealthy };
  }
  const problem = await installWait(inputs, "saving gateway certificate", inputs.clock ?? admissionClock, () => keepTeamClaudeCa(plan.publicCaPath, read.certificate));
  return problem === undefined ? container : { reason: problem };
}

/** If Cairn did not make the server and no account could be read, a run that asks nobody changes neither the server nor its volume. */
function leavesTeamClaude({ askForSignIn, record }: Pick<ModelGatewayResourceInputs, "askForSignIn" | "record">, plan: ModelGatewayPlan,
  server: ExistingContainer | undefined, state: ClaudeAccountState | undefined): boolean {
  return !askForSignIn && server?.exists === true && !hasServerCredential(state) && !containerWasCreatedByCairn(record, plan.teamClaude.name, server.id);
}

/**
 * Reads the account state, and on a volume Cairn made that has no account row adds the switched-off placeholder that lets the
 * server run. `serves` says whether to start it: a run that asks nobody always does, and the server's health decides.
 */
async function prepareTeamClaudeVolume(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, server: ExistingContainer | undefined,
  preflightState: ClaudeAccountState | undefined): Promise<Readonly<{ state: ClaudeReading; serves: boolean }> | Readonly<{ reason: string }>> {
  const up = server?.exists === true && server.running && !server.restarting;
  const known = preflightState ?? (up && !inputs.askForSignIn ? "unread" : undefined);
  const willing = up || !inputs.askForSignIn;
  // Between two of its restarts the server reads the file, so only one that keeps restarting is stopped first.
  if (server?.exists && server.restarting) {
    const stopProblem = await installWait(inputs, "stopping TeamClaude server", inputs.clock ?? admissionClock, () => stopTeamClaudeWithoutAccount(inputs, plan, server.id));
    if (stopProblem !== undefined) return { reason: stopProblem };
  }
  if (server?.exists && known !== undefined && (known !== "empty" || leavesTeamClaude(inputs, plan, server, preflightState))) return { state: known, serves: known !== "missing" || willing };
  const owned = findResource(inputs.record, "volume", plan.teamClaude.volume)?.created === true;
  const state = await runTeamClaudePrepare(inputs, plan, { placeholder: owned, probe: !server?.exists });
  if (typeof state === "object") {
    // The accounts were read already, so only the usage refresh is missing.
    if (known === undefined || known === "empty") return state;
    inputs.print("Idle Claude accounts won't refresh their usage.");
    return { state: known, serves: known !== "missing" || willing };
  }
  return { state, serves: hasServerCredential(state) || state === "held" || willing };
}

async function runTeamClaudePrepare(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan,
  { placeholder, probe }: Readonly<{ placeholder: boolean; probe: boolean }>): Promise<ClaudeReading | Readonly<{ reason: string }>> {
  const unprepared = { reason: "TeamClaude could not be prepared." };
  // Recheck before the volume is mounted because preflight cannot pin the local image tag.
  const digestProblem = await verifyPinnedImageDigest(inputs.adapter, plan.teamClaude.image);
  if (digestProblem !== undefined) return { reason: digestProblem };
  const clock = inputs.clock ?? admissionClock;
  const budget = TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS;
  try {
    const result = await installWait(inputs, "preparing TeamClaude", clock, () => withinGatewayReadiness(clock, clock.now() + budget,
      stop => inputs.adapter.run(["run", "--rm", "--name", `cairn-teamclaude-prepare-${randomUUID().replaceAll("-", "")}`, "--label", CAIRN_CREATED_LABEL,
        "--network", "none", "--entrypoint", TEAMCLAUDE_LOGIN_ENTRYPOINT, "--volume", `${plan.teamClaude.volume}:${plan.teamClaude.mountPath}`, plan.teamClaude.image,
        "node", "-e", TEAMCLAUDE_PREPARE_SCRIPT, String(budget), placeholder ? "placeholder" : "-", probe ? "probe" : "-"], "capture", stop), false, inputs.signal),
    value => value.exitCode === 0);
    if (result.exitCode !== 0) return unprepared;
    const state = claudeAccountState(result.stdout);
    return typeof state === "string" || inputs.askForSignIn ? state : "unread";
  } catch (error) {
    inputs.signal?.throwIfAborted();
    if (isAbortError(error)) throw error;
    return unprepared;
  }
}

/** Asks for the accounts. With `serverId` the server runs without one; otherwise it cannot start before one is saved. */
async function signInToTeamClaude(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, account: ClaudeReading, serverId: string | undefined): Promise<string | undefined> {
  const addCompany = await confirmCompanySetup(inputs);
  const ownerSignsIn = account === "paid-only" && serverId !== undefined && !containerWasCreatedByCairn(inputs.record, plan.teamClaude.name, serverId);
  if (ownerSignsIn) inputs.print("Sign in to Claude inside your TeamClaude server.");
  const personal = !ownerSignsIn && account !== "configured" && (!addCompany || await confirmLogin("Also sign in to Claude? [Y/n] ", inputs.loginPrompt, inputs.signal));
  const problem = personal ? await signInPersonally(inputs, plan, serverId, addCompany) : undefined;
  if (problem !== undefined || !addCompany) return problem;
  return serverId === undefined ? withLoginHelper(inputs, plan, helperId => configureTeamClaudeCompanyWithRetry(inputs, helperId, false))
    : configureTeamClaudeCompanyWithRetry(inputs, serverId, true);
}

/** The login container exists only while `work` runs, however that ends. */
async function withLoginHelper(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, work: (helperId: string) => Promise<string | undefined>): Promise<string | undefined> {
  const clock = inputs.clock ?? admissionClock;
  const helper = await installWait(inputs, "starting TeamClaude login container", clock, async endLine => {
    const existing = await inspectPlannedContainer(inputs, plan.teamClaudeLogin);
    return "reason" in existing ? existing : ensureGatewayContainer(inputs, plan.teamClaudeLogin, existing, plan.publicCaPath, endLine);
  });
  if ("reason" in helper) return helper.reason;
  let removalProblem: string | undefined;
  let problem: string | undefined;
  let returned = false;
  try { problem = await work(helper.id); returned = true; }
  finally {
    removalProblem = await removeLoginHelper(uncancelled(inputs), plan, helper.id);
    // A thrown error carries no reason back, so a helper that stays is named here.
    if (!returned && removalProblem !== undefined) inputs.print(removalProblem);
  }
  return problem ?? removalProblem;
}

/** The same inputs for work that must still reach Docker after the run was cancelled. */
function uncancelled(inputs: ModelGatewayResourceInputs): ModelGatewayResourceInputs {
  const { runCleanup } = inputs.adapter;
  return runCleanup === undefined ? inputs : { ...inputs, adapter: Object.create(inputs.adapter, { run: { value: runCleanup } }) as ModelGatewayDockerAdapter };
}

/**
 * Starts a server that this run stopped for a sign-in. One stopped by its owner has no mark and stays stopped. A running server
 * may already be stopping, so only a start made here counts as `started`.
 */
async function startOwedServer(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, serverId: string): Promise<Readonly<{ started: boolean; problem?: string }>> {
  if (!inputs.record.modelGateway?.unfinished?.includes("claude")) return { started: false };
  const now = await inspectContainerById(inputs.adapter, plan.teamClaude, serverId);
  if (!("reason" in now) && now.exists && (now.running || now.settings.restarting)) return { started: false };
  if (await runDiscardingOutput(inputs.adapter, ["container", "start", serverId]) === undefined) return { started: true };
  const problem = `Docker could not start container ${plan.teamClaude.name}.`;
  inputs.print(problem);
  return { started: false, problem };
}

const ACCOUNT_USABLE = Symbol("usable account");

/** Stops the server for a sign-in. The account is read once more right before it, and the start is saved as owed first. */
async function stopForSignIn(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, serverId: string): Promise<typeof ACCOUNT_USABLE | string | undefined> {
  const server = await inspectContainerById(inputs.adapter, plan.teamClaude, serverId);
  if ("reason" in server) return server.reason;
  if (!server.exists || !server.running && !server.settings.restarting) return undefined;
  if (server.running && !server.settings.restarting) {
    const account = await readClaudeAccount(inputs, serverId, true);
    if (account === "usable") return ACCOUNT_USABLE;
    if (account === "unread") return "TeamClaude account state could not be checked.";
  }
  await recordOwedStart(inputs);
  return installWait(inputs, "stopping TeamClaude server", inputs.clock ?? admissionClock, () => stopTeamClaudeWithoutAccount(inputs, plan, serverId));
}

async function recordOwedStart(inputs: ModelGatewayResourceInputs): Promise<void> {
  const gateway = inputs.record.modelGateway;
  if (gateway === undefined || gateway.unfinished?.includes("claude")) return;
  inputs.record.modelGateway = { ...gateway, unfinished: MODEL_BALANCER_IDS.filter((kind) => kind === "claude" || gateway.unfinished?.includes(kind)) };
  await inputs.persist();
}

function confirmCompanySetup(inputs: ModelGatewayResourceInputs): Promise<boolean> | boolean {
  return inputs.confirmTeamClaudeCompany?.()
    ?? (process.stdin.isTTY === true && process.stdout.isTTY === true
      ? confirmLogin("Add a company Claude account? [y/N] ", inputs.loginPrompt, inputs.signal, false)
      : false);
}

function companyAccountRetry(inputs: ModelGatewayResourceInputs, problem: string): string {
  inputs.print(problem);
  inputs.print(`Retry: ${GATEWAY_LOGIN_COMMAND}`);
  return problem;
}

async function configureTeamClaudeCompanyWithRetry(inputs: ModelGatewayResourceInputs, containerId: string, reload: boolean): Promise<string | undefined> {
  const interrupted = new AbortController();
  const signal = inputs.signal ? AbortSignal.any([inputs.signal, interrupted.signal]) : interrupted.signal;
  const onInterrupt = () => interrupted.abort();
  for (const name of STOP_SIGNALS) process.on(name, onInterrupt);
  try {
    const problem = await configureTeamClaudeCompany(inputs, containerId, reload, signal);
    return problem === undefined ? undefined : companyAccountRetry(inputs, problem);
  } catch (error) {
    if (error instanceof WindowsPasteCancelled) throw error;
    if (isAbortError(error) || signal.aborted || error instanceof SetupCancelled) {
      companyAccountRetry(inputs, "Company account setup cancelled.");
    }
    throw error;
  } finally {
    for (const name of STOP_SIGNALS) process.removeListener(name, onInterrupt);
  }
}

async function companyField<Value>(inputs: ModelGatewayResourceInputs, prompt: string,
  parse: (answer: string) => Value | undefined, invalid: string, signal: AbortSignal): Promise<Value | undefined> {
  for (let attempt = 0; attempt < GATEWAY_LOGIN_ATTEMPTS; attempt += 1) {
    signal.throwIfAborted();
    const value = parse((await (inputs.loginPrompt ?? terminalLoginPrompt)(prompt, signal)).trim());
    signal.throwIfAborted();
    if (value !== undefined) return value;
    inputs.print(invalid);
  }
  return undefined;
}

async function configureTeamClaudeCompany(inputs: ModelGatewayResourceInputs, containerId: string, reload: boolean,
  signal: AbortSignal): Promise<string | undefined> {
  const runWithInput = inputs.adapter.runWithInput?.bind(inputs.adapter);
  if (!runWithInput) return "Docker can't take the company account.";
  try {
    const name = await companyField(inputs, "Account name [company]: ", companyName, "Enter a valid account name.", signal);
    if (name === undefined) return companyAccountFailures.invalid;
    const upstream = await companyField(inputs, "Anthropic base URL before /v1/messages: ", companyUrl, "Use HTTPS or a private HTTP address.", signal);
    if (upstream === undefined) return companyAccountFailures.invalid;
    const modelMap = await companyField(inputs, "Claude-to-company model map (JSON, optional): ", companyModelMap, "Enter a JSON object of model ID pairs.", signal);
    if (modelMap === undefined) return companyAccountFailures.invalid;
    const order = await companyField(inputs, "Priority (first, last or integer) [last]: ", companyOrder, "Enter first, last or an integer.", signal);
    if (order === undefined) return companyAccountFailures.invalid;
    const apiKey = await readCompanyKey(inputs, signal);
    signal.throwIfAborted();
    if (apiKey === undefined) return "Enter a valid API key.";

    return await saveCompanyAccount(inputs, containerId, reload, signal, runWithInput, { name, upstream, modelMap, order, apiKey });
  } catch (error) {
    signal.throwIfAborted();
    if (isAbortError(error) || error instanceof SetupCancelled) throw error;
    return error instanceof CompanyKeyAttemptsExhausted ? "Enter a valid API key." : "Company account input could not be read.";
  }
}

async function saveCompanyAccount(inputs: ModelGatewayResourceInputs, containerId: string, reload: boolean, signal: AbortSignal,
  runWithInput: NonNullable<ModelGatewayDockerAdapter["runWithInput"]>, account: CompanyAccount & { apiKey: string }): Promise<string | undefined> {
  const clock = inputs.clock ?? admissionClock;
  const budget = TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS;
  const deadline = clock.now() + budget;
  let output = "";
  try {
    const result = await installWait({ ...inputs, signal }, "Saving company account", clock,
      () => withinGatewayReadiness(clock, deadline, stop => runWithInput(
        ["exec", "--user", "1000:1000", "-i", containerId, "node", "--input-type=module", "-e",
          TEAMCLAUDE_COMPANY_ACCOUNT_SCRIPT, reload ? "reload" : "save", String(budget)],
        inputSignal => Promise.resolve().then(() => {
          inputSignal.throwIfAborted();
          return JSON.stringify(account);
        }), stop, (chunk, stream) => {
          if (stream === "stdout") output = (output + chunk).slice(-256);
        }), false, signal), value => value.exitCode === 0);
    if (result.exitCode === 0) return undefined;
    return Object.values(companyAccountFailures).find(cause => cause === output.trim()) ?? "Docker could not save the company account.";
  } catch (error) {
    signal.throwIfAborted();
    if (isAbortError(error)) throw error;
    return clock.now() >= deadline ? "Saving the company account timed out." : "Docker could not save the company account.";
  }
}

async function keepTeamClaudeCa(path: string, certificate: string): Promise<string | undefined> {
  try { if (await readFile(path, "utf8") === certificate) return undefined; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "TeamClaude public CA could not be read."; }
  return writeTeamClaudeCaAtomically(path, certificate);
}

async function prepareTeamClaudeBeforeProvisioning(inputs: GatewayPreflightInputs, plan: ModelGatewayPlan,
  existingContainers: Map<string, ExistingContainer>, teamClaudeVolumeExists: boolean, check: boolean): Promise<TeamClaudeAccountPreflightResult> {
  const accountPreflight = await prepareTeamClaudeAccount(inputs, plan, existingContainers, teamClaudeVolumeExists);
  if ("reason" in accountPreflight) return accountPreflight;
  const newImages = new Set(selectedContainers(plan, true)
    .filter((container) => existingContainers.get(container.name)?.exists === false).map((container) => container.image));
  if (accountPreflight.needsVolumeProbe === true) newImages.add(plan.teamClaude.image);
  // Verify every new container's image before any account volume is mounted.
  for (const image of newImages) {
    const digestProblem = await verifyPinnedImageDigest(inputs.adapter, image, check);
    if (digestProblem !== undefined) return { reason: digestProblem };
  }
  const resolvedPreflight = accountPreflight.needsVolumeProbe === true && !check
    ? await prepareTeamClaudeFromVolume(inputs, plan)
    : accountPreflight;
  if ("reason" in resolvedPreflight) return resolvedPreflight;
  const server = existingContainers.get(plan.teamClaude.name);
  if (inputs.askForSignIn && resolvedPreflight.accountState !== undefined && !hasServerCredential(resolvedPreflight.accountState) && server?.exists
    && !containerWasCreatedByCairn(inputs.record, plan.teamClaude.name, server.id)) {
    return { reason: `Unowned TeamClaude server ${plan.teamClaude.name}: stop it yourself, then rerun install.` };
  }
  if (server?.exists && server.restarting && hasServerCredential(resolvedPreflight.accountState)) {
    return { reason: `TeamClaude server ${plan.teamClaude.name} is restarting; wait for it to stop, then rerun install.` };
  }
  return resolvedPreflight;
}

function unownedLoginHelperProblem(record: InstallRecord, container: ContainerPlan, existing: ExistingContainer | undefined): string | undefined {
  if (existing === undefined || !existing.exists || containerWasCreatedByCairn(record, container.name, existing.id)) return undefined;
  return `Unowned login helper ${container.name}: remove it yourself if safe, then rerun install.`;
}

async function inspectPlannedVolumes(adapter: ModelGatewayDockerAdapter, plan: ModelGatewayPlan): Promise<
  Map<string, boolean> | Readonly<{ reason: string }>
> {
  const volumes = new Map<string, boolean>();
  for (const container of selectedContainers(plan)) {
    const inspection = await inspectVolume(adapter, container.volume);
    if ("reason" in inspection) return { reason: inspection.reason };
    volumes.set(container.volume, inspection.exists);
  }
  return volumes;
}

async function prepareTeamClaudeAccount(inputs: GatewayPreflightInputs, plan: ModelGatewayPlan,
  existingContainers: Map<string, ExistingContainer>, teamClaudeVolumeExists: boolean): Promise<TeamClaudeAccountPreflightResult> {
  const server = existingContainers.get(plan.teamClaude.name);
  const loginHelper = existingContainers.get(plan.teamClaudeLogin.name);
  if (server?.exists && server.running && !server.restarting) {
    if (!inputs.askForSignIn) return readRunningTeamClaude(inputs, plan, server.id, existingContainers, teamClaudeVolumeExists);
    const prepared = await prepareTeamClaudeFromContainer(inputs, server.id, inputs.healthPolling ?? SYSTEM_HEALTH_POLLING);
    if ("reason" in prepared && await noticeRestarts(inputs, plan.teamClaude, existingContainers)) return { accountState: undefined, needsVolumeProbe: teamClaudeVolumeExists };
    if ("reason" in prepared || prepared.accountState !== "configured" || prepared.initializeCaInContainerId !== undefined) return prepared;
    const serving = await inspectTeamClaudeServing(inputs.adapter, server.id, inputs.clock);
    if (typeof serving === "object") return serving;
    return serving === "rejected" ? { accountState: "missing" } : prepared;
  }
  if (inputs.askForSignIn && loginHelper?.exists && loginHelper.running && !loginHelper.restarting) {
    return prepareTeamClaudeFromContainer(inputs, loginHelper.id, undefined);
  }
  if (teamClaudeVolumeExists) return { accountState: undefined, needsVolumeProbe: true };
  return { accountState: undefined };
}

/** The certificate is read later, once the server is healthy. */
async function readRunningTeamClaude(inputs: GatewayPreflightInputs, plan: ModelGatewayPlan, serverId: string,
  existingContainers: Map<string, ExistingContainer>, teamClaudeVolumeExists: boolean): Promise<TeamClaudeAccountPreflight> {
  const accountState = await inspectTeamClaudeAccountState(inputs.adapter, serverId, inputs.clock);
  if (typeof accountState === "string") return { accountState };
  return { accountState: undefined, needsVolumeProbe: teamClaudeVolumeExists && await noticeRestarts(inputs, plan.teamClaude, existingContainers) };
}

async function prepareTeamClaudeFromContainer(inputs: GatewayPreflightInputs, containerId: string,
  healthPolling: ModelGatewayHealthPolling | undefined): Promise<TeamClaudeAccountPreflightResult> {
  const accountState = await inspectTeamClaudeAccountState(inputs.adapter, containerId, inputs.clock);
  if (typeof accountState === "object") return accountState;
  if (!hasServerCredential(accountState)) return { accountState };
  const caStatus = await inspectTeamClaudeCa(inputs.adapter, containerId);
  if (caStatus.kind === "missing" && caStatus.reason.endsWith("Docker exit code 1")) {
    return { accountState, initializeCaInContainerId: containerId };
  }
  if (caStatus.kind !== "present" || caStatus.mode !== "644") {
    const details = caStatus.kind === "present" ? "CA file mode is not 644" : caStatus.reason;
    return { reason: `TeamClaude public CA could not be prepared (${details}).` };
  }
  const caResult = await readTeamClaudeCa(inputs.adapter, containerId, healthPolling, false, inputs);
  return "reason" in caResult ? caResult : { accountState, certificate: caResult.certificate };
}

async function prepareTeamClaudeFromVolume(inputs: GatewayPreflightInputs, plan: ModelGatewayPlan): Promise<TeamClaudeAccountPreflightResult> {
  const probeName = `cairn-teamclaude-ca-check-${randomUUID().replaceAll("-", "")}`;
  const idleCommand = ["-e", "setInterval(() => {}, 2147483647)"];
  const probePlan: ContainerPlan = {
    kind: "teamclaude", name: probeName, image: plan.teamClaude.image, volume: plan.teamClaude.volume,
    mountPath: plan.teamClaude.mountPath, ports: [], command: idleCommand, restartPolicy: "no", entrypoint: "node", readOnlyVolume: true,
  };
  const creation = await runPinnedContainer(inputs.adapter, probePlan, true);
  if ("reason" in creation) return creation;
  const probeId = parseContainerId(creation.stdout);
  if (probeId === undefined) return { reason: "Docker did not report the temporary TeamClaude CA check ID." };
  const result = await inspectTeamClaudeVolumeProbe(inputs, probePlan, probeId);
  const removalProblem = await removeTeamClaudeVolumeProbe(inputs.adapter, probePlan, probeId);
  if (removalProblem !== undefined) return { reason: removalProblem };
  return result;
}

async function inspectTeamClaudeVolumeProbe(inputs: GatewayPreflightInputs, probePlan: ContainerPlan,
  probeId: string): Promise<TeamClaudeAccountPreflightResult> {
  const inspection = await inspectContainerById(inputs.adapter, probePlan, probeId);
  if ("reason" in inspection) return inspection;
  if (!inspection.exists || !inspection.running) return { reason: "The temporary TeamClaude CA check is not running." };
  const compared = await compareContainer(inputs, probePlan, inspection.settings, { created: true });
  if ("reason" in compared) return compared;
  if (compared.differences.length > 0) return { reason: `Temporary TeamClaude CA check differs: ${compared.differences.join("; ")}.` };
  return readTeamClaudeStateFromProbe(inputs, probeId);
}

async function readTeamClaudeStateFromProbe({ adapter, askForSignIn }: GatewayPreflightInputs, probeId: string): Promise<TeamClaudeAccountPreflightResult> {
  const accountState = await inspectTeamClaudeAccountState(adapter, probeId);
  if (typeof accountState === "object") return askForSignIn ? accountState : { accountState: undefined };
  if (!hasServerCredential(accountState)) return { accountState };
  const caStatus = await inspectTeamClaudeCa(adapter, probeId);
  // A run that ended between the sign-in and the first start left no certificate; the server makes it.
  if (caStatus.kind === "missing" && caStatus.reason.endsWith("Docker exit code 1")) return { accountState };
  if (caStatus.kind !== "present" || caStatus.mode !== "644") {
    const details = caStatus.kind === "present" ? "CA file mode is not 644" : caStatus.reason;
    return { reason: `TeamClaude public CA could not be prepared (${details}).` };
  }
  const caResult = await readTeamClaudeCa(adapter, probeId, undefined, false);
  return "reason" in caResult ? caResult : { accountState, certificate: caResult.certificate };
}

async function removeTeamClaudeVolumeProbe(adapter: ModelGatewayDockerAdapter, probePlan: ContainerPlan,
  probeId: string): Promise<string | undefined> {
  const removalProblem = await runDiscardingOutput(adapter, ["container", "rm", "--force", probeId]);
  if (removalProblem !== undefined) return "Docker could not remove the temporary TeamClaude CA check.";
  const afterRemoval = await inspectContainer(adapter, probePlan);
  if ("reason" in afterRemoval || afterRemoval.exists) return "The temporary TeamClaude CA check remains after cleanup.";
  return undefined;
}

/** Asks first, so the server is not down while the question waits, and starts it again on every way out. */
async function signInPersonally(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, serverId: string | undefined, confirmed: boolean): Promise<string | undefined> {
  const consent = confirmed || await consentToSignIn(inputs);
  if (consent !== true) return teamClaudeLoginIncomplete(inputs);
  const interruption = new AbortController();
  const onInterrupt = (): void => { interruption.abort(); };
  // Keep the parent alive long enough to start the server and print the retry after a stop, and end the login and its paste file.
  for (const name of STOP_SIGNALS) process.on(name, onInterrupt);
  let start: Awaited<ReturnType<typeof startOwedServer>> = { started: false };
  let problem: string | undefined;
  let cancelled: WindowsPasteCancelled | undefined;
  try { problem = await stopAndSignIn(inputs, plan, serverId, interruption.signal); }
  catch (error) {
    if (!(error instanceof WindowsPasteCancelled)) throw error;
    cancelled = error;
  } finally {
    try { if (serverId !== undefined) start = await startOwedServer(uncancelled(inputs), plan, serverId); }
    finally { for (const name of STOP_SIGNALS) process.removeListener(name, onInterrupt); }
  }
  // A login container still in the record is removed by the next run, which needs the mark to come back here.
  const helperLeft = findResource(inputs.record, "container", plan.teamClaudeLogin.name) !== undefined;
  if (start.started && !helperLeft) await recordFinished(inputs, "claude");
  if (cancelled !== undefined) throw cancelled;
  if (problem !== undefined || start.problem !== undefined) return problem ?? start.problem;
  if (serverId === undefined) return undefined;
  const unhealthy = await installWait(inputs, "waiting for model gateway", inputs.clock ?? admissionClock,
    () => waitForTeamClaudeHealth(inputs.adapter, serverId, inputs.healthPolling ?? SYSTEM_HEALTH_POLLING));
  if (unhealthy === undefined) inputs.print("TeamClaude is serving.");
  return unhealthy;
}

/** Undefined when the question was not answered. */
async function consentToSignIn(inputs: ModelGatewayResourceInputs): Promise<boolean | undefined> {
  try { return await (inputs.confirmTeamClaudeLogin ?? (() => confirmLogin("Start TeamClaude login? [Y/n] ", inputs.loginPrompt)))(); }
  catch (error) { if (error instanceof ConfigPublicationError) throw error; return undefined; }
}

async function stopAndSignIn(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, serverId: string | undefined, signal: AbortSignal): Promise<string | undefined> {
  try {
    const stopped = serverId === undefined ? undefined : await stopForSignIn(inputs, plan, serverId);
    if (stopped === ACCOUNT_USABLE) return undefined;
    if (stopped !== undefined) return companyAccountRetry(inputs, stopped);
    return await withLoginHelper(inputs, plan, helperId => attemptTeamClaudeLogins(inputs, plan, helperId, signal));
  } catch (error) {
    if (error instanceof WindowsPasteCancelled) throw error;
    return afterLoginError(error, () => teamClaudeLoginIncomplete(inputs));
  }
}

async function attemptTeamClaudeLogins(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, loginContainerId: string, signal: AbortSignal): Promise<string | undefined> {
  const waiting = { ...inputs, signal };
  const clock = inputs.clock ?? admissionClock;
  for (let attempt = 1; attempt <= GATEWAY_LOGIN_ATTEMPTS; attempt += 1) {
    signal.throwIfAborted();
    inputs.print("Signing in to TeamClaude.");
    const result = await runTeamClaudeLogin(inputs, plan, loginContainerId, signal).catch((error: unknown) => {
      if (isAbortError(error) || error instanceof WindowsPasteCancelled) throw error;
      return undefined;
    });
    if (result?.cleanupFailed) break;
    const account = result?.exitCode === 0 && !signal.aborted
      ? await installWait(waiting, "checking TeamClaude account", clock, () => inspectTeamClaudeAccountState(inputs.adapter, loginContainerId, inputs.clock)) : undefined;
    if (account === "configured" && !signal.aborted) return undefined;
    if (signal.aborted || !await retryGatewayLogin(inputs, "TeamClaude", attempt, signal)) return teamClaudeLoginIncomplete(inputs);
    if (result?.helperStopped && !await installWait(waiting, "restarting TeamClaude login container", clock, () => restartTeamClaudeLogin(inputs, plan, loginContainerId, signal))) break;
  }
  inputs.print("TeamClaude sign-in did not finish.");
  return teamClaudeLoginIncomplete(inputs);
}

function teamClaudeLoginIncomplete(inputs: ModelGatewayResourceInputs): string {
  inputs.print(`Retry: ${GATEWAY_LOGIN_COMMAND}`);
  return "TeamClaude login incomplete.";
}

// A record that could not be saved is not a sign-in that did not finish.
function afterLoginError(error: unknown, incomplete: () => string): string {
  if (error instanceof ConfigPublicationError) throw error;
  return incomplete();
}

type TeamClaudeLoginResult = DockerCommandResult & Readonly<{ helperStopped?: boolean; cleanupFailed?: boolean }>;

async function runTeamClaudeLogin(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, containerId: string, signal: AbortSignal): Promise<TeamClaudeLoginResult> {
  const files = inputs.adapter.runWithInput === undefined ? undefined : inputs.pasteFiles ?? desktopPasteFiles(process.env, inputs.platform);
  if (files === undefined) return inputs.adapter.run(["exec", "--user", "1000:1000", "-it", containerId, "teamclaude", "login", "--token"], "inherit", signal);
  if (!containerWasCreatedByCairn(inputs.record, plan.teamClaudeLogin.name, containerId)) return { exitCode: 1, stdout: "", cleanupFailed: true };
  const deadline = new AbortController();
  const stopped = AbortSignal.any([signal, deadline.signal]);
  let cancelDeadline: (() => void) | undefined;
  let cancelled: WindowsPasteCancelled | undefined;
  const pending = { stdout: "", stderr: "" };
  let shownAddress = false;
  const output = (chunk: string, stream: "stdout" | "stderr"): void => {
    pending[stream] += chunk;
    const lines = pending[stream].split(/\r?\n/u);
    pending[stream] = lines.pop()!.slice(-16_384);
    for (const line of lines) {
      for (const candidate of line.replaceAll(String.fromCharCode(27), " ").match(/https:\/\/[^\s<>"']+/gu) ?? []) {
        let address: URL;
        try { address = new URL(candidate); } catch { continue; }
        if (!shownAddress && ["claude.ai", "console.anthropic.com", "platform.claude.com"].includes(address.hostname)
          && address.pathname === "/oauth/authorize" && address.username === "" && address.password === "" && address.port === "") {
          shownAddress = true;
          inputs.print(`Sign in: ${address.href}`);
        }
      }
    }
  };
  try {
    const result = await inputs.adapter.runWithInput!(["exec", "--user", "1000:1000", "-i", containerId, "teamclaude", "login", "--token"], async (stop) => {
      const code = await pastedTeamClaudeCode(inputs, files, stop).catch((error: unknown) => {
        if (error instanceof WindowsPasteCancelled) {
          cancelled = error;
          deadline.abort();
        }
        throw error;
      });
      stop.throwIfAborted();
      inputs.print("Checking TeamClaude code.");
      cancelDeadline = (inputs.clock ?? admissionClock).schedule(() => deadline.abort(), TEAMCLAUDE_CODE_ACCEPTANCE_MILLISECONDS);
      return code;
    }, stopped, output).catch((error: unknown) => ({ exitCode: 1, stdout: "", stderr: publicSetupFailureReason(error, "TeamClaude sign-in did not finish.") }));
    if (cancelled !== undefined) throw cancelled;
    if (!stopped.aborted && result.exitCode === 0) return result;
    // Killing docker exec does not guarantee its process inside the helper has ended.
    const cleaned = await stopTeamClaudeLogin(inputs, plan, containerId);
    return { ...result, exitCode: 1, helperStopped: cleaned, cleanupFailed: !cleaned };
  } finally { cancelDeadline?.(); deadline.abort(); }
}

async function stopTeamClaudeLogin(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, containerId: string): Promise<boolean> {
  if (!containerWasCreatedByCairn(inputs.record, plan.teamClaudeLogin.name, containerId)) return false;
  const clock = inputs.clock ?? admissionClock;
  try {
    const result = await withinGatewayReadiness(clock, clock.now() + TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS, signal =>
      uncancelled(inputs).adapter.run(["container", "stop", containerId, "--time", "0"], "discard", signal), true);
    return result.exitCode === 0;
  } catch { return false; }
}

async function restartTeamClaudeLogin(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, containerId: string, signal: AbortSignal): Promise<boolean> {
  const clock = inputs.clock ?? admissionClock;
  try {
    const result = await withinGatewayReadiness(clock, clock.now() + TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS,
      inner => inputs.adapter.run(["container", "start", containerId], "discard", inner), true, signal);
    if (result.exitCode === 0) return true;
  } catch { /* A cancelled Docker client may have started the remote helper. */ }
  await stopTeamClaudeLogin(inputs, plan, containerId);
  return false;
}

const TEAMCLAUDE_CODE_SECRET = { label: "code", file: "teamclaude-code.txt", prompt: "Paste the code (hidden): " };
const COMPANY_GATEWAY_SECRET = { label: "API key", file: "teamclaude-company-key.txt", prompt: "Company API key (hidden): " };
class CompanyKeyAttemptsExhausted extends Error {}

async function readCompanyKey(inputs: ModelGatewayResourceInputs, signal: AbortSignal): Promise<string | undefined> {
  let remaining = GATEWAY_LOGIN_ATTEMPTS;
  const files = inputs.pasteFiles ?? desktopPasteFiles(process.env, inputs.platform);
  const { label, file, prompt } = COMPANY_GATEWAY_SECRET;
  if (files !== undefined) {
    let key: string | undefined;
    const read = await readPastedValue({ ...files, label, file, signal, print: gatewayPasteOutput(inputs, label),
      normalize: saved => companyApiKey(saved.replace(/\r?\n$/u, "")),
      onInvalid: () => {
        remaining -= 1;
        if (remaining === 0) throw new CompanyKeyAttemptsExhausted();
      } }, value => { key = value.toString("utf8"); return Promise.resolve(); });
    if (read) return key;
    signal.throwIfAborted();
    if (files.openEditor !== undefined) inputs.print("The editor did not open.");
  }
  for (let attempt = 0; attempt < remaining; attempt += 1) {
    signal.throwIfAborted();
    const answer = await (inputs.readCode ?? ((question, stop) => readHiddenCode(question, stop, false)))(prompt, signal);
    signal.throwIfAborted();
    const key = companyApiKey(answer);
    if (key !== undefined) return key;
    if (attempt + 1 < remaining) inputs.print("Enter a valid API key.");
  }
  return undefined;
}

function gatewayPasteOutput(inputs: ModelGatewayResourceInputs, label: string): (line: string) => void {
  return line => {
    if (line.startsWith(`Paste the ${label} into `)) inputs.print(`Paste the ${label} into the file that just opened, then save.`);
    else if (!line.startsWith(`Read the ${label} (`)) inputs.print(line);
  };
}

function pastedTeamClaudeCode(inputs: ModelGatewayResourceInputs, files: PasteFiles, signal: AbortSignal): Promise<string> {
  let code = "";
  const { label, file, prompt } = TEAMCLAUDE_CODE_SECRET;
  return readPastedValue({ ...files, label, file, signal, print: gatewayPasteOutput(inputs, label) }, value => {
    code = value.toString("utf8");
    return Promise.resolve();
  }).then(read => {
    if (read) return code;
    signal.throwIfAborted();
    if (files.openEditor !== undefined) inputs.print("The editor did not open.");
    return (inputs.readCode ?? readHiddenCode)(prompt, signal).then(value => value.trim());
  }).catch((error: unknown) => {
    if (!signal.aborted && !(error instanceof WindowsPasteCancelled)) inputs.print(publicSetupFailureReason(error, "The code could not be read."));
    throw error;
  });
}

async function readHiddenCode(prompt: string, signal: AbortSignal, validateInput = true): Promise<string> {
  const value = await readHiddenPassword(process.stdin, (text) => { process.stderr.write(text); }, undefined, { prompt, signal, ceilingMs: null, validateInput });
  try { return value.toString("utf8"); } finally { value.fill(0); }
}

async function retryGatewayLogin(inputs: ModelGatewayResourceInputs, name: string, attempt: number, signal?: AbortSignal): Promise<boolean> {
  inputs.print(`${name} sign-in did not finish.`);
  return attempt < GATEWAY_LOGIN_ATTEMPTS && confirmLogin("Try again? [Y/n] ", inputs.loginPrompt, signal);
}

export async function confirmLogin(question: string, prompt = terminalLoginPrompt, signal?: AbortSignal, defaultAnswer = true): Promise<boolean> {
  while (true) {
    signal?.throwIfAborted();
    const answer = (await prompt(question, signal)).trim();
    signal?.throwIfAborted();
    if (answer === "") return defaultAnswer;
    if (/^y(?:es)?$/iu.test(answer)) return true;
    if (/^n(?:o)?$/iu.test(answer)) return false;
  }
}

export async function terminalLoginPrompt(question: string, signal?: AbortSignal): Promise<string> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return "no";
  await discardTypedAhead(process.stdin);
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const interruption = new AbortController();
  terminal.once("SIGINT", () => interruption.abort());
  terminal.once("close", () => interruption.abort());
  try {
    return await terminal.question(question, { signal: signal === undefined ? interruption.signal : AbortSignal.any([signal, interruption.signal]) });
  } finally {
    terminal.close();
  }
}

type GatewayInspectionInputs = {
  adapter: ModelGatewayDockerAdapter; codexGatewayImage: string | undefined; stateDirectory: string; record: InstallRecord;
  balancer: ModelBalancerId; signal: AbortSignal; planOverride?: ModelGatewayPlanOverride;
  dashboardSessionTransport?: DashboardSessionTransport;
  /** When set, applies missing managed CLIProxyAPI number settings without restarting and reports failures here. */
  onSettingFailure?: (label: string) => void;
};

export async function inspectGatewayBalancer(inputs: GatewayInspectionInputs): Promise<import("./setup-types.ts").SetupCheck> {
  const unavailable = { state: "unknown" as const, reason: "Cannot check the gateway." };
  const adapter: ModelGatewayDockerAdapter = { ...inputs.adapter, run: (args, mode, signal) => {
    inputs.signal.throwIfAborted();
    return inputs.adapter.run(args, mode, signal === undefined ? inputs.signal : AbortSignal.any([signal, inputs.signal]));
  } };
  try {
    inputs.signal.throwIfAborted();
    const open = openGatewayMove(inputs.record.modelGateway);
    if (open !== undefined && inputs.balancer === gatewayMoveKind(open)) return { state: "conflicting", reason: gatewayMoveOpen(open).message };
    const plan = buildPlan(inputs.stateDirectory, inputs.planOverride, [inputs.balancer]);
    if (plan === undefined) return unavailable;
    if (inputs.record.modelGateway?.publicCaPath !== plan.publicCaPath) return { state: "conflicting", reason: "Gateway certificate path differs." };
    let container = selectedContainers(plan)[0]!;
    const observed = await inspectContainer(adapter, container);
    if ("reason" in observed) return unavailable;
    if (observed.exists) container = onPin(container, observed.settings.image);
    if (!observed.exists) return { state: "absent" };
    if (findResource(inputs.record, "container", container.name) === undefined) return { state: "conflicting", reason: "Gateway container ownership differs." };
    const identity = recordedContainerIdentityProblem(inputs.record, container.name, observed.settings.id);
    if (identity !== undefined) return { state: "conflicting", reason: identity };
    const created = containerWasCreatedByCairn(inputs.record, container.name, observed.settings.id);
    const compared = await compareContainer({ ...inputs, adapter }, container, observed.settings,
      { created, inactiveOwned: created && (!observed.running || observed.settings.restarting) });
    if ("reason" in compared) return unavailable;
    const settings = settingsStop(compared, inputs.balancer, container.image);
    if (settings !== undefined) return settings;
    if (!observed.running || observed.settings.restarting || inputs.record.modelGateway?.unfinished?.includes(inputs.balancer)) return { state: "absent" };
    if (inputs.balancer === "gemini") return await inspectGeminiPool(inputs, adapter, container.name);
    return await (inputs.balancer === "claude" ? inspectTeamClaudeGateway(adapter, plan, observed.settings.id) : inspectCodexGateway(inputs, plan));
  } catch { inputs.signal.throwIfAborted(); return unavailable; }
  finally { inputs.signal.throwIfAborted(); }
}

/** No install changes the restart policy of a kept earlier pin, so there it does not stop the check. */
function settingsStop(compared: Readonly<{ differences: readonly string[]; onlyLegacyRestart: boolean }>, balancer: ModelBalancerId,
  image: string): import("./setup-types.ts").SetupCheck | undefined {
  if (compared.onlyLegacyRestart) return earlierPinKept(balancer, image) ? undefined : { state: "absent" };
  return compared.differences.length > 0 ? { state: "conflicting", reason: "Gateway container settings differ." } : undefined;
}

// Setup has no Gemini sign-in step, so an answering management API is enough, even with no keys.
async function inspectGeminiPool(inputs: GatewayInspectionInputs, adapter: ModelGatewayDockerAdapter, name: string): Promise<import("./setup-types.ts").SetupCheck> {
  const { cliproxyDiagnostic, openInstalledGeminiPool } = await import("./cliproxy-install.ts");
  const { cliproxyDeadline } = await import("@cairn/host-service/cliproxy-management");
  try {
    const pool = await openInstalledGeminiPool(adapter, inputs.record.modelGateway, inputs.signal, name);
    await pool.list(cliproxyDeadline(inputs.signal));
    if (inputs.onSettingFailure !== undefined) await pool.applyNumberSettings(inputs.signal, inputs.onSettingFailure, true);
    return { state: "done-and-ours" };
  } catch (error) {
    inputs.signal.throwIfAborted();
    // Not "absent": setup answers that with an install or a sign-in, which also works on the kinds that are fine.
    return { state: "unknown", reason: `${cliproxyDiagnostic(error, "CLIProxyAPI did not answer.")} Check with: ${GATEWAY_LOGIN_COMMAND}` };
  }
}

async function readGatewayPublicCa(path: string): Promise<string | undefined> {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** A gateway is ready without an account; those are added in Settings. */
async function inspectCodexGateway(inputs: GatewayInspectionInputs, plan: ModelGatewayPlan): Promise<import("./setup-types.ts").SetupCheck> {
  const [answer] = await Promise.allSettled([readCodexDashboardAnswer(plan.codexLb.ports[0]!.hostPort, admissionClock, admissionClock.now() + 5_000, inputs.dashboardSessionTransport, inputs.signal)]);
  return { state: answer.status === "fulfilled" ? "done-and-ours" : "absent" };
}

async function inspectTeamClaudeGateway(adapter: ModelGatewayDockerAdapter, plan: ModelGatewayPlan, containerId: string): Promise<import("./setup-types.ts").SetupCheck> {
  const unavailable = { state: "unknown" as const, reason: "Cannot check the gateway." };
  const certificate = await readGatewayPublicCa(plan.publicCaPath);
  if (certificate === undefined) return { state: "absent" };
  if (normalizePublicCertificateBundle(certificate) === undefined) return unavailable;
  const health = await adapter.run(["container", "inspect", "--format", TEAMCLAUDE_HEALTH_INSPECT_FORMAT, containerId], "capture");
  if (health.exitCode !== 0) return unavailable;
  if (!["true|healthy", "true|starting", "true|unhealthy"].includes(health.stdout.trim())) return unavailable;
  return { state: health.stdout.trim() === "true|healthy" ? "done-and-ours" : "absent" };
}

type GatewayResourceCheckInputs = GatewayPreflightInputs & Pick<ModelGatewayResourceInputs, "stateDirectory" | "balancers" | "planOverride" | "sidecarPort">
  & Readonly<{ portProblem?: ModelGatewayRuntime["portProblem"] }>;

/** The balancer install's own preflight, run without writing before a host that adds its own gateway writes anything (CAI-4404). */
export async function checkModelGatewayResources(inputs: GatewayResourceCheckInputs): Promise<string | undefined> {
  const open = openGatewayMove(inputs.record.modelGateway);
  if (open !== undefined) return gatewayMoveOpen(open).message;
  const plan = buildPlan(inputs.stateDirectory, inputs.planOverride, inputs.balancers ?? DEFAULT_MODEL_BALANCER_IDS, inputs.sidecarPort);
  if (plan === undefined) return "Model gateway settings are invalid.";
  const checked = { ...inputs, record: structuredClone(inputs.record) };
  await adoptUnrecordedContainers(checked, plan);
  const resolved = await resolvePlanPins(checked, plan);
  const preflight = await prepareModelGatewayInstall(checked, resolved, true);
  return "reason" in preflight ? preflight.reason : await takenPortProblem(inputs.portProblem, preflight.plan, preflight.existingContainers);
}

// A running or restarting container holds its own ports; an absent or stopped one needs them free.
async function takenPortProblem(portProblem: ModelGatewayRuntime["portProblem"], plan: ModelGatewayPlan,
  existingContainers: ReadonlyMap<string, ExistingContainer>): Promise<string | undefined> {
  for (const container of selectedContainers(plan)) {
    const existing = existingContainers.get(container.name);
    if (existing?.exists && (existing.running || existing.restarting)) continue;
    for (const { hostPort } of container.ports) {
      const problem = await portProblem?.(BALANCER_OF[container.kind], hostPort);
      if (problem !== undefined) return `Port ${hostPort}, which container ${container.name} needs, is not free (${problem})`;
    }
  }
  return undefined;
}

async function cliproxyDebugSafe(): Promise<boolean> {
  const { assertCliproxyDebugSafe } = await import("@cairn/host-service/cliproxy-management");
  try { assertCliproxyDebugSafe(); return true; } catch { return false; }
}

// A lost create reply leaves a container with no recorded ID. Anything short of Cairn's label and an exact match
// stays unrecorded, so the checks that follow treat it as before.
async function adoptUnrecordedContainers(inputs: Pick<ModelGatewayResourceInputs, "adapter" | "codexGatewayImage" | "record" | "signal">, plan: ModelGatewayPlan): Promise<void> {
  if (plan.balancers.includes("gemini") && !await cliproxyDebugSafe()) return;
  for (const container of selectedContainers(plan, true)) {
    const recorded = findResource(inputs.record, "container", container.name);
    if (recorded?.kind === "container" && recorded.containerId !== undefined) continue;
    const live = await inspectContainer(inputs.adapter, container);
    if ("reason" in live || !live.exists || !await containerCarriesLabel(inputs.adapter, live.settings.id)) continue;
    const planned = onPin(container, live.settings.image);
    const compared = await compareContainer(inputs, planned, live.settings, { created: true, inactiveOwned: !live.running || live.settings.restarting });
    if ("reason" in compared || compared.differences.length > 0) continue;
    const resource = containerRecord(planned, true, live.settings.id);
    if (container.kind === "cliproxyapi") {
      const { cliproxyDeadline } = await import("@cairn/host-service/cliproxy-management");
      if (!await resolveInstalledGemini({ resources: [resource] }, inputs.adapter, cliproxyDeadline(inputs.signal), container.name)) continue;
    }
    upsertResource(inputs.record, resource, inputs.record.modelGateway?.publicCaPath ?? plan.publicCaPath, serverKind(container));
  }
}

async function containerCarriesLabel(adapter: ModelGatewayDockerAdapter, id: string): Promise<boolean> {
  const [key = "", value = ""] = CAIRN_CREATED_LABEL.split("=");
  const result = await runCaptured(adapter, ["container", "inspect", "--format", `{{.Id}} {{index .Config.Labels "${key}"}}`, id]);
  return !("reason" in result) && result.stdout.trim() === `${id} ${value}`;
}

type InspectedPlan = Pick<ModelGatewayInstallPreflight, "plan" | "starting"> & Readonly<{ existingContainers: Map<string, ExistingContainer> }>;

async function inspectPlannedContainers(inputs: GatewayPreflightInputs, plan: ModelGatewayPlan, check: boolean): Promise<InspectedPlan | Readonly<{ reason: string }>> {
  const existingContainers = new Map<string, ExistingContainer>();
  for (const container of selectedContainers(plan)) {
    const inspected = await inspectPlannedContainer(inputs, container);
    if ("reason" in inspected) return inspected;
    existingContainers.set(container.name, inspected);
    const recorded = findResource(inputs.record, "container", container.name);
    if (inspected.exists && recorded?.kind === "container" && recorded.containerId !== inspected.id) {
      upsertResource(inputs.record, containerRecord(container, false, inspected.id), plan.publicCaPath, serverKind(container));
    }
  }
  const { balancers, starting } = await balancersToProvision(inputs, plan, existingContainers, check);
  if (balancers.includes("claude")) {
    const helper = await inspectPlannedContainer(inputs, plan.teamClaudeLogin);
    if ("reason" in helper) return helper;
    existingContainers.set(plan.teamClaudeLogin.name, helper);
  }
  return { plan: { ...plan, balancers }, starting, existingContainers };
}

/**
 * While a kind is missing or its setup is unfinished, a run leaves alone every other kind that is recorded and running.
 * The saved list of selected kinds cannot decide this: it is written early.
 */
async function balancersToProvision(inputs: GatewayPreflightInputs, plan: ModelGatewayPlan, existingContainers: Map<string, ExistingContainer>, check: boolean): Promise<Pick<InspectedPlan, "starting"> & Pick<ModelGatewayPlan, "balancers">> {
  const { record, everyKind } = inputs;
  const signingIn = await earlierPinSignIns(inputs, plan, existingContainers, check);
  const unfinished = plan.balancers.filter((kind) => record.modelGateway?.unfinished?.includes(kind));
  const servers = selectedContainers(plan).map((container) => {
    const live = existingContainers.get(container.name);
    const installed = findResource(record, "container", container.name) !== undefined && live?.exists === true;
    const kind = BALANCER_OF[container.kind];
    // An upgrade changes nothing for a finished balancer that is kept on an earlier pin, not even to start it.
    const kept = !everyKind && installed && !unfinished.includes(kind) && !signingIn.includes(kind)
      && earlierPinKept(kind, container.image);
    return { kind, installed, kept, running: installed && live.running && !live.restarting };
  });
  const starting = servers.filter(({ kept, running }) => !kept && !running).map(({ kind }) => kind);
  const kept = new Set(servers.filter((server) => server.kept).map(({ kind }) => kind));
  if (everyKind || unfinished.length === 0 && servers.every(({ installed }) => installed)) {
    return { balancers: plan.balancers.filter((kind) => !kept.has(kind)), starting };
  }
  const needed = [...starting, ...unfinished, ...signingIn];
  return { balancers: plan.balancers.filter((kind) => needed.includes(kind) && !kept.has(kind)), starting };
}

function codexSignInOwed({ modelGateway }: InstallRecord): boolean {
  return modelGateway !== undefined && (modelGateway.balancers ?? DEFAULT_MODEL_BALANCER_IDS).includes("codex") && modelGateway.codexOnboarding === undefined;
}

/**
 * The kinds on an earlier pin that owe a sign-in this run may ask for and can finish, or whose server crash-loops without an
 * account. A stopped balancer stays stopped, so it is not one.
 */
async function earlierPinSignIns(inputs: GatewayPreflightInputs, plan: ModelGatewayPlan, existingContainers: Map<string, ExistingContainer>,
  check: boolean): Promise<ModelBalancerId[]> {
  const kinds: ModelBalancerId[] = [];
  const codex = existingContainers.get(plan.codexLb.name);
  if (inputs.askForSignIn && plan.balancers.includes("codex") && codex?.exists && codex.running && !codex.restarting
    && earlierGatewayPinLine("codex", plan.codexLb.image) !== undefined && await codexSignInMissing(inputs, plan, codex.id)) kinds.push("codex");
  const claude = existingContainers.get(plan.teamClaude.name);
  if (plan.balancers.includes("claude") && claude?.exists && earlierGatewayPinLine("claude", plan.teamClaude.image) !== undefined
    && containerWasCreatedByCairn(inputs.record, plan.teamClaude.name, claude.id)) {
    const account = claude.running && !claude.restarting ? await readClaudeAccount(inputs, claude.id, true) : undefined;
    if (account === "missing" && inputs.askForSignIn) kinds.push("claude");
    else if ((claude.restarting || account === "unread" && await noticeRestarts(inputs, plan.teamClaude, existingContainers)) && !check) {
      // A server without an account restarts over and over, so only its volume can be read.
      const read = await prepareTeamClaudeFromVolume(inputs, plan);
      if (!("reason" in read) && !hasServerCredential(read.accountState)) kinds.push("claude");
    }
  }
  return kinds;
}

/**
 * A server that ends at once counts as running for a moment between its restarts, and nothing can be read from it then. Called
 * after such a read failed: true, with the map corrected, once the server is seen restarting.
 */
async function noticeRestarts(inputs: GatewayPreflightInputs, container: ContainerPlan, existingContainers: Map<string, ExistingContainer>): Promise<boolean> {
  const before = existingContainers.get(container.name);
  if (!before?.exists || !before.running || before.restarting) return false;
  const clock = inputs.clock ?? admissionClock;
  const deadline = clock.now() + RESTART_NOTICE_MILLISECONDS;
  while (true) {
    const now = await inspectContainerById(inputs.adapter, container, before.id);
    if ("reason" in now || !now.exists) return false;
    if (now.settings.restarting) {
      existingContainers.set(container.name, { ...before, running: now.running, restarting: true });
      return true;
    }
    if (clock.now() >= deadline) return false;
    await clock.wait(100, inputs.signal ?? new AbortController().signal);
  }
}

/** Checks whether personal sign-in is still needed before stopping a server. */
async function readClaudeAccount(inputs: Pick<ModelGatewayResourceInputs, "adapter" | "clock">, containerId: string, serving: boolean): Promise<"usable" | "missing" | "unread"> {
  const state = await inspectTeamClaudeAccountState(inputs.adapter, containerId, inputs.clock);
  if (typeof state === "object") return "unread";
  if (state !== "configured" || !serving) return state === "configured" ? "usable" : "missing";
  const served = await inspectTeamClaudeServing(inputs.adapter, containerId, inputs.clock);
  if (typeof served === "object") return "unread";
  return served === "rejected" ? "missing" : "usable";
}

/** The record owes a sign-in, or codex-lb answers that it has no account or no password. An unread answer owes nothing. */
async function codexSignInMissing(inputs: GatewayPreflightInputs, plan: ModelGatewayPlan, containerId: string): Promise<boolean> {
  if (codexSignInOwed(inputs.record)) return true;
  const clock = inputs.clock ?? admissionClock;
  const deadline = clock.now() + 5_000;
  if (await readCodexAccountPresence(inputs.adapter, containerId, clock, deadline, inputs.signal) === "missing") return true;
  const [dashboard] = await Promise.allSettled([readCodexDashboardSetup(plan.codexLb.ports[0]!.hostPort, clock, deadline, inputs.dashboardSessionTransport, inputs.signal)]);
  inputs.signal?.throwIfAborted();
  return dashboard.status === "fulfilled" && dashboard.value !== "configured";
}

async function inspectPlannedContainer(inputs: GatewayPreflightInputs, container: ContainerPlan): Promise<ExistingContainer | Readonly<{ reason: string }>> {
  const inspection = await inspectContainer(inputs.adapter, container);
  if ("reason" in inspection) return inspection;
  if (!inspection.exists) {
    // The pin may be older than the build that last wrote this volume.
    return container.kind === "codex-lb" && inputs.codexGatewayImage !== undefined
      ? { reason: `connector.codexGatewayImage is set, but there is no container ${container.name}. Start yours, then rerun.` } : inspection;
  }
  const { settings, running } = inspection;
  const identityProblem = recordedContainerIdentityProblem(inputs.record, container.name, settings.id);
  if (identityProblem !== undefined) return { reason: identityProblem };
  const created = containerWasCreatedByCairn(inputs.record, container.name, settings.id);
  const compared = await compareContainer(inputs, container, settings, { created, inactiveOwned: created && (!running || settings.restarting) });
  if ("reason" in compared) return compared;
  if (compared.differences.length > 0 && !compared.onlyLegacyRestart) {
    return { reason: `Existing Docker container ${container.name} differs: ${compared.differences.join("; ")}.` };
  }
  return { exists: true, id: settings.id, running, restarting: settings.restarting };
}

// The folder also holds this machine's client key, which the connector stores only in a private folder; a rerun repairs one left open.
async function createCaDirectory(inputs: ModelGatewayResourceInputs, publicCaPath: string): Promise<string | undefined> {
  const secure = inputs.createPrivateDirectories;
  try {
    await securePrivateDirectory(dirname(publicCaPath), { platform: inputs.platform, ...(secure === undefined ? {} : { secure }) });
    return undefined;
  } catch (error) {
    return privateFolderProblem(dirname(publicCaPath), error);
  }
}

/** Names the folder and the fix, since only the person at this machine can change who owns it. */
export function privateFolderProblem(folder: string, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `The folder ${folder} could not be made private to this user (${reason}). Make this user its owner and remove every other account's access, then rerun the install.`;
}

async function ensureGatewayVolumes(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan): Promise<string | undefined> {
  for (const container of selectedContainers(plan)) {
    const problem = await ensureGatewayVolume(inputs, container.volume, plan.publicCaPath, container.kind === "cliproxyapi");
    if (problem !== undefined) return problem;
  }
  return undefined;
}

async function ensureGatewayVolume(inputs: ModelGatewayResourceInputs, name: string, publicCaPath: string, requireOwned: boolean): Promise<string | undefined> {
  const volume = await inspectVolume(inputs.adapter, name);
  if ("reason" in volume) return volume.reason;
  const recorded = findResource(inputs.record, "volume", name);
  let created = recorded?.created ?? false;
  if (!volume.exists) {
    const result = await runDiscardingOutput(inputs.adapter, ["volume", "create", name, "--label", CAIRN_CREATED_LABEL]);
    if (result !== undefined) return `Docker could not create named volume ${name}.`;
    if (requireOwned && !await volumeCarriesLabel(inputs.adapter, name)) return "CLIProxyAPI volume is not Cairn-owned.";
    created = true;
  } else {
    if (requireOwned && !await volumeCarriesLabel(inputs.adapter, name)) return "CLIProxyAPI volume is not Cairn-owned.";
    // The label only says who made the volume; the record also knows when its data became an owner's.
    created ||= requireOwned || recorded === undefined && await volumeCarriesLabel(inputs.adapter, name);
    if (inputs.receipt !== undefined) await recordInstallWrite(inputs.receipt, { kind: "docker", object: "volume", name }, created ? "created" : "pre-existing");
  }
  upsertResource(inputs.record, { kind: "volume", name, created }, publicCaPath);
  await inputs.persist();
  return undefined;
}

/** An unreadable label counts as no label, so a Docker hiccup never makes Cairn claim a volume it did not create. */
async function volumeCarriesLabel(adapter: ModelGatewayDockerAdapter, name: string): Promise<boolean> {
  return await volumeLabelState(adapter, name) === "cairn";
}

export async function volumeLabelState(adapter: ModelGatewayDockerAdapter, name: string): Promise<"cairn" | "other" | "unread"> {
  const [key = "", value = ""] = CAIRN_CREATED_LABEL.split("=");
  try {
    const result = await adapter.run(["volume", "inspect", "--format", `{{index .Labels "${key}"}}`, name], "capture");
    if (result.exitCode !== 0) return "unread";
    return result.stdout.trim() === value ? "cairn" : "other";
  } catch { return "unread"; }
}

async function ensureGatewayContainer(inputs: ModelGatewayResourceInputs, container: ContainerPlan, existing: ExistingContainer | undefined,
  publicCaPath: string, endLine: () => void, leaves = false): Promise<EnsuredContainer | Readonly<{ reason: string }>> {
  if (existing === undefined) return { reason: `Docker state for ${container.name} could not be verified.` };
  const keepSettings = leaves || keepsSettings(inputs, container, existing);
  const creation = await createOrStartContainer(inputs, container, existing, keepSettings);
  if ("reason" in creation) return creation;
  if (existing.exists && inputs.receipt !== undefined) {
    await recordInstallWrite(inputs.receipt, { kind: "docker", object: "container", name: container.name }, creation.created ? "created" : "pre-existing");
  }
  const previous = inputs.record.modelGateway;
  upsertResource(inputs.record, containerRecord(container, creation.created, creation.id), publicCaPath, serverKind(container));
  try { await inputs.persist(); }
  catch (error) {
    // An unconfirmed record may already name this container, so it stays.
    if (!creation.needsStart || existing.exists || (error instanceof ConfigPublicationError && error.outcome === "unconfirmed")) throw error;
    if (previous === undefined) delete inputs.record.modelGateway;
    else inputs.record.modelGateway = previous;
    return { reason: await removeFailedCliproxy(inputs, creation.id, "CLIProxyAPI install record could not be saved.") };
  }
  const problem = await startCliproxy(inputs, container.name, creation);
  if (problem !== undefined) return { reason: problem };
  const installed = await installedProblem(inputs, container, creation, keepSettings);
  if (installed !== undefined) return { reason: installed };
  if (creation.restartWas !== undefined) {
    endLine();
    inputs.print(`${container.name} restart policy changed from ${creation.restartWas} to always.`);
  }
  return creation;
}

async function installedProblem(inputs: ModelGatewayResourceInputs, container: ContainerPlan, { id, created }: EnsuredContainer,
  keepSettings: boolean): Promise<string | undefined> {
  const verified = await inspectContainerById(inputs.adapter, container, id);
  if ("reason" in verified) return verified.reason;
  if (!verified.exists) return `Docker container ${container.name} is missing after install.`;
  const compared = await compareContainer(inputs, container, verified.settings, { created });
  if ("reason" in compared) return compared.reason;
  const differences = keepSettings && compared.onlyLegacyRestart ? [] : compared.differences;
  if (differences.length > 0) return `Docker container ${container.name} differs after install: ${differences.join("; ")}.`;
  return verified.running ? undefined : `Docker container ${container.name} is not running.`;
}

/** Gemini on an earlier pin that still allows key work stays managed on its own image; TeamClaude and codex-lb stay untouched. */
function earlierPinKept(kind: ModelBalancerId, image: string): boolean {
  return earlierGatewayPinLine(kind, image) !== undefined && !(kind === "gemini" && findGatewayPin(kind, image)?.keys === true);
}

/** An upgrade never changes the settings of a container kept on an earlier pin; a sign-in only starts it. */
function keepsSettings({ everyKind }: Pick<ModelGatewayResourceInputs, "everyKind">, container: ContainerPlan, existing: ExistingContainer): boolean {
  return !everyKind && existing.exists && earlierPinKept(BALANCER_OF[container.kind], container.image);
}

async function startCliproxy(inputs: ModelGatewayResourceInputs, name: string, { id, needsStart }: EnsuredContainer): Promise<string | undefined> {
  if (!needsStart) return undefined;
  const { cliproxyDeadline } = await import("@cairn/host-service/cliproxy-management");
  if (await runDiscardingOutput(inputs.adapter, ["container", "start", id], cliproxyDeadline(inputs.signal)) === undefined) return undefined;
  // Docker can keep stale port bindings on a container whose first start failed.
  return removeFailedCliproxy(inputs, id, `Docker could not start container ${name}.`);
}

async function removeFailedCliproxy(inputs: ModelGatewayResourceInputs, id: string, message: string): Promise<string> {
  const { cliproxyDeadline } = await import("@cairn/host-service/cliproxy-management");
  const cleanup = await runDiscardingOutput(inputs.adapter, ["container", "rm", "--force", id], cliproxyDeadline());
  return `${message} ${cleanup === undefined ? "Rerun install." : "Container removal was not confirmed."}`;
}

/** The image's entrypoint can print a line before the state. */
function claudeAccountState(output: string): ClaudeAccountState | Readonly<{ reason: string }> {
  const state = lines(output).at(-1) ?? "";
  return CLAUDE_ACCOUNT_STATES.includes(state) ? state as ClaudeAccountState : { reason: "TeamClaude account state could not be checked." };
}

async function inspectTeamClaudeAccountState(adapter: ModelGatewayDockerAdapter, loginContainerId: string, clock: AdmissionClock = admissionClock): Promise<
  ClaudeAccountState | Readonly<{ reason: string }>
> {
  try {
    const result = await withinGatewayReadiness(clock, clock.now() + 5_000,
      (signal) => adapter.run(["exec", "--user", "1000:1000", loginContainerId,
        "node", "-e", TEAMCLAUDE_ACCOUNT_STATE_SCRIPT], "capture", signal), true);
    return result.exitCode === 0 ? claudeAccountState(result.stdout) : { reason: "TeamClaude account state could not be checked." };
  } catch {
    return { reason: "TeamClaude account state could not be checked." };
  }
}

// TeamClaude keeps a rejected refresh token in memory only, as account status "error" (needs re-login).
async function inspectTeamClaudeServing(adapter: ModelGatewayDockerAdapter, serverId: string, clock: AdmissionClock = admissionClock): Promise<
  "serving" | "rejected" | Readonly<{ reason: string }>
> {
  const unreadable = { reason: "TeamClaude account status could not be checked." };
  try {
    const result = await withinGatewayReadiness(clock, clock.now() + 5_000,
      (signal) => adapter.run(["exec", "--user", "1000:1000", serverId, "teamclaude", "status", "--json"], "capture", signal), true);
    if (result.exitCode !== 0) return unreadable;
    const accounts = (JSON.parse(result.stdout) as { accounts?: unknown } | null)?.accounts;
    if (!Array.isArray(accounts) || !accounts.every((account) => typeof (account as { status?: unknown } | null)?.status === "string")) return unreadable;
    const rows = accounts as ReadonlyArray<Readonly<{ status: string; disabled?: unknown }>>;
    const usable = rows.some((account) => account.status !== "error" && account.disabled !== true);
    return rows.some((account) => account.status === "error") && !usable ? "rejected" : "serving";
  } catch {
    return unreadable;
  }
}

async function stopTeamClaudeWithoutAccount(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, expectedId: string): Promise<string | undefined> {
  const current = await inspectContainer(inputs.adapter, plan.teamClaude);
  if ("reason" in current) return current.reason;
  if (!current.exists) return undefined;
  if (current.settings.id !== expectedId) return containerIdentityChanged(plan.teamClaude.name);
  const identityProblem = recordedContainerIdentityProblem(inputs.record, plan.teamClaude.name, current.settings.id);
  if (identityProblem !== undefined) return identityProblem;
  if (!containerWasCreatedByCairn(inputs.record, plan.teamClaude.name, current.settings.id)) {
    return `Unowned TeamClaude server ${plan.teamClaude.name}: stop it yourself, then rerun install.`;
  }
  if (current.running || current.settings.restarting) {
    const stop = ["container", "stop", current.settings.id, "--time", String(MODEL_GATEWAY_STOP_SECONDS.claude)];
    const stopProblem = await runDiscardingOutput(inputs.adapter, stop);
    if (stopProblem !== undefined) {
      // Docker finishes a stop whose client was cancelled. A second one ends only once the server is down.
      await runDiscardingOutput(uncancelled(inputs).adapter, stop);
      return `Docker could not stop TeamClaude without an account (${stopProblem}).`;
    }
  }
  const stopped = await inspectContainerById(inputs.adapter, plan.teamClaude, current.settings.id);
  if ("reason" in stopped) return stopped.reason;
  if (!stopped.exists || stopped.running || stopped.settings.restarting) {
    return `TeamClaude server ${plan.teamClaude.name} is still running without an account.`;
  }
  upsertResource(inputs.record, containerRecord(plan.teamClaude, true, current.settings.id), plan.publicCaPath, serverKind(plan.teamClaude));
  await inputs.persist();
  return undefined;
}

async function removeLoginHelper(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, expectedId: string | undefined): Promise<string | undefined> {
  const current = await inspectContainer(inputs.adapter, plan.teamClaudeLogin);
  if ("reason" in current) return current.reason;
  if (!current.exists) {
    removeResource(inputs.record, "container", plan.teamClaudeLogin.name);
    await inputs.persist();
    return undefined;
  }
  if (current.settings.id !== expectedId) return containerIdentityChanged(plan.teamClaudeLogin.name);
  const identityProblem = recordedContainerIdentityProblem(inputs.record, plan.teamClaudeLogin.name, current.settings.id);
  if (identityProblem !== undefined) return identityProblem;
  if (!containerWasCreatedByCairn(inputs.record, plan.teamClaudeLogin.name, current.settings.id)) {
    return `Unowned login helper ${plan.teamClaudeLogin.name}: remove it yourself if safe, then rerun install.`;
  }
  const removalProblem = await runDiscardingOutput(inputs.adapter, ["container", "rm", "--force", current.settings.id]);
  if (removalProblem !== undefined) {
    // Docker refuses a second removal while the first is under way. The row stays until the container is gone.
    return current.settings.leaving === "removing" ? undefined : leavingReason(inputs.adapter, plan.teamClaudeLogin.name, "dead");
  }
  removeResource(inputs.record, "container", plan.teamClaudeLogin.name);
  await inputs.persist();
  return undefined;
}

async function createOrStartContainer({ adapter, record }: Pick<ModelGatewayResourceInputs, "adapter" | "record">,
  container: ContainerPlan, existing: ExistingContainer, keepSettings: boolean): Promise<EnsuredContainer | Readonly<{ reason: string }>> {
  if (!existing.exists) {
    const appeared = await inspectContainer(adapter, container);
    if ("reason" in appeared) return appeared;
    if (appeared.exists) return { reason: `Container ${container.name} appeared during install; no changes were made.` };
    const result = await runPinnedContainer(adapter, container);
    if ("reason" in result) return result;
    const id = parseContainerId(result.stdout);
    return id === undefined ? { reason: `Docker did not report the ID for container ${container.name}.` }
      : { created: true, id, needsStart: container.kind === "cliproxyapi" };
  }
  const current = await inspectContainer(adapter, container);
  if ("reason" in current) return current;
  if (!current.exists) return { reason: `Container ${container.name} disappeared during install; no changes were made.` };
  if (current.settings.id !== existing.id) return { reason: containerIdentityChanged(container.name) };
  const identityProblem = recordedContainerIdentityProblem(record, container.name, current.settings.id);
  if (identityProblem !== undefined) return { reason: identityProblem };
  const created = containerWasCreatedByCairn(record, container.name, current.settings.id);
  const restartWas = restartToUndo(container, current.settings.restart, created, keepSettings);
  if (restartWas !== undefined) {
    if (await runDiscardingOutput(adapter, ["container", "update", "--restart", container.restartPolicy, current.settings.id]) !== undefined) {
      return { reason: `Docker could not change the restart policy of container ${container.name}.` };
    }
  }
  const change = restartWas === undefined ? {} : { restartWas };
  if (current.running || container.kind === "cliproxyapi") return { created, id: current.settings.id, ...change, needsStart: !current.running };
  const result = await runDiscardingOutput(adapter, ["container", "start", current.settings.id]);
  return result === undefined
    ? { created, id: current.settings.id, ...change }
    : { reason: `Docker could not start container ${container.name}.` };
}

export async function readTeamClaudeCa(adapter: ModelGatewayDockerAdapter, teamClaudeId: string,
  healthPolling: ModelGatewayHealthPolling | undefined, initializeMissing: boolean,
  context: Pick<ModelGatewayResourceInputs, "clock" | "progress"> = {}): Promise<TeamClaudeCaResult> {
  const healthProblem = healthPolling === undefined ? undefined : await installWait(context, "waiting for model gateway", context.clock ?? admissionClock,
    () => waitForTeamClaudeHealth(adapter, teamClaudeId, healthPolling));
  if (healthProblem !== undefined) return { reason: healthProblem, initializedCa: false };
  let caStatus = await installWait(context, "checking gateway certificate", context.clock ?? admissionClock, () => inspectTeamClaudeCa(adapter, teamClaudeId));
  let initializationProblem: string | undefined;
  let initializedCa = false;
  if (caStatus.kind !== "present" || caStatus.mode !== "644") {
    if (!initializeMissing || caStatus.kind !== "missing" || !caStatus.reason.endsWith("Docker exit code 1")) {
      const statusProblem = caStatus.kind === "present" ? "CA file mode is not 644" : caStatus.reason;
      return { reason: `TeamClaude public CA could not be prepared (${statusProblem}).`, initializedCa };
    }
    initializedCa = true;
    initializationProblem = await installWait(context, "preparing gateway certificate", context.clock ?? admissionClock, () => runDiscardingOutput(adapter, ["exec", "--user", "1000:1000", teamClaudeId,
      "env", "-u", "ALL_PROXY", "-u", "all_proxy", "-u", "HTTP_PROXY", "-u", "http_proxy",
      "-u", "HTTPS_PROXY", "-u", "https_proxy", "-u", "FTP_PROXY", "-u", "ftp_proxy",
      "-u", "NO_PROXY", "-u", "no_proxy", "teamclaude", "env"]));
    caStatus = await installWait(context, "checking gateway certificate", context.clock ?? admissionClock, () => inspectTeamClaudeCa(adapter, teamClaudeId));
  }
  if (caStatus.kind !== "present" || caStatus.mode !== "644") {
    const statusProblem = caStatus.kind === "present" ? "CA file mode is not 644" : caStatus.reason;
    const failureDetails = initializationProblem === undefined ? statusProblem : `initialization ${initializationProblem}; ${statusProblem}`;
    return { reason: `TeamClaude public CA could not be prepared (${failureDetails}).`, initializedCa };
  }
  const exported = await installWait(context, "reading gateway certificate", context.clock ?? admissionClock, () => runCaptured(adapter, ["exec", "--user", "1000:1000", teamClaudeId,
    "node", "-e", TEAMCLAUDE_CA_EXPORT_SCRIPT]));
  if ("reason" in exported) {
    const failureDetails = initializationProblem === undefined ? "certificate parsing failed"
      : `initialization ${initializationProblem}; certificate parsing failed`;
    return { reason: `TeamClaude public CA is invalid (${failureDetails}).`, initializedCa };
  }
  const certificate = normalizePublicCertificateBundle(exported.stdout);
  if (certificate === undefined) return { reason: "TeamClaude public CA is invalid or contains data outside X.509 certificates.", initializedCa };
  return { certificate, initializedCa };
}

async function removeNewTeamClaudeCa(adapter: ModelGatewayDockerAdapter, containerId: string): Promise<string | undefined> {
  const problem = await runDiscardingOutput(adapter, ["exec", "--user", "1000:1000", containerId, "rm", "-f", TEAMCLAUDE_CA_IN_CONTAINER]);
  return problem === undefined ? undefined : "TeamClaude could not remove its newly initialized CA after refusal.";
}

async function writeTeamClaudeCaAtomically(path: string, certificateText: string): Promise<string | undefined> {
  const certificate = normalizePublicCertificateBundle(certificateText);
  if (certificate === undefined) return "TeamClaude public CA is invalid or contains data outside X.509 certificates.";
  const temporaryPath = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, certificate, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await chmod(temporaryPath, 0o644);
    await rename(temporaryPath, path);
    return undefined;
  } catch {
    try { await rm(temporaryPath, { force: true }); }
    catch { return "TeamClaude temporary CA file could not be removed."; }
    return "TeamClaude public CA could not be installed on the host.";
  }
}

async function waitForTeamClaudeHealth(adapter: ModelGatewayDockerAdapter, containerId: string,
  healthPolling: ModelGatewayHealthPolling): Promise<string | undefined> {
  const deadline = healthPolling.now() + TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS;
  while (true) {
    let result: DockerCommandResult;
    try {
      result = await adapter.run(["container", "inspect", "--format", TEAMCLAUDE_HEALTH_INSPECT_FORMAT, containerId]);
    } catch {
      return "TeamClaude health could not be inspected.";
    }
    if (result.exitCode !== 0) return `TeamClaude health inspection Docker exit code ${result.exitCode}`;
    const [running, status, ...extra] = result.stdout.trim().split("|");
    if (running !== "true") return "TeamClaude server is not running.";
    if (status === undefined || extra.length > 0 || status.length === 0 || status === "missing") {
      return "TeamClaude health status is missing or malformed.";
    }
    if (status === "healthy") return undefined;
    if (status === "unhealthy") return "TeamClaude server is unhealthy.";
    if (status !== "starting") return "TeamClaude returned an unknown health status.";
    const remainingMilliseconds = deadline - healthPolling.now();
    if (remainingMilliseconds <= 0) return "TeamClaude server did not become healthy within 60 seconds.";
    await healthPolling.wait(Math.min(TEAMCLAUDE_HEALTH_POLL_MILLISECONDS, remainingMilliseconds));
  }
}

type TeamClaudeCaStatus =
  | Readonly<{ kind: "missing"; reason: string }>
  | Readonly<{ kind: "inspection-failed"; reason: string }>
  | Readonly<{ kind: "present"; mode: string }>;

async function inspectTeamClaudeCa(adapter: ModelGatewayDockerAdapter, containerId: string): Promise<TeamClaudeCaStatus> {
  const existsProblem = await runDiscardingOutput(adapter, ["exec", "--user", "1000:1000", containerId,
    "test", "-f", TEAMCLAUDE_CA_IN_CONTAINER]);
  if (existsProblem !== undefined) return { kind: "missing", reason: `CA file check ${existsProblem}` };
  const mode = await runCaptured(adapter, ["exec", "--user", "1000:1000", containerId,
    "stat", "-c", "%a", TEAMCLAUDE_CA_IN_CONTAINER]);
  if ("reason" in mode) return { kind: "inspection-failed", reason: "CA file mode could not be checked" };
  const modeValue = mode.stdout.trim();
  return modeValue.length === 0
    ? { kind: "inspection-failed", reason: "CA file mode was not reported" }
    : { kind: "present", mode: modeValue };
}

async function checkCaPath(path: string, owned: boolean): Promise<string | undefined> {
  try {
    const details = await lstat(path);
    if (!owned) return `TeamClaude CA path already exists and is not in the install record: ${path}.`;
    if (!details.isFile() || details.isSymbolicLink()) return "TeamClaude CA path is not a regular file.";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "TeamClaude CA path could not be inspected.";
  }
  return undefined;
}

export function buildPlan(stateDirectory: string, override: ModelGatewayPlanOverride | undefined, balancers: readonly ModelBalancerId[], sidecarPort?: number): ModelGatewayPlan | undefined {
  const teamClaude: ContainerPlan = {
    kind: "teamclaude",
    name: override?.teamClaudeName ?? MODEL_GATEWAY_CONTAINER_NAMES.claude,
    image: TEAMCLAUDE_IMAGE,
    volume: override?.teamClaudeVolume ?? MODEL_GATEWAY_VOLUME_NAMES.claude,
    mountPath: "/data",
    ports: [{ hostPort: override?.teamClaudeHostPort ?? TEAMCLAUDE_HOST_PORT, containerPort: 3456 }],
    command: ["server", "--headless"],
    restartPolicy: "always",
  };
  const teamClaudeLogin: ContainerPlan = {
    kind: "teamclaude",
    name: `${teamClaude.name}-login`,
    leftover: true,
    image: TEAMCLAUDE_IMAGE,
    volume: teamClaude.volume,
    mountPath: "/data",
    ports: [],
    command: ["/bin/sleep", "infinity"],
    restartPolicy: "no",
    entrypoint: TEAMCLAUDE_LOGIN_ENTRYPOINT,
  };
  const codexLb: ContainerPlan = {
    kind: "codex-lb",
    name: override?.codexLbName ?? MODEL_GATEWAY_CONTAINER_NAMES.codex,
    image: CODEX_LB_IMAGE,
    volume: override?.codexLbVolume ?? CODEX_LB_VOLUME,
    mountPath: "/var/lib/codex-lb",
    ports: [
      { hostPort: override?.codexDashboardHostPort ?? CODEX_LB_HOST_PORT, containerPort: CODEX_LB_CONTAINER_PORT },
      { hostPort: override?.codexOAuthHostPort ?? CODEX_LB_OAUTH_HOST_PORT, containerPort: 1455 },
    ],
    command: [],
    restartPolicy: "always",
    // Long-lived Codex connections can fill the default on a shared gateway.
    environment: { CODEX_LB_PROXY_ACCOUNT_STREAM_LIMIT: "16" },
  };
  const cliproxy: ContainerPlan = {
    kind: "cliproxyapi",
    name: override?.cliproxyName ?? MODEL_GATEWAY_CONTAINER_NAMES.gemini,
    image: MODEL_GATEWAY_IMAGES.gemini.repoDigest,
    volume: override?.cliproxyVolume ?? GEMINI_VOLUME,
    mountPath: "/data",
    ports: [{ hostPort: override?.cliproxyHostPort ?? CLIPROXYAPI_HOST_PORT, containerPort: CLIPROXYAPI_HOST_PORT }],
    command: ["/CLIProxyAPI/CLIProxyAPI", "--config", "/data/config.yaml"],
    restartPolicy: "always",
    // A failed request's body lands here despite request-log: false; a tmpfs keeps it off the volume.
    // When the pin moves, repeat the search for a marker prompt on the volume and in the container.
    tmpfs: { path: `${CLIPROXY_AUTH_DIR}/logs`, options: `size=${CLIPROXY_LOG_TMPFS_MB}m` },
  };
  const servers = [teamClaude, codexLb, ...(balancers.includes("gemini") ? [cliproxy] : [])];
  if (balancers.includes("gemini") && sidecarPort === cliproxy.ports[0]?.hostPort) return undefined;
  const portNumbers = servers.flatMap(container => container.ports.map(port => port.hostPort));
  const containers = [...servers.map(container => container.name), teamClaudeLogin.name];
  const volumes = servers.map(container => container.volume);
  const publicCaPath = override?.publicCaPath ?? teamClaudeCaPath(stateDirectory);
  if ([...containers, ...volumes].some((name) => !validDockerName(name)) || new Set(containers).size !== containers.length
    || new Set(volumes).size !== volumes.length || new Set(portNumbers).size !== portNumbers.length
    || portNumbers.some((port) => !validPort(port)) || !absolutePath(publicCaPath)) return undefined;
  return { teamClaude, teamClaudeLogin, codexLb, cliproxy, publicCaPath, balancers };
}

/** Gemini's container is made from the digest, the others from the tag. */
function pinImage(kind: ContainerPlan["kind"], pin: Readonly<{ reference: string; repoDigest: string }>): string {
  return kind === "cliproxyapi" ? pin.repoDigest : pin.reference;
}

/** The container's plan on the pin `image` names, or as it was when `image` is no pin. */
export function onPin(container: ContainerPlan, image: string | undefined): ContainerPlan {
  const pin = findGatewayPin(BALANCER_OF[container.kind], image);
  return pin === undefined ? container : { ...container, image: pinImage(container.kind, pin) };
}

/** One pin per kind for the whole run: its container's, else the record's, else the current one. */
async function resolvePlanPins(inputs: Pick<ModelGatewayResourceInputs, "adapter" | "record" | "codexGatewayImage">, plan: ModelGatewayPlan): Promise<ModelGatewayPlan> {
  const resolve = async (container: ContainerPlan): Promise<string> => {
    const kind = BALANCER_OF[container.kind];
    const live = await inspectContainer(inputs.adapter, container);
    if (!("reason" in live) && live.exists && findGatewayPin(kind, live.settings.image) !== undefined) return live.settings.image;
    // An owner's named image is no pin, whatever the record holds for it.
    if (kind === "codex" && inputs.codexGatewayImage !== undefined) return container.image;
    const entry = findResource(inputs.record, "container", container.name);
    const recorded = [entry?.kind === "container" ? entry.image : undefined, inputs.record.modelGateway?.missingImages?.[kind]]
      .find((image) => findGatewayPin(kind, image) !== undefined);
    return recorded ?? container.image;
  };
  let resolved = plan;
  if (plan.balancers.includes("claude")) {
    const image = await resolve(plan.teamClaude);
    // A helper an older run left behind keeps its own version until it is removed; it does not choose the server's.
    const helper = await inspectContainer(inputs.adapter, plan.teamClaudeLogin);
    const helperImage = "reason" in helper || !helper.exists ? image : helper.settings.image;
    resolved = { ...resolved, teamClaude: onPin(plan.teamClaude, image), teamClaudeLogin: onPin(plan.teamClaudeLogin, helperImage) };
  }
  if (plan.balancers.includes("codex")) resolved = { ...resolved, codexLb: onPin(plan.codexLb, await resolve(plan.codexLb)) };
  // A debug refusal promises no Docker call.
  if (plan.balancers.includes("gemini") && await cliproxyDebugSafe()) resolved = { ...resolved, cliproxy: onPin(plan.cliproxy, await resolve(plan.cliproxy)) };
  return resolved;
}

function printEarlierPins(inputs: Pick<ModelGatewayResourceInputs, "print">, plan: ModelGatewayPlan): void {
  for (const container of selectedContainers(plan)) {
    const line = earlierGatewayPinLine(BALANCER_OF[container.kind], container.image);
    if (line !== undefined) inputs.print(line);
  }
}

/** A kept earlier pin keeps its settings, the `no` a stop left among them, so the person is told how to undo it. */
async function printBlockedEarlierPins(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, { existingContainers }: ModelGatewayInstallPreflight): Promise<void> {
  for (const container of selectedContainers(plan)) {
    const existing = existingContainers.get(container.name);
    if (!existing?.exists || !earlierPinKept(BALANCER_OF[container.kind], container.image)
      || !containerWasCreatedByCairn(inputs.record, container.name, existing.id)) continue;
    const current = await inspectContainerById(inputs.adapter, container, existing.id);
    if (!("reason" in current) && current.exists && current.settings.restart === "no") {
      inputs.print(`${container.name} doesn't start with the computer. Run: cairn model-gateway start`);
    }
  }
}

/** What an upgrade that does not touch the gateway says about balancers on earlier pins. A read that fails says nothing. */
export async function earlierGatewayPinLines(adapter: ModelGatewayDockerAdapter, record: InstallRecord, clock: AdmissionClock, caller?: AbortSignal): Promise<string[]> {
  const containers = (record.modelGateway?.resources ?? []).filter((entry) => entry.kind === "container");
  if (containers.length === 0) return [];
  const open = openGatewayMove(record.modelGateway);
  if (open !== undefined) return [gatewayMoveOpen(open).message];
  await adapter.settleDocker?.(caller);
  const [read] = await Promise.allSettled([withinGatewayReadiness(clock, clock.now() + 5_000, async (signal) => {
    const found = new Set<string>();
    for (const { name, image } of containers) {
      const kind = MODEL_BALANCER_IDS.find((candidate) => findGatewayPin(candidate, image) !== undefined);
      if (kind === undefined) continue;
      const running = await runCaptured(adapter, ["container", "inspect", "--format", "{{.Config.Image}}", name], signal);
      const line = "reason" in running ? undefined : earlierGatewayPinLine(kind, running.stdout.trim());
      if (line !== undefined) found.add(line);
    }
    return [...found];
  }, false, caller)]);
  return read.status === "fulfilled" ? read.value : [];
}

function selectedContainers(plan: ModelGatewayPlan, login = false): ContainerPlan[] {
  return [ ...(plan.balancers.includes("claude") ? [plan.teamClaude, ...(login ? [plan.teamClaudeLogin] : [])] : []),
    ...(plan.balancers.includes("codex") ? [plan.codexLb] : []), ...(plan.balancers.includes("gemini") ? [plan.cliproxy] : []) ];
}

export async function inspectContainer(adapter: ModelGatewayDockerAdapter, plan: ContainerPlan, signal?: AbortSignal): Promise<
  | Readonly<{ exists: false }>
  | Readonly<{ exists: true; running: boolean; settings: ContainerSettings }>
  | Readonly<{ reason: string }>
> {
  const listing = await runCaptured(adapter, ["container", "ls", "--all", "--filter", `name=^/${plan.name}$`, "--format", "{{.Names}}"], signal);
  if ("reason" in listing) return { reason: `Docker could not inspect container ${plan.name}.` };
  const names = lines(listing.stdout);
  if (names.length === 0) return { exists: false };
  if (names.length !== 1 || names[0] !== plan.name) return { reason: `Docker returned an ambiguous result for container ${plan.name}.` };
  const inspected = await runCaptured(adapter, ["container", "inspect", "--format", CONTAINER_INSPECT_FORMAT, plan.name], signal);
  if ("reason" in inspected) return { reason: `Docker settings for container ${plan.name} could not be read.` };
  const settings = parseContainerSettings(inspected.stdout);
  if (settings === undefined) return { reason: `Docker settings for container ${plan.name} could not be verified.` };
  if (settings.leaving !== undefined && plan.leftover !== true) return { reason: leavingReason(adapter, plan.name, settings.leaving) };
  return { exists: true, running: settings.running, settings };
}

function leavingReason(adapter: ModelGatewayDockerAdapter, name: string, leaving: "removing" | "dead"): string {
  const kept = "The volume with the accounts stays.";
  return leaving === "removing" ? `Docker is still removing container ${name}. ${kept} Try again in a moment.`
    : `Docker could not remove container ${name}. ${kept} Remove the container, then try again: ${adapter.commandPrefix ?? "docker"} container rm --force ${name}`;
}

export async function inspectContainerById(adapter: ModelGatewayDockerAdapter, plan: ContainerPlan, id: string): Promise<
  | Readonly<{ exists: false }>
  | Readonly<{ exists: true; running: boolean; settings: ContainerSettings }>
  | Readonly<{ reason: string }>
> {
  const inspected = await runCaptured(adapter, ["container", "inspect", "--format", CONTAINER_INSPECT_FORMAT, id]);
  if ("reason" in inspected) return { reason: `Docker settings for container ${plan.name} could not be read.` };
  const settings = parseContainerSettings(inspected.stdout);
  if (settings === undefined) return { reason: `Docker settings for container ${plan.name} could not be verified.` };
  if (settings.id !== id) return { reason: containerIdentityChanged(plan.name) };
  return { exists: true, running: settings.running, settings };
}

type ContainerSettings = Readonly<{
  id: string;
  image: string;
  imageId: string;
  restart: string;
  networkMode: string;
  effectivePorts: Readonly<Record<string, readonly Readonly<{ HostIp?: string; HostPort?: string }>[] | null>> | null;
  portBindings: ContainerSettings["effectivePorts"];
  mounts: readonly ContainerMount[];
  running: boolean;
  restarting: boolean;
  /** Docker is removing the container, or could not finish removing it. */
  leaving: "removing" | "dead" | undefined;
  command: readonly string[] | null;
  entrypoint: readonly string[] | null;
  tmpfs: Readonly<Record<string, unknown>> | null;
}>;

type ContainerMount = Readonly<{ type: string; name?: string; destination: string; readOnly: boolean }>;

function parseContainerSettings(output: string): ContainerSettings | undefined {
  const [id, image, restart, networkMode, rawEffectivePorts, rawMounts, rawRunning, rawRestarting, rawCommand, rawEntrypoint, rawPortBindings, imageId, rawTmpfs, status, ...extra] = output.trim().split("|");
  if (id === undefined || !validContainerId(id) || image === undefined || restart === undefined || networkMode === undefined
    || rawEffectivePorts === undefined || rawMounts === undefined
    || rawRunning === undefined || rawRestarting === undefined || rawCommand === undefined || rawEntrypoint === undefined || rawPortBindings === undefined
    || imageId === undefined || rawTmpfs === undefined || status === undefined || extra.length > 0) return undefined;
  const effectivePorts = parseEffectivePorts(rawEffectivePorts);
  const portBindings = parseEffectivePorts(rawPortBindings);
  const mounts = parseContainerMounts(rawMounts);
  const command = parseNullableStringArray(rawCommand);
  const entrypoint = parseNullableStringArray(rawEntrypoint);
  const tmpfs = parseNullableRecord(rawTmpfs);
  if (tmpfs === undefined || effectivePorts === undefined || portBindings === undefined || mounts === undefined || command === undefined || entrypoint === undefined
    || (rawRunning !== "true" && rawRunning !== "false") || (rawRestarting !== "true" && rawRestarting !== "false")) return undefined;
  return { id, image, imageId, restart, networkMode, effectivePorts, portBindings, mounts, running: rawRunning === "true", restarting: rawRestarting === "true", leaving: status === "removing" || status === "dead" ? status : undefined, command, entrypoint, tmpfs };
}

function parseContainerMounts(rawMounts: string): readonly ContainerMount[] | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(rawMounts); }
  catch { return undefined; }
  if (!Array.isArray(parsed)) return undefined;
  const mounts = parsed.map((mount): ContainerMount | undefined => {
    if (!isRecord(mount) || typeof mount.Type !== "string" || mount.Type.length === 0
      || typeof mount.Destination !== "string" || mount.Destination.length === 0
      || typeof mount.RW !== "boolean"
      || (mount.Name !== undefined && typeof mount.Name !== "string")) return undefined;
    return {
      type: mount.Type,
      destination: mount.Destination,
      readOnly: !mount.RW,
      ...(typeof mount.Name === "string" && mount.Name.length > 0 ? { name: mount.Name } : {}),
    };
  });
  return mounts.some((mount) => mount === undefined) ? undefined : mounts as ContainerMount[];
}

function parseContainerId(output: string): string | undefined {
  const [id, ...extra] = lines(output);
  return extra.length === 0 && id !== undefined && validContainerId(id) ? id : undefined;
}

function validContainerId(value: string): boolean {
  return /^[a-f0-9]{64}$/u.test(value);
}

function parseEffectivePorts(rawPorts: string): ContainerSettings["effectivePorts"] | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(rawPorts); }
  catch { return undefined; }
  if (parsed === null) return null;
  if (!isRecord(parsed)) return undefined;
  const entries: Array<readonly [string, readonly Readonly<{ HostIp?: string; HostPort?: string }>[] | null]> = [];
  for (const [port, value] of Object.entries(parsed)) {
    if (value === null) {
      entries.push([port, null]);
      continue;
    }
    if (!Array.isArray(value)) return undefined;
    const bindings = value.map(parseEffectivePortBinding);
    if (bindings.some((binding) => binding === undefined)) return undefined;
    entries.push([port, bindings as readonly Readonly<{ HostIp?: string; HostPort?: string }>[]]);
  }
  return Object.fromEntries(entries);
}

function parseEffectivePortBinding(value: unknown): Readonly<{ HostIp?: string; HostPort?: string }> | undefined {
  if (!isRecord(value)
    || (value.HostIp !== undefined && typeof value.HostIp !== "string")
    || (value.HostPort !== undefined && typeof value.HostPort !== "string")) return undefined;
  return {
    ...(typeof value.HostIp === "string" ? { HostIp: value.HostIp } : {}),
    ...(typeof value.HostPort === "string" ? { HostPort: value.HostPort } : {}),
  };
}

/** JSON never parses to undefined, so undefined says the text was not JSON. */
function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function parseNullableRecord(value: string): Readonly<Record<string, unknown>> | null | undefined {
  const parsed = parseJson(value);
  return parsed === null || isRecord(parsed) ? parsed : undefined;
}

function parseNullableStringArray(value: string): readonly string[] | null | undefined {
  const parsed = parseJson(value);
  if (parsed === null) return null;
  return Array.isArray(parsed) && parsed.every((argument) => typeof argument === "string") ? parsed : undefined;
}

export async function inspectImageSettings(adapter: ModelGatewayDockerAdapter, image: string, pullIfAbsent = false): Promise<ImageSettings | Readonly<{ reason: string }>> {
  const inspect = () => adapter.run(["image", "inspect", "--format", IMAGE_INSPECT_FORMAT, image], "capture");
  let result: DockerCommandResult;
  try {
    result = await inspect();
    // Only a missing image permits a pull; other inspection failures must still refuse.
    if (pullIfAbsent && result.exitCode !== 0 && /\bNo such image\b/iu.test(result.stderr ?? "")) {
      const pullProblem = await pullPinnedImage(adapter, image);
      if (pullProblem !== undefined) return { reason: pullProblem };
      result = await inspect();
    }
  } catch {
    return { reason: `Docker settings for image ${image} could not be read.` };
  }
  if (result.exitCode !== 0) return { reason: `Docker settings for image ${image} could not be read.` };
  const [entrypoint, command, repoDigests, ...extra] = result.stdout.trim().split("|").map(parseNullableStringArray);
  if (entrypoint === undefined || command === undefined || repoDigests === undefined || extra.length > 0) {
    return { reason: `Docker settings for image ${image} could not be verified.` };
  }
  return { entrypoint, command, repoDigests: repoDigests ?? [] };
}

async function pullPinnedImage(adapter: ModelGatewayDockerAdapter, image: string): Promise<string | undefined> {
  try {
    const result = await adapter.run(["pull", image], "capture");
    if (result.exitCode === 0) return undefined;
    const detail = result.stderr?.trim() || result.stdout.trim() || `Docker exit code ${result.exitCode}`;
    return `Docker could not pull pinned image ${image}: ${detail}`;
  } catch (error) {
    return `Docker could not pull pinned image ${image}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function verifyPinnedImageDigest(adapter: ModelGatewayDockerAdapter, image: string, absentPasses = false): Promise<string | undefined> {
  const pin = MODEL_BALANCER_IDS.map((kind) => findGatewayPin(kind, image)).find((found) => found !== undefined);
  const refusal = `Pinned image ${image} does not match its pinned digest.`;
  if (pin === undefined) return refusal;
  let inspection: DockerCommandResult;
  try { inspection = await adapter.run(["image", "inspect", "--format", "{{json .RepoDigests}}", image], "capture"); } catch { return refusal; }
  if (inspection.exitCode !== 0) return absentPasses && /\bNo such image\b/iu.test(inspection.stderr ?? "") ? undefined : refusal;
  try {
    const digests: unknown = JSON.parse(inspection.stdout);
    return Array.isArray(digests) && digests.includes(pin.repoDigest) ? undefined : refusal;
  } catch {
    return refusal;
  }
}

type ContainerOrigin = Readonly<{ created: boolean; inactiveOwned?: boolean }>;

/** Compares a live container with its plan. The image it runs is read by ID, so a missing or moved local tag does not matter. */
async function compareContainer({ adapter, codexGatewayImage }: Pick<ModelGatewayResourceInputs, "adapter" | "codexGatewayImage">, plan: ContainerPlan, settings: ContainerSettings,
  origin: ContainerOrigin): Promise<Readonly<{ differences: readonly string[]; onlyLegacyRestart: boolean }> | Readonly<{ reason: string }>> {
  const balancer = BALANCER_OF[plan.kind];
  const named = balancer === "codex" ? codexGatewayImage : undefined;
  // A pin the installer knows is enough here; only key work also asks whether the pin is still allowed for keys.
  const pin = findGatewayPin(balancer, plan.image)!;
  const accepts = (repoDigests: readonly string[]) => named !== undefined && settings.imageId === named
    || findGatewayPin(balancer, settings.image)?.reference === pin.reference && repoDigests.includes(pin.repoDigest);
  // An image no digest could make acceptable needs no further read.
  if (!accepts([pin.repoDigest])) {
    const expected = named === undefined ? plan.image : `${plan.image} or the one connector.codexGatewayImage names`;
    return { differences: [`image is ${settings.image || "missing"}, expected ${expected}`], onlyLegacyRestart: false };
  }
  const image = await inspectImageSettings(adapter, settings.imageId);
  if ("reason" in image) return image;
  if (!accepts(image.repoDigests)) return { differences: [`image ${settings.image} does not have its pinned digest`], onlyLegacyRestart: false };
  const differences = containerDifferences(plan, settings, image, origin);
  return { differences, onlyLegacyRestart: plan.restartPolicy === "always" && isLegacyRestart(settings.restart, origin.created)
    && containerDifferences(plan, { ...settings, restart: plan.restartPolicy }, image, origin).length === 0 };
}

/** `no` is what `stop` leaves on a machine the record closed, so it is undone only on a container Cairn made. */
const isLegacyRestart = (restart: string, created: boolean) => restart === "unless-stopped" || created && restart === "no";

function restartToUndo(container: ContainerPlan, restart: string, created: boolean, keepSettings: boolean): string | undefined {
  return !keepSettings && container.restartPolicy === "always" && isLegacyRestart(restart, created) ? restart : undefined;
}

function containerDifferences(plan: ContainerPlan, settings: ContainerSettings, defaults: ImageSettings, { created, inactiveOwned = false }: ContainerOrigin): string[] {
  const differences: string[] = [];
  if (settings.restart !== plan.restartPolicy) differences.push(`restart policy is ${settings.restart || "missing"}, expected ${plan.restartPolicy}`);
  if (settings.networkMode !== "bridge") differences.push(`network mode is ${settings.networkMode || "missing"}, expected bridge`);
  const actualBindings = settings.effectivePorts ?? {};
  const expectedKeys = new Set(plan.ports.map((port) => `${port.containerPort}/tcp`));
  for (const port of plan.ports) {
    const key = `${port.containerPort}/tcp`;
    differences.push(...effectivePortDifferences(port, settings.portBindings?.[key], created).map((difference) => `configured ${difference}`));
    const bindings = actualBindings[key];
    // An owned exited server has no runtime bindings; its saved publish settings still must match.
    if (!inactiveOwned || bindings !== undefined && bindings !== null && bindings.length > 0) differences.push(...effectivePortDifferences(port, bindings, created));
  }
  differences.push(...unexpectedPublishedPorts("configured", settings.portBindings ?? {}, expectedKeys));
  differences.push(...unexpectedPublishedPorts("effective", actualBindings, expectedKeys));
  const actualMounts = settings.mounts;
  const expectedMount = actualMounts.length === 1 ? actualMounts[0] : undefined;
  if (expectedMount?.type !== "volume" || expectedMount.name !== plan.volume || expectedMount.destination !== plan.mountPath
    || expectedMount.readOnly !== (plan.readOnlyVolume ?? false)) {
    const mountDescription = actualMounts.map(describeContainerMount).join(", ") || "missing";
    differences.push(`mounts are ${mountDescription}, expected only volume ${plan.volume} at ${plan.mountPath}`);
  }
  if (plan.tmpfs !== undefined && settings.tmpfs?.[plan.tmpfs.path] !== plan.tmpfs.options) {
    differences.push(`tmpfs at ${plan.tmpfs.path} is missing or differs, expected ${plan.tmpfs.options}; remove container ${plan.name} and run the same command again, its keys and settings stay on volume ${plan.volume}`);
  }
  const expectedCommand = plan.command.length === 0 ? defaults.command : plan.command;
  if (JSON.stringify(settings.command) !== JSON.stringify(expectedCommand)) {
    differences.push(`container command differs, expected ${describeExpectedArguments(expectedCommand)}`);
  }
  const expectedEntrypoint = plan.entrypoint === undefined ? defaults.entrypoint : [plan.entrypoint];
  if (JSON.stringify(settings.entrypoint) !== JSON.stringify(expectedEntrypoint)) {
    differences.push(`container entrypoint differs, expected ${describeExpectedArguments(expectedEntrypoint)}`);
  }
  return differences;
}

function unexpectedPublishedPorts(kind: "configured" | "effective", bindingsByPort: NonNullable<ContainerSettings["effectivePorts"]>, expectedKeys: ReadonlySet<string>): string[] {
  return Object.entries(bindingsByPort).filter(([key, bindings]) => !expectedKeys.has(key) && bindings !== null && bindings.length > 0).map(([key]) => `unexpected ${kind} port ${key} is published`);
}

function describeExpectedArguments(command: readonly string[] | null): string {
  return command === null || command.length === 0 ? "image default" : command.join(" ");
}

function describeContainerMount(mount: ContainerMount): string {
  return `${mount.type}${mount.name === undefined ? "" : ` ${mount.name}`} at ${mount.destination}${mount.readOnly ? " read-only" : ""}`;
}

function effectivePortDifferences(port: PortMapping, bindings: readonly Readonly<{ HostIp?: string; HostPort?: string }>[] | null | undefined, created: boolean): string[] {
  if (bindings === undefined || bindings === null || bindings.length === 0) {
    return [`effective port ${port.containerPort} has no published bindings, expected loopback`];
  }
  const differences: string[] = [];
  // An owner may publish their own container on extra loopback ports beside the planned one.
  const extraPortsAllowed = !created && bindings.some((binding) => binding.HostPort === String(port.hostPort));
  for (const binding of bindings) {
    if (binding.HostIp !== "127.0.0.1" && binding.HostIp !== "::1") {
      differences.push(`effective port ${port.hostPort} binds to ${binding.HostIp || "all interfaces"}, expected 127.0.0.1 or ::1`);
    }
    if (binding.HostPort !== String(port.hostPort) && !extraPortsAllowed) {
      differences.push(`effective container port ${port.containerPort} maps to ${binding.HostPort || "no host port"}, expected ${port.hostPort}`);
    }
  }
  return differences;
}

export async function inspectVolume(adapter: ModelGatewayDockerAdapter, name: string): Promise<VolumeInventory | Readonly<{ reason: string }>> {
  const listing = await runCaptured(adapter, ["volume", "ls", "--filter", `name=^${name}$`, "--format", "{{.Name}}"]);
  if ("reason" in listing) return { reason: `Docker could not inspect named volume ${name}.` };
  const names = lines(listing.stdout);
  if (names.length === 0) return { exists: false };
  if (names.length !== 1 || names[0] !== name) return { reason: `Docker returned an ambiguous result for named volume ${name}.` };
  return { exists: true };
}

async function runPinnedContainer(adapter: ModelGatewayDockerAdapter, plan: ContainerPlan, autoRemove = false): Promise<DockerCommandResult | Readonly<{ reason: string }>> {
  // Recheck at creation because preflight cannot pin the local image tag.
  const problem = await verifyPinnedImageDigest(adapter, plan.image);
  if (problem !== undefined) return { reason: problem };
  const result = await runCaptured(adapter, createContainerArguments(plan, autoRemove));
  return "reason" in result ? { reason: `Docker could not create container ${plan.name}.` } : result;
}

export function createContainerArguments(plan: ContainerPlan, autoRemove: boolean, createOnly = false): readonly string[] {
  return [
    ...(createOnly || plan.kind === "cliproxyapi" ? ["create"] : ["run", "--detach"]), ...(autoRemove ? ["--rm"] : []),
    "--name", plan.name, "--label", CAIRN_CREATED_LABEL, "--restart", plan.restartPolicy, "--network", "bridge",
    ...(plan.kind === "cliproxyapi" ? ["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--log-driver", "none"] : []),
    ...(plan.entrypoint === undefined ? [] : ["--entrypoint", plan.entrypoint]),
    ...(plan.environment === undefined ? [] : Object.entries(plan.environment).flatMap(([name, value]) => ["--env", `${name}=${value}`])),
    ...plan.ports.flatMap((port) => ["--publish", `127.0.0.1:${port.hostPort}:${port.containerPort}`]),
    "--volume", `${plan.volume}:${plan.mountPath}${plan.readOnlyVolume === true ? ":ro" : ""}`,
    ...(plan.tmpfs === undefined ? [] : ["--tmpfs", `${plan.tmpfs.path}:${plan.tmpfs.options}`]),
    plan.image,
    ...plan.command,
  ];
}

function containerRecord(plan: ContainerPlan, created: boolean, id: string): ModelGatewayContainerRecord {
  return { kind: "container", name: plan.name, image: plan.image, volume: plan.volume,
    ports: plan.ports.map((port) => port.hostPort), containerId: id, created };
}

/** `server` is set when a server container is saved, which ends that kind's missing version. */
function upsertResource(record: InstallRecord, resource: ModelGatewayResourceRecord, publicCaPath: string, server?: ModelBalancerId): void {
  const resources = record.modelGateway?.resources ?? [];
  const replaced = resources.find((entry) => resourceKey(entry) === resourceKey(resource));
  const updated = resources.some((entry) => resourceKey(entry) === resourceKey(resource))
    ? resources.map((entry) => resourceKey(entry) === resourceKey(resource) ? resource : entry) : [...resources, resource];
  const confirmed = record.modelGateway?.codexOnboarding;
  // The sign-in lives in the volume, so it outlasts an owner's new container.
  const moved = replaced?.kind === "container" && !replaced.created && replaced.containerId === confirmed?.containerId
    && resource.kind === "container" && !resource.created ? resource.containerId : undefined;
  const onboarding = confirmed === undefined || moved === undefined ? confirmed : { ...confirmed, containerId: moved };
  const previous = { ...(server === undefined || record.modelGateway === undefined ? record.modelGateway : withMissingImage(record.modelGateway, server)) };
  delete previous.codexOnboarding;
  record.modelGateway = { ...previous, resources: updated, publicCaPath,
    ...(onboarding !== undefined && updated.some((entry) => entry.kind === "container"
      && findGatewayPin("codex", entry.image) !== undefined && entry.containerId === onboarding.containerId) ? { codexOnboarding: onboarding } : {}),
  };
}

function removeResource(record: InstallRecord, kind: ModelGatewayResourceRecord["kind"], name: string): void {
  if (record.modelGateway === undefined) return;
  record.modelGateway = { ...record.modelGateway,
    resources: record.modelGateway.resources.filter((resource) => resourceKey(resource) !== `${kind}:${name}`) };
}

function findResource(record: InstallRecord, kind: ModelGatewayResourceRecord["kind"], name: string): ModelGatewayResourceRecord | undefined {
  return record.modelGateway?.resources.find((resource) => resource.kind === kind && resource.name === name);
}

function recordedContainerIdentityProblem(record: InstallRecord, name: string, liveId: string): string | undefined {
  const resource = findResource(record, "container", name);
  if (resource === undefined || resource.kind !== "container") return undefined;
  // An owner may replace their own container; the checks that follow still decide whether Cairn accepts it.
  if (resource.created && resource.containerId !== undefined && resource.containerId !== liveId) {
    return `${containerIdentityChanged(name)} Put the original back, or remove this one and rerun the install.`;
  }
  if (resource.created && resource.containerId === undefined) {
    return `Cairn ownership for container ${name} cannot be verified; no changes were made.`;
  }
  return undefined;
}

function containerIdentityChanged(name: string): string {
  return `Container ${name} changed since Cairn recorded it; no changes were made.`;
}

function containerWasCreatedByCairn(record: InstallRecord, name: string, id: string): boolean {
  const resource = findResource(record, "container", name);
  return resource?.kind === "container" && resource.created && resource.containerId === id;
}

function resourceKey(resource: ModelGatewayResourceRecord): string {
  return `${resource.kind}:${resource.name}`;
}

async function runCaptured(adapter: ModelGatewayDockerAdapter, argumentsList: readonly string[], signal?: AbortSignal): Promise<DockerCommandResult | Readonly<{ reason: string }>> {
  try {
    const result = await adapter.run(argumentsList, "capture", signal);
    return result.exitCode === 0 ? result : { reason: "command failed" };
  } catch {
    return { reason: "command failed" };
  }
}

async function runDiscardingOutput(adapter: ModelGatewayDockerAdapter, argumentsList: readonly string[], signal?: AbortSignal): Promise<string | undefined> {
  try {
    const result = await adapter.run(argumentsList, "discard", signal);
    return result.exitCode === 0 ? undefined : `Docker exit code ${result.exitCode}`;
  } catch {
    return "command failed";
  }
}

function lines(value: string): string[] {
  return value.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
}

type CodexBootstrap = Readonly<{ kind: "token-found"; token: string }> | Readonly<{ kind: "pending" }> | Readonly<{ kind: "configured" }>;
type CodexOutcome = CodexBootstrap | Readonly<{ kind: "nonterminal" }>;
type CodexLoginReadiness = "ready" | "not-ready" | "unverified";

function canConfirmCodexLogin(outcome: CodexOutcome["kind"]): boolean {
  return outcome === "token-found" || outcome === "configured";
}

async function confirmedCodexLoginReady(inputs: ModelGatewayResourceInputs, outcome: CodexOutcome["kind"],
  dashboardPort: number, containerId: string, signal: AbortSignal): Promise<CodexLoginReadiness> {
  const onboarding = inputs.record.modelGateway?.codexOnboarding;
  const confirmed = onboarding?.confirmed === true && onboarding.containerId === containerId;
  if (outcome !== "configured" || !confirmed) return "not-ready";
  return installWait({ ...inputs, signal }, "checking codex-lb account", inputs.clock ?? admissionClock, () => codexLoginReady(inputs, dashboardPort, containerId, signal));
}

async function finishCodexLogin(inputs: ModelGatewayResourceInputs, dashboardPort: number, containerId: string, signal: AbortSignal): Promise<CodexLoginReadiness> {
  for (let attempt = 1; ; attempt += 1) {
    const readiness = await installWait({ ...inputs, signal }, "checking codex-lb account", inputs.clock ?? admissionClock, () => codexLoginReady(inputs, dashboardPort, containerId, signal));
    if (readiness === "ready") {
      await saveCodexConfirmation(inputs, containerId, signal);
      return readiness;
    }
    if (!await retryGatewayLogin(inputs, "codex-lb", attempt, signal)) return readiness;
  }
}

async function confirmCodexSignIn(inputs: ModelGatewayResourceInputs, firstPassword: boolean, dashboardPort: number, containerId: string, signal: AbortSignal): Promise<CodexLoginReadiness> {
  const confirm = (firstPassword ? inputs.confirmCodexLogin : inputs.confirmExistingCodexLogin)
    ?? (() => confirmLogin("Finished codex-lb sign-in? [Y/n] ", inputs.loginPrompt, signal));
  const readiness = await abortableCodexPrompt(signal, () => confirm(signal)) ? await finishCodexLogin(inputs, dashboardPort, containerId, signal) : "not-ready";
  return readiness;
}

/** Makes Cairn's logins and guides the sign-in. A run that asks nobody only waits until codex-lb answers, with or without a password or an account. */
async function guideCodexLogin(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, containerId: string): Promise<string | undefined> {
  const dashboardPort = plan.codexLb.ports.find((port) => port.containerPort === CODEX_LB_CONTAINER_PORT)?.hostPort;
  if (dashboardPort === undefined) return "codex-lb dashboard unavailable.";
  const interruption = new AbortController();
  const { signal } = interruption;
  const onInterrupt = (): void => { interruption.abort(); };
  // Ctrl+C aborts the whole step, so the retry prints and nothing reports success.
  process.on("SIGINT", onInterrupt);
  try {
    const logins = await provisionCodexLogins(inputs, plan, containerId, dashboardPort, signal);
    if (!inputs.askForSignIn) {
      await waitForCodexLb(inputs, dashboardPort, signal);
      return undefined;
    }
    const outcome = await installWait({ ...inputs, signal }, "checking codex-lb dashboard", inputs.clock ?? admissionClock, () => readCodexOutcome(inputs, containerId, dashboardPort, signal));
    let readiness = await confirmedCodexLoginReady(inputs, outcome.kind, dashboardPort, containerId, signal);
    const signIn = readiness === "not-ready" && canConfirmCodexLogin(outcome.kind);
    await installWait({ ...inputs, signal }, "opening codex-lb dashboard", inputs.clock ?? admissionClock, () => showCodexDashboard(inputs, dashboardPort, signIn && printsToTerminal(inputs), signal));
    printCodexSteps(inputs, outcome, signIn, codexSignInStep(logins.signIn));
    if (signIn) readiness = await confirmCodexSignIn(inputs, outcome.kind === "token-found" || logins.firstPassword, dashboardPort, containerId, signal);
    signal.throwIfAborted();
    if (readiness === "ready") return undefined;
  } catch (error) {
    if (error instanceof ConfigPublicationError) throw error;
    if (isAbortError(error)) interruption.abort();
    // Dashboard responses and Docker diagnostics must stay private.
    if (!signal.aborted) inputs.print(error instanceof CodexLoginsProblem ? error.message : "codex-lb setup could not be verified.");
  } finally {
    process.removeListener("SIGINT", onInterrupt);
  }
  if (!inputs.askForSignIn) return `codex-lb is not ready. Run again: ${inputs.rerunCommand}`;
  inputs.print(`Retry: ${GATEWAY_LOGIN_COMMAND}`);
  return "codex-lb login incomplete.";
}

async function waitForCodexLb(inputs: ModelGatewayResourceInputs, dashboardPort: number, signal: AbortSignal): Promise<void> {
  const clock = inputs.clock ?? admissionClock;
  await installWait({ ...inputs, signal }, "waiting for codex-lb", clock, () =>
    waitForCodexDashboard(inputs, dashboardPort, clock.now() + TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS, signal, readCodexDashboardAnswer));
}

/** Only a codex-lb that Cairn created, on this Cairn's own pin, gets Cairn's logins. */
async function provisionCodexLogins(inputs: ModelGatewayResourceInputs, plan: ModelGatewayPlan, containerId: string, dashboardPort: number,
  signal: AbortSignal): Promise<Readonly<{ signIn?: CodexSignIn | undefined; firstPassword: boolean }>> {
  if (inputs.codexGatewayImage !== undefined || earlierGatewayPinLine("codex", plan.codexLb.image) !== undefined
    || !containerWasCreatedByCairn(inputs.record, plan.codexLb.name, containerId)) return { signIn: untriedCodexSignIn(inputs.stateDirectory), firstPassword: false };
  const clock = inputs.clock ?? admissionClock;
  const { receipt } = inputs;
  return installWait({ ...inputs, signal }, "setting up codex-lb logins", clock, async () => {
    const passwordSet = await waitForCodexDashboard(inputs, dashboardPort, clock.now() + TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS, signal, readCodexDashboardSetup) === "configured";
    const codexSignIn = await ensureCodexLogins({ adapter: inputs.adapter, containerId, stateDirectory: inputs.stateDirectory,
      passwordSet, clock, signal, print: inputs.print, writeOperations: inputs.writeOperations,
      makeFolderPrivate: () => createCaDirectory(inputs, plan.publicCaPath),
      recordFile: async (path) => { if (receipt !== undefined) await recordInstallWrite(receipt, { kind: "file", path }, "created"); } });
    return { signIn: codexSignIn, firstPassword: !passwordSet };
  });
}

function printsToTerminal(inputs: Pick<ModelGatewayResourceInputs, "stdoutIsTerminal">): boolean {
  return inputs.stdoutIsTerminal ?? process.stdout.isTTY === true;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function abortableCodexPrompt(signal: AbortSignal, prompt: () => Promise<boolean>): Promise<boolean> {
  signal.throwIfAborted();
  const answer = await prompt();
  signal.throwIfAborted();
  return answer;
}

async function codexLoginReady(inputs: ModelGatewayResourceInputs, dashboardPort: number, containerId: string, signal: AbortSignal): Promise<CodexLoginReadiness> {
  const clock = inputs.clock ?? admissionClock;
  const deadline = clock.now() + TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS;
  try {
    const state = await readCodexDashboardSetup(dashboardPort, clock, deadline, inputs.dashboardSessionTransport, signal);
    signal.throwIfAborted();
    if (state !== "configured") {
      inputs.print("Dashboard password is not set.");
      return "not-ready";
    }
  } catch {
    signal.throwIfAborted();
    inputs.print("Dashboard password state could not be checked.");
    return "unverified";
  }
  const account = await readCodexAccountPresence(inputs.adapter, containerId, clock, deadline, signal);
  signal.throwIfAborted();
  if (account === "present") return "ready";
  inputs.print(account === "missing" ? "No ChatGPT account yet: add one under Accounts at the top." : "codex-lb account state could not be checked.");
  return account === "missing" ? "not-ready" : "unverified";
}

async function saveCodexConfirmation(inputs: ModelGatewayResourceInputs, containerId: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const gateway = inputs.record.modelGateway;
  if (gateway === undefined) throw new Error("Gateway record missing");
  inputs.record.modelGateway = { ...gateway, codexOnboarding: { confirmed: true, containerId } };
  try { await inputs.persist(); }
  catch (error) { inputs.record.modelGateway = gateway; throw error; }
  signal.throwIfAborted();
}

async function readCodexOutcome(inputs: ModelGatewayResourceInputs, containerId: string, dashboardPort: number, signal: AbortSignal): Promise<CodexOutcome> {
  const result = await readCodexBootstrap(inputs, containerId, dashboardPort, signal);
  signal.throwIfAborted();
  if (result.kind !== "configured" && !printsToTerminal(inputs)) return { kind: "nonterminal" };
  return result;
}

function showCodexDashboard(inputs: ModelGatewayResourceInputs, dashboardPort: number, open: boolean, signal: AbortSignal): Promise<void> {
  // Only the fixed loopback address reaches the browser; the token stays in the terminal.
  const page = { name: "codex-lb", address: `http://127.0.0.1:${dashboardPort}`, local: true, open };
  return showBrowserPage(page, inputs.dashboardBrowser, inputs.print, signal);
}

function printCodexSteps(inputs: ModelGatewayResourceInputs, outcome: CodexOutcome, signIn: boolean, known: string): void {
  if (outcome.kind === "nonterminal") inputs.print("Bootstrap token is shown only in a terminal.");
  if (!signIn) {
    if (outcome.kind === "configured") inputs.print(known);
    return;
  }
  if (outcome.kind === "token-found") inputs.print(`Bootstrap token: ${outcome.token}`);
  const password = outcome.kind === "token-found" ? "Set your own dashboard password, using the bootstrap token to get into codex-lb." : known;
  for (const [index, step] of [password, "Open Accounts at the top.", "Click Add account and sign in with your ChatGPT account.", "Come back here and answer y."].entries()) inputs.print(`${index + 1}. ${step}`);
}

async function clearCodexConfirmation(inputs: ModelGatewayResourceInputs, signal: AbortSignal): Promise<void> {
  const gateway = inputs.record.modelGateway;
  if (gateway?.codexOnboarding === undefined) return;
  const remaining = { ...gateway };
  delete remaining.codexOnboarding;
  inputs.record.modelGateway = remaining;
  try { await inputs.persist(); }
  catch (error) { inputs.record.modelGateway = gateway; throw error; }
  signal.throwIfAborted();
}

/** Docker can report the container running before the dashboard listens. */
async function waitForCodexDashboard<Answer>(inputs: ModelGatewayResourceInputs, dashboardPort: number, deadline: number, signal: AbortSignal,
  read: (...request: Parameters<typeof readCodexDashboardSetup>) => Promise<Answer>): Promise<Answer> {
  const clock = inputs.clock ?? admissionClock;
  for (let waiting = false; ; waiting = true) {
    try { return await read(dashboardPort, clock, deadline, inputs.dashboardSessionTransport, signal); }
    catch (error) {
      signal.throwIfAborted();
      if (clock.now() >= deadline) throw error;
      if (!waiting) inputs.print("Waiting for codex-lb to start.");
    }
    await clock.wait(Math.min(TEAMCLAUDE_HEALTH_POLL_MILLISECONDS, deadline - clock.now()), signal);
  }
}

async function readCodexBootstrap(inputs: ModelGatewayResourceInputs, containerId: string, dashboardPort: number, signal: AbortSignal): Promise<CodexBootstrap> {
  const clock = inputs.clock ?? admissionClock;
  const deadline = clock.now() + TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS;
  while (true) {
    const state = await waitForCodexDashboard(inputs, dashboardPort, deadline, signal, readCodexDashboardSetup);
    signal.throwIfAborted();
    if (state === "configured") return { kind: "configured" };
    await clearCodexConfirmation(inputs, signal);
    if (!printsToTerminal(inputs)) return { kind: "pending" };
    const result = await withinGatewayReadiness(clock, deadline, (operationSignal) => inputs.adapter.run(["logs", containerId], "capture", operationSignal), true, signal);
    if (result.exitCode !== 0) throw new Error("Bootstrap logs unavailable");
    const output = `${result.stdout}\n${result.stderr ?? ""}`;
    const token = parseCodexBootstrap(output);
    if (token !== undefined) {
      return await waitForCodexDashboard(inputs, dashboardPort, deadline, signal, readCodexDashboardSetup) === "configured" ? { kind: "configured" } : { kind: "token-found", token };
    }
    if (clock.now() >= deadline) {
      return { kind: "pending" };
    }
    await clock.wait(Math.min(TEAMCLAUDE_HEALTH_POLL_MILLISECONDS, deadline - clock.now()), signal);
    signal.throwIfAborted();
  }
}

function parseCodexBootstrap(output: string): string | undefined {
  // A reset retires earlier tokens; a malformed newer banner cannot revive them.
  const outputLines = output.split(/\r?\n/u);
  const latestHeader = outputLines.findLastIndex((line) => line.includes("Dashboard bootstrap token"));
  if (latestHeader < 1) return undefined;
  const banner = /^={44}\n {2}Dashboard bootstrap token \((?:first-run|password-removed)\):\n {2}([A-Za-z0-9_-]{43})\n\n {2}Use this token for initial remote setup\.\n {2}It is shared across replicas and stays\n {2}valid until a password is set\.\n={44}(?:\n|$)/u;
  const token = banner.exec(outputLines.slice(latestHeader - 1).join("\n"))?.[1];
  return token !== undefined && Buffer.from(token, "base64url").toString("base64url") === token ? token : undefined;
}

export function normalizePublicCertificateBundle(value: string): string | undefined {
  const certificates: string[] = [];
  let offset = 0;
  while (offset < value.length) {
    TEAMCLAUDE_CA_CERTIFICATE_PATTERN.lastIndex = offset;
    const match = TEAMCLAUDE_CA_CERTIFICATE_PATTERN.exec(value);
    if (match === null || match.index !== offset || match[1] === undefined) return undefined;
    const encodedDer = match[1].replace(/\r?\n/gu, "");
    const der = Buffer.from(encodedDer, "base64");
    if (encodedDer.length === 0 || der.toString("base64") !== encodedDer) return undefined;
    try {
      const certificate = new X509Certificate(der);
      if (!certificate.raw.equals(der)) return undefined;
      certificates.push(certificate.toString().replace(/\r?\n$/u, ""));
    } catch {
      return undefined;
    }
    offset = TEAMCLAUDE_CA_CERTIFICATE_PATTERN.lastIndex;
  }
  return certificates.length === 0 ? undefined : `${certificates.join("\n")}\n`;
}

function validDockerName(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(value);
}

function validPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function absolutePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeFailedWslOutput(output: Buffer): string {
  // WSL reports missing distributions as UTF-16LE on stdout.
  if (output[0] === 0xff && output[1] === 0xfe) return output.subarray(2).toString("utf16le");
  if (output.length % 2 === 0 && output.some((byte, index) => index % 2 === 1 && byte === 0)) return output.toString("utf16le");
  return output.toString("utf8");
}

function dockerEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, DOCKER_CLI_HINTS: "false",
    WSLENV: [...(process.env.WSLENV ?? "").split(":").filter(entry => entry.length > 0 && entry.split("/")[0] !== "DOCKER_CLI_HINTS"), "DOCKER_CLI_HINTS"].join(":") };
}

/**
 * Runs a program with stdin owned by `input` and output sent to the callback or terminal. Writes one answer line,
 * then stdin closes. A failed or abandoned answer closes stdin empty. Settles once the program and `input` are done.
 */
export function runDockerProgramWithInput(program: string, argumentsList: readonly string[], input: (signal: AbortSignal) => Promise<string>,
  signal?: AbortSignal, output?: (chunk: string, stream: "stdout" | "stderr") => void, mode?: "capture"): Promise<DockerCommandResult> {
  if (signal?.aborted === true) return Promise.resolve({ exitCode: 1, stdout: "" });
  return new Promise((resolve) => {
    let childProcess;
    try { childProcess = spawn(program, [...argumentsList], { env: dockerEnvironment(), stdio: ["pipe", output === undefined && mode === undefined ? "inherit" : "pipe", output === undefined && mode === undefined ? "inherit" : "pipe"], windowsHide: true }); }
    catch (error) { resolve({ exitCode: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) }); return; }
    const child = childProcess;
    const stdin = child.stdin!;
    const ended = new AbortController();
    const stdout: Buffer[] = [];
    // The program can exit before it reads its answer.
    stdin.on("error", () => undefined);
    const stop = (): void => { child.kill("SIGKILL"); stdin.destroy(); child.stdout?.destroy(); child.stderr?.destroy(); };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (mode === "capture") stdout.push(chunk);
      output?.(chunk.toString("utf8"), "stdout");
    });
    child.stderr?.on("data", (chunk: Buffer) => output?.(chunk.toString("utf8"), "stderr"));
    signal?.addEventListener("abort", stop, { once: true });
    const answered = input(signal === undefined ? ended.signal : AbortSignal.any([signal, ended.signal]))
      .then((answer) => { stdin.end(`${answer}\n`); }, () => { stdin.end(); });
    if (signal?.aborted === true) stop();
    let failure: string | undefined;
    child.on("error", (error) => { failure = error.message; });
    child.on("close", (code: number | null) => {
      signal?.removeEventListener("abort", stop);
      ended.abort();
      void answered.then(() => {
        resolve(failure !== undefined ? { exitCode: 127, stdout: "", stderr: failure }
          : { exitCode: signal?.aborted === true ? 1 : code ?? 1, stdout: Buffer.concat(stdout).toString("utf8") });
      });
    });
  });
}

export function runDockerProgram(program: string, argumentsList: readonly string[], outputMode: DockerOutputMode, signal?: AbortSignal, record?: (result: DockerCommandResult) => void): Promise<DockerCommandResult> {
  if (signal?.aborted === true) return Promise.resolve({ exitCode: 1, stdout: "" });
  return new Promise((resolve) => {
    let settled = false;
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    let stop: () => void = () => undefined;
    const complete = (result: DockerCommandResult) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", stop);
      record?.(result);
      resolve(result);
    };
    let childProcess;
    try {
      childProcess = spawn(program, [...argumentsList], {
        env: dockerEnvironment(),
        stdio: record !== undefined ? [outputMode === "inherit" ? "inherit" : "ignore", outputMode === "inherit" ? "inherit" : outputMode === "capture" ? "pipe" : "ignore", "pipe"]
          : outputMode === "inherit" ? "inherit" : ["ignore", outputMode === "capture" ? "pipe" : "ignore", outputMode === "capture" ? "pipe" : "ignore"],
        windowsHide: true,
      });
    } catch (error) {
      complete({ exitCode: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    let failure: string | undefined;
    let spawnErrorCode: string | undefined;
    stop = () => {
      childProcess.kill("SIGKILL");
      childProcess.stdout?.destroy();
      childProcess.stderr?.destroy();
      output.length = 0;
      if (record === undefined) errors.length = 0;
    };
    childProcess.stdout?.on("data", (chunk: Buffer) => { if (signal?.aborted !== true) output.push(chunk); });
    childProcess.stderr?.on("data", (chunk: Buffer) => {
      errors.push(chunk);
      if (record !== undefined && outputMode !== "capture") {
        const tail = Buffer.concat(errors).subarray(-4096);
        errors.splice(0, errors.length, tail);
      }
      if (record !== undefined && outputMode === "inherit") process.stderr.write(chunk);
    });
    childProcess.on("error", (error: NodeJS.ErrnoException) => { failure = error.message; spawnErrorCode = error.code; });
    childProcess.on("close", (code: number | null) => {
      if (signal?.aborted === true) { complete({ exitCode: 1, stdout: "", ...(record === undefined ? {} : { stderr: Buffer.concat(errors).toString("utf8") }) }); return; }
      if (failure !== undefined) { complete({ exitCode: 127, stdout: "", stderr: failure, ...(spawnErrorCode === undefined ? {} : { spawnErrorCode }) }); return; }
      const decode = program === "wsl.exe" && code !== 0 ? decodeFailedWslOutput : (bytes: Buffer) => bytes.toString("utf8");
      complete({ exitCode: code ?? 1, stdout: decode(Buffer.concat(output)), stderr: decode(Buffer.concat(errors)) });
    });
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted === true) stop();
  });
}
