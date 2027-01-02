import { createServer, type AddressInfo, type Server } from "node:net";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { PassThrough, Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import type { ReadStream } from "node:tty";
import { constants, runInNewContext, runInThisContext } from "node:vm";
import { addGeminiPage, buildPlan, earlierGatewayPinLines, inspectGatewayBalancer as inspectBalancer, teamClaudeCaPath, dockerAvailable, inspectGatewayContainers, createModelGatewayDockerAdapter, findGatewayDocker, runDockerProgram, runDockerProgramWithInput, checkModelGatewayResources as checkResources, installModelGateway as installResources, CAIRN_CREATED_LABEL, TEAMCLAUDE_IMAGE, CODEX_LB_IMAGE, type DockerCommandResult, type DockerOutputMode, type DockerProgramRunner, type ModelGatewayDockerAdapter } from "../src/model-gateway-install.ts";
import { createConfiguredGatewayDockerAdapter } from "../src/gateway-docker-endpoint.ts";
import { WSL_HOLDER_START_MILLISECONDS } from "../src/outside-command-limits.ts";
import { WindowsPasteCancelled } from "../src/setup-handoffs.ts";
import { runModelGatewayLoginCommand } from "../src/commands.ts";
import { createDashboardBrowser, type DashboardBrowser } from "../src/dashboard-browser.ts";
import { previewGateway, removeGateway } from "../src/uninstall-gateway.ts";
import { resolveGatewayMoveStatePath, saveGatewayMoveState } from "../src/gateway-move-state.ts";
import { runModelGatewayStopCommand, stopRun, type GatewayStopContext } from "../src/model-gateway-stop.ts";
import { runGrokClaimCommand } from "../src/cliproxy-endpoint-command.ts";
import { releaseGateways, removeHeldGateways, stopGatewaysForMove, type HeldGateway } from "../src/model-gateway-move-stop.ts";
import { limited, runModelGatewayUpdateCommand, survivingSignals, updateCreateArguments, type GatewayUpdateContext } from "../src/model-gateway-update.ts";
import { GATEWAY_MOVE_LABEL, gatewayMoveOpen, validModelGatewayRecord, type ModelGatewayResourceRecord } from "../src/model-gateway-record.ts";
import type { InstallRecord, InstallOutcome, MemberInstallRequest } from "../src/install-shared-types.ts";
import { SteppedAdmissionClock, memberFixture, memberRequest, memberUninstallContext } from "./member-install-fixture.mts";
import { recordingPrivateDirectories } from "./support/windows-member-fixture.mts";
import { checkSetupGateway, setupGatewayTools } from "../src/setup-gateway-runtime.ts";
import { createSetupHostRuntime } from "../src/setup-host-runtime.ts";
import { setupHostSteps } from "../src/setup-host.ts";
import { runSetupSteps } from "../src/setup-runner.ts";
import { codexLoginPaths } from "../src/codex-lb-logins.ts";
import { GATEWAY_MOVE_STAYING, gatewayMoveFiles } from "../src/gateway-move-items.ts";
import { GatewayKeyRecords } from "@cairn/connector/gateway-key-records";
import { CODEX_LB_HOST_PORT } from "@cairn/contract/install-config";
import { recordMoveOutcome, recordOpenMove, resolveHostRecordPaths } from "@cairn/contract/host-record";
import { createLoggedDockerAdapter } from "../src/setup-command-runner.ts";
import { withOutsideCommandStep } from "../src/outside-command.ts";
import { SteppedClock } from "./support/setup-clock.mts";
import { refusePublication } from "./support/publication-refusal.mts";
import { clientKeyPath } from "../src/fleet-model-gateway.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { memberGatewayRerunCommand } from "../src/install-command.ts";
import { configSchema, DOCKER_DESKTOP_HOST, resolveConfigFilePath, resolveFleetStatePath } from "@cairn/contract/config";
import { fleetModeRecordPath, readFleetModeRecord } from "@cairn/sidecar/registry-install";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { composeSidecar } from "@cairn/sidecar";
import { probeAdmission } from "../src/admission-probe.ts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { receiptSite } from "../src/install-receipt-writes.ts";
import { MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES, MODEL_GATEWAY_STOP_SECONDS, TEAMCLAUDE_PLACEHOLDER_ACCOUNT } from "@cairn/contract/fleet";
import { runInstall, runMemberInstall } from "./support/isolated-install-commands.mts";
import { fixtureInstallPlatform, prepareHostFixture } from "./host-install-fixture.mts";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { runSetupCommand } from "../src/setup-command.ts";
import { setupHostRequest } from "../src/setup-host.ts";
import { checkSetupHost } from "../src/setup-host-runtime.ts";
import { createWindowsConfigWriteOperations, withSharedPowerShell } from "@cairn/host-service";
import { HOST_INSTALL_SERVICE_PREFIX, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { readInstallRecord, writeInstallRecord } from "../src/host-install-record.ts";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { checkSetupMember } from "../src/setup-member-runtime.ts";
import { runUninstallCommand } from "./support/isolated-install-commands.mts";
import type { SetupAnswers } from "../src/setup-answer-schema.ts";
import { companyName, companyUrl, TEAMCLAUDE_COMPANY_ACCOUNT_SCRIPT } from "../src/teamclaude-company-account.ts";
import { addGeminiLoginKey, finishMuseImageStages, openInstalledGeminiPool, stageMuseHelperImage } from "../src/cliproxy-install.ts";
import { CLIPROXY_MUSE_IMAGE } from "@cairn/host-service/cliproxy-muse-usage";
import { GEMINI_PAGE_SHA256 } from "@cairn/host-service/cliproxy-page-asset";
import { verifyKeyOnly } from "@cairn/host-service/cliproxy-install";
import { runToolProcess, withPowerShellScript } from "@cairn/host-service/windows-powershell";
import { copyToClipboard } from "../src/clipboard.ts";
import { runGeminiPageCommand } from "../src/cliproxy-open-command.ts";
import { turnOnGeminiPage } from "../src/cliproxy-page.ts";
import { hash } from "bcryptjs";
import { ConfigPublicationError, nodeConfigWriteOperations, writeConfigFileAtomically } from "@cairn/contract/config-writer";

/** Most cases run a gateway whose owner named no image; the setting is required of production callers. */
const standardUser = () => Promise.resolve({ exitCode: 0, stdout: "False", stderr: "" });

type Unnamed<Inputs> = Omit<Inputs, "codexGatewayImage" | "askForSignIn"> & Readonly<{ codexGatewayImage?: string; askForSignIn?: boolean }>;
const installModelGatewayProduction = (inputs: Unnamed<Parameters<typeof installResources>[0]>) => installResources({ codexGatewayImage: undefined, askForSignIn: true, ...inputs });
const checkModelGatewayResources = (inputs: Unnamed<Parameters<typeof checkResources>[0]>) => checkResources({ codexGatewayImage: undefined, askForSignIn: true, ...inputs });
const inspectGatewayBalancer = (inputs: Unnamed<Parameters<typeof inspectBalancer>[0]>) => inspectBalancer({ codexGatewayImage: undefined, ...inputs });

const PRIVATE_KEY_MARKER = ["PRIVATE", "KEY"].join(" ");
const PRIVATE_KEY_BEGIN_MARKER = ["-----BEGIN", `${PRIVATE_KEY_MARKER}-----`].join(" ");
const PRIVATE_KEY_END_MARKER = ["-----END", `${PRIVATE_KEY_MARKER}-----`].join(" ");
const PUBLIC_CA_BEGIN_MARKER = ["-----BEGIN", "CERTIFICATE-----"].join(" ");
const PUBLIC_CA_END_MARKER = ["-----END", "CERTIFICATE-----"].join(" ");
const PUBLIC_CA_BASE64_FIXTURE = [
  "MIIDKzCCAhOgAwIBAgIUUBF53AR+lMCChD93qz2oT55BVmYwDQYJKoZIhvcNAQEL",
  "BQAwHTEbMBkGA1UEAwwSQ0FJLTI0MTEgVGVzdCBSb290MB4XDTI2MTAwNTE4MTEz",
  "NloXDTM2MTAwMjE4MTEzNlowHTEbMBkGA1UEAwwSQ0FJLTI0MTEgVGVzdCBSb290",
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAoMmmBlOxS8W/1TSQJMAX",
  "gFgwuHsnP5ljk1UD6SG//EjhSaNidW/yoGdbpGS+I+hbba2K+XMh3Lq1B0izcwnU",
  "lTL7I+QbLgP4rQ5pGQRcosQMjOQNoFlgDqMdamw/v8CJdffefzz/n2R4Vhhremtb",
  "0yWlGI3OXIfeQEY8esBd6QlWrgnqX+2AHkPRuQ6/O/6Rj7VOISP5nzCyyKw4UI5v",
  "WZSeSxIx3e/g63ujimmWCqFBRZ/tqeCIRkaZhHUDvlBA7MeHoHJqebt0hBTktv3B",
  "5FOre3Mc/Gl3ETKOCU8/jsQ+xI3jAU9cg5fhbJ7XPDA5WUSJTwyhbpaFaLH97gsF",
  "4wIDAQABo2MwYTAdBgNVHQ4EFgQUHFd5PTYuiaZ4CPeDrFtlGS2zZrIwHwYDVR0j",
  "BBgwFoAUHFd5PTYuiaZ4CPeDrFtlGS2zZrIwDwYDVR0TAQH/BAUwAwEB/zAOBgNV",
  "HQ8BAf8EBAMCAQYwDQYJKoZIhvcNAQELBQADggEBADv2cJpMuvWVxvl6KoKwvygY",
  "3x8JembxOl1al8E7hASJtC5rvtd4kbT/ozsxnYA7OT9IV144qda+2Whi5yb0wL1m",
  "ttfJLEG+b6bkiKjTWNnGLhMX81OTj/5xzO2bigE016UcbsPlt0ffkhgIyuFgVLhs",
  "8H26SBYhIdyoieMi8mU9M34G7o5EoFf6mWzvDWPM6D7O6EFwtJgeg3T+F5jahCkl",
  "z0FCGagnkD8BA+X1jS2KfOwlmHaJOCOed7eAQ1rt9Kwq7POwqlwnRtVeWVwCIHmc",
  "g5HZ6+KwocRk9YsCy7f80PiK4yc2QXumddMDeotuoMXefjh1a4R4nZWfdDJMTC8=",
];
const PUBLIC_CA_FIXTURE = [
  PUBLIC_CA_BEGIN_MARKER,
  ...PUBLIC_CA_BASE64_FIXTURE,
  PUBLIC_CA_END_MARKER,
  "",
].join("\n");
const PRIVATE_KEY_BUNDLE_FIXTURE = [
  PUBLIC_CA_FIXTURE.trimEnd(),
  PRIVATE_KEY_BEGIN_MARKER,
  "PRIVATE-KEY-FIXTURE",
  PRIVATE_KEY_END_MARKER,
  PUBLIC_CA_END_MARKER,
  "",
].join("\n");
const SECRET_SENTINEL = "bootstrap-token-must-not-appear";
const TEAMCLAUDE_CONFIG_FIXTURE = JSON.stringify({ accounts: [{ type: "oauth", accessToken: SECRET_SENTINEL }] });
const BOOTSTRAP_TOKEN_FIXTURE = "fixture_" + "A".repeat(35);
const BOOTSTRAP_BANNER_FIXTURE = [
  "============================================",
  "  Dashboard bootstrap token (first-run):",
  `  ${BOOTSTRAP_TOKEN_FIXTURE}`,
  "",
  "  Use this token for initial remote setup.",
  "  It is shared across replicas and stays",
  "  valid until a password is set.",
  "============================================",
].join("\n");

type FakeContainer = {
  containerId: string;
  name: string;
  image: string;
  /** The image Docker resolved for the container; when absent, the pin that `image` names. */
  imageId?: string;
  restart: string;
  ports: Record<string, { HostIp: string; HostPort: string }[]>;
  networkMode: string;
  effectivePorts: Record<string, { HostIp: string; HostPort: string }[] | null> | null;
  volume: string;
  mountPath: string;
  volumeReadOnly: boolean;
  running: boolean;
  restarting: boolean;
  /** Docker's word for the state; absent means one that says nothing more than the two above. */
  status?: string;
  /** How the last run ended, as `container inspect` reports it. */
  exitCode?: number;
  outOfMemory?: boolean;
  startedAt?: string;
  command: readonly string[] | null;
  entrypoint: readonly string[] | null;
  extraMounts?: readonly Readonly<{ Type: string; Name?: string; Destination: string; RW: boolean }>[];
  tmpfs?: Record<string, string>;
};

const MOVE_ACCOUNTS = [{ name: "private-account-one", status: "active" }, { name: "private-account-two", status: "active", disabled: true }];
const TEAMCLAUDE_SERVING_STATUS = JSON.stringify({ accounts: [{ status: "active" }] });
const TEAMCLAUDE_REJECTED_STATUS = JSON.stringify({ accounts: [{ status: "error" }, { status: "active", disabled: true }] });
const GEMINI_IMAGE = MODEL_GATEWAY_IMAGES.gemini.repoDigest;
class FakeDockerAdapter implements ModelGatewayDockerAdapter {
  public readonly calls: Array<Readonly<{ argumentsList: readonly string[]; outputMode: DockerOutputMode }>> = [];
  public readonly containers = new Map<string, FakeContainer>();
  public readonly volumes = new Set<string>();
  public readonly volumeLabels = new Map<string, string>();
  public volumeInspectFailure: DockerCommandResult | undefined;
  public dockerInfoExitCode = 0;
  public imageInspectionFailure: DockerCommandResult | undefined;
  public readonly imageDigestInspections = new Map<string, DockerCommandResult | Error>();
  public readonly missingImages = new Set<string>();
  /** Images built by hand, by ID: their entrypoint, command and digests as `image inspect` prints them. */
  public readonly builtImages = new Map<string, string>();
  public pullFailure: DockerCommandResult | Error | undefined;
  public readonly restartUpdateResults = new Map<string, DockerCommandResult | Error>();
  /** How `image inspect --format {{.Id}}` answers per image: its stdout, a whole result, or a throw; an image not listed gets a fixed ID made from its name. */
  public readonly imageIds = new Map<string, string | DockerCommandResult | Error>();
  public malformedContainerInspection = false;
  public readonly labelled = new Set<string>();
  public healthStatus = "healthy";
  public healthStatuses: string[] = [];
  public healthInspectExitCode = 0;
  public healthInspectOutput: string | undefined;
  public caFileExists = false;
  public caFileMode = "644";
  public caContentsAtNodeRead: string | undefined;
  public nodeExitCode = 0;
  public caReadCount = 0;
  public execExitCode = 0;
  public accountFileExists = true;
  public accountConfig = TEAMCLAUDE_CONFIG_FIXTURE;
  public appendLoginAccount = false;
  public quotaConfig: Record<string, unknown> = {};
  public prepareExitCode = 0;
  public bootstrapLog = BOOTSTRAP_BANNER_FIXTURE;
  public bootstrapReads: DockerCommandResult[] = [];
  public sessionState: unknown = { bootstrapRequired: true, localPasswordConfigured: false };
  public sessionReads: unknown[] = [];
  public sessionCalls: string[] = [];
  public passwordSetOnConfirmation = true;
  /** The passwords codex-lb holds, by the login they belong to. */
  public readonly codexPasswords = new Map<string, string>();
  /** Answers of codex-lb's login setup that come before the ones its passwords give; an error is a stop at that point. */
  public readonly codexLoginAnswers: (Readonly<Record<string, unknown>> | Error)[] = [];
  public codexLoginSetups = 0;
  /** When set, the account script's own query runs against these rows. */
  public codexAccountStatuses?: readonly string[];
  public codexPresence: DockerCommandResult | Error = { exitCode: 0, stdout: "1\n" };
  public loginResult: DockerCommandResult | Error = { exitCode: 0, stdout: "" };
  public teamClaudeStatus = TEAMCLAUDE_SERVING_STATUS;
  public reportUnpublishedTeamClaudeExposure = false;
  public readonly containerLabels = new Map<string, string>();
  /** A container's Docker health; absent means the shared health status. */
  public healthOf: ((containerId: string) => string | undefined) | undefined;
  public accountsOf: (containerId: string) => readonly Readonly<{ name: string; status: string; disabled?: boolean; type?: string }>[] | undefined = () => MOVE_ACCOUNTS;
  public readonly draining = new Set<string>();
  /** What a stop leaves of a container, by name; absent means a clean end. */
  public readonly endings = new Map<string, Partial<FakeContainer>>();
  public syncWsl: () => Promise<DockerCommandResult | undefined> = () => Promise.resolve(undefined);

  public run(argumentsList: readonly string[], outputMode: DockerOutputMode = "capture"): Promise<DockerCommandResult> {
    this.calls.push({ argumentsList: [...argumentsList], outputMode });
    const [command, subcommand] = argumentsList;
    try {
      switch (command) {
        case "info": return Promise.resolve({ exitCode: this.dockerInfoExitCode, stdout: this.dockerInfoExitCode === 0 ? "27.0\n" : "" });
        case "image": return Promise.resolve(this.inspectImage(argumentsList));
        case "pull": {
          if (this.pullFailure instanceof Error) throw this.pullFailure;
          if (this.pullFailure !== undefined) return Promise.resolve(this.pullFailure);
          this.missingImages.delete(argumentsList[1]!);
          return Promise.resolve({ exitCode: 0, stdout: "Pulled" });
        }
        case "container": return Promise.resolve(this.runContainerCommand(subcommand, argumentsList));
        case "volume": return Promise.resolve(this.runVolumeCommand(subcommand, argumentsList));
        case "create": case "run": return argumentsList.some((argument) => argument.includes("atomicConfigUpdate"))
          ? this.prepareVolume(argumentsList) : Promise.resolve(this.createContainer(argumentsList));
        case "exec": return Promise.resolve(this.runExec(argumentsList));
        case "logs": return Promise.resolve(this.bootstrapReads.shift() ?? { exitCode: 0, stdout: this.bootstrapLog });
        default: return Promise.resolve({ exitCode: 2, stdout: "" });
      }
    } catch (error) { return Promise.reject(error instanceof Error ? error : new Error(String(error))); }
  }

  public hostPath(path: string): Promise<string> { return Promise.resolve(path); }

  /** codex-lb's login setup: it sets each missing password as codex-lb would, and answers with states only. A field, so the recording wrapper changes this object. */
  public runWithInput = async (argumentsList: readonly string[], input: (signal: AbortSignal) => Promise<string>, signal = new AbortController().signal,
    output: (chunk: string, stream: "stdout" | "stderr") => void = () => undefined): Promise<DockerCommandResult> => {
    this.calls.push({ argumentsList: [...argumentsList], outputMode: "capture" });
    const given = JSON.parse(await input(signal)) as Partial<Record<"check" | "admin" | "operator" | "guest", { password: string }>> & { missing: readonly ("operator" | "guest")[] };
    if (given.admin !== undefined) this.codexLoginSetups += 1;
    const answer = this.codexLoginAnswers.shift();
    if (answer instanceof Error) throw answer;
    const state = (who: "admin" | "operator" | "guest") => {
      if (!this.codexPasswords.has(who)) this.codexPasswords.set(who, given[who]!.password);
      return this.codexPasswords.get(who) === given[who]!.password ? "ok" : "refused";
    };
    const said = new Map<string, unknown>(Object.entries(answer ?? {}));
    if (answer === undefined && given.check !== undefined) said.set("operator", this.codexPasswords.get("operator") === given.check.password ? "ok" : "refused");
    if (answer === undefined && given.admin !== undefined) said.set("admin", state("admin"));
    const holds = (who: "operator" | "guest") => this.codexPasswords.get(who) === given[who]!.password ? "ok" : "refused";
    if (answer === undefined && given.admin !== undefined) for (const who of given.missing) said.set(who, said.get("admin") === "ok" ? state(who) : holds(who));
    if (this.codexPasswords.has("admin")) this.sessionState = { bootstrapRequired: false, localPasswordConfigured: true };
    output(JSON.stringify(Object.fromEntries(said)), "stdout");
    return { exitCode: 0, stdout: "" };
  };

  private inspectImage(argumentsList: readonly string[]): DockerCommandResult {
    if (this.imageInspectionFailure !== undefined) return this.imageInspectionFailure;
    if (this.missingImages.has(argumentsList.at(-1)!)) return { exitCode: 1, stdout: "", stderr: `Error response from daemon: No such image: ${argumentsList.at(-1)}` };
    if (argumentsList.includes("{{.Id}}")) {
      const answer = this.imageIds.get(argumentsList.at(-1)!) ?? fixtureImageId(argumentsList.at(-1)!);
      if (answer instanceof Error) throw answer;
      return typeof answer === "string" ? { exitCode: 0, stdout: `${answer}\n` } : answer;
    }
    const named = argumentsList.at(-1)!;
    const built = this.builtImages.get(named);
    if (built !== undefined) return { exitCode: 0, stdout: built };
    const known = Object.values(MODEL_GATEWAY_IMAGES).flatMap((pin) => [pin, ...pin.earlier]);
    const image = known.flatMap((pin) => [pin.reference, pin.repoDigest]).find((pin) => named === pin || named === fixtureImageId(pin));
    const digests = this.imageDigestInspections.get(image ?? named)
      ?? { exitCode: 0, stdout: JSON.stringify([known.find((pin) => pin.reference === image || pin.repoDigest === image)?.repoDigest]) };
    if (digests instanceof Error) throw digests;
    if (argumentsList.includes("{{json .RepoDigests}}")) return digests;
    const repository = image?.split(/[:@]/u)[0];
    const defaults = repository === TEAMCLAUDE_IMAGE.split(":")[0] ? '["docker-entrypoint.sh","teamclaude"]|["server","--headless"]'
      : repository === CODEX_LB_IMAGE.split(":")[0] ? '["/app/scripts/docker-entrypoint.sh"]|null' : repository === GEMINI_IMAGE.split("@")[0] ? 'null|["./CLIProxyAPI"]' : undefined;
    return defaults === undefined ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: `${defaults}|${digests.stdout}` };
  }

  private runContainerCommand(subcommand: string | undefined, argumentsList: readonly string[]): DockerCommandResult {
    switch (subcommand) {
      case "ls": return this.listContainers(argumentsList);
      case "inspect": return this.inspectContainer(argumentsList);
      case "update": {
        const [, , flag, policy, id] = argumentsList;
        if (argumentsList.length !== 5 || flag !== "--restart" || !policy || !id) return { exitCode: 2, stdout: "" };
        const container = [...this.containers.values()].find(candidate => candidate.containerId === id);
        if (container === undefined) return { exitCode: 1, stdout: "" };
        const result = this.restartUpdateResults.get(id);
        if (result instanceof Error) throw result;
        if (result !== undefined) return result;
        container.restart = policy;
        return { exitCode: 0, stdout: "" };
      }
      case "start": return this.startContainer(argumentsList);
      case "stop": return this.stopContainer(argumentsList);
      case "rename": return this.renameContainer(argumentsList);
      case "rm": return this.removeContainer(argumentsList);
      default: return { exitCode: 2, stdout: "" };
    }
  }

  private runVolumeCommand(subcommand: string | undefined, argumentsList: readonly string[]): DockerCommandResult {
    switch (subcommand) {
      case "ls": return this.listVolumes(argumentsList);
      case "rm": return this.removeVolume(argumentsList[2] ?? "");
      case "create": {
        const name = argumentsList[2] ?? "";
        this.volumes.add(name);
        const label = argumentsList[argumentsList.indexOf("--label") + 1];
        if (argumentsList.includes("--label") && label !== undefined) this.volumeLabels.set(name, label);
        return { exitCode: 0, stdout: "" };
      }
      case "inspect": {
        if (this.volumeInspectFailure !== undefined) return this.volumeInspectFailure;
        const [key = "", value = ""] = (this.volumeLabels.get(argumentsList.at(-1) ?? "") ?? "=").split("=");
        return { exitCode: 0, stdout: argumentsList.includes(`{{index .Labels "${key}"}}`) ? `${value}\n` : "\n" };
      }
      default: return { exitCode: 2, stdout: "" };
    }
  }

  // Docker refuses to remove a volume that is missing or mounted by any container.
  private removeVolume(name: string): DockerCommandResult {
    if (!this.volumes.has(name) || [...this.containers.values()].some((container) => container.volume === name)) return { exitCode: 1, stdout: "" };
    this.volumes.delete(name);
    this.volumeLabels.delete(name);
    return { exitCode: 0, stdout: "" };
  }

  private startContainer(argumentsList: readonly string[]): DockerCommandResult {
    const containers = argumentsList.slice(2).map((id) => this.findContainer(id));
    for (const container of containers) {
      if (container === undefined) continue;
      container.running = true;
      container.effectivePorts = structuredClone(container.ports);
      delete container.exitCode;
      delete container.outOfMemory;
    }
    return { exitCode: containers.includes(undefined) ? 1 : 0, stdout: "" };
  }

  private stopContainer(argumentsList: readonly string[]): DockerCommandResult {
    const containers = argumentsList.slice(2).filter((argument, index, rest) => argument !== "--time" && rest[index - 1] !== "--time").map((id) => this.findContainer(id));
    for (const container of containers) if (container !== undefined) Object.assign(container, { running: false, restarting: false, exitCode: 0 }, this.endings.get(container.name));
    return { exitCode: containers.includes(undefined) ? 1 : 0, stdout: "" };
  }

  private removeContainer(argumentsList: readonly string[]): DockerCommandResult {
    const name = argumentsList.at(-1) ?? "";
    const matched = [...this.containers.entries()].find(([, container]) => container.name === name || container.containerId === name);
    if (matched !== undefined) this.containers.delete(matched[0]);
    return { exitCode: 0, stdout: "" };
  }

  private labelMoved(argumentsList: readonly string[], name: string): boolean {
    const moved = argumentsList.find((argument) => argument.startsWith("cairn.move="));
    if (moved === undefined) return true;
    if (this.containers.has(name)) return false;
    this.containerLabels.set(fakeContainerId(name), moved);
    return true;
  }

  private renameContainer(argumentsList: readonly string[]): DockerCommandResult {
    const container = this.findContainer(argumentsList[2] ?? "");
    const name = argumentsList[3] ?? "";
    if (container === undefined || this.containers.has(name)) return { exitCode: 1, stdout: "" };
    this.containers.delete(container.name);
    this.containers.set(name, Object.assign(container, { name }));
    return { exitCode: 0, stdout: "" };
  }

  private findContainer(identifier: string): FakeContainer | undefined {
    return this.containers.get(identifier) ?? [...this.containers.values()].find((container) => container.containerId === identifier);
  }

  private listContainers(argumentsList: readonly string[]): DockerCommandResult {
    const filter = argumentsList[argumentsList.indexOf("--filter") + 1] ?? "";
    if (filter.startsWith("volume=")) {
      const users = [...this.containers.values()].filter((container) => `volume=${container.volume}` === filter
        && (argumentsList.includes("--all") || container.running || container.restarting));
      return { exitCode: 0, stdout: users.map((container) => `${container.name}\n`).join("") };
    }
    if (filter.startsWith("id=") || filter.startsWith("label=")) {
      const found = [...this.containers.values()].filter((entry) => filter.startsWith("id=") ? `id=${entry.containerId}` === filter
        : `label=${this.containerLabels.get(entry.containerId)}` === filter);
      const format = argumentsList[argumentsList.indexOf("--format") + 1];
      if (argumentsList.includes("--format") && format !== "{{.Names}}" && format !== "{{.ID}}") return { exitCode: 1, stdout: "" };
      return { exitCode: 0, stdout: found.map((entry) => `${format === "{{.Names}}" ? entry.name : entry.containerId}\n`).join("") };
    }
    const expectedName = filter.replace(/^name=\^\/?/u, "").replace(/\$$/u, "");
    const container = this.containers.get(expectedName);
    return { exitCode: 0, stdout: container === undefined ? "" : `${container.name}\n` };
  }

  private inspectState(container: FakeContainer): DockerCommandResult {
    const status = container.restarting ? "restarting" : container.running ? "running" : "exited";
    return { exitCode: 0, stdout: [container.containerId, `/${container.name}`, container.restart, status, container.exitCode ?? 0, container.outOfMemory ?? false, [...(container.extraMounts ?? []).flatMap((mount) => "Name" in mount ? [mount.Name] : []), container.volume, ""].join(" ")].join("|") };
  }

  private inspectContainer(argumentsList: readonly string[]): DockerCommandResult {
    const name = argumentsList[argumentsList.length - 1] ?? "";
    const container = this.findContainer(name);
    if (container === undefined) return { exitCode: 1, stdout: "" };
    const format = argumentsList[argumentsList.indexOf("--format") + 1] ?? "";
    if (format.includes(".State.Health.Status")) {
      const status = this.healthOf?.(container.containerId) ?? this.healthStatuses.shift() ?? this.healthStatus;
      return { exitCode: this.healthInspectExitCode, stdout: this.healthInspectOutput ?? `true|${status}` };
    }
    if (this.malformedContainerInspection) return { exitCode: 0, stdout: "not-a-container-inspection" };
    if (format === "{{.Id}} {{.Config.Image}}") return { exitCode: 0, stdout: `${container.containerId} ${container.image}\n` };
    if (format.includes(".State.ExitCode")) return this.inspectState(container);
    if (format.includes(".State.StartedAt")) return { exitCode: 0, stdout: `0|${container.startedAt ?? "first"}\n` };
    if (format.includes(".Config.Labels")) return { exitCode: 0, stdout: `${container.containerId} ${this.labelled.has(container.name) ? "1" : ""}\n` };
    // Docker leaves an empty Tmpfs out of its answer, and a template that names it then fails.
    if (format.includes(".HostConfig.Tmpfs") && container.tmpfs === undefined) return { exitCode: 1, stdout: "" };
    const effectivePorts = JSON.stringify(container.effectivePorts);
    const mounts = [
      { Type: "volume", Name: container.volume, Destination: container.mountPath, RW: !container.volumeReadOnly },
      ...(container.extraMounts ?? []),
    ];
    const inspectionFormat = argumentsList[argumentsList.indexOf("--format") + 1] ?? "";
    const mountSettings = inspectionFormat.includes("json .Mounts") ? JSON.stringify(mounts) : `${container.volume}:${container.mountPath},`;
    const inspectedValues = [
      ...(inspectionFormat.includes(".Id") ? [container.containerId] : []),
      container.image,
      container.restart,
      container.networkMode,
      effectivePorts,
      mountSettings,
      String(container.running), String(container.restarting), JSON.stringify(container.command), JSON.stringify(container.entrypoint),
      ...(inspectionFormat.includes(".HostConfig.PortBindings") ? [JSON.stringify(container.ports)] : []),
      ...(inspectionFormat.includes("{{.Image}}") ? [container.imageId ?? fixtureImageId(container.image)] : []),
      ...(inspectionFormat.includes("Tmpfs") ? [JSON.stringify(container.tmpfs ?? null)] : []),
      ...(inspectionFormat.includes(".State.Status") ? [container.status ?? "running"] : []),
    ].join("|");
    return { exitCode: 0, stdout: inspectedValues };
  }

  private readCodexAccounts(script: string): DockerCommandResult {
    if (this.codexAccountStatuses !== undefined) return runAccountQuery(script, this.codexAccountStatuses);
    if (this.codexPresence instanceof Error) throw this.codexPresence;
    return this.codexPresence;
  }

  private runExec(argumentsList: readonly string[]): DockerCommandResult {
    if (argumentsList.includes("python3")) return this.readCodexAccounts(argumentsList.at(-1)!);
    if (argumentsList.includes("login")) {
      if (this.loginResult instanceof Error) throw this.loginResult;
      if (this.loginResult.exitCode === 0) {
        this.accountFileExists = true;
        const signedIn = JSON.parse(TEAMCLAUDE_CONFIG_FIXTURE) as { accounts: FakeRow[] };
        this.accountConfig = this.appendLoginAccount
          ? JSON.stringify({ accounts: [...accountRows(this), ...signedIn.accounts] })
          : TEAMCLAUDE_CONFIG_FIXTURE;
        this.teamClaudeStatus = TEAMCLAUDE_SERVING_STATUS;
      }
      return this.loginResult;
    }
    if (argumentsList.at(-2)?.includes("/teamclaude/")) return this.controlTeamClaude(argumentsList[3]!, argumentsList.at(-1)!);
    if (argumentsList.includes("node")) {
      const script = argumentsList.at(-1)!;
      if (!script.includes("/data/teamclaude.json")) return this.exportCaWithNode();
      let stdout = "";
      const contents = Buffer.from(this.accountConfig);
      runInNewContext(script, { Buffer, require: () => ({
        constants: { O_RDONLY: 0, O_NONBLOCK: 0 },
        openSync: () => { if (!this.accountFileExists) throw Object.assign(new Error(SECRET_SENTINEL), { code: "ENOENT" }); return 1; },
        fstatSync: () => ({ isFile: () => true, size: contents.length }),
        readSync: (_descriptor: number, target: Buffer, offset: number, length: number, position: number) => contents.copy(target, offset, position, position + length),
        closeSync: () => undefined,
      }), process: { stdout: { write: (value: string) => { stdout += value; } } } });
      return { exitCode: 0, stdout };
    }
    if (argumentsList.at(-2) === "status") return { exitCode: 0, stdout: this.teamClaudeStatus };
    if (argumentsList.includes("test")) return this.inspectTestPath(argumentsList);
    if (argumentsList.includes("stat")) return this.inspectCaMode();
    if (argumentsList.at(-2) === "teamclaude" && argumentsList.at(-1) === "env") {
      this.caFileExists = true;
      return { exitCode: this.execExitCode, stdout: SECRET_SENTINEL };
    }
    return { exitCode: this.execExitCode, stdout: SECRET_SENTINEL };
  }

  private controlTeamClaude(id: string, operation: string): DockerCommandResult {
    if (this.findContainer(id)?.running !== true) return { exitCode: 1, stdout: "" };
    if (operation === "drain") this.draining.add(id);
    if (operation === "undrain") this.draining.delete(id);
    const accounts = this.accountsOf(id);
    // The script in the container exits 2 when TeamClaude gives no list.
    if (operation === "status" && accounts === undefined) return { exitCode: 2, stdout: "" };
    return { exitCode: 0, stdout: JSON.stringify(operation === "status" ? { draining: this.draining.has(id), inFlight: 0,
      accounts: accounts!.map(({ name, status, disabled, type }) => ({ name, state: status, type: type ?? "oauth", disabled: disabled === true })) } : { ok: true }) };
  }

  /** Runs the prepare script on the account file, as TeamClaude's own config writer would. */
  private async prepareVolume(argumentsList: readonly string[]): Promise<DockerCommandResult> {
    if (this.prepareExitCode !== 0) return { exitCode: this.prepareExitCode, stdout: "" };
    const script = argumentsList.findIndex((argument) => argument.includes("atomicConfigUpdate"));
    let stdout = "[teamclaude] starting\n";
    const update = (change: (config: Record<string, unknown>) => void) => {
      const accounts = this.accountFileExists ? (JSON.parse(this.accountConfig) as { accounts: unknown[] }).accounts : [];
      const config = Object.assign(this.quotaConfig, { accounts });
      change(config);
      this.accountConfig = JSON.stringify({ accounts: config.accounts });
      this.accountFileExists = true;
      delete (this.quotaConfig as { accounts?: unknown }).accounts;
    };
    // The argument list of node -e has no script name.
    runInNewContext(argumentsList[script]!, { process: { argv: ["node", ...argumentsList.slice(script + 1)], stdout: { write: (value: string) => { stdout += value; } } },
      setTimeout: () => 0, clearTimeout: () => undefined, require: () => ({ atomicConfigUpdate: update }) });
    // The script prints once its config write has settled.
    await new Promise((resolve) => { setImmediate(resolve); });
    return { exitCode: 0, stdout };
  }

  private exportCaWithNode(): DockerCommandResult {
    this.caReadCount += 1;
    if (this.nodeExitCode !== 0) return { exitCode: this.nodeExitCode, stdout: SECRET_SENTINEL };
    const exportOutput = fakeContainerCertificateExport(this.caContentsAtNodeRead ?? PUBLIC_CA_FIXTURE);
    return exportOutput === undefined ? { exitCode: 2, stdout: "" } : { exitCode: 0, stdout: exportOutput };
  }

  private inspectTestPath(argumentsList: readonly string[]): DockerCommandResult {
    const path = argumentsList.at(-1);
    const exists = path === "/data/teamclaude.json" ? this.accountFileExists : this.caFileExists;
    return { exitCode: exists ? 0 : 1, stdout: SECRET_SENTINEL };
  }

  private inspectCaMode(): DockerCommandResult {
    return { exitCode: this.caFileExists ? 0 : 1, stdout: `${this.caFileMode}\n` };
  }

  private listVolumes(argumentsList: readonly string[]): DockerCommandResult {
    const filter = argumentsList[argumentsList.indexOf("--filter") + 1] ?? "";
    const expectedName = filter.replace(/^name=\^/u, "").replace(/\$$/u, "");
    return { exitCode: 0, stdout: this.volumes.has(expectedName) ? `${expectedName}\n` : "" };
  }

  private createContainer(argumentsList: readonly string[]): DockerCommandResult {
    const name = argumentsList[argumentsList.indexOf("--name") + 1] ?? "";
    const restart = argumentsList[argumentsList.indexOf("--restart") + 1] ?? "";
    const entrypointIndex = argumentsList.indexOf("--entrypoint");
    const entrypoint = entrypointIndex < 0 ? null : [argumentsList[entrypointIndex + 1] ?? ""];
    const volume = argumentsList[argumentsList.indexOf("--volume") + 1] ?? "";
    const [volumeName, mountPath, mode] = volume.split(":");
    const ports = publishedPorts(argumentsList);
    const known = Object.values(MODEL_GATEWAY_IMAGES).flatMap((pin) => [pin, ...pin.earlier].flatMap((entry) => [entry.reference, entry.repoDigest]));
    const imageIndex = argumentsList.findIndex((argument) => known.includes(argument));
    const image = argumentsList[imageIndex] ?? "";
    const repository = image.split(/[:@]/u)[0];
    const explicitCommand = imageIndex < 0 ? [] : argumentsList.slice(imageIndex + 1);
    const command = explicitCommand.length > 0 ? explicitCommand
      : repository === CODEX_LB_IMAGE.split(":")[0] ? null : ["server", "--headless"];
    const effectiveEntrypoint = entrypointIndex < 0
      ? repository === TEAMCLAUDE_IMAGE.split(":")[0] ? ["docker-entrypoint.sh", "teamclaude"]
        : repository === CODEX_LB_IMAGE.split(":")[0] ? ["/app/scripts/docker-entrypoint.sh"] : null
      : entrypoint;
    const tmpfs = argumentsList.flatMap((argument, index) => argument === "--tmpfs" ? [argumentsList[index + 1]!.split(":") as [string, string]] : []);
    this.volumes.add(volumeName ?? "");
    const effectivePorts: NonNullable<FakeContainer["effectivePorts"]> = { ...ports };
    if (this.reportUnpublishedTeamClaudeExposure && image === TEAMCLAUDE_IMAGE && ports["3456/tcp"] === undefined) {
      effectivePorts["3456/tcp"] = null;
    }
    if (!this.labelMoved(argumentsList, name)) return { exitCode: 125, stdout: "" };
    this.containers.set(name, { containerId: fakeContainerId(name), name, image, restart, ports, networkMode: "bridge", effectivePorts,
      volume: volumeName ?? "", mountPath: mountPath ?? "", volumeReadOnly: mode === "ro",
      running: argumentsList[0] === "run", restarting: false, command, entrypoint: effectiveEntrypoint,
      ...(tmpfs.length > 0 ? { tmpfs: Object.fromEntries(tmpfs) } : {}) });
    if (argumentsList.includes("--label")) this.labelled.add(name);
    return { exitCode: 0, stdout: fakeContainerId(name) };
  }
}

function publishedPorts(argumentsList: readonly string[]): FakeContainer["ports"] {
  const ports: FakeContainer["ports"] = {};
  for (let index = 0; index < argumentsList.length; index += 1) {
    if (argumentsList[index] !== "--publish") continue;
    const [hostIp, hostPort, containerPort] = (argumentsList[index + 1] ?? "").split(":");
    if (hostIp === undefined || hostPort === undefined || containerPort === undefined) continue;
    ports[`${containerPort}/tcp`] = [{ HostIp: hostIp, HostPort: hostPort }];
  }
  return ports;
}

function fakeContainerCertificateExport(sourceText: string): string | undefined {
  const certificatePattern = new RegExp(
    ["-----BEGIN", "CERTIFICATE-----"].join(" ") + "\\r?\\n([A-Za-z0-9+/=\\r\\n]+?)"
      + ["-----END", "CERTIFICATE-----"].join(" ") + "\\r?\\n?", "y");
  const normalizedCertificates: string[] = [];
  let offset = 0;
  while (offset < sourceText.length) {
    certificatePattern.lastIndex = offset;
    const match = certificatePattern.exec(sourceText);
    if (match === null || match.index !== offset) return undefined;
    const encodedDer = match[1]?.replace(/\r?\n/gu, "") ?? "";
    const der = Buffer.from(encodedDer, "base64");
    if (encodedDer.length === 0 || der.toString("base64") !== encodedDer) return undefined;
    try {
      const certificate = new X509Certificate(der);
      if (!certificate.raw.equals(der)) return undefined;
      normalizedCertificates.push(certificate.toString().replace(/\r?\n$/u, ""));
    } catch {
      return undefined;
    }
    offset = certificatePattern.lastIndex;
  }
  return normalizedCertificates.length === 0 ? undefined : `${normalizedCertificates.join("\n")}\n`;
}

/** A pin has one ID however its container was started: by tag, or by tag and digest. */
const fixtureImageId = (image: string) => {
  const pin = image.includes(":") && image.includes("@") && image.indexOf(":") < image.indexOf("@") ? image.slice(0, image.indexOf("@")) : image;
  return `sha256:${createHash("sha256").update(pin).digest("hex")}`;
};

async function withTemporaryDirectory(action: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "cairn-model-gateway-test-"));
  try { await action(directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

function installModelGateway(inputs: Parameters<typeof installModelGatewayProduction>[0], adapter = inputs.adapter as FakeDockerAdapter): Promise<string | undefined> {
  const output: string[] = [];
  const confirm = (callback: (() => Promise<boolean>) | undefined) => callback === undefined ? undefined : async () => {
    const result = await callback();
    if (result && adapter.passwordSetOnConfirmation) adapter.sessionState = { bootstrapRequired: false, localPasswordConfigured: true };
    return result;
  };
  return installModelGatewayProduction({ ...(inputs.record.agentKinds === undefined ? {} : { balancers: inputs.record.agentKinds }), ...inputs,
    loginPrompt: inputs.loginPrompt ?? (() => Promise.resolve("no")),
    print: (line) => { output.push(line); inputs.print(line); },
    dashboardSessionTransport: (url: URL) => {
      adapter.sessionCalls.push(url.href);
      const state = adapter.sessionReads.length > 0 ? adapter.sessionReads.shift() : adapter.sessionState;
      if (state instanceof Error) return Promise.reject(state);
      return Promise.resolve(state);
    },
    ...(inputs.confirmCodexLogin === undefined ? {} : { confirmCodexLogin: confirm(inputs.confirmCodexLogin)! }),
    ...(inputs.confirmExistingCodexLogin === undefined ? {} : { confirmExistingCodexLogin: confirm(inputs.confirmExistingCodexLogin)! }),
  }).then((problem) => {
    // A run that left a kind alone ends with the line that names it instead.
    assert.equal(output.filter((line) => line === "Gateway sign-in complete." || line.startsWith("Ready: ")).length, problem === undefined ? 1 : 0);
    return problem;
  }, (error: unknown) => {
    assert.equal(output.includes("Gateway sign-in complete."), false);
    throw error;
  });
}

function emptyRecord(): InstallRecord {
  return { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null, agentKinds: ["claude", "codex"] };
}

void test("company HTTPS and private HTTP URLs are accepted and unsafe URLs are refused", () => {
  const publicHost = ["example", "com"].join(".");
  const privateHosts = ["127.0.0.1", "localhost", DOCKER_DESKTOP_HOST, [10, 0, 0, 2].join("."), [192, 168, 0, 2].join("."), "[::1]"];
  const refused = [publicHost, [8, 8, 8, 8].join("."), ["localhost", "evil", "com"].join("."),
    "user:password@localhost", "localhost?query=yes", "localhost#fragment"];
  for (const [value, expected] of [[`https://${publicHost}`, `https://${publicHost}`], ["http://2130706433", "http://127.0.0.1"],
    ...privateHosts.map(host => [`http://${host}`, `http://${host}`] as const), ...refused.map(host => [`http://${host}`, undefined] as const)] as const) {
    assert.equal(companyUrl(value), expected, value);
  }
});

void test("a company Claude account satisfies setup and reloads a running gateway", async () => withTemporaryDirectory(async directory => {
  const account = { name: "fixture-company", upstream: "http://127.0.0.1:4141", order: 200, apiKey: "fixture-company-key",
    modelMap: { "claude-haiku-4-5-20251001": "claude-haiku-4-5", "claude-sonnet-4-5-20250929": "claude-sonnet-4-5" } };
  const fields = [["Account name [company]: ", account.name], ["Anthropic base URL before /v1/messages: ", account.upstream],
    ["Claude-to-company model map (JSON, optional): ", JSON.stringify(account.modelMap)], ["Priority (first, last or integer) [last]: ", "200"]];
  const prompts = [["Also sign in to Claude? [Y/n] ", "no"], fields[0]!, [fields[1]![0], "not a URL"], ...fields.slice(1), ...fields];
  const gateway = expectedContainer(MODEL_GATEWAY_CONTAINER_NAMES.claude, TEAMCLAUDE_IMAGE, "teamclaude-data", "/data", [{ hostPort: 3456, containerPort: 3456 }]);
  gateway.restarting = true;
  const targets = [fakeContainerId(`${gateway.name}-login`), gateway.containerId];
  const keys = ["", "   ", account.apiKey, "fixture\u0001key", account.apiKey];
  const adapter = Object.assign(new FakeDockerAdapter(), { accountFileExists: false, async runWithInput(args: readonly string[], send: (signal: AbortSignal) => Promise<string>, signal = new AbortController().signal) {
    const target = targets.shift();
    assert.deepEqual(args.slice(0, 6), ["exec", "--user", "1000:1000", "-i", target, "node"]);
    assert.equal(args.at(-2), targets.length ? "save" : "reload");
    if (targets.length) assert.deepEqual([gateway.running, gateway.restarting], [false, false]);
    assert.equal(args.some(argument => argument.includes(account.apiKey)), false);
    assert.deepEqual(JSON.parse(await send(signal)), account);
    Object.assign(adapter, { accountFileExists: true, accountConfig: JSON.stringify({ accounts: [{ ...account, type: "apikey" }] }) });
    return { exitCode: 0, stdout: "" };
  } });
  adapter.containers.set(gateway.name, gateway);
  adapter.volumes.add(gateway.volume);
  const record: InstallRecord = { ...emptyRecord(), modelGateway: { publicCaPath: join(directory, "model-gateway", "teamclaude-ca.pem"),
    resources: [{ kind: "container", name: gateway.name, image: gateway.image, volume: gateway.volume, ports: [3456], containerId: gateway.containerId, created: true }] } };
  const inputs = { adapter, record, balancers: ["claude"] as const, stateDirectory: directory, platform: "darwin" as const, rerunCommand: "unused",
    persist: () => Promise.resolve(), print: () => undefined, confirmTeamClaudeCompany: () => Promise.resolve(true),
    loginPrompt: (question: string) => { const pair = prompts.shift(); assert.equal(question, pair?.[0]); return Promise.resolve(pair![1]!); },
    readCode: (prompt: string) => { assert.equal(prompt, "Company API key (hidden): "); return Promise.resolve(keys.shift()!); } };
  for (const phase of ["save", "reload"]) assert.equal(await installModelGateway(inputs), undefined, phase);
  assert.equal(adapter.calls.some(call => call.argumentsList.includes("--token")), false);
  assert.deepEqual([prompts, keys, targets, gateway.running], [[], [], [], true]);
}));

void test("CAI-2800 Enter waits for the password and account before continuing", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = ownersCodexLb();
    adapter.codexPresence = { exitCode: 0, stdout: "0\n" };
    const record = emptyRecord();
    const output: string[] = [];
    const prompts: string[] = [];
    const problem = await installModelGatewayProduction({ adapter, record, balancers: ["claude", "codex"], stateDirectory: directory,
      platform: "darwin", rerunCommand: "unused", clock: new SteppedAdmissionClock(), stdoutIsTerminal: true,
      persist: () => Promise.resolve(), print: (line) => output.push(line),
      dashboardSessionTransport: () => Promise.resolve(adapter.sessionState),
      loginPrompt: (question) => {
        prompts.push(question);
        output.push(question);
        if (prompts.length === 2) adapter.sessionState = { bootstrapRequired: false, localPasswordConfigured: true };
        if (prompts.length === 3) adapter.codexPresence = { exitCode: 0, stdout: "1\n" };
        assert.ok(prompts.length <= 3);
        return Promise.resolve("");
      } });
    assert.equal(problem, undefined);
    assert.equal(output.filter((line) => line === "Gateway sign-in complete.").length, 1);
    assert.equal(prompts.length, 3);
    assert.deepEqual(prompts, ["Finished codex-lb sign-in? [Y/n] ", "Try again? [Y/n] ", "Try again? [Y/n] "]);
    const firstPrompt = output.indexOf(prompts[0]!);
    assert.deepEqual(output.slice(firstPrompt - 5, firstPrompt), [`Bootstrap token: ${BOOTSTRAP_TOKEN_FIXTURE}`,
      "1. Set your own dashboard password, using the bootstrap token to get into codex-lb.", "2. Open Accounts at the top.",
      "3. Click Add account and sign in with your ChatGPT account.", "4. Come back here and answer y."]);
    assert.ok(output.includes("Dashboard password is not set."));
    assert.equal(output.filter((line) => line === "No ChatGPT account yet: add one under Accounts at the top.").length, 1);
    assert.equal(output.some((line) => line.startsWith("Retry:")), false);
    assert.equal(record.modelGateway?.codexOnboarding?.confirmed, true);
  });
});

void test("codex-lb sign-in retry stops after three checks", async () => withTemporaryDirectory(async directory => {
  const adapter = ownersCodexLb();
  adapter.passwordSetOnConfirmation = false;
  const questions: string[] = [], output: string[] = [];
  assert.equal(await installModelGateway({ adapter, record: { ...emptyRecord(), agentKinds: ["codex"] }, stateDirectory: directory,
    platform: "darwin", rerunCommand: "unused", stdoutIsTerminal: true, persist: () => Promise.resolve(), print: line => output.push(line),
    confirmCodexLogin: () => Promise.resolve(true), loginPrompt: question => { questions.push(question); return Promise.resolve("yes"); } }), "codex-lb login incomplete.");
  assert.deepEqual(questions, ["Try again? [Y/n] ", "Try again? [Y/n] "]);
  assert.equal(output.filter(line => line === "codex-lb sign-in did not finish.").length, 3);
  assert.equal(output.at(-1), "Retry: cairn model-gateway login");
}));

void test("CAI-2800 saved confirmation cannot hide a removed account", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const record = emptyRecord();
    assert.equal(await install(adapter, directory, record, []), undefined);
    adapter.codexPresence = { exitCode: 0, stdout: "0" };
    let confirmations = 0;
    assert.equal(await installModelGateway({ adapter, record, stateDirectory: directory, platform: "darwin",
      rerunCommand: "unused", persist: () => Promise.resolve(), print: () => undefined,
      confirmExistingCodexLogin: () => { confirmations += 1; return Promise.resolve(false); } }), "codex-lb login incomplete.");
    assert.equal(confirmations, 1);
    assert.ok(adapter.calls.some((call) => call.argumentsList.includes("python3")));
  });
});

for (const cancel of ["no", "Ctrl+C"]) void test(`CAI-2800 ${cancel} prints the retry line and exits 1`, async () => {
  await withTemporaryDirectory(async (directory) => {
    const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
    const paths = resolveHostInstallPaths(environment, "");
    const adapter = new FakeDockerAdapter();
    const record = emptyRecord();
    assert.equal(await install(adapter, paths.cairnState, record, []), undefined);
    record.modelGateway = { resources: record.modelGateway!.resources, publicCaPath: record.modelGateway!.publicCaPath };
    await writeInstallRecord(paths.recordPath, record);
    const output: string[] = [];
    let prompts = 0;
    assert.equal(await runModelGatewayLoginCommand(["login"], { adapter, environment, platform: "darwin",
      print: (line) => output.push(line), dashboardSessionTransport: () => Promise.resolve(adapter.sessionState),
      loginPrompt: () => {
        prompts += 1;
        if (cancel === "Ctrl+C") return Promise.reject(new DOMException("Interrupted", "AbortError"));
        return Promise.resolve("no");
      } }), 1);
    assert.equal(prompts, 1);
    assert.equal(output.at(-1), "Retry: cairn model-gateway login");
    assert.equal(output.filter((line) => line.startsWith("Retry:")).length, 1);
    assert.equal(output.includes("Gateway sign-in complete."), false);
  });
});

for (const stage of ["prompt", "dashboard", "account"] as const) {
  for (const saved of [false, true]) {
    if (stage === "prompt" && saved) continue;
  }
}

async function install(adapter: FakeDockerAdapter, directory: string, record: InstallRecord, output: string[],
  planOverride?: Parameters<typeof installModelGateway>[0]["planOverride"],
  healthPolling?: Parameters<typeof installModelGateway>[0]["healthPolling"],
  instructionContext: Pick<Parameters<typeof installModelGateway>[0], "rerunCommand" | "platform" | "progress">
    & Partial<Pick<Parameters<typeof installModelGateway>[0], "print">> = {
    rerunCommand: memberGatewayRerunCommand("test-member"), platform: "darwin",
  }): Promise<string | undefined> {
  return installModelGateway({
    adapter,
    clock: new SteppedAdmissionClock(),
    stateDirectory: directory,
    ...instructionContext,
    record,
    persist: () => Promise.resolve(),
    print: instructionContext.print ?? (line => output.push(line)),
    confirmTeamClaudeLogin: () => Promise.resolve(true), stdoutIsTerminal: true, confirmCodexLogin: () => Promise.resolve(true),
    ...(planOverride === undefined ? {} : { planOverride }),
    ...(healthPolling === undefined ? {} : { healthPolling }),
  });
}

function expectedContainer(name: string, image: string, volume: string, mountPath: string,
  ports: readonly Readonly<{ hostPort: number; containerPort: number }>[], command: readonly string[] = [], generation = 1): FakeContainer {
  const portBindings: FakeContainer["ports"] = {};
  for (const port of ports) portBindings[`${port.containerPort}/tcp`] = [{ HostIp: "127.0.0.1", HostPort: String(port.hostPort) }];
  const effectiveCommand = command.length > 0 ? command : image === CODEX_LB_IMAGE ? null : ["server", "--headless"];
  const entrypoint = image === TEAMCLAUDE_IMAGE ? ["docker-entrypoint.sh", "teamclaude"]
    : image === CODEX_LB_IMAGE ? ["/app/scripts/docker-entrypoint.sh"] : null;
  return { containerId: fakeContainerId(name, generation), name, image, restart: "always", ports: portBindings, networkMode: "bridge", effectivePorts: portBindings,
    volume, mountPath, volumeReadOnly: false,
    running: true, restarting: false, command: effectiveCommand, entrypoint };
}

const codexContainer = () => expectedContainer("codex-lb", CODEX_LB_IMAGE, "codex-lb-data", "/var/lib/codex-lb",
  [{ hostPort: 2455, containerPort: 2455 }, { hostPort: 1455, containerPort: 1455 }]);

/** A codex-lb Cairn did not create keeps its owner's password and bootstrap token. */
function ownersCodexLb(): FakeDockerAdapter {
  const adapter = new FakeDockerAdapter();
  adapter.containers.set("codex-lb", codexContainer());
  return adapter;
}

function fakeContainerId(name: string, generation = 1): string {
  const prefix = Buffer.from(name, "utf8").toString("hex").padEnd(56, "0").slice(0, 56);
  return `${prefix}${generation.toString(16).padStart(8, "0")}`;
}

function createWindowsDockerProgramRunner(calls: Array<Readonly<{ program: string; argumentsList: readonly string[]; outputMode: DockerOutputMode }>>,
  docker: FakeDockerAdapter, hostCaPath: string, translatedCaPath: string): DockerProgramRunner {
  const hostCaDirectory = dirname(hostCaPath);
  const translatedCaDirectory = posix.dirname(translatedCaPath);
  return async (program, argumentsList, outputMode) => {
    calls.push({ program, argumentsList: [...argumentsList], outputMode });
    if (program !== "wsl.exe") return { exitCode: 2, stdout: "" };
    if (argumentsList[1] === "wslpath") {
      const hostPath = argumentsList.at(-1) ?? "";
      const relativeHostPath = relative(hostCaDirectory, hostPath);
      return { exitCode: 0, stdout: `${posix.join(translatedCaDirectory, relativeHostPath.replaceAll("\\", "/"))}\n` };
    }
    if (argumentsList[1] !== "docker") return { exitCode: 2, stdout: "" };
    const dockerArguments = argumentsList.slice(2);
    if (dockerArguments[0] !== "cp") return docker.run(dockerArguments, outputMode);
    const translatedDestination = dockerArguments[2] ?? "";
    assert.match(translatedDestination, /\/\.teamclaude-ca-[^/]+\/teamclaude-ca\.pem$/u);
    const hostDestination = join(hostCaDirectory, posix.relative(translatedCaDirectory, translatedDestination));
    await writeFile(hostDestination, PUBLIC_CA_FIXTURE, "utf8");
    return { exitCode: 0, stdout: "" };
  };
}

function assertWindowsDockerCalls(calls: readonly Readonly<{ program: string; argumentsList: readonly string[]; outputMode: DockerOutputMode }>[]): void {
  assert.deepEqual(calls[0], { program: "docker", argumentsList: ["info", "--format", "{{.ServerVersion}}"], outputMode: "capture" });
  assert.equal(calls.slice(1).every((call) => call.program === "wsl.exe"), true);
  assert.equal(countWslSubcommandCalls(calls, "docker"), calls.length - 2);
  assert.equal(countWslSubcommandCalls(calls, "wslpath"), 1);
  assert.deepEqual(calls[1], { program: "wsl.exe", argumentsList: ["--exec", "docker", "info", "--format", "{{.ServerVersion}}"], outputMode: "capture" });
  assert.equal(calls.some((call) => call.argumentsList.includes("cp")), false);
}

function countWslSubcommandCalls(calls: readonly Readonly<{ argumentsList: readonly string[] }>[], subcommand: string): number {
  return calls.filter((call) => call.argumentsList[1] === subcommand).length;
}

void test("guided TeamClaude login continues to serving in the same invocation", async () => {
  await withTemporaryDirectory(async (directory) => {
    class GuidedDockerFixture extends FakeDockerAdapter {
      public override async run(argumentsList: readonly string[], outputMode: DockerOutputMode = "capture"): Promise<DockerCommandResult> {
        if (argumentsList.includes("login")) {
          assert.equal(outputMode, "inherit");
          assert.equal(this.containers.get("teamclaude")?.running, false, "the login may not share the account file with a running server");
        }
        return super.run(argumentsList, outputMode);
      }
    }
    const adapter = new GuidedDockerFixture();
    adapter.accountFileExists = false;
    const output: string[] = [];
    assert.equal(await install(adapter, directory, emptyRecord(), output), undefined);
    const loginIndex = adapter.calls.findIndex((call) => call.argumentsList.includes("login"));
    const serverIndex = adapter.calls.findIndex((call) => call.argumentsList[0] === "run" && call.argumentsList.includes("server"));
    assert.ok(loginIndex >= 0, "interactive login must run");
    assert.ok(serverIndex >= 0 && serverIndex < loginIndex, "the server must run before the sign-in is asked for");
    assert.equal(adapter.containers.get("teamclaude")?.running, true);
    assert.ok(output.includes("TeamClaude is serving."));
    assert.equal(output.filter((line) => line === "Gateway sign-in complete.").length, 1);
    assert.equal(output.some((line) => line.includes("rerun:")), false);
  });
});

const quotaProbeCalls = (adapter: FakeDockerAdapter) =>
  adapter.calls.flatMap(({ argumentsList }, index) => argumentsList.some(argument => argument.includes("quotaProbeSeconds")) ? [index] : []);

void test("CAI-6728 a new gateway turns on the quota probe before its server starts, once", async () => withTemporaryDirectory(async directory => {
  const adapter = new FakeDockerAdapter();
  const record = emptyRecord();
  assert.equal(await install(adapter, directory, record, []), undefined);
  const serverIndex = adapter.calls.findIndex(call => call.argumentsList[0] === "run" && call.argumentsList.includes("server"));
  assert.equal(adapter.quotaConfig.quotaProbeSeconds, 300);
  assert.equal(quotaProbeCalls(adapter).length, 1);
  assert.ok(quotaProbeCalls(adapter)[0]! < serverIndex);
  delete adapter.quotaConfig.quotaProbeSeconds;
  // A stopped server takes the whole provisioning path again.
  adapter.containers.get("teamclaude")!.running = false;
  assert.equal(await install(adapter, directory, record, []), undefined);
  assert.equal(quotaProbeCalls(adapter).length, 1);
  assert.equal("quotaProbeSeconds" in adapter.quotaConfig, false);
}));

for (const chosen of [0, 900]) void test(`CAI-6728 a chosen quota probe interval of ${chosen} stays`, async () => withTemporaryDirectory(async directory => {
  const adapter = Object.assign(new FakeDockerAdapter(), { quotaConfig: { quotaProbeSeconds: chosen } });
  assert.equal(await install(adapter, directory, emptyRecord(), []), undefined);
  assert.equal(quotaProbeCalls(adapter).length, 1);
  assert.equal(adapter.quotaConfig.quotaProbeSeconds, chosen);
}));

void test("CAI-6728 a quota probe that cannot be set prints one line and the install goes on", async () => withTemporaryDirectory(async directory => {
  const adapter = Object.assign(new FakeDockerAdapter(), { prepareExitCode: 1, caFileExists: true });
  adapter.volumes.add("teamclaude-data");
  const output: string[] = [];
  assert.equal(await install(adapter, directory, emptyRecord(), output), undefined);
  assert.equal(output.filter(line => line === "Idle Claude accounts won't refresh their usage.").length, 1);
  assert.equal(adapter.containers.get("teamclaude")?.running, true);
}));

void test("CAI-6728 a quota probe that never answers ends in one line and a running server", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => withTemporaryDirectory(async directory => {
  const adapter = Object.assign(new FakeDockerAdapter(), { caFileExists: true });
  adapter.volumes.add("teamclaude-data");
  const clock = new SteppedAdmissionClock();
  const run = adapter.run.bind(adapter);
  adapter.run = (argumentsList, mode) => {
    if (!argumentsList.some(argument => argument.includes("quotaProbeSeconds"))) return run(argumentsList, mode);
    queueMicrotask(() => clock.step(60_000));
    return new Promise(() => undefined);
  };
  const output: string[] = [];
  assert.equal(await installModelGateway({ adapter, clock, record: emptyRecord(), stateDirectory: directory, platform: "darwin",
    rerunCommand: "unused", persist: () => Promise.resolve(), print: line => output.push(line), stdoutIsTerminal: true,
    confirmTeamClaudeLogin: () => Promise.resolve(true), confirmCodexLogin: () => Promise.resolve(true) }), undefined);
  assert.equal(output.filter(line => line === "Idle Claude accounts won't refresh their usage.").length, 1);
  assert.equal(adapter.containers.get("teamclaude")?.running, true);
}));

void test("TeamClaude failed sign-in retries in place, declines, or stops after three attempts", async () => {
  for (const answer of ["yes", "rejected", "no", "always yes"] as const) await withTemporaryDirectory(async directory => {
    const succeeds = answer === "yes" || answer === "rejected";
    const adapter = new FakeDockerAdapter();
    adapter.accountFileExists = false;
    adapter.loginResult = answer === "rejected" ? new Error("Login unavailable.") : { exitCode: 1, stdout: "" };
    const output: string[] = [], questions: string[] = [];
    const problem = await installModelGateway({ adapter, record: { ...emptyRecord(), agentKinds: ["claude"] },
      stateDirectory: directory, platform: "darwin", rerunCommand: "unused", persist: () => Promise.resolve(),
      print: line => output.push(line), confirmTeamClaudeLogin: () => Promise.resolve(true), loginPrompt: question => {
        questions.push(question);
        assert.equal(output.at(-1), "TeamClaude sign-in did not finish.");
        if (succeeds) adapter.loginResult = { exitCode: 0, stdout: "" };
        return Promise.resolve(answer === "no" ? "no" : "");
      } });
    assert.equal(problem, succeeds ? undefined : "TeamClaude login incomplete.");
    assert.deepEqual(questions, Array(answer === "always yes" ? 2 : 1).fill("Try again? [Y/n] "));
    assert.equal(adapter.calls.filter(call => call.argumentsList.includes("login")).length, succeeds ? 2 : answer === "no" ? 1 : 3);
    assert.deepEqual([adapter.containers.get("teamclaude")?.running, adapter.containers.has("teamclaude-login")], [true, false]);
    assert.equal(output.includes("TeamClaude is serving."), succeeds);
  });
});

for (const editorOpens of [true, false])
void test(`CAI-4034 the TeamClaude code goes from ${editorOpens ? "the opened file" : "the terminal when no editor opens"} to the login's input`, { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => withTemporaryDirectory(async directory => {
  const adapter = new FakeDockerAdapter();
  adapter.accountFileExists = false;
  const clock = new SteppedClock();
  const answers: string[] = [], output: string[] = [];
  Object.assign(adapter, { runWithInput: async (argumentsList: readonly string[], input: (signal: AbortSignal) => Promise<string>) => {
    answers.push(await input(new AbortController().signal));
    return adapter.run(argumentsList, "inherit");
  } });
  const folder = join(directory, "paste");
  const openEditor = (path: string): Promise<boolean> => {
    if (!editorOpens) return Promise.resolve(false);
    void (async () => {
      while (clock.callbacks.size === 0) await new Promise((resolve) => setImmediate(resolve));
      await writeFile(path, "code#state\n");
      clock.step();
    })();
    return Promise.resolve(true);
  };
  const readCode = (question: string): Promise<string> => {
    assert.equal(question, "Paste the code (hidden): ");
    return Promise.resolve(" code#state\n");
  };
  const problem = await installModelGateway({ adapter, record: { ...emptyRecord(), agentKinds: ["claude"] }, stateDirectory: directory,
    platform: "darwin", rerunCommand: "unused", persist: () => Promise.resolve(), print: line => output.push(line), readCode,
    confirmTeamClaudeLogin: () => Promise.resolve(true), pasteFiles: { folder, platform: "linux", clock, openEditor } });
  assert.equal(problem, undefined);
  assert.deepEqual(answers, ["code#state"]);
  const signIn = output.indexOf("Signing in to TeamClaude.");
  const expected = ["Signing in to TeamClaude.",
    ...(editorOpens ? ["Paste the code into the file that just opened, then save."] : ["The editor did not open."]), "Checking TeamClaude code."];
  assert.deepEqual(output.slice(signIn, signIn + expected.length), expected);
  assert.ok(adapter.calls.some(call => call.argumentsList.includes("-i") && call.argumentsList.includes("login")));
  await assert.rejects(readdir(folder), { code: "ENOENT" });
}));

for (const [cleanup, refused, line] of [
  ["works", undefined, undefined],
  ["cannot remove the login container", "rm", "Docker could not remove container teamclaude-login. The volume with the accounts stays. Remove the container, then try again: docker container rm --force teamclaude-login"],
  ["cannot start the server", "start", "Docker could not start container teamclaude."],
] as const) void test(`TeamClaude window cancellation stops login without a retry prompt when cleanup ${cleanup}`, async () => withTemporaryDirectory(async directory => {
  const setup = new AbortController();
  const lines: string[] = [], stoppedLogin: boolean[] = [], exitCodes: number[] = [];
  const adapter = Object.assign(new FakeDockerAdapter(), {
    accountFileExists: false,
    runWithInput: async (_args: readonly string[], input: (signal: AbortSignal) => Promise<string>, signal = setup.signal) => {
      await input(signal).then(() => assert.fail("unexpected code"), error => assert.ok(error instanceof WindowsPasteCancelled));
      stoppedLogin.push(signal.aborted);
      return { exitCode: 1, stdout: "" };
    },
  });
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["claude"] };
  // An earlier run leaves the server up without an account, so this one has a server to stop.
  assert.equal(await unaskedInstall({ adapter, record, directory }, { balancers: ["claude"] }).run(), undefined);
  assert.equal(adapter.containers.get("teamclaude")?.running, true);
  adapter.calls.length = 0;
  const run = adapter.run.bind(adapter);
  adapter.run = (argumentsList, mode) => {
    const target = adapter.containers.get(refused === "rm" ? "teamclaude-login" : "teamclaude")?.containerId;
    return argumentsList[1] === refused && argumentsList.at(-1) === target ? Promise.resolve({ exitCode: 1, stdout: "" }) : run(argumentsList, mode);
  };
  await assert.rejects(installModelGateway({ adapter,
    record, stateDirectory: directory,
    platform: "darwin", rerunCommand: "unused", persist: () => Promise.resolve(), print: printed => lines.push(printed),
    confirmTeamClaudeLogin: () => Promise.resolve(true), loginPrompt: () => assert.fail("unexpected retry"),
    pasteFiles: { folder: directory, platform: "win32", readWindow: () => Promise.reject(new WindowsPasteCancelled()) },
    telemetry: (_started, exitCode) => { exitCodes.push(exitCode); return Promise.resolve(); },
  }), WindowsPasteCancelled);
  assert.deepEqual([stoppedLogin, exitCodes], [[true], [130]]);
  assert.deepEqual(lines.filter(printed => /could not|sign-in did not finish|^Retry:/u.test(printed)), line === undefined ? [] : [line]);
  assert.ok(adapter.calls.some(call => call.argumentsList[1] === "stop" && call.argumentsList.includes(adapter.containers.get("teamclaude")!.containerId)), "the run stopped the server");
  assert.deepEqual([adapter.containers.get("teamclaude")?.running, adapter.containers.has("teamclaude-login")], [refused !== "start", refused === "rm"]);
}));

function setupDockerAdapter(adapter: ModelGatewayDockerAdapter, directory: string, setup: AbortController): ModelGatewayDockerAdapter {
  const environment = { HOME: directory };
  const docker = createLoggedDockerAdapter({ platform: "darwin", architecture: "arm64", environment, signal: setup.signal }, {
    run: async (_program, args, mode, signal, record) => {
      const result = await adapter.run(args, mode, signal);
      record?.(result);
      return result;
    },
    withInput: (_program, args, input, signal, output) => adapter.runWithInput!(args, input, signal, output),
  });
  const answers: SetupAnswers = { version: 1, role: "member", nodeId: "member", agents: ["claude"], gatewayKinds: ["claude"],
    destination: { hostNodeId: "host", uplinkUrl: memberRequest.uplinkUrl!, reviewResearchHost: "host", corpusRepository: "unused", modelGatewayMachine: "member" } };
  return setupGatewayTools({ docker, answers, environment, platform: "darwin", repositoryRoot: directory }, setup.signal).adapter;
}

for (const scenario of ["configures the account", "expires and reaches the existing retry", "exhausts three attempts", "ends after helper stop failure", "ends after helper start failure", "ends after helper stop deadline", "cleans helper after cancelled start"] as const)
void test(`CAI-4038 a submitted TeamClaude code ${scenario} without upstream prompts`, { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => withTemporaryDirectory(async directory => {
  const adapter = new FakeDockerAdapter();
  adapter.accountFileExists = false;
  const accepted = scenario === "configures the account";
  const retry = scenario === "exhausts three attempts" || scenario === "ends after helper start failure" || scenario === "cleans helper after cancelled start";
  const setup = new AbortController();
  const clock = new SteppedAdmissionClock(), pasteClock = new SteppedClock();
  const output: string[] = [], questions: string[] = [];
  let submitted = false, peerFinished = false;
  let attempts = 0;
  const helperChanges: (readonly string[])[] = [];
  let helperRunning: boolean | undefined;
  const cleanupDeadlineChecks: boolean[] = [];
  const checks: { checking: boolean; finished: boolean; timers: number }[] = [];
  const run = adapter.run.bind(adapter);
  adapter.run = async (argumentsList, mode, signal?: AbortSignal) => {
    if (argumentsList[2] === fakeContainerId("teamclaude") && ["stop", "start"].includes(argumentsList[1]!)) return run(argumentsList, mode);
    if (argumentsList[0] === "container" && argumentsList[1] === "rm") helperRunning = adapter.containers.get("teamclaude-login")?.running;
    if (argumentsList[0] === "container" && ["stop", "start"].includes(argumentsList[1]!)) helperChanges.push(argumentsList);
    if (argumentsList[0] === "container" && argumentsList[1] === "stop") {
      assert.equal(signal?.aborted, false);
      if (scenario === "ends after helper stop deadline") return new Promise(resolve => {
        signal.addEventListener("abort", () => resolve({ exitCode: 1, stdout: "" }), { once: true });
        queueMicrotask(() => {
          clock.step(60_000);
          cleanupDeadlineChecks.push(signal.aborted);
          if (!signal.aborted) resolve({ exitCode: 1, stdout: "" });
        });
      });
    }
    if (argumentsList[0] === "container" && argumentsList[1] === "start" && scenario === "cleans helper after cancelled start") {
      await run(argumentsList, mode);
      setup.abort();
      return { exitCode: 1, stdout: "" };
    }
    if (argumentsList[0] === "container" && argumentsList[1] === "stop" && scenario === "ends after helper stop failure"
      || argumentsList[0] === "container" && argumentsList[1] === "start" && scenario === "ends after helper start failure") return Promise.resolve({ exitCode: 1, stdout: "" });
    return run(argumentsList, mode);
  };
  const address = "https://claude.ai/oauth/authorize?client_id=test&state=test";
  const peer = "process.stdout.write('Authorization URL: https://claude.ai/oauth/', () => {"
    + " process.stdout.write('authorize?client_id=test&state=test\\nSteps: paste it below\\n'); });"
    + " process.stderr.write('Paste authorization code (or full callback URL):\\n');"
    + " process.stdin.resume(); process.stdin.on('data', () => { process.stdout.write('SUBMITTED\\n'); });"
    + (accepted ? "process.stdin.on('end', () => { process.exitCode = 0; });" : "setInterval(() => undefined, 1000);");
  Object.assign(adapter, { runWithInput: async (argumentsList: readonly string[], input: (signal: AbortSignal) => Promise<string>, signal?: AbortSignal,
    receive?: (chunk: string, stream: "stdout" | "stderr") => void) => {
    assert.equal(typeof receive, "function");
    attempts += 1; peerFinished = false;
    const peerStop = new AbortController();
    const result = await runDockerProgramWithInput(process.execPath, ["-e", peer], input, signal === undefined ? peerStop.signal : AbortSignal.any([signal, peerStop.signal]), (chunk, stream) => {
      for (const character of chunk) receive!(character, stream);
      if (chunk.includes("SUBMITTED")) {
        submitted = true;
        checks.push({ checking: output.includes("Checking TeamClaude code."), finished: peerFinished, timers: clock.pendingTimers() });
        if (!accepted) clock.step(60_000);
        if (clock.pendingTimers() !== (accepted ? 1 : 0) || checks.at(-1)!.timers !== 1) peerStop.abort();
      }
    });
    peerFinished = true;
    return accepted && result.exitCode === 0 ? adapter.run(argumentsList, "inherit") : result;
  } });
  const folder = join(directory, "paste");
  const problem = await withOutsideCommandStep({ signal: setup.signal, milliseconds: 300_000, clock: pasteClock, now: () => clock.now() }, () => installModelGateway({ adapter: setupDockerAdapter(adapter, directory, setup), record: { ...emptyRecord(), agentKinds: ["claude"] }, stateDirectory: directory,
    platform: "darwin", rerunCommand: "unused", persist: () => Promise.resolve(), print: line => output.push(line), clock,
    confirmTeamClaudeLogin: () => Promise.resolve(true), loginPrompt: question => {
      assert.equal(peerFinished, true);
      assert.equal(adapter.containers.get("teamclaude-login")?.running, false);
      questions.push(question); return Promise.resolve(retry ? "yes" : "no");
    }, pasteFiles: { folder, platform: "linux", clock: pasteClock, openEditor: path => {
      void (async () => {
        while (pasteClock.callbacks.size === 0) await new Promise(resolve => setImmediate(resolve));
        clock.step(120_000);
        assert.equal(clock.pendingTimers(), 0);
        await writeFile(path, "test-code#test-state");
        pasteClock.step();
      })();
      return Promise.resolve(true);
    } } }));
  assert.equal(problem, accepted ? undefined : "TeamClaude login incomplete.");
  assert.equal(submitted, true);
  assert.equal(peerFinished, true);
  assert.equal(clock.pendingTimers(), 0);
  assert.deepEqual(output.filter(line => line.startsWith("Sign in:")), Array.from({ length: attempts }, () => `Sign in: ${address}`));
  assert.ok(output.includes("Paste the code into the file that just opened, then save."));
  assert.ok(output.every(line => !/Steps:|Paste authorization|test-code|SUBMITTED/u.test(line)));
  assert.deepEqual(cleanupDeadlineChecks, scenario === "ends after helper stop deadline" ? [true] : []);
  assert.equal(attempts, scenario === "exhausts three attempts" ? 3 : 1);
  assert.deepEqual(checks, Array.from({ length: attempts }, () => ({ checking: true, finished: false, timers: 1 })));
  assert.deepEqual(questions, Array.from({ length: accepted || scenario === "ends after helper stop failure" || scenario === "ends after helper stop deadline" ? 0 : scenario === "exhausts three attempts" ? 2 : 1 }, () => "Try again? [Y/n] "));
  assert.ok(helperChanges.every(argumentsList => argumentsList[2] === fakeContainerId("teamclaude-login")));
  assert.equal(helperChanges.filter(argumentsList => argumentsList[1] === "stop").length, accepted ? 0 : attempts + (scenario === "ends after helper start failure" || scenario === "cleans helper after cancelled start" ? 1 : 0));
  assert.equal(helperChanges.filter(argumentsList => argumentsList[1] === "start").length, scenario === "exhausts three attempts" ? 2 : scenario === "ends after helper start failure" || scenario === "cleans helper after cancelled start" ? 1 : 0);
  if (scenario !== "ends after helper stop failure" && scenario !== "ends after helper stop deadline" && !accepted) assert.equal(helperRunning, false);
  assert.deepEqual([adapter.containers.has("teamclaude-login"), adapter.containers.get("teamclaude")?.running], [false, true]);
  assert.equal(output.includes("TeamClaude sign-in did not finish."), !accepted);
  await assert.rejects(readdir(folder), { code: "ENOENT" });
}));

void test("CAI-4034 the login runner writes one answer line to stdin, closes it, and returns the exit code", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const exitOnInput = "let input = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (chunk) => { input += chunk; });"
    + " process.stdin.on('end', () => { process.exitCode = input === 'code#state\\n' ? 3 : input === '' ? 4 : 5; });";
  assert.equal((await runDockerProgramWithInput(process.execPath, ["-e", exitOnInput], () => Promise.resolve("code#state"))).exitCode, 3);
  assert.equal((await runDockerProgramWithInput(process.execPath, ["-e", exitOnInput], () => Promise.reject(new Error("no code")))).exitCode, 4);
  const docker = createLoggedDockerAdapter({ platform: "darwin", architecture: "arm64", environment: {}, signal: new AbortController().signal },
    { run: () => assert.fail("unexpected Docker call"), withInput: (_program, args, input, signal, output, mode) => {
      assert.equal(mode, "capture");
      return runDockerProgramWithInput(process.execPath, args, input, signal, output, mode);
    } });
  const result = await docker.runWithInput!(["-e", "process.stdout.write('clé'); process.stdin.resume();"], () => Promise.resolve("code#state"), undefined, undefined, "capture");
  assert.deepEqual(result, { exitCode: 0, stdout: "clé" });
});

for (const wait of ["paste wait", "terminal login", "retry prompt"] as const)
for (const stop of ["SIGINT", "SIGTERM", "SIGHUP", "setup abort"] as const)
void test(`CAI-4034 ${stop} during the TeamClaude ${wait} ends the sign-in with no hang and no paste file left`, { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => withTemporaryDirectory(async directory => {
  const adapter = new FakeDockerAdapter();
  adapter.accountFileExists = false;
  const setup = new AbortController();
  const withSetup = (signal?: AbortSignal): AbortSignal => signal === undefined ? setup.signal : AbortSignal.any([setup.signal, signal]);
  const waiting = Promise.withResolvers<void>();
  const logins: Promise<DockerCommandResult>[] = [];
  const login = ["-e", wait === "retry prompt" ? "process.exitCode = 1;" : "setInterval(() => undefined, 1000);"];
  const run = adapter.run.bind(adapter);
  Object.assign(adapter, {
    run: (argumentsList: readonly string[], mode?: DockerOutputMode, signal?: AbortSignal) => {
      if (!argumentsList.includes("login")) return run(argumentsList, mode);
      logins.push(runDockerProgram(process.execPath, login, "discard", withSetup(signal)));
      if (wait === "terminal login") waiting.resolve();
      return logins.at(-1)!;
    },
    runWithInput: (_argumentsList: readonly string[], input: (signal: AbortSignal) => Promise<string>, signal?: AbortSignal) => {
      logins.push(runDockerProgramWithInput(process.execPath, login, input, withSetup(signal)));
      return logins.at(-1)!;
    },
  });
  // Like setup's wrapped prompt, the retry question ends on a stop and never answers on its own.
  const loginPrompt = (question: string, signal?: AbortSignal): Promise<string> => {
    assert.equal(question, "Try again? [Y/n] ");
    waiting.resolve();
    const stopped = withSetup(signal);
    return new Promise((_resolve, reject) => {
      const end = (): void => { reject(new DOMException("The prompt was stopped.", "AbortError")); };
      if (stopped.aborted) end();
      else stopped.addEventListener("abort", end, { once: true });
    });
  };
  const folder = join(directory, "paste");
  const pending = withOutsideCommandStep({ signal: setup.signal, milliseconds: 300_000, clock: new SteppedClock(), now: () => 0 }, () => installModelGateway({ adapter: wait === "paste wait" ? setupDockerAdapter(adapter, directory, setup) : adapter, record: { ...emptyRecord(), agentKinds: ["claude"] }, stateDirectory: directory,
    platform: "darwin", rerunCommand: "unused", persist: () => Promise.resolve(), print: () => undefined, loginPrompt,
    confirmTeamClaudeLogin: () => Promise.resolve(true),
    ...(wait === "paste wait" ? { pasteFiles: { folder, platform: "linux", clock: new SteppedClock(), openEditor: () => { waiting.resolve(); return Promise.resolve(true); } } } : {}) }));
  await waiting.promise;
  if (stop === "setup abort") setup.abort();
  else process.emit(stop);
  assert.equal(await pending, "TeamClaude login incomplete.");
  assert.ok((await Promise.all(logins)).every(result => result.exitCode === 1));
  assert.deepEqual(adapter.calls.flatMap(({ argumentsList }) => argumentsList[0] === "container" && argumentsList[1] === "start" ? [argumentsList[2]] : []), [fakeContainerId("teamclaude")]);
  assert.deepEqual([adapter.containers.has("teamclaude-login"), adapter.containers.get("teamclaude")?.running], [false, true]);
  await assert.rejects(readdir(folder), { code: "ENOENT" });
}));

void test("guided login failure, interruption, skip and empty success never claim serving", async () => {
  for (const scenario of ["failure", "interruption", "skip", "prompt interruption", "signal interruption", "empty success", "account inspection failure", "pending account interruption"] as const) {
    await withTemporaryDirectory(async (directory) => {
      const clock = new SteppedAdmissionClock();
      const progress: string[] = [];
      let abortObservation: { before: number; after: number; stopped: string; stepped: string } | undefined;
      const adapter = new FakeDockerAdapter();
      adapter.accountFileExists = false;
      if (scenario === "failure") adapter.loginResult = { exitCode: 1, stdout: SECRET_SENTINEL };
      if (scenario === "interruption") adapter.loginResult = new Error(SECRET_SENTINEL);
      const originalRun = adapter.run.bind(adapter);
      if (scenario === "account inspection failure" || scenario === "pending account interruption") adapter.run = (argumentsList, mode) => {
        if (argumentsList.includes("node") && argumentsList.at(-1)?.includes("/data/teamclaude.json") && adapter.calls.some((call) => call.argumentsList.includes("login"))) {
          if (scenario === "account inspection failure") return Promise.resolve({ exitCode: 2, stdout: SECRET_SENTINEL });
          return new Promise(resolve => {
            const timers = clock.pendingTimers();
            process.emit("SIGINT");
            const after = clock.pendingTimers();
            const stopped = progress.join("");
            clock.step(1_000);
            abortObservation = { before: timers, after, stopped, stepped: progress.join("") };
            resolve({ exitCode: 2, stdout: SECRET_SENTINEL });
          });
        }
        return originalRun(argumentsList, mode);
      };
      if (scenario === "empty success" || scenario === "signal interruption") adapter.run = async (argumentsList, mode) => {
        const result = await originalRun(argumentsList, mode);
        if (argumentsList.includes("login")) {
          if (scenario === "empty success") adapter.accountFileExists = false;
          else process.emit("SIGINT");
        }
        return result;
      };
      const output: string[] = [];
      const problem = await installModelGateway({
        adapter, clock, progress: { isTerminal: true, write: text => { progress.push(text); } }, stateDirectory: directory, rerunCommand: "unused", platform: "darwin", record: { ...emptyRecord(), agentKinds: ["claude"] },
        persist: () => Promise.resolve(), print: (line) => output.push(line),
        confirmTeamClaudeLogin: () => scenario === "prompt interruption"
          ? Promise.reject(new Error("fixture interruption")) : Promise.resolve(scenario !== "skip"),
      });
      if (scenario === "pending account interruption") {
        assert.ok(abortObservation);
        assert.equal(abortObservation.after, abortObservation.before - 1, "abort stops only the heartbeat while account inspection stays pending");
        assert.equal(abortObservation.stepped, abortObservation.stopped);
      }
      assert.equal(problem, "TeamClaude login incomplete.", scenario);
      assert.ok(output.includes("Retry: cairn model-gateway login"), scenario);
      assert.equal(output.includes("TeamClaude is serving."), false, scenario);
      assert.ok(output.includes("TeamClaude is running without a Claude account."), scenario);
      assert.deepEqual([adapter.containers.get("teamclaude")?.running, adapter.containers.has("teamclaude-login")], [true, false], scenario);
      assert.equal(output.join("\n").includes(SECRET_SENTINEL), false, scenario);
    });
  }
});

void test("codex guidance extracts only the complete first-run banner after TeamClaude login", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = ownersCodexLb();
    adapter.accountFileExists = false;
    adapter.bootstrapLog = `${SECRET_SENTINEL}\n401 token=${"Z".repeat(43)}\n${BOOTSTRAP_BANNER_FIXTURE}\nignored token`;
    const output: string[] = [];
    assert.equal(await install(adapter, directory, emptyRecord(), output), undefined);
    assert.deepEqual(output, [
      "TeamClaude is running without a Claude account.", "Signing in to TeamClaude.", "TeamClaude is serving.", "Open codex-lb in a browser on this machine:", "http://127.0.0.1:2455",
      `Bootstrap token: ${BOOTSTRAP_TOKEN_FIXTURE}`, "1. Set your own dashboard password, using the bootstrap token to get into codex-lb.",
      "2. Open Accounts at the top.", "3. Click Add account and sign in with your ChatGPT account.", "4. Come back here and answer y.", "Gateway sign-in complete.",
    ]);
    const loginIndex = adapter.calls.findIndex((call) => call.argumentsList.includes("login"));
    const logsIndex = adapter.calls.findIndex((call) => call.argumentsList[0] === "logs");
    assert.ok(loginIndex >= 0 && logsIndex > loginIndex);
    assert.deepEqual(adapter.calls[logsIndex]?.argumentsList, ["logs", fakeContainerId("codex-lb")]);
  });
});

void test("empty, missing, malformed and reset bootstrap banners report incomplete without leaking logs", async () => {
  for (const log of ["", SECRET_SENTINEL, `token=${BOOTSTRAP_TOKEN_FIXTURE}`,
    BOOTSTRAP_BANNER_FIXTURE.replace("first-run", "reset"),
    BOOTSTRAP_BANNER_FIXTURE.replace(BOOTSTRAP_TOKEN_FIXTURE, "short-fixture"),
    BOOTSTRAP_BANNER_FIXTURE.replace(BOOTSTRAP_TOKEN_FIXTURE, "Z".repeat(43)),
    BOOTSTRAP_BANNER_FIXTURE.replace("valid until a password is set.", "truncated"),
    `${BOOTSTRAP_BANNER_FIXTURE}\n${BOOTSTRAP_BANNER_FIXTURE.replace("first-run", "unknown-reason")}`,
    `${BOOTSTRAP_BANNER_FIXTURE}\n${BOOTSTRAP_BANNER_FIXTURE.replace("first-run", "password-removed").replace(BOOTSTRAP_TOKEN_FIXTURE, "short")}`,
    `${BOOTSTRAP_BANNER_FIXTURE}\n============================================\n  Dashboard bootstrap token (password-removed):\n  truncated`,
  ]) {
    await withTemporaryDirectory(async (directory) => {
      const adapter = ownersCodexLb();
      adapter.bootstrapLog = log;
      const output: string[] = [];
      assert.equal(await installModelGateway({ adapter, record: emptyRecord(), stateDirectory: directory, platform: "darwin", rerunCommand: "unused",
        clock: new SteppedAdmissionClock(), stdoutIsTerminal: true, persist: () => Promise.resolve(), print: (line) => output.push(line) }), "codex-lb login incomplete.");
      assert.equal(output.some((line) => line.startsWith("Bootstrap token:")), false);
      assert.equal(output.at(-1), "Retry: cairn model-gateway login");
    });
  }
});

void test("gateway-only retry completes a failed login using the saved install record", async () => {
  await withTemporaryDirectory(async (directory) => {
    const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
    const paths = resolveHostInstallPaths(environment, "");
    const adapter = new FakeDockerAdapter();
    adapter.accountFileExists = false;
    adapter.loginResult = { exitCode: 1, stdout: "" };
    const record = emptyRecord();
    assert.equal(await install(adapter, paths.cairnState, record, []), "TeamClaude login incomplete.");
    // Codex finished in the first run; its sign-in is owed again, so the retry has both to ask for.
    delete (record.modelGateway as { codexOnboarding?: unknown }).codexOnboarding;
    adapter.sessionState = { bootstrapRequired: true, localPasswordConfigured: false };
    await writeInstallRecord(paths.recordPath, record);
    adapter.loginResult = { exitCode: 0, stdout: "" };
    const output: string[] = [];
    const opens: string[] = [];
    assert.equal(await runModelGatewayLoginCommand(["login"], {
      adapter, environment, platform: "darwin", print: (line) => output.push(line), dashboardBrowser: recordingBrowser(opens, true),
      dashboardSessionTransport: () => Promise.resolve(adapter.sessionState),
      confirmTeamClaudeLogin: () => Promise.resolve(true), stdoutIsTerminal: true,
      confirmCodexLogin: () => { adapter.sessionState = { bootstrapRequired: false, localPasswordConfigured: true }; return Promise.resolve(true); },
    }), 0);
    assert.ok(output.includes("TeamClaude is serving."));
    assert.equal(adapter.containers.has("teamclaude-login"), false);
    assert.equal(adapter.containers.get("teamclaude")?.running, true);
    assert.equal((await readInstallRecord(paths.recordPath, [])).modelGateway?.resources.length, 4);
    assert.equal(validModelGatewayRecord((await readInstallRecord(paths.recordPath, [])).modelGateway), true);
    assert.equal(await readFile(record.modelGateway!.publicCaPath, "utf8"), PUBLIC_CA_FIXTURE);
    assert.equal(output.filter((line) => line === "Gateway sign-in complete.").length, 1);
    assert.deepEqual(opens, ["http://127.0.0.1:2455"]);
    assert.ok(output.includes("Opened codex-lb in your browser: http://127.0.0.1:2455"));
  });
});

void test("gateway-only retry rejects missing or malformed records, invalid arguments and an occupied lock", async () => {
  await withTemporaryDirectory(async (directory) => {
    const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
    const paths = resolveHostInstallPaths(environment, "");
    const adapter = new FakeDockerAdapter();
    const output: string[] = [];
    const context = { adapter, environment, platform: "darwin" as const, print: (line: string) => output.push(line) };
    for (const argumentsList of [[], ["login", "extra"], ["unknown"]]) {
      assert.equal(await runModelGatewayLoginCommand(argumentsList, context), 2);
    }
    assert.equal(await runModelGatewayLoginCommand(["login"], context), 1);
    await writeFile(paths.recordPath, "{bad fixture");
    assert.equal(await runModelGatewayLoginCommand(["login"], context), 1);
    await writeInstallRecord(paths.recordPath, emptyRecord());
    assert.equal(await runModelGatewayLoginCommand(["login"], context), 1);
    const held = await tryTakeRunLock(paths.lockPath);
    assert.equal(held.kind, "held");
    if (held.kind !== "held") return;
    try {
      assert.equal(await runModelGatewayLoginCommand(["login"], context), 1);
      assert.ok(output.includes("Model gateway is busy."));
    } finally { held.lock.release(); }
    assert.equal(adapter.calls.length, 0);
    assert.equal(output.includes("Gateway sign-in complete."), false);
  });
});

void test("a matching TeamClaude container is stopped when its account state is missing", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    adapter.accountFileExists = false;
    adapter.loginResult = { exitCode: 1, stdout: "" };
    const server = expectedContainer("teamclaude", TEAMCLAUDE_IMAGE, "teamclaude-data", "/data",
      [{ hostPort: 3456, containerPort: 3456 }], ["server", "--headless"]);
    server.running = false;
    server.restarting = true;
    adapter.containers.set(server.name, server);
    adapter.volumes.add("teamclaude-data");
    const record = emptyRecord();
    record.modelGateway = {
      resources: [{ kind: "container", name: "teamclaude", image: TEAMCLAUDE_IMAGE,
        volume: "teamclaude-data", ports: [3456], containerId: server.containerId, created: true }],
      publicCaPath: join(directory, "model-gateway", "teamclaude-ca.pem"),
    };

    assert.equal(await install(adapter, directory, record, []), "TeamClaude login incomplete.");
    assert.equal(adapter.containers.get("teamclaude")?.running, false);
    assert.equal(adapter.containers.get("teamclaude")?.restarting, false);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "container" && call.argumentsList[1] === "stop"), true);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "container" && call.argumentsList[1] === "stop"
      && call.argumentsList[2] === server.containerId), true);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "run" && call.argumentsList.includes("server")), false);
    assert.equal(record.modelGateway?.resources.some((resource) => resource.kind === "container" && resource.name === "teamclaude"), true);
  });
});

void test("a matching unowned TeamClaude server is not stopped when account state is missing", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    adapter.accountFileExists = false;
    const server = expectedContainer("teamclaude", TEAMCLAUDE_IMAGE, "teamclaude-data", "/data",
      [{ hostPort: 3456, containerPort: 3456 }], ["server", "--headless"]);
    adapter.containers.set(server.name, server);
    const record = emptyRecord();

    const problem = await install(adapter, directory, record, []);

    assert.match(problem ?? "", /Unowned TeamClaude server/u);
    assert.equal(adapter.containers.get("teamclaude")?.running, true);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "container" && call.argumentsList[1] === "stop"), false);
  });
});

void test("CAI-3473 reruns offer login for an existing zero-account config", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    adapter.accountFileExists = false;
    adapter.loginResult = { exitCode: 1, stdout: SECRET_SENTINEL };
    const record = { ...emptyRecord(), agentKinds: ["claude"] as const };
    assert.equal(await install(adapter, directory, record, []), "TeamClaude login incomplete.");
    adapter.accountFileExists = true;
    adapter.accountConfig = '{"accounts":[]}';
    const prompts: string[] = [];
    const output: string[] = [];
    assert.equal(await installModelGateway({ adapter, record, stateDirectory: directory, platform: "darwin", rerunCommand: "retry",
      persist: () => Promise.resolve(), print: (line) => output.push(line), loginPrompt: (question) => {
        prompts.push(question); return Promise.resolve("no");
      } }), "TeamClaude login incomplete.");
    assert.deepEqual(prompts, ["Start TeamClaude login? [Y/n] "]);
    assert.equal(adapter.containers.get("teamclaude")?.running, true);
    assert.equal(output.includes("TeamClaude is serving."), false);
    assert.equal(output.join("\n").includes(SECRET_SENTINEL), false);
  });
});

void test("CAI-3473 an owned exited server without runtime ports resumes login", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const record = { ...emptyRecord(), agentKinds: ["claude"] as const };
    assert.equal(await install(adapter, directory, record, []), undefined);
    const server = adapter.containers.get("teamclaude")!;
    server.running = false;
    server.effectivePorts = {};
    adapter.accountConfig = '{"accounts":[]}';
    const inspect = () => inspectGatewayBalancer({ adapter, record, stateDirectory: directory, balancer: "claude", signal: new AbortController().signal });
    const original = structuredClone(server);
    for (const change of [() => { server.containerId = "f".repeat(64); }, () => { server.image = CODEX_LB_IMAGE; },
      () => { server.ports = { "3456/tcp": [{ HostIp: "0.0.0.0", HostPort: "3456" }] }; }]) {
      change();
      assert.equal((await inspect()).state, "conflicting");
      adapter.calls.length = 0;
      assert.match(await install(adapter, directory, record, []) ?? "", /changed|differs/u);
      assert.equal(adapter.calls.some(({ argumentsList }) => argumentsList.includes("login") || argumentsList[1] === "start"), false);
      Object.assign(server, structuredClone(original));
    }
    assert.equal((await inspect()).state, "absent");
    let prompts = 0;
    const output: string[] = [];
    assert.equal(await installModelGateway({ adapter, record, stateDirectory: directory, platform: "darwin", rerunCommand: "retry",
      persist: () => Promise.resolve(), print: (line) => output.push(line), loginPrompt: () => {
        prompts += 1; return Promise.resolve("no");
      } }), "TeamClaude login incomplete.");
    assert.equal(prompts, 1);
    assert.equal(server.running, true);
    assert.equal(output.includes("TeamClaude is serving."), false);
    assert.equal(await install(adapter, directory, record, []), undefined);
    assert.equal((await inspect()).state, "done-and-ours");
  });
});

void test("a matching unowned login helper is not removed after account setup", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const helper = expectedContainer("teamclaude-login", TEAMCLAUDE_IMAGE, "teamclaude-data", "/data", [], ["/bin/sleep", "infinity"]);
    helper.restart = "no";
    helper.entrypoint = ["/usr/local/bin/docker-entrypoint.sh"];
    adapter.containers.set(helper.name, helper);
    adapter.volumes.add("teamclaude-data");
    const record = emptyRecord();
    record.modelGateway = {
      resources: [{ kind: "container", name: "teamclaude-login", image: TEAMCLAUDE_IMAGE,
        volume: "teamclaude-data", ports: [], created: false }],
      publicCaPath: join(directory, "model-gateway", "teamclaude-ca.pem"),
    };
    const originalContainers = structuredClone(adapter.containers);
    const originalVolumes = new Set(adapter.volumes);
    const originalRecord = structuredClone(record);

    const problem = await install(adapter, directory, record, []);

    assert.match(problem ?? "", /Unowned login helper/u);
    assert.deepEqual(adapter.containers, originalContainers);
    assert.deepEqual(adapter.volumes, originalVolumes);
    assert.deepEqual(record, originalRecord);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "container" && call.argumentsList[1] === "rm"), false);
  });
});

void test("a stopped adopted server CA refusal restores its original Docker and record state", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const server = expectedContainer("teamclaude", TEAMCLAUDE_IMAGE, "teamclaude-data", "/data",
      [{ hostPort: 3456, containerPort: 3456 }], ["server", "--headless"]);
    server.running = false;
    adapter.containers.set(server.name, server);
    adapter.volumes.add("teamclaude-data");
    adapter.caFileExists = true;
    adapter.caContentsAtNodeRead = PRIVATE_KEY_BUNDLE_FIXTURE;
    const record = emptyRecord();
    record.modelGateway = {
      resources: [{ kind: "container", name: "teamclaude", image: TEAMCLAUDE_IMAGE,
        volume: "teamclaude-data", ports: [3456], containerId: server.containerId, created: false }],
      publicCaPath: join(directory, "model-gateway", "teamclaude-ca.pem"),
    };
    const originalContainers = structuredClone(adapter.containers);
    const originalVolumes = new Set(adapter.volumes);
    const originalRecord = structuredClone(record);

    const problem = await install(adapter, directory, record, []);

    assert.match(problem ?? "", /TeamClaude public CA.*(?:invalid|certificate-only)/u);
    assert.deepEqual(adapter.containers, originalContainers);
    assert.deepEqual(adapter.volumes, originalVolumes);
    assert.deepEqual(record, originalRecord);
    const probeCreation = adapter.calls.find((call) => call.argumentsList[0] === "run");
    const probeNameIndex = probeCreation?.argumentsList.indexOf("--name") ?? -1;
    const probeName = probeNameIndex < 0 ? undefined : probeCreation?.argumentsList[probeNameIndex + 1];
    const probeVolumeIndex = probeCreation?.argumentsList.indexOf("--volume") ?? -1;
    assert.equal(probeCreation?.argumentsList[probeVolumeIndex + 1], "teamclaude-data:/data:ro");
    assert.equal(probeName === undefined ? false : adapter.calls.some((call) => call.argumentsList[0] === "container"
      && call.argumentsList[1] === "rm" && call.argumentsList.at(-1) === fakeContainerId(probeName)), true);
  });
});

void test("fresh install uses pinned images, loopback ports, named volumes and restart policy", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    adapter.accountFileExists = false;
    adapter.execExitCode = 137;
    for (const pin of Object.values(MODEL_GATEWAY_IMAGES)) {
      adapter.imageDigestInspections.set(pin.reference, { exitCode: 0, stdout: JSON.stringify(["other@sha256:" + "f".repeat(64), pin.repoDigest]) });
    }
    const record = emptyRecord();
    const output: string[] = [], progress: string[] = [];
    const clock = new SteppedAdmissionClock();
    const problem = await installModelGateway({ adapter, clock, record, stateDirectory: directory,
      platform: "darwin", rerunCommand: "unused", persist: () => Promise.resolve(), print: line => output.push(line),
      progress: { isTerminal: true, write: text => { progress.push(text); } },
      confirmTeamClaudeLogin: () => { assert.equal(clock.pendingTimers(), 0); return Promise.resolve(true); },
      confirmCodexLogin: () => { assert.equal(clock.pendingTimers(), 0); return Promise.resolve(true); }, stdoutIsTerminal: true });
    assert.equal(problem, undefined);
    const beforeCreation = adapter.calls.slice(0, adapter.calls.findIndex(call => call.argumentsList[0] === "run"));
    assert.ok([TEAMCLAUDE_IMAGE, CODEX_LB_IMAGE].every(image => beforeCreation.some(call =>
      call.argumentsList.includes("{{json .RepoDigests}}") && call.argumentsList.at(-1) === image)));
    const loginRun = adapter.calls.find(call => call.argumentsList[0] === "run" && call.argumentsList.includes("teamclaude-login"));
    assert.ok(loginRun);
    assert.ok(loginRun.argumentsList.includes(TEAMCLAUDE_IMAGE));
    const restartFlag = loginRun.argumentsList.indexOf("--restart");
    assert.notEqual(restartFlag, -1);
    assert.equal(loginRun.argumentsList[restartFlag + 1], "no");
    for (const label of ["checking gateway Docker resources", "preparing gateway volumes", "starting codex-lb", "starting TeamClaude server", "checking codex-lb account"]) assert.ok(progress.join("").includes(`${label} (0s)`), label);
    assert.equal(clock.pendingTimers(), 0);
    const settled = progress.join("");
    clock.step(3_000);
    assert.equal(progress.join(""), settled);
    assert.equal(adapter.containers.size, 2);
    assert.deepEqual([...adapter.volumes].sort(), ["codex-lb-data", "teamclaude-data"]);
    assert.deepEqual(adapter.containers.get("teamclaude"), expectedContainer("teamclaude", TEAMCLAUDE_IMAGE, "teamclaude-data", "/data", [{ hostPort: 3456, containerPort: 3456 }], ["server", "--headless"]));
    assert.deepEqual(adapter.containers.get("codex-lb"), expectedContainer("codex-lb", CODEX_LB_IMAGE, "codex-lb-data", "/var/lib/codex-lb", [
      { hostPort: 2455, containerPort: 2455 }, { hostPort: 1455, containerPort: 1455 },
    ]));
    assert.equal(record.modelGateway?.resources.length, 4);
    assert.equal(record.modelGateway?.resources.every((resource) => resource.created), true);
    assert.equal(record.modelGateway?.publicCaPath, join(directory, "model-gateway", "teamclaude-ca.pem"));
    assert.equal(output.join("\n").includes(SECRET_SENTINEL), false);
    assert.ok(output.includes(`1. Sign in with the user name and password in ${codexLoginPaths(directory).operator}.`));
    assert.equal(output.some((line) => line.includes("public CA")), false);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "logs"), false);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "exec"), true);
    assert.equal(adapter.caReadCount, 1);
    assert.equal(adapter.containers.has("teamclaude-login"), false);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "container" && call.argumentsList[1] === "rm"), true);
    const initialized = adapter.calls.find((call) => call.argumentsList.at(-2) === "teamclaude" && call.argumentsList.at(-1) === "env");
    assert.equal(initialized?.outputMode, "discard");
    assert.equal(await readFile(record.modelGateway.publicCaPath, "utf8"), PUBLIC_CA_FIXTURE);
    assert.deepEqual(initialized?.argumentsList, [
      "exec", "--user", "1000:1000", fakeContainerId("teamclaude"), "env",
      "-u", "ALL_PROXY", "-u", "all_proxy", "-u", "HTTP_PROXY", "-u", "http_proxy",
      "-u", "HTTPS_PROXY", "-u", "https_proxy", "-u", "FTP_PROXY", "-u", "ftp_proxy",
      "-u", "NO_PROXY", "-u", "no_proxy", "teamclaude", "env",
    ]);
    const caChecks = adapter.calls.filter((call) => call.argumentsList.at(-1) === "/data/teamclaude-ca.pem" && !call.argumentsList.includes("awk"));
    assert.equal(caChecks.length, 3);
    assert.deepEqual(caChecks.map((call) => call.argumentsList.at(-2)), ["-f", "-f", "%a"]);
    const nodeExport = adapter.calls.find((call) => call.argumentsList.includes("node") && call.argumentsList.at(-1)?.includes("/data/teamclaude-ca.pem"));
    assert.ok(nodeExport);
    assert.deepEqual(nodeExport.argumentsList.slice(0, 6), [
      "exec", "--user", "1000:1000", fakeContainerId("teamclaude"), "node", "-e",
    ]);
    assert.equal(adapter.calls.some(call => call.argumentsList[0] === "cp" || call.argumentsList.includes("awk")), false);
    assert.equal(adapter.calls.some((call) => call.argumentsList.includes("--mitm")), false);
    const teamClaudeRun = adapter.calls.find((call) => call.argumentsList[0] === "run" && call.argumentsList.includes("server"));
    assert.deepEqual(teamClaudeRun?.argumentsList.slice(-3), [TEAMCLAUDE_IMAGE, "server", "--headless"]);
    assert.equal(adapter.calls.some(({ argumentsList }) => argumentsList.includes("--env")
      && !(argumentsList[0] === "run" && argumentsList.includes(CODEX_LB_IMAGE))), false);
  });
});
void test("a refused CA export leaves no final or temporary host file", async () => {
  for (const [scenario, certificate] of [["private key", PRIVATE_KEY_BUNDLE_FIXTURE],
    ["opaque certificate", PUBLIC_CA_FIXTURE.replace(PUBLIC_CA_END_MARKER, `OPAQUE TEXT\n${PUBLIC_CA_END_MARKER}`)]] as const) {
    await withTemporaryDirectory(async (directory) => {
      const adapter = new FakeDockerAdapter();
      adapter.caContentsAtNodeRead = certificate;
      const record = emptyRecord();
      const problem = await install(adapter, directory, record, []);
      const publicCaPath = join(directory, "model-gateway", "teamclaude-ca.pem");

      assert.match(problem ?? "", /TeamClaude public CA.*invalid/u, scenario);
      assert.equal(adapter.caReadCount, 1);
      assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "cp" || call.argumentsList.includes("awk")), false);
      await assert.rejects(readFile(publicCaPath, "utf8"));
      assert.deepEqual(await readdir(join(directory, "model-gateway")), []);
    });
  }
});

void test("TeamClaude waits for healthy before checking its CA using a stepped clock", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    adapter.healthStatuses = ["starting", "healthy"];
    let currentTime = 0;
    const healthPolling = {
      now: () => currentTime,
      wait: (milliseconds: number) => { currentTime += milliseconds; return Promise.resolve(); },
    };
    const problem = await install(adapter, directory, emptyRecord(), [], undefined, healthPolling);
    const healthCalls = adapter.calls.filter((call) => call.argumentsList.some((argument) => argument.includes(".State.Health.Status")));
    const firstCaCheck = adapter.calls.findIndex((call) => call.argumentsList.at(-1) === "/data/teamclaude-ca.pem");

    assert.equal(problem, undefined);
    assert.equal(currentTime, 500);
    assert.equal(healthCalls.length, 2);
    assert.ok(adapter.calls.findIndex((call) => call.argumentsList.some((argument) => argument.includes(".State.Health.Status"))) < firstCaCheck);
  });
});

void test("TeamClaude health timeout follows the injected clock", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    adapter.healthStatus = "starting";
    let currentTime = 0;
    const healthPolling = {
      now: () => currentTime,
      wait: (milliseconds: number) => { currentTime += milliseconds; return Promise.resolve(); },
    };
    const problem = await install(adapter, directory, emptyRecord(), [], undefined, healthPolling);

    assert.equal(problem, "TeamClaude server did not become healthy within 60 seconds.");
    assert.equal(currentTime, 60_000);
    assert.equal(adapter.calls.some((call) => call.argumentsList.at(-1) === "/data/teamclaude-ca.pem"), false);
  });
});

void test("reinstall adopts existing containers set to always without replacing containers or volumes", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    adapter.containers.set("teamclaude", expectedContainer("teamclaude", TEAMCLAUDE_IMAGE, "teamclaude-data", "/data", [{ hostPort: 3456, containerPort: 3456 }], ["server", "--headless"]));
    adapter.caFileExists = true;
    adapter.containers.set("codex-lb", expectedContainer("codex-lb", CODEX_LB_IMAGE, "codex-lb-data", "/var/lib/codex-lb", [
      { hostPort: 2455, containerPort: 2455 }, { hostPort: 1455, containerPort: 1455 },
    ]));
    adapter.volumes.add("teamclaude-data");
    adapter.volumes.add("codex-lb-data");
    const record = emptyRecord();
    const output: string[] = [];
    const problem = await install(adapter, directory, record, output);

    assert.equal(problem, undefined);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "run" && call.argumentsList.includes("server")), false);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "volume" && call.argumentsList[1] === "create"), false);
    assert.equal(record.modelGateway?.resources.every((resource) => !resource.created), true);
    assert.equal(adapter.containers.size, 2);
    assert.equal(output.some((line) => line.startsWith("Run TeamClaude login:")), false);
  });
});

function restartCalls(adapter: FakeDockerAdapter, ...ids: string[]): (readonly string[])[] {
  return adapter.calls.map(call => call.argumentsList).filter(args =>
    args[0] === "container" && ["update", "start", "stop", "rm"].includes(args[1] ?? "")
    && (ids.length === 0 || ids.some(id => args.at(-1) === id)));
}

for (const [name, balancer] of [["teamclaude", "claude"], ["codex-lb", "codex"]] as const) {
  for (const running of [true, false]) {
    void test(`reinstall updates ${running ? "running" : "stopped"} ${name} by ID`, async () => withTemporaryDirectory(async directory => {
      const adapter = new FakeDockerAdapter();
      const record = emptyRecord();
      assert.equal(await install(adapter, directory, record, []), undefined);
      const container = adapter.containers.get(name)!;
      const id = container.containerId;
      container.restart = "unless-stopped";
      container.running = running;
      adapter.calls.length = 0;
      const read = () => inspectGatewayBalancer({ adapter, record, stateDirectory: directory, balancer,
        signal: new AbortController().signal, dashboardSessionTransport: () => Promise.resolve(adapter.sessionState) });
      assert.deepEqual(await read(), { state: "absent" });
      assert.ok(adapter.calls.length > 0);
      assert.ok(adapter.calls.every(({ argumentsList: [command, subcommand] }) =>
        command === "container" && subcommand === "ls" || (command === "container" || command === "image") && subcommand === "inspect"));
      assert.equal(await checkModelGatewayResources({ adapter, record, stateDirectory: directory, balancers: [balancer] }), undefined);
      assert.deepEqual(restartCalls(adapter), []);
      adapter.calls.length = 0;
      const output: string[] = [];
      const terminal: string[] = [];
      assert.equal(await install(adapter, directory, record, output, undefined, undefined, {
        platform: "darwin", rerunCommand: "unused",
        progress: { isTerminal: true, write: text => terminal.push(text) },
        print: line => { output.push(line); terminal.push(`${line}\n`); },
      }), undefined);
      assert.deepEqual(restartCalls(adapter, id), [
        ["container", "update", "--restart", "always", id],
        ...(running ? [] : [["container", "start", id]]),
      ]);
      assert.ok(adapter.calls.every(({ argumentsList: args }) => (args[0] !== "run" && args[0] !== "create") || !args.includes(name)));
      assert.equal(container.restart, "always");
      assert.equal(adapter.containers.get(name)?.containerId, id);
      const changed = `${name} restart policy changed from unless-stopped to always.`;
      assert.equal(output.filter(line => line === changed).length, 1);
      assert.ok(terminal.join("").split("\n").includes(changed), terminal.join(""));
      assert.deepEqual(await read(), { state: "done-and-ours" });
      adapter.calls.length = 0;
      assert.equal(await install(adapter, directory, record, []), undefined);
      assert.deepEqual(restartCalls(adapter), []);
    }));
  }
}

for (const failure of ["exit", "throw", "unchanged"] as const) {
  void test(`restart migration handles update ${failure} and can resume`, async () => withTemporaryDirectory(async directory => {
    const adapter = new FakeDockerAdapter();
    const record = emptyRecord();
    assert.equal(await install(adapter, directory, record, []), undefined);
    const codex = adapter.containers.get("codex-lb")!;
    const claude = adapter.containers.get("teamclaude")!;
    codex.restart = claude.restart = "unless-stopped";
    if (failure !== "unchanged") claude.running = false;
    adapter.restartUpdateResults.set(claude.containerId, failure === "throw" ? new Error("update failed")
      : { exitCode: failure === "exit" ? 1 : 0, stdout: "" });
    adapter.calls.length = 0;
    const expected = failure === "unchanged"
      ? "Docker container teamclaude differs after install: restart policy is unless-stopped, expected always."
      : "Docker could not change the restart policy of container teamclaude.";
    const output: string[] = [];
    assert.equal(await install(adapter, directory, record, output), expected);
    assert.ok(!output.some(line => line.startsWith("teamclaude restart policy changed")));
    assert.deepEqual(restartCalls(adapter, codex.containerId, claude.containerId), [
      ["container", "update", "--restart", "always", codex.containerId],
      ["container", "update", "--restart", "always", claude.containerId],
    ]);
    assert.equal(codex.restart, "always");
    adapter.restartUpdateResults.clear();
    adapter.calls.length = 0;
    assert.equal(await install(adapter, directory, record, []), undefined);
    assert.deepEqual(restartCalls(adapter, codex.containerId), []);
    assert.equal(claude.restart, "always");
  }));
}

void test("legacy TeamClaude is adopted on install and stays unowned in readiness until adoption", async () => withTemporaryDirectory(async directory => {
  const adapter = new FakeDockerAdapter();
  const record = emptyRecord();
  assert.equal(await install(adapter, directory, record, []), undefined);
  const claude = adapter.containers.get("teamclaude")!;
  claude.restart = "unless-stopped";
  const installed = record.modelGateway!;
  record.modelGateway = { ...installed, resources: installed.resources.filter(resource => resource.name !== "teamclaude") };
  const inspect = () => inspectGatewayBalancer({ adapter, record, stateDirectory: directory, balancer: "claude",
    signal: new AbortController().signal });
  assert.deepEqual(await inspect(), { state: "conflicting", reason: "Gateway container ownership differs." });
  const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
  assert.equal(await installModelGateway({ adapter, record, stateDirectory: directory, platform: "darwin",
    rerunCommand: "unused", persist: async () => {}, print: () => {},
    confirmCodexLogin: () => Promise.resolve(true), receipt: receiptSite(environment, "darwin", "model-gateway") }), undefined);
  assert.deepEqual(restartCalls(adapter, claude.containerId), [["container", "update", "--restart", "always", claude.containerId]]);
  assert.equal(record.modelGateway?.resources.find(resource => resource.name === "teamclaude")?.created, false);
  const receipt = await readReceipt(receiptPath(environment, "darwin")!);
  assert.ok(receipt?.entries.some(entry => entry.kind === "docker" && entry.object === "container"
    && entry.name === "teamclaude" && entry.ownership === "pre-existing"));
  assert.deepEqual(await inspect(), { state: "done-and-ours" });
}));

void test("restart migration checks every container before updating any container", async () => withTemporaryDirectory(async directory => {
  const adapter = new FakeDockerAdapter();
  const record = emptyRecord();
  assert.equal(await install(adapter, directory, record, []), undefined);
  const claude = adapter.containers.get("teamclaude")!;
  const codex = adapter.containers.get("codex-lb")!;
  codex.restart = "unless-stopped";
  const inspect = () => inspectGatewayBalancer({ adapter, record, stateDirectory: directory, balancer: "claude",
    signal: new AbortController().signal });
  adapter.calls.length = 0;
  for (const policy of ["", "on-failure", "unless-stopped"]) {
    claude.restart = policy;
    claude.networkMode = policy === "unless-stopped" ? "host" : "bridge";
    assert.deepEqual(await inspect(), { state: "conflicting", reason: "Gateway container settings differ." });
    assert.match(await install(adapter, directory, record, []) ?? "", /Existing Docker container teamclaude differs/u);
  }
  claude.networkMode = "bridge";
  adapter.containers.set(claude.name, { ...claude, containerId: fakeContainerId(claude.name, 2) });
  assert.match(await install(adapter, directory, record, []) ?? "", /changed since Cairn recorded it/u);
  adapter.containers.set(claude.name, claude);
  const helper = expectedContainer("teamclaude-login", TEAMCLAUDE_IMAGE, "teamclaude-data", "/data", [], ["/bin/sleep", "infinity"]);
  helper.restart = "unless-stopped";
  helper.entrypoint = ["/usr/local/bin/docker-entrypoint.sh"];
  adapter.containers.set(helper.name, helper);
  assert.match(await install(adapter, directory, record, []) ?? "", /restart policy is unless-stopped, expected no/u);
  assert.deepEqual(restartCalls(adapter), []);
  adapter.containers.delete(helper.name);
  assert.equal(await install(adapter, directory, record, []), undefined);
}));

void test("an install puts the restart policy back on a container of Cairn's that a stop set to no", async () => withTemporaryDirectory(async directory => {
  const adapter = new FakeDockerAdapter();
  const record = emptyRecord();
  assert.equal(await install(adapter, directory, record, []), undefined);
  const claude = adapter.containers.get("teamclaude")!;
  claude.restart = "no";
  const output: string[] = [];
  assert.equal(await install(adapter, directory, record, output), undefined);
  assert.equal(claude.restart, "always");
  assert.ok(output.includes("teamclaude restart policy changed from no to always."), output.join("\n"));
}));

void test("signed-in gateway login migrates the restart policy with the usual prompts", async () => withTemporaryDirectory(async directory => {
  const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
  const paths = resolveHostInstallPaths(environment, "");
  const adapter = new FakeDockerAdapter();
  const record = { ...emptyRecord(), agentKinds: ["claude"] as const };
  assert.equal(await install(adapter, paths.cairnState, record, []), undefined);
  await writeInstallRecord(paths.recordPath, record);
  const prompts: string[][] = [[], []];
  for (const [index, policy] of ["always", "unless-stopped"].entries()) {
    adapter.containers.get("teamclaude")!.restart = policy;
    assert.equal(await runModelGatewayLoginCommand(["login"], { adapter, environment, platform: "darwin", stdoutIsTerminal: true,
      confirmTeamClaudeLogin: () => { prompts[index]!.push("TeamClaude"); return Promise.resolve(true); },
      loginPrompt: () => { prompts[index]!.push("login"); return Promise.resolve("yes"); },
      print: () => undefined }), 0);
  }
  assert.deepEqual(prompts[1], prompts[0]);
  assert.equal(adapter.containers.get("teamclaude")!.restart, "always");
}));

void test("effective wildcard bindings are refused even when Docker was asked for loopback", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const codexLb = expectedContainer("codex-lb", CODEX_LB_IMAGE, "codex-lb-data", "/var/lib/codex-lb", [
      { hostPort: 2455, containerPort: 2455 }, { hostPort: 1455, containerPort: 1455 },
    ]);
    codexLb.effectivePorts = {
      "2455/tcp": [{ HostIp: "0.0.0.0", HostPort: "2455" }],
      "1455/tcp": [{ HostIp: "127.0.0.1", HostPort: "1455" }],
    };
    adapter.containers.set(codexLb.name, codexLb);

    const output: string[] = [];
    const problem = await install(adapter, directory, emptyRecord(), output);

    assert.match(problem ?? "", /effective port 2455 binds to 0\.0\.0\.0/u);
    assert.equal(adapter.containers.size, 1);
    assert.equal(adapter.volumes.size, 0);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "run"
      || call.argumentsList[0] === "volume" && call.argumentsList[1] === "create"), false);
    assert.equal(output.length, 0);
  });
});

void test("effective IPv4 and IPv6 loopback bindings are accepted", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const codexLb = expectedContainer("codex-lb", CODEX_LB_IMAGE, "codex-lb-data", "/var/lib/codex-lb", [
      { hostPort: 2455, containerPort: 2455 }, { hostPort: 1455, containerPort: 1455 },
    ]);
    codexLb.effectivePorts = {
      "2455/tcp": [{ HostIp: "::1", HostPort: "2455" }],
      "1455/tcp": [{ HostIp: "127.0.0.1", HostPort: "1455" }],
    };
    adapter.containers.set(codexLb.name, codexLb);

    assert.equal(await install(adapter, directory, emptyRecord(), []), undefined);
  });
});

void test("Docker null bindings for an exposed but unpublished TeamClaude port are accepted", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    adapter.accountFileExists = false;
    adapter.loginResult = { exitCode: 1, stdout: "" };
    adapter.reportUnpublishedTeamClaudeExposure = true;

    const problem = await install(adapter, directory, emptyRecord(), []);

    assert.equal(problem, "TeamClaude login incomplete.");
    assert.equal(adapter.containers.get("teamclaude")?.running, true);
  });
});

void test("reinstall reuses volumes and preserves which resources Cairn created", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const record = emptyRecord(), output: string[] = [], prompts: string[] = [];
    assert.equal(await install(adapter, directory, record, output), undefined);
    const priorResources = record.modelGateway?.resources;
    adapter.calls.length = 0;
    assert.equal(await installModelGateway({ adapter, record, stateDirectory: directory, platform: "darwin",
      rerunCommand: "unused", persist: () => Promise.resolve(), print: line => output.push(line), stdoutIsTerminal: true,
      loginPrompt: question => { prompts.push(question); return Promise.resolve("no"); } }), undefined);
    assert.deepEqual(prompts, []);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "run" && call.argumentsList.includes("server")), false);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "volume" && call.argumentsList[1] === "create"), false);
    assert.deepEqual(record.modelGateway?.resources, priorResources);
    assert.equal(record.modelGateway?.resources.every((resource) => resource.created), true);
  });
});

void test("CAI-3224 a volume Cairn creates carries the creation label", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const record = { ...emptyRecord(), agentKinds: ["codex"] as const };
    assert.equal(await install(adapter, directory, record, []), undefined);
    assert.equal(adapter.volumeLabels.get("codex-lb-data"), CAIRN_CREATED_LABEL);
    assert.equal(adapter.calls.some((call) => call.argumentsList[1] === "create" && call.argumentsList.includes(CAIRN_CREATED_LABEL)), true);
  });
});

for (const [name, prepare, expected] of [
  ["a labelled volume found on reinstall is recorded as created", (adapter: FakeDockerAdapter) => { adapter.volumeLabels.set("codex-lb-data", CAIRN_CREATED_LABEL); }, true],
  ["an unlabelled volume found on reinstall is not created", () => undefined, false],
  ["an unreadable label counts as unlabelled and the install continues", (adapter: FakeDockerAdapter) => {
    adapter.volumeLabels.set("codex-lb-data", CAIRN_CREATED_LABEL);
    adapter.volumeInspectFailure = { exitCode: 1, stdout: "", stderr: "inspect failed" };
  }, false],
] as const) void test(`CAI-3224 ${name}`, async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    adapter.volumes.add("codex-lb-data");
    prepare(adapter);
    const record = { ...emptyRecord(), agentKinds: ["codex"] as const };
    assert.equal(await install(adapter, directory, record, []), undefined);
    assert.equal(record.modelGateway?.resources.find((resource) => resource.kind === "volume" && resource.name === "codex-lb-data")?.created, expected);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "volume" && call.argumentsList[1] === "create"), false);
  });
});

const GATEWAY_LIST = ["container", "ls", "--all", "--no-trunc", "--format", "{{.ID}}"];
const DOCKER_VERSION = ["info", "--format", "{{.ServerVersion}}"];
const RECORDED_GATEWAY = fakeContainerId("codex-lb");

function gatewayDockerRecord(directory: string, containerId?: string): NonNullable<InstallRecord["modelGateway"]> {
  return { publicCaPath: teamClaudeCaPath(directory), resources: [{ kind: "container", name: "codex-lb", image: CODEX_LB_IMAGE,
    created: true, volume: "codex-lb-data", ports: [2455, 1455], ...(containerId === undefined ? {} : { containerId }) }] };
}

for (const state of ["stopped", "missing record", "invalid record", "unreadable record"] as const) void test(`configured Windows Docker reads the gateway record: ${state}`, async () =>
  withTemporaryDirectory(async directory => {
    const environment = { HOME: directory, USERPROFILE: directory, LOCALAPPDATA: directory, XDG_STATE_HOME: directory };
    const { recordPath } = resolveHostInstallPaths(environment, "");
    await mkdir(dirname(recordPath), { recursive: true });
    if (state === "stopped") await writeInstallRecord(recordPath, { ...emptyRecord(), modelGateway: gatewayDockerRecord(directory, RECORDED_GATEWAY) });
    if (state === "invalid record") await writeFile(recordPath, "{");
    if (state === "unreadable record") await mkdir(recordPath);
    const container = { ...codexContainer(), running: false };
    const calls: string[] = [];
    const adapter = createConfiguredGatewayDockerAdapter("win32", environment, (program, args) => {
      calls.push([program, ...args].join(" "));
      const stdout = args.at(-1) === "{{.ID}}" ? program === "wsl.exe" && args.includes("--all") ? container.containerId : "" : program;
      return Promise.resolve({ exitCode: 0, stdout });
    });
    const selected = state === "stopped" ? "wsl.exe" : "docker";
    for (const attempt of ["first", "cached"]) assert.equal((await adapter.run(DOCKER_VERSION)).stdout, selected, attempt);
    assert.deepEqual(calls, state === "stopped" ? [
      ["docker", ...GATEWAY_LIST].join(" "), ["wsl.exe", "--exec", "docker", ...GATEWAY_LIST].join(" "),
      ...Array<string>(2).fill(["wsl.exe", "--exec", "docker", ...DOCKER_VERSION].join(" ")),
    ] : [["docker", ...DOCKER_VERSION].join(" ")]);
  }));

type GatewayProbe = Readonly<{ id?: string; delay?: number; exitCode?: number }>;

for (const { name, native, wsl, order } of [
  { name: "native proof", native: { id: RECORDED_GATEWAY }, wsl: { delay: Infinity }, order: ["docker", "docker"] },
  { name: "native late and WSL empty", native: { delay: 20_000 }, wsl: {}, order: ["docker", "wsl.exe", "docker"] },
  { name: "WSL needs eight seconds", native: {}, wsl: { id: RECORDED_GATEWAY, delay: 8_000 }, order: ["docker", "wsl.exe", "wsl.exe"] },
  { name: "native never answers", native: { delay: Infinity }, wsl: { id: RECORDED_GATEWAY }, order: ["docker", "wsl.exe", "wsl.exe"] },
  { name: "both engines hold recorded containers", native: { id: RECORDED_GATEWAY }, wsl: { id: RECORDED_GATEWAY }, order: ["docker", "docker"] },
  { name: "native prints the ID but fails", native: { id: RECORDED_GATEWAY, exitCode: 1 }, wsl: { id: RECORDED_GATEWAY }, order: ["docker", "wsl.exe", "wsl.exe"] },
  { name: "native has another ID under the same name and label", native: {},
    wsl: { id: RECORDED_GATEWAY }, order: ["docker", "wsl.exe", "wsl.exe"] },
] satisfies { name: string; native: GatewayProbe; wsl: GatewayProbe; order: string[] }[]) void test(`Windows selects Docker by recorded container ID: ${name}`, async () => {
  const clock = new SteppedAdmissionClock();
  const calls: string[] = [];
  const other = new FakeDockerAdapter();
  if (name === "native has another ID under the same name and label") {
    const container = { ...codexContainer(), containerId: fakeContainerId("codex-lb", 2) };
    other.containers.set(container.name, container);
    other.labelled.add(container.name);
  }
  const runner: DockerProgramRunner = (program, args) => {
    calls.push(program);
    if (args.at(-1) === "{{.ServerVersion}}") return Promise.resolve({ exitCode: 0, stdout: program });
    assert.deepEqual(program === "docker" ? args : args.slice(2), GATEWAY_LIST);
    const probe: GatewayProbe = program === "docker" ? native : wsl;
    if (probe.delay !== undefined) queueMicrotask(() => clock.step(Math.min(probe.delay!, WSL_HOLDER_START_MILLISECONDS)));
    const result = { exitCode: probe.exitCode ?? 0, stdout: probe.id ?? (program === "docker" ? other.containers.get("codex-lb")?.containerId ?? "" : "") };
    return (probe.delay ?? 0) >= WSL_HOLDER_START_MILLISECONDS ? new Promise(() => {}) : Promise.resolve().then(() => result);
  };
  const adapter = createModelGatewayDockerAdapter("win32", runner, undefined, undefined, undefined, undefined,
    () => Promise.resolve({ gateway: gatewayDockerRecord("/fixture", RECORDED_GATEWAY) }), clock);
  const result = await adapter.run(DOCKER_VERSION);
  assert.equal(result.stdout, order.at(-1));
  assert.deepEqual(calls, order);
  if (name === "native never answers") assert.equal(clock.now(), WSL_HOLDER_START_MILLISECONDS);
});

void test("Docker container search distinguishes an empty listing from an unavailable engine", async () => {
  const clock = new SteppedAdmissionClock();
  const reading = await findGatewayDocker(program => Promise.resolve({ exitCode: program === "docker" ? 0 : 1, stdout: "" }),
    new Set([RECORDED_GATEWAY]), clock);
  assert.deepEqual(reading, { kind: "not-found", native: "absent", wsl: "unavailable" });
});

for (const platform of ["win32", "darwin", "linux"] as const) void test(`Docker preserves the default search without Windows container proof on ${platform}`, async () => {
  const calls: string[][] = [];
  let reads = 0;
  const adapter = createModelGatewayDockerAdapter(platform, (program, args) => {
    calls.push([program, ...args]);
    return Promise.resolve({ exitCode: program === "docker" ? 1 : 0, stdout: program === "docker" ? "" : "WSL" });
  }, undefined, undefined, undefined, undefined, () => {
    reads += 1;
    return Promise.resolve({ gateway: gatewayDockerRecord("/fixture", platform === "win32" ? undefined : RECORDED_GATEWAY) });
  });
  assert.equal((await adapter.run(DOCKER_VERSION)).exitCode, platform === "win32" ? 0 : 1);
  assert.deepEqual(calls, platform === "win32" ? [["docker", ...DOCKER_VERSION], ["wsl.exe", "--exec", "docker", ...DOCKER_VERSION]]
    : [["docker", ...DOCKER_VERSION]]);
  assert.equal(reads, platform === "win32" ? 1 : 0);
});

void test("an interrupted Windows container search leaves Docker discovery retryable", async () => {
  const first = new AbortController(), caller = new AbortController();
  const stopped = new Error("caller stopped");
  const calls: string[][] = [];
  let gateway: InstallRecord["modelGateway"] = undefined;
  const adapter = createModelGatewayDockerAdapter("win32", (program, args) => {
    calls.push([program, ...args]);
    if (gateway === undefined) { first.abort(); return Promise.resolve({ exitCode: 1, stdout: "" }); }
    if (calls.length === 1) caller.abort(stopped);
    return Promise.resolve({ exitCode: 0, stdout: args.at(-1) === "{{.ID}}" ? RECORDED_GATEWAY : "native" });
  }, undefined, undefined, undefined, undefined, () => Promise.resolve({ gateway }));
  await adapter.run(DOCKER_VERSION, "capture", first.signal);
  assert.ok(adapter.failedServerProbes);
  calls.length = 0;
  gateway = gatewayDockerRecord("/fixture", RECORDED_GATEWAY);
  await assert.rejects(adapter.run(DOCKER_VERSION, "capture", caller.signal), stopped);
  assert.deepEqual(calls, [["docker", ...GATEWAY_LIST]]);
  assert.equal((await adapter.run(DOCKER_VERSION)).stdout, "native");
  assert.deepEqual([adapter.unavailableReason, adapter.failedServerProbes], [undefined, undefined]);
});

void test("Windows setup settles Docker before checking gateway containers", async () => {
  const docker = new FakeDockerAdapter();
  docker.containers.set("codex-lb", codexContainer());
  const clock = new SteppedAdmissionClock();
  const stateDirectory = resolve("/fixture");
  const gateway = gatewayDockerRecord(stateDirectory, fakeContainerId("codex-lb", 2));
  const adapter = createModelGatewayDockerAdapter("win32", (program, args, mode) => {
    if (args.at(-1) === "{{.ID}}") {
      if (program === "wsl.exe") clock.step(8_000);
      return Promise.resolve({ exitCode: 0, stdout: RECORDED_GATEWAY });
    }
    if (args[0] === "info") return Promise.resolve({ exitCode: 0, stdout: "native" });
    return docker.run(args, mode);
  }, undefined, undefined, undefined, undefined, () => Promise.resolve({ gateway }), clock);
  const signal = new AbortController().signal;
  assert.deepEqual(await inspectGatewayContainers({ adapter, clock, signal, stateDirectory,
    record: { ...emptyRecord(), modelGateway: gateway }, kinds: ["codex"] }), { state: "done-and-ours" });
});

void test("Windows setup bounds Docker settling and retries when every probe hangs", async () => {
  const clock = new SteppedAdmissionClock();
  const stateDirectory = resolve("/fixture");
  const gateway = gatewayDockerRecord(stateDirectory, RECORDED_GATEWAY);
  const calls: number[] = [];
  const adapter = createModelGatewayDockerAdapter("win32", () => {
    calls.push(clock.now());
    return new Promise(() => {});
  }, undefined, undefined, undefined, undefined, () => Promise.resolve({ gateway }), clock);
  const checking = inspectGatewayContainers({ adapter, clock, signal: new AbortController().signal, stateDirectory,
    record: { ...emptyRecord(), modelGateway: gateway }, kinds: ["codex"] });
  const turn = () => new Promise<undefined>(resolve => setImmediate(() => resolve(undefined)));
  for (const elapsed of [0, 15_000, 30_000, 45_000]) {
    await turn();
    assert.equal(calls.at(-1), elapsed);
    clock.step(elapsed === 45_000 ? 5_000 : 15_000);
  }
  assert.equal((await Promise.race([checking, turn()]))?.state, "unknown");
  assert.deepEqual(calls, [0, 15_000, 30_000, 45_000]);
  assert.equal(clock.now(), 50_000);
});

void test("Windows Docker discovery aborts when the record read is cancelled", async () => {
  const caller = new AbortController();
  const stopped = new Error("record read cancelled");
  const calls: string[] = [];
  const adapter = createModelGatewayDockerAdapter("win32", program => {
    calls.push(program);
    return Promise.resolve({ exitCode: 0, stdout: "native" });
  }, undefined, undefined, undefined, undefined, () => {
    caller.abort(stopped);
    return Promise.resolve({});
  });
  await assert.rejects(adapter.run(DOCKER_VERSION, "capture", caller.signal), stopped);
  assert.deepEqual(calls, []);
});

void test("Windows guided setup uses interactive login and filtered dashboard guidance", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    adapter.accountFileExists = false;
    const output: string[] = [];
    const record = emptyRecord();
    const created: string[][] = [];
    const problem = await installModelGateway({ adapter, stateDirectory: directory, rerunCommand: memberGatewayRerunCommand("windows-test"),
      confirmTeamClaudeLogin: () => Promise.resolve(true), stdoutIsTerminal: true, confirmCodexLogin: () => Promise.resolve(true), platform: "win32", record, persist: () => Promise.resolve(), print: (line) => output.push(line),
      createPrivateDirectories: recordingPrivateDirectories(created) });

    assert.equal(problem, undefined);
    assert.deepEqual([...new Set(created.flat())], [join(directory, "model-gateway")], "the CA folder, which also holds the client key and codex-lb's logins, was not created private");
    assert.ok(adapter.calls.some((call) => call.argumentsList.includes("login") && call.outputMode === "inherit"));
    assert.ok(output.includes(`1. Sign in with the user name and password in ${codexLoginPaths(directory).operator}.`));
    assert.equal(output.some((line) => line.includes("rerun:")), false);
  });
});

void test("Windows Docker commands run through WSL and export the CA through stdout", async () => {
  await withTemporaryDirectory(async (directory) => {
    const calls: Array<Readonly<{ program: string; argumentsList: readonly string[]; outputMode: DockerOutputMode }>> = [];
    const docker = new FakeDockerAdapter();
    const hostCaPath = join(directory, "teamclaude-ca.pem");
    // WSL reports POSIX paths whatever the host is.
    const translatedCaPath = posix.join("/mnt/wsl-fixture", "teamclaude-ca.pem");
    const programRunner = createWindowsDockerProgramRunner(calls, docker, hostCaPath, translatedCaPath);
    const adapter = createModelGatewayDockerAdapter("win32", programRunner, undefined, (program, argumentsList, input, signal, output) => {
      calls.push({ program, argumentsList: [...argumentsList], outputMode: "capture" });
      return docker.runWithInput(argumentsList.slice(2), input, signal, output);
    });
    const output: string[] = [];
    const record = emptyRecord();
    const plan = { teamClaudeName: "teamclaude-win-test", teamClaudeVolume: "teamclaude-win-test-data",
      teamClaudeHostPort: 13456, codexLbName: "codex-lb-win-test", codexLbVolume: "codex-lb-win-test-data",
      codexDashboardHostPort: 12455, codexOAuthHostPort: 11455, publicCaPath: hostCaPath };

    assert.equal(await dockerAvailable(adapter), true);
    assert.equal(await adapter.hostPath(hostCaPath), translatedCaPath);
    assert.equal(await installModelGateway({ adapter, stateDirectory: directory, rerunCommand: memberGatewayRerunCommand("windows-test"), platform: "win32", record, persist: () => Promise.resolve(),
      stdoutIsTerminal: true, confirmCodexLogin: () => Promise.resolve(true), print: (line) => output.push(line), planOverride: plan,
      createPrivateDirectories: recordingPrivateDirectories([]) }, docker), undefined);

    assert.equal(docker.containers.size, 2);
    assert.equal(record.modelGateway?.resources.length, 4);
    assert.equal((await readFile(hostCaPath, "utf8")), PUBLIC_CA_FIXTURE);
    assertWindowsDockerCalls(calls);
    assert.equal(output.some((line) => line.includes(hostCaPath)), false);
    assert.equal(output.some((line) => line.startsWith("Run TeamClaude login:")), false);
    assert.ok(output.includes("http://127.0.0.1:12455"));
  });
});

void test("CAI-6887 a member becomes the gateway machine without a sign-in", async () => {
  const fixture = await memberFixture();
  try {
    const adapter = new FakeDockerAdapter();
    adapter.accountFileExists = false;
    adapter.codexPresence = { exitCode: 0, stdout: "0\n" };
    fixture.control.admission = { kind: "admitted", nodeId: "member-node", modelGateway: { mode: "gateway", gatewayNodeId: "member-node", relayUrl: "wss://localhost", balancers: ["claude", "codex"] } };
    const opens: string[] = [], lines: string[] = [];
    const print = (line: string) => { lines.push(line); };
    const outcome = await runMemberInstall({ ...memberRequest, modelGateway: true }, { ...fixture.context, print, warn: print, stdoutIsTerminal: true, docker: adapter, modelGatewayRuntime: {
      loginPrompt: () => assert.fail("asked a person"), dashboardBrowser: recordingBrowser(opens, true), dashboardSessionTransport: () => Promise.resolve(adapter.sessionState) } });
    assert.equal(outcome.status, "written", JSON.stringify(outcome));
    assert.deepEqual([["teamclaude", "codex-lb", "teamclaude-login"].map((name) => adapter.containers.get(name)?.running), accountRows(adapter), opens], [[true, true, undefined], [PLACEHOLDER_ROW], []]);
    assert.ok(lines.includes("Gateways running. Add accounts with: cairn model-gateway login"), lines.join("\n"));
    const folder = join(fixture.paths.cairnState, "model-gateway");
    assert.deepEqual((await readdir(folder)).filter((name) => name !== "client-key").sort(), ["codex-lb-guest.json", "codex-lb-logins.json", "codex-lb-operator.json", "teamclaude-ca.pem"]);
    // An uninstall starts PowerShell on Windows, and this file may start it only so often.
    if (process.platform === "win32") return;
    await runUninstallCommand(["--yes"], { ...memberUninstallContext(fixture), docker: adapter, print });
    assert.deepEqual([adapter.containers.size, adapter.volumes.size], [0, 0], lines.join("\n"));
    await assert.rejects(readdir(folder), { code: "ENOENT" });
  } finally { await fixture.close(); }
});

// The list is one for every system; on Windows the key writer needs folder rights that PowerShell sets, which this file rations.
void test("CAI-7298 every file a gateway writes is on the move's list or named as staying", { skip: process.platform === "win32" }, async () => {
  const fixture = await memberFixture();
  try {
    const adapter = new FakeDockerAdapter();
    adapter.accountFileExists = false;
    adapter.codexPresence = { exitCode: 0, stdout: "0\n" };
    fixture.control.admission = { kind: "admitted", nodeId: "member-node", modelGateway: { mode: "gateway", gatewayNodeId: "member-node", relayUrl: "wss://localhost", balancers: ["claude", "codex"] } };
    const outcome = await runMemberInstall({ ...memberRequest, modelGateway: true }, { ...fixture.context, print: () => {}, warn: () => {}, stdoutIsTerminal: true, docker: adapter, modelGatewayRuntime: {
      loginPrompt: () => assert.fail("asked a person"), dashboardBrowser: recordingBrowser([], true), dashboardSessionTransport: () => Promise.resolve(adapter.sessionState) } });
    assert.equal(outcome.status, "written", JSON.stringify(outcome));
    const places = { stateDirectory: fixture.paths.cairnState, connectorStateRoot: join(fixture.paths.cairnState, "connector") };
    // The connector writes the keys, with this class.
    await new GatewayKeyRecords({ path: join(places.connectorStateRoot, "gateway-keys", "keys.json") }).replace([]);
    const moved = new Set(gatewayMoveFiles(places).map((file) => file.path));
    const unlisted: string[] = [];
    for (const [root, folder, staying] of [[places.stateDirectory, "model-gateway", GATEWAY_MOVE_STAYING.state], [places.connectorStateRoot, "", GATEWAY_MOVE_STAYING.connector]] as const) {
      for (const entry of await readdir(join(root, folder), { recursive: true, withFileTypes: true })) {
        const path = join(entry.parentPath, entry.name), name = relative(root, path).replaceAll("\\", "/");
        if (!entry.isDirectory() && !moved.has(path) && !Object.keys(staying).some((kept) => name === kept || name.startsWith(`${kept}/`))) unlisted.push(name);
      }
    }
    assert.deepEqual(unlisted, []);
  } finally { await fixture.close(); }
});

type SavedUsage = Readonly<{ codex?: unknown; claude?: unknown }> | undefined;
/** A member that installs as the gateway machine; each install returns its saved usage settings. */
async function withGatewayMember(balancers: readonly ("claude" | "codex")[], body: (member: Readonly<{
  adapter: FakeDockerAdapter; reader: unknown; install: () => Promise<SavedUsage>; change: (update: (connector: Record<string, unknown>) => void) => Promise<void>;
}>) => Promise<void>): Promise<void> {
  const fixture = await memberFixture();
  try {
    const adapter = new FakeDockerAdapter(), files = codexLoginPaths(fixture.paths.cairnState);
    const read = async () => JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { connector: Record<string, unknown> & { providerUsage?: SavedUsage } };
    await body({ adapter, reader: { port: CODEX_LB_HOST_PORT, guestPasswordPath: files.guest, adminLoginPath: files.operator },
      install: async () => {
        fixture.control.admission = { kind: "admitted", nodeId: "member-node", modelGateway: { mode: "gateway", gatewayNodeId: "member-node", relayUrl: "wss://localhost", balancers: [...balancers] } };
        const outcome = await runMemberInstall({ ...memberRequest, modelGateway: true }, { ...fixture.context, docker: adapter,
          modelGatewayRuntime: { dashboardSessionTransport: () => Promise.resolve(adapter.sessionState) } });
        assert.equal(outcome.status, "written", JSON.stringify(outcome));
        return (await read()).connector.providerUsage;
      },
      change: async (update) => { const config = await read(); update(config.connector); await writeFile(fixture.paths.configPath, JSON.stringify(config)); } });
  } finally { await fixture.close(); }
}

void test("CAI-6954 a member that becomes the Codex gateway reads its accounts with Cairn's logins, and a rerun leaves a removed setting out", async () => withGatewayMember(["claude", "codex"], async (member) => {
  assert.deepEqual(await member.install(), { codex: member.reader });
  assert.deepEqual(await member.install(), { codex: member.reader });
  await member.change((connector) => { delete connector.providerUsage; });
  assert.equal(await member.install(), undefined);
}));

for (const [stop, message] of [["container", /could not create container/u], ["volume", /could not create named volume/u]] as const) void test(`CAI-6954 a member whose first install stopped at codex-lb's ${stop} gets its reader on the rerun`, async () => withGatewayMember(["codex"], async (member) => {
  const run = member.adapter.run.bind(member.adapter);
  member.adapter.run = async (argumentsList, mode) => {
    if (stop === "container" && ["create", "run"].includes(argumentsList[0]!)) return { exitCode: 1, stdout: "" };
    const result = await run(argumentsList, mode);
    // The volume is made, and the install record does not name it yet.
    if (stop === "volume" && argumentsList[0] === "volume" && argumentsList[1] === "create") throw new Error("stopped");
    return result;
  };
  await assert.rejects(member.install(), message);
  assert.deepEqual([...member.adapter.volumes], ["codex-lb-data"]);
  member.adapter.run = run;
  assert.deepEqual(await member.install(), { codex: member.reader });
}));

void test("CAI-6954 a member's gateway without Codex gets no usage setting until Codex is added", async () => {
  const balancers: ("claude" | "codex")[] = ["claude"];
  await withGatewayMember(balancers, async (member) => {
    assert.equal(await member.install(), undefined);
    balancers.push("codex");
    assert.deepEqual(await member.install(), { codex: member.reader });
  });
});

void test("CAI-6954 a member whose Docker fails once to list volumes refuses before it writes the gateway", async () => {
  const fixture = await memberFixture();
  try {
    const docker = new FakeDockerAdapter(), run = docker.run.bind(docker);
    let failed = false;
    // Only the first listing fails, so the gateway install itself would go on.
    docker.run = (argumentsList, mode) => { if (failed || argumentsList[0] !== "volume") return run(argumentsList, mode); failed = true; return Promise.resolve({ exitCode: 1, stdout: "" }); };
    fixture.control.admission = { kind: "admitted", nodeId: "member-node", modelGateway: { mode: "gateway", gatewayNodeId: "member-node", relayUrl: "wss://localhost", balancers: ["codex"] } };
    const outcome = await runMemberInstall({ ...memberRequest, modelGateway: true }, { ...fixture.context, docker });
    assert.match(outcome.status === "refused" ? outcome.reason : outcome.status, /Docker could not inspect named volume codex-lb-data\./u);
    const { connector } = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { connector: Record<string, unknown> };
    assert.deepEqual([connector.modelGateway, connector.providerUsage, docker.containers.size], [undefined, undefined, 0]);
  } finally { await fixture.close(); }
});

void test("CAI-6954 a member that takes over an owner's codex-lb gets no usage setting", async () => withGatewayMember(["codex"], async (member) => {
  member.adapter.volumes.add("codex-lb-data");
  assert.equal(await member.install(), undefined);
}));

/** A gateway-machine member installed once, then its config given a saved Docker endpoint before the rerun. */
async function withSavedDockerHost(body: (rerun: () => Promise<InstallOutcome>, supplied: Parameters<typeof runMemberInstall>[1], configPath: string) => Promise<void>): Promise<void> {
  const fixture = await memberFixture();
  try {
    // Install readiness resolves the relay hostname for real; localhost answers at once where a .test name waits on DNS.
    fixture.control.admission = { kind: "admitted", nodeId: "member-node", modelGateway: {
      mode: "gateway", gatewayNodeId: "member-node", relayUrl: "wss://localhost", balancers: ["claude"] } };
    const supplied = { ...fixture.context, docker: new FakeDockerAdapter() };
    const request = { ...memberRequest, modelGateway: true };
    const first = await runMemberInstall(request, supplied);
    assert.equal(first.status, "written", first.status === "refused" ? first.reason : "");
    const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { connector: { modelGateway: Record<string, unknown> } };
    config.connector.modelGateway.dockerHost = SAVED_DOCKER_HOST;
    await writeFile(fixture.paths.configPath, JSON.stringify(config));
    await body(() => runMemberInstall(request, supplied), supplied, fixture.paths.configPath);
  } finally { await fixture.close(); }
}
const SAVED_DOCKER_HOST = "ssh://cairn@gateway-guest";

void test("CAI-5818 a gateway machine's member install rerun keeps the saved dockerHost", async () => withSavedDockerHost(async (rerun, _supplied, configPath) => {
  assert.equal((await rerun()).status, "written");
  const committed = JSON.parse(await readFile(configPath, "utf8")) as { connector?: { modelGateway?: { dockerHost?: string } } };
  assert.equal(committed.connector?.modelGateway?.dockerHost, SAVED_DOCKER_HOST);
}));

void test("CAI-5818 member setup over a gateway machine's saved dockerHost reports done-and-ours", async () => withSavedDockerHost(async (rerun, supplied) => {
  assert.equal((await rerun()).status, "written");
  assert.equal((await checkSetupMember({ ...memberRequest, modelGateway: true }, supplied, new AbortController().signal)).state, "done-and-ours");
}));

void test("only absent pinned images are pulled before any container and install reaches account login", async () => {
  for (const missing of [[], [TEAMCLAUDE_IMAGE], [CODEX_LB_IMAGE], [TEAMCLAUDE_IMAGE, CODEX_LB_IMAGE]]) {
    await withTemporaryDirectory(async (directory) => {
      const adapter = new FakeDockerAdapter();
      for (const image of missing) adapter.missingImages.add(image);
      adapter.accountFileExists = false;
      const output: string[] = [];
      assert.equal(await install(adapter, directory, emptyRecord(), output), undefined);
      assert.deepEqual(adapter.calls.filter((call) => call.argumentsList[0] === "pull").map((call) => call.argumentsList),
        missing.map((image) => ["pull", image]));
      const firstCreation = adapter.calls.findIndex((call) => call.argumentsList[0] === "run");
      for (const image of missing) {
        const pullIndex = adapter.calls.findIndex((call) => call.argumentsList[0] === "pull" && call.argumentsList[1] === image);
        assert.ok(pullIndex < firstCreation);
        assert.ok(adapter.calls.slice(pullIndex + 1, firstCreation).some((call) => call.argumentsList[0] === "image" && call.argumentsList.at(-1) === image));
      }
      assert.equal(adapter.containers.size, 2);
      assert.ok(output.includes("TeamClaude is serving."));
    });
  }
});

void test("a pinned image pull failure names the image and error and creates nothing", async () => {
  for (const failure of [{ exitCode: 1, stdout: "", stderr: "registry unavailable" }, new Error("spawn failed"), { exitCode: 7, stdout: "" }]) {
    await withTemporaryDirectory(async (directory) => {
      const adapter = new FakeDockerAdapter();
      adapter.missingImages.add(CODEX_LB_IMAGE);
      adapter.pullFailure = failure;
      const problem = await install(adapter, directory, emptyRecord(), []);
      assert.ok(problem?.includes(CODEX_LB_IMAGE));
      assert.ok(problem?.includes(failure instanceof Error ? failure.message : failure.stderr ?? "Docker exit code 7"));
      assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "run"), false);
      assert.equal(adapter.containers.size, 0);
      assert.equal(adapter.volumes.size, 0);
    });
  }
});

void test("an inspection failure other than absence refuses without pulling", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    adapter.imageInspectionFailure = { exitCode: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
    assert.match(await install(adapter, directory, emptyRecord(), []) ?? "", /could not be read/u);
    assert.equal(adapter.calls.some((call) => ["pull", "run"].includes(call.argumentsList[0]!)), false);
    assert.equal(adapter.containers.size, 0);
    assert.equal(adapter.volumes.size, 0);
  });
});

for (const pulled of [false, true]) void test(`${pulled ? "freshly pulled" : "already present"} pinned images with mismatched RepoDigests refuse before creation`, async () => {
  for (const image of [TEAMCLAUDE_IMAGE, CODEX_LB_IMAGE]) {
    await withTemporaryDirectory(async (directory) => {
      const adapter = new FakeDockerAdapter();
      if (pulled) adapter.missingImages.add(image);
      const wrongDigest = image === TEAMCLAUDE_IMAGE ? MODEL_GATEWAY_IMAGES.codex.repoDigest : MODEL_GATEWAY_IMAGES.claude.repoDigest;
      adapter.imageDigestInspections.set(image, { exitCode: 0, stdout: JSON.stringify([wrongDigest]) });
      const problem = await install(adapter, directory, emptyRecord(), []);
      assert.equal(problem, `Pinned image ${image} does not match its pinned digest.`);
      assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "run" || call.argumentsList[0] === "container" && call.argumentsList[1] === "create"), false);
      assert.equal(adapter.containers.size, 0);
      assert.equal(adapter.volumes.size, 0);
    });
  }
});

void test("A5 password reset selects the newer supported banner through guided install", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = ownersCodexLb();
    const resetTokenFixture = Buffer.alloc(32, 7).toString("base64url");
    const resetBanner = BOOTSTRAP_BANNER_FIXTURE.replace("first-run", "password-removed").replace(BOOTSTRAP_TOKEN_FIXTURE, resetTokenFixture);
    adapter.bootstrapLog = `${BOOTSTRAP_BANNER_FIXTURE}\n${resetBanner}`;
    const output: string[] = [];
    assert.equal(await install(adapter, directory, emptyRecord(), output), undefined);
    assert.ok(output.includes(`Bootstrap token: ${resetTokenFixture}`));
    assert.equal(output.includes(`Bootstrap token: ${BOOTSTRAP_TOKEN_FIXTURE}`), false);
  });
});

for (const marker of [false, true]) void test(`A5 configured live session ignores historical banner (marker=${marker})`, async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const record = emptyRecord();
    assert.equal(await install(adapter, directory, record, []), undefined);
    if (!marker) record.modelGateway = { resources: record.modelGateway!.resources, publicCaPath: record.modelGateway!.publicCaPath };
    adapter.calls.length = 0;
    adapter.sessionCalls.length = 0;
    const output: string[] = [];
    assert.equal(await installModelGateway({ adapter, record, stateDirectory: directory, platform: "darwin", rerunCommand: "unused",
      stdoutIsTerminal: true, persist: () => Promise.resolve(), print: (line) => output.push(line),
      confirmExistingCodexLogin: () => Promise.resolve(true) }), undefined);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "logs"), false);
    assert.equal(output.some((line) => line.includes(BOOTSTRAP_TOKEN_FIXTURE)), false);
    assert.ok(adapter.sessionCalls.length > 0);
  });
});

void test("A2 delayed banner waits on stepped clock and confirms provider login", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = ownersCodexLb();
    adapter.bootstrapReads = [{ exitCode: 0, stdout: "starting" }, { exitCode: 0, stdout: BOOTSTRAP_BANNER_FIXTURE }];
    const clock = new SteppedAdmissionClock();
    const output: string[] = [];
    const inputs = { adapter, record: emptyRecord(), stateDirectory: directory, platform: "darwin" as const,
      rerunCommand: "unused", clock, stdoutIsTerminal: true, persist: () => Promise.resolve(), print: (line: string) => output.push(line),
      confirmCodexLogin: () => { assert.ok(output.includes("4. Come back here and answer y.")); return Promise.resolve(true); } };
    assert.equal(await installModelGateway(inputs), undefined);
    assert.ok(clock.now() > 0);
    assert.equal(adapter.calls.filter((call) => call.argumentsList[0] === "logs").length, 2);
  });
});

void test("cold codex-lb waits for the dashboard before printing the token and sign-in steps", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = ownersCodexLb();
    adapter.sessionReads = Array.from({ length: 3 }, () => new Error("connect ECONNREFUSED"));
    const clock = new SteppedAdmissionClock();
    const output: string[] = [];
    assert.equal(await installModelGateway({ adapter, record: emptyRecord(), stateDirectory: directory, platform: "darwin",
      rerunCommand: "unused", clock, stdoutIsTerminal: true, persist: () => Promise.resolve(), print: (line) => output.push(line),
      confirmCodexLogin: () => {
        const tokenLine = output.indexOf(`Bootstrap token: ${BOOTSTRAP_TOKEN_FIXTURE}`);
        assert.ok(tokenLine >= 0);
        assert.deepEqual(output.slice(tokenLine + 1, tokenLine + 5), [
          "1. Set your own dashboard password, using the bootstrap token to get into codex-lb.", "2. Open Accounts at the top.",
          "3. Click Add account and sign in with your ChatGPT account.", "4. Come back here and answer y.",
        ]);
        return Promise.resolve(true);
      } }), undefined);
    assert.equal(clock.now(), 1_500);
    assert.equal(output.filter((line) => line === "Waiting for codex-lb to start.").length, 1);
    assert.equal(output.includes("codex-lb setup could not be verified."), false);
    assert.equal(clock.pendingTimers(), 0);
  });
});

void test("a legacy gateway install record resumes with Claude and Codex", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const record = emptyRecord();
    assert.equal(await install(adapter, directory, record, []), undefined);
    const { resources, publicCaPath } = record.modelGateway!;
    const legacy = { ...record, modelGateway: { resources, publicCaPath } };
    delete legacy.agentKinds;
    const recordPath = join(directory, "install-record.json");
    await writeInstallRecord(recordPath, legacy);
    const problems: string[] = [];
    const read = await readInstallRecord(recordPath, problems);
    assert.deepEqual(problems, []);
    assert.deepEqual(read.modelGateway, legacy.modelGateway);
    assert.equal(await installModelGateway({ adapter, record: read, stateDirectory: directory, platform: "darwin",
      rerunCommand: "unused", persist: () => Promise.resolve(), print: () => undefined, clock: new SteppedAdmissionClock(),
      stdoutIsTerminal: true, confirmExistingCodexLogin: () => Promise.resolve(true) }), undefined);
    assert.deepEqual(read.modelGateway?.balancers, ["claude", "codex"]);
    assert.deepEqual([...adapter.containers.keys()].sort(), ["codex-lb", "teamclaude"]);
  });
});

void test("onboarding confirmation records only the verified identity and resets on replacement", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const record = emptyRecord();
    assert.equal(await install(adapter, directory, record, []), undefined);
    const gateway = record.modelGateway!;
    assert.deepEqual(gateway.codexOnboarding, { confirmed: true, containerId: fakeContainerId("codex-lb") });
    assert.equal(JSON.stringify(record).includes(BOOTSTRAP_TOKEN_FIXTURE), false);
    for (const marker of [null, {}, { confirmed: false, containerId: fakeContainerId("codex-lb") },
      { confirmed: true, containerId: "" }, { confirmed: true, containerId: "not-id" },
      { confirmed: true, containerId: fakeContainerId("codex-lb", 2) },
      { confirmed: true, containerId: fakeContainerId("teamclaude") },
      { confirmed: true, containerId: fakeContainerId("codex-lb"), token: BOOTSTRAP_TOKEN_FIXTURE }]) {
      assert.equal(validModelGatewayRecord({ ...gateway, codexOnboarding: marker }), false);
    }
    const legacy = { resources: gateway.resources, publicCaPath: gateway.publicCaPath };
    assert.equal(validModelGatewayRecord(legacy), true);
    record.modelGateway = { ...gateway, resources: gateway.resources.filter((resource) => resource.name !== "codex-lb") };
    adapter.containers.delete("codex-lb");
    adapter.calls.length = 0;
    assert.equal(await installModelGateway({ adapter, record, stateDirectory: directory, platform: "darwin", rerunCommand: "unused",
      persist: () => Promise.resolve(), print: () => undefined }), "codex-lb login incomplete.");
    assert.equal(record.modelGateway.codexOnboarding, undefined);
  });
});

void test("a refused or unconfirmed codex confirmation write leaves login guidance with its outcome", async () => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) await withTemporaryDirectory(async (directory) => {
    const record = emptyRecord();
    const output: string[] = [];
    const failure = new ConfigPublicationError(outcome, `${outcome}: move at ${join(directory, "install-record.json")}`);
    await assert.rejects(installModelGateway({ adapter: new FakeDockerAdapter(), clock: new SteppedAdmissionClock(), stateDirectory: directory, rerunCommand: "unused", platform: "darwin", record,
      persist: () => record.modelGateway?.codexOnboarding?.confirmed === true ? Promise.reject(failure) : Promise.resolve(),
      print: (line) => output.push(line), confirmTeamClaudeLogin: () => Promise.resolve(true), stdoutIsTerminal: true, confirmCodexLogin: () => Promise.resolve(true) }), (error) => error === failure);
    assert.deepEqual(output.filter((line) => line === "codex-lb setup could not be verified." || line.startsWith("Retry:")), []);
    assert.equal(record.modelGateway?.codexOnboarding, undefined);
  });
});

for (const kind of ["claude", "codex"] as const) void test(`a ${kind}-only gateway provisions only its balancer`, async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const record = { ...emptyRecord(), agentKinds: [kind] };
    const problem = await install(adapter, directory, record, []);
    assert.equal(problem, undefined);
    assert.deepEqual([...adapter.containers.keys()], [kind === "claude" ? "teamclaude" : "codex-lb"]);
    assert.deepEqual([...adapter.volumes], [kind === "claude" ? "teamclaude-data" : "codex-lb-data"]);
    assert.equal(validModelGatewayRecord(record.modelGateway), true);
  });
});

void test("adding Codex preserves the running Claude container and account volume", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const record = { ...emptyRecord(), agentKinds: ["claude"] as const };
    assert.equal(await install(adapter, directory, record, []), undefined);
    const before = structuredClone(adapter.containers.get("teamclaude"));
    const callCount = adapter.calls.length;
    assert.equal(await installModelGateway({ adapter, stateDirectory: directory, platform: "darwin", rerunCommand: "retry",
      record, balancers: ["claude", "codex"], persist: () => Promise.resolve(), print: () => undefined,
      stdoutIsTerminal: true, confirmCodexLogin: () => Promise.resolve(true), confirmExistingCodexLogin: () => Promise.resolve(true), clock: new SteppedAdmissionClock() }), undefined);
    assert.deepEqual(adapter.containers.get("teamclaude"), before);
    const touched = adapter.calls.slice(callCount).filter(({ argumentsList }) => ["run", "create", "start", "stop", "rm"].includes((argumentsList[0] === "container" ? argumentsList[1] : argumentsList[0]) ?? "")
      && argumentsList.some((argument) => argument === before!.containerId || argument.includes("teamclaude")));
    assert.deepEqual(touched, []);
    assert.deepEqual(new Set(adapter.containers.keys()), new Set(["teamclaude", "codex-lb"]));
    assert.deepEqual(record.modelGateway?.balancers, ["claude", "codex"]);
  });
});

void test("narrowing retains the old balancer and names its running container", async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  const record = emptyRecord();
  assert.equal(await install(adapter, directory, record, []), undefined);
  const before = structuredClone(adapter.containers.get("codex-lb"));
  const output: string[] = [];
  record.agentKinds = ["claude"];
  assert.equal(await install(adapter, directory, record, output), undefined);
  assert.deepEqual(adapter.containers.get("codex-lb"), before);
  assert.ok(output.includes("Left Docker container codex-lb unchanged."));
}));

const gatewayInspectionCases: readonly [string, "claude" | "codex", (adapter: FakeDockerAdapter, record: InstallRecord) => void, string][] = [
  ["healthy Claude", "claude", () => undefined, "done-and-ours"],
  ["missing Claude account", "claude", (adapter) => { adapter.accountFileExists = false; }, "done-and-ours"],
  ["unhealthy Claude", "claude", (adapter) => { adapter.healthStatus = "unhealthy"; }, "absent"],
  ["malformed health", "claude", (adapter) => { adapter.healthInspectOutput = "true|"; }, "unknown"],
  ["changed certificate path", "claude", (_adapter, record) => { record.modelGateway = { ...record.modelGateway!, publicCaPath: "/private/other.pem" }; }, "conflicting"],
  ["malformed container", "claude", (adapter) => { adapter.malformedContainerInspection = true; }, "unknown"],
  ["changed identity", "claude", (adapter) => { adapter.containers.get("teamclaude")!.containerId = "f".repeat(64); }, "conflicting"],
  ["changed settings", "claude", (adapter) => { adapter.containers.get("teamclaude")!.networkMode = "host"; }, "conflicting"],
  ["missing saved identity", "claude", (_adapter, record) => { record.modelGateway = { ...record.modelGateway!, resources: record.modelGateway!.resources.map((resource) => { const copy = { ...resource }; if (copy.kind === "container") delete copy.containerId; return copy; }) }; }, "conflicting"],
  ["stopped container", "claude", (adapter) => { adapter.containers.get("teamclaude")!.running = false; }, "absent"],
  ["missing image", "claude", (adapter) => { adapter.missingImages.add(fixtureImageId(TEAMCLAUDE_IMAGE)); }, "unknown"],
  ["missing local pin", "claude", (adapter) => { adapter.missingImages.add(TEAMCLAUDE_IMAGE); }, "done-and-ours"],
  ["absent container", "claude", (adapter) => { adapter.containers.delete("teamclaude"); }, "absent"],
  ["missing Codex account", "codex", (adapter) => { adapter.codexPresence = { exitCode: 0, stdout: "0\n" }; }, "done-and-ours"],
  ["unconfigured dashboard", "codex", (adapter) => { adapter.sessionState = { bootstrapRequired: true, localPasswordConfigured: false }; }, "done-and-ours"],
  ["configured Codex", "codex", () => undefined, "done-and-ours"],
  ["configured Codex whose setup is unfinished", "codex", (_adapter, record) => { record.modelGateway = { ...record.modelGateway!, unfinished: ["codex"] }; }, "absent"],
  ["changed identity while setup is unfinished", "codex", (adapter, record) => { record.modelGateway = { ...record.modelGateway!, unfinished: ["codex"] }; adapter.containers.get("codex-lb")!.containerId = "f".repeat(64); }, "conflicting"],
];

void test("gateway readiness resumes login after interruption before the owned container exports its CA", async () => withTemporaryDirectory(async (directory) => {
  const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
  const paths = resolveHostInstallPaths(environment, "");
  const adapter = new FakeDockerAdapter();
  const record = { ...emptyRecord(), agentKinds: ["claude"] as const };
  await assert.rejects(installModelGateway({ adapter, stateDirectory: paths.cairnState, record, platform: "darwin", rerunCommand: "retry",
    print: () => undefined, persist: async () => {
      await writeInstallRecord(paths.recordPath, record);
      if (record.modelGateway?.resources.some((resource) => resource.kind === "container" && resource.name === "teamclaude")) throw new Error("interrupted before CA export");
    } }), /interrupted before CA export/u);
  const inspect = async () => inspectGatewayBalancer({ adapter, stateDirectory: paths.cairnState, record: await readInstallRecord(paths.recordPath, []), balancer: "claude", signal: new AbortController().signal });
  await assert.rejects(readFile(record.modelGateway!.publicCaPath, "utf8"), { code: "ENOENT" });
  assert.equal(adapter.containers.get("teamclaude")?.running, true);
  assert.equal((await inspect()).state, "absent");
  const output: string[] = [];
  assert.equal(await runModelGatewayLoginCommand(["login"], { adapter, environment, platform: "darwin", stdoutIsTerminal: true,
    confirmTeamClaudeLogin: () => Promise.resolve(true), print: (line) => output.push(line) }), 0);
  assert.equal(output.filter((line) => line === "Gateway sign-in complete.").length, 1);
  assert.equal((await inspect()).state, "done-and-ours");
  await rm(record.modelGateway!.publicCaPath);
  await mkdir(record.modelGateway!.publicCaPath);
  assert.equal((await inspect()).state, "unknown");
}));

for (const [scenario, balancer, change, state] of gatewayInspectionCases) {
  void test(`gateway readiness independently checks ${scenario}`, async () => withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    const record = emptyRecord();
    assert.equal(await install(adapter, directory, record, []), undefined);
    change(adapter, record);
    adapter.calls.length = 0;
    const result = await inspectGatewayBalancer({ adapter, stateDirectory: directory, record, balancer,
      signal: new AbortController().signal, dashboardSessionTransport: () => Promise.resolve(adapter.sessionState) });
    assert.equal(result.state, state);
    assert.equal(adapter.calls.some(({ argumentsList }) => ["pull", "run", "cp"].includes(argumentsList[0]!)
      || argumentsList[0] === "container" && ["start", "stop", "rm", "update"].includes(argumentsList[1]!)), false);
  }));
}

void test("install signs in again when TeamClaude rejected its only account's refresh token", async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  const record = { ...emptyRecord(), agentKinds: ["claude"] as const };
  assert.equal(await install(adapter, directory, record, []), undefined);
  assert.equal(adapter.calls.some(({ argumentsList }) => argumentsList.includes("login")), false);
  adapter.teamClaudeStatus = TEAMCLAUDE_REJECTED_STATUS;
  assert.equal(await install(adapter, directory, record, []), undefined);
  assert.ok(adapter.calls.some(({ argumentsList }) => argumentsList.includes("login")));
}));

function recordingBrowser(opens: string[], opened: boolean): DashboardBrowser {
  return {
    open: (url) => { opens.push(url); return Promise.resolve(opened); },
    highlight: (text) => `[[${text}]]`,
  };
}

void test("CAI-3134 a terminal sign-in opens the dashboard, and the token never reaches the open command", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = ownersCodexLb();
    const launches: string[][] = [];
    const dashboardBrowser = createDashboardBrowser({ platform: "darwin", environment: {}, isTerminal: true, start: (program, argumentsList) => {
      launches.push([program, ...argumentsList]);
      const child = Object.assign(new EventEmitter(), { unref: () => undefined });
      queueMicrotask(() => child.emit("exit", 0));
      return child;
    } });
    const output: string[] = [];
    assert.equal(await installModelGateway({ adapter, record: emptyRecord(), stateDirectory: directory, platform: "darwin", rerunCommand: "unused",
      clock: new SteppedAdmissionClock(), stdoutIsTerminal: true, dashboardBrowser, persist: () => Promise.resolve(), print: (line) => output.push(line),
      confirmCodexLogin: () => Promise.resolve(true) }), undefined);
    assert.deepEqual(launches, [["open", "http://127.0.0.1:2455"]]);
    assert.equal(launches.flat().some((argument) => argument.includes(BOOTSTRAP_TOKEN_FIXTURE)), false);
    const opened = output.indexOf("Opened codex-lb in your browser: http://127.0.0.1:2455");
    assert.ok(opened >= 0);
    assert.deepEqual(output.slice(opened + 1, opened + 4),
      [`Bootstrap token: ${BOOTSTRAP_TOKEN_FIXTURE}`, "1. Set your own dashboard password, using the bootstrap token to get into codex-lb.", "2. Open Accounts at the top."]);
    assert.equal(output.includes("Open codex-lb in a browser on this machine:"), false);
  });
});

void test("CAI-3134 a browser that does not open falls back to the highlighted address on its own line", async () => {
  await withTemporaryDirectory(async (directory) => {
    const opens: string[] = [];
    const output: string[] = [];
    assert.equal(await installModelGateway({ adapter: ownersCodexLb(), record: emptyRecord(), stateDirectory: directory, platform: "darwin", rerunCommand: "unused",
      clock: new SteppedAdmissionClock(), stdoutIsTerminal: true, dashboardBrowser: recordingBrowser(opens, false), persist: () => Promise.resolve(),
      print: (line) => output.push(line), confirmCodexLogin: () => Promise.resolve(true) }), undefined);
    assert.deepEqual(opens, ["http://127.0.0.1:2455"]);
    const instruction = output.indexOf("Open codex-lb in a browser on this machine:");
    assert.ok(instruction >= 0);
    assert.deepEqual(output.slice(instruction + 1, instruction + 3), ["[[http://127.0.0.1:2455]]", `Bootstrap token: ${BOOTSTRAP_TOKEN_FIXTURE}`]);
    assert.equal(output.some((line) => line.startsWith("Opened codex-lb")), false);
  });
});

void test("CAI-3134 redirected output and a completed sign-in never open the browser", async () => {
  await withTemporaryDirectory(async (directory) => {
    const opens: string[] = [];
    const redirected: string[] = [];
    assert.equal(await installModelGateway({ adapter: ownersCodexLb(), record: emptyRecord(), stateDirectory: directory, platform: "darwin", rerunCommand: "unused",
      stdoutIsTerminal: false, dashboardBrowser: recordingBrowser(opens, true), persist: () => Promise.resolve(), print: (line) => redirected.push(line),
      confirmCodexLogin: () => Promise.resolve(true) }), "codex-lb login incomplete.");
    assert.deepEqual(opens, []);
    assert.ok(redirected.includes("[[http://127.0.0.1:2455]]"));
    assert.equal(redirected.join("\n").includes(BOOTSTRAP_TOKEN_FIXTURE), false);
    assert.ok(redirected.includes("Bootstrap token is shown only in a terminal."));
  });
  await withTemporaryDirectory(async (directory) => {
    const opens: string[] = [];
    const adapter = new FakeDockerAdapter();
    const record = emptyRecord();
    assert.equal(await install(adapter, directory, record, []), undefined);
    const rerun: string[] = [];
    assert.equal(await installModelGateway({ adapter, record, stateDirectory: directory, platform: "darwin", rerunCommand: "unused", stdoutIsTerminal: true,
      dashboardBrowser: recordingBrowser(opens, true), persist: () => Promise.resolve(), print: (line) => rerun.push(line) }), undefined);
    assert.deepEqual(opens, []);
    assert.ok(rerun.includes("Gateway sign-in complete."));
  });
});

void test("CAI-3286 case 16: install records only the image it pulled, with the ID Docker gave it, and an image already there not at all", async () => {
  await withTemporaryDirectory(async (directory) => {
    const adapter = new FakeDockerAdapter();
    adapter.missingImages.add(TEAMCLAUDE_IMAGE);
    adapter.accountFileExists = false;
    const environment = { HOME: directory };
    assert.equal(await installModelGateway({ adapter, clock: new SteppedAdmissionClock(), stateDirectory: directory, rerunCommand: memberGatewayRerunCommand("test-member"), platform: "darwin",
      record: emptyRecord(), persist: () => Promise.resolve(), print: () => undefined, confirmTeamClaudeLogin: () => Promise.resolve(true), stdoutIsTerminal: true,
      confirmCodexLogin: () => Promise.resolve(true), receipt: receiptSite(environment, "darwin", "model-gateway") }), undefined);
    const images = (await readReceipt(receiptPath(environment, "darwin")!))?.entries.filter((entry) => entry.kind === "docker" && entry.object === "image");
    assert.deepEqual(images?.map((entry) => entry.kind === "docker" ? [entry.name, entry.id, entry.ownership] : []), [[TEAMCLAUDE_IMAGE, fixtureImageId(TEAMCLAUDE_IMAGE), "created"]]);
  });
});

function fakeGemini(platform: "darwin" | "win32", name = "cliproxyapi", onLogRead?: () => number, onServerRead?: () => number) {
  const docker = new FakeDockerAdapter();
  const state = { helperImages: [] as string[], panelLostAfterWrite: false, page: GEMINI_PAGE_SHA256 as string, steps: [] as string[], secret: "", config: "", interrupt: false, rewrite: false, malformed: false, blockedPort: false, uncertainWrite: false, owned: true, conflicts: 0, droppedWrites: 0, readsFailFrom: Infinity, onRead: () => {}, reads: 0, writes: 0, settingWrites: [] as string[], deadlines: 0, googleAccount: false, oauth: "{}", oauthWrites: 0 };
  let etag = `"${"a".repeat(64)}"`;
  const expectedProgram = platform === "win32" ? "wsl.exe" : "docker";
  const run: DockerProgramRunner = (program, raw, mode) => {
    if (program !== expectedProgram) return Promise.resolve({ exitCode: 1, stdout: "" });
    const args = program === "wsl.exe" ? raw.slice(2) : raw;
    const format = args[3] ?? "";
    if (state.blockedPort && args[0] === "container" && args[1] === "start") return Promise.resolve({ exitCode: 1, stdout: "" });
    if (state.blockedPort && args[0] === "run" && args.includes(name)) {
      return docker.run(["create", ...args.slice(1)], mode).then(() => ({ exitCode: 1, stdout: "" }));
    }
    if (args[0] === "container" && args[1] === "inspect" && format.includes("{{.Name}}")) {
      const live = docker.containers.get(name);
      if (live === undefined || live.containerId !== args.at(-1)) return Promise.resolve({ exitCode: 1, stdout: "" });
      const stdout = format.includes("cairn.created")
        ? `${live.containerId}|/${name}|${Number(state.owned)}|["ALL"]|["no-new-privileges"]|volume:cliproxyapi-data:/data:true|${live.running}|2026-12-28T10:00:00.000000001Z`
        : `${live.containerId}|${fixtureImageId(live.image)}|true|bridge|/${name}`;
      return Promise.resolve({ exitCode: 0, stdout });
    }
    return docker.run(args, mode);
  };
  function volumeResult(args: readonly string[], stdin: string, emit: (value: string) => void): DockerCommandResult {
    assert.ok(args.includes("--log-driver") && args.includes("none"));
    const entrypoint = args.indexOf("--entrypoint");
    if (entrypoint >= 0) state.helperImages.push(args[entrypoint + 2]!);
    if (args.some(arg => arg.includes("/data/static/management.html"))) return pageResult(args, stdin, emit);
    if (args.at(-1) === "/data/management-secret") state.secret = stdin;
    else if (args.at(-1) === "/data/config.yaml") {
      if (state.interrupt) return { exitCode: 1, stdout: "", stderr: state.secret };
      state.config = stdin;
    } else if (state.rewrite && docker.containers.get(name)?.running) {
      state.rewrite = false;
      return { exitCode: 1, stdout: "", stderr: state.secret };
    } else if (state.secret.length > Number(args.at(-2)?.match(/-le (\d+) \]/u)?.[1])) {
      return { exitCode: 1, stdout: "" };
    } else emit(state.secret + "\0" + (state.malformed && docker.containers.get(name)?.running ? "{" : state.config));
    return { exitCode: 0, stdout: "" };
  }
  function pageResult(args: readonly string[], stdin: string, emit: (value: string) => void): DockerCommandResult {
    if (args.includes("--mount") && args.some(arg => arg.endsWith(",readonly"))) emit(state.page + "\n");
    else {
      // As in the volume: the size cuts off the runner's newline, and a file with another hash is not put in place.
      const file = Buffer.from(stdin).subarray(0, Number(args.at(-2)));
      if (createHash("sha256").update(file).digest("hex") !== args.at(-1)) return { exitCode: 1, stdout: "" };
      state.page = args.at(-1)!;
      state.steps.push("page");
    }
    return { exitCode: 0, stdout: "" };
  }
  function panelRequest(stdin: string, emit: (value: string) => void): boolean {
    if (!stdin.includes('/v8/management/config/management"')) return false;
    const config = JSON.parse(state.config) as { management: Record<string, unknown> };
    const written = stdin.split("\n").find(line => line.startsWith("data-binary = "));
    if (written !== undefined && state.conflicts > 0) {
      state.conflicts--;
      emit("HTTP/1.1 412 Precondition Failed\r\n\r\n{}");
      return true;
    }
    if (written !== undefined) {
      assert.ok(stdin.includes('request = "PATCH"') && stdin.includes("If-Match: "));
      Object.assign(config.management, JSON.parse(JSON.parse(written.slice("data-binary = ".length)) as string));
      state.config = JSON.stringify(config);
      state.steps.push("setting");
    }
    if (state.panelLostAfterWrite && state.steps.includes("setting")) return true;
    emit(`HTTP/1.1 200 OK\r\nETag: "${"c".repeat(64)}"\r\n\r\n${JSON.stringify(config.management)}`);
    return true;
  }
  // No Google account, and an OAuth section that keeps what is written to it; neither counts as a pool read or write.
  function googleRequest(stdin: string, emit: (value: string) => void): boolean {
    const path = /\/v8\/management([^"]*)"/u.exec(stdin)?.[1];
    if (path !== "/credentials" && path !== "/config/oauth") return false;
    const written = stdin.split("\n").find(line => line.startsWith("data-binary = "));
    if (written !== undefined) {
      state.oauth = JSON.parse(written.slice("data-binary = ".length)) as string;
      state.oauthWrites++;
    }
    const accounts = JSON.stringify({ files: state.googleAccount ? [{ provider: "antigravity", name: "fixture-account" }] : [] });
    emit(`HTTP/1.1 200 OK\r\nETag: "${"c".repeat(64)}"\r\n\r\n${path === "/credentials" ? accounts : state.oauth}`);
    return true;
  }
  function logsRequest(stdin: string, emit: (value: string) => void): boolean {
    const put = stdin.includes('/v8/management/config/observability/logs/logs-max-total-size-mb"');
    if (!put && !stdin.includes('/v8/management/config/observability/logs"')) return false;
    const config = JSON.parse(state.config) as { observability: { logs: Record<string, unknown> } };
    if (put) {
      const written = stdin.split("\n").find(line => line.startsWith("data-binary = "))!;
      config.observability.logs["logs-max-total-size-mb"] = JSON.parse(JSON.parse(written.slice("data-binary = ".length)) as string) as unknown;
      state.config = JSON.stringify(config);
      state.settingWrites.push("logs-max-total-size-mb");
    }
    emit(`HTTP/1.1 200 OK\r\nETag: "${"c".repeat(64)}"\r\n\r\n${JSON.stringify(config.observability.logs)}`);
    return true;
  }
  function serverRequest(stdin: string, emit: (value: string) => void): boolean {
    const put = stdin.includes('/v8/management/config/server/shutdown-timeout"');
    if (!put && !stdin.includes('/v8/management/config/server"')) return false;
    const config = JSON.parse(state.config) as { server: Record<string, unknown> };
    if (put) {
      const written = stdin.split("\n").find(line => line.startsWith("data-binary = "))!;
      config.server["shutdown-timeout"] = JSON.parse(JSON.parse(written.slice("data-binary = ".length)) as string) as unknown;
      state.config = JSON.stringify(config);
      state.settingWrites.push("shutdown-timeout");
    }
    emit(`HTTP/1.1 200 OK\r\nETag: "${"c".repeat(64)}"\r\n\r\n${JSON.stringify(config.server)}`);
    return true;
  }
  const withInput: typeof runDockerProgramWithInput = async (program, args, input, signal, output) => {
    assert.equal(program, expectedProgram);
    if (platform === "win32") assert.deepEqual(args.slice(0, 2), ["--exec", "docker"]);
    assert.ok(signal);
    state.deadlines++;
    const stdin = await input(signal);
    assert.equal(args.join(" ").includes(state.secret) && state.secret !== "", false);
    const emit = (value: string) => output?.(value, "stdout");
    if (args.includes("--mount")) return volumeResult(args, stdin, emit);
    if (args.includes("python3")) return docker.runWithInput(args, () => Promise.resolve(stdin), signal, output);
    assert.equal(stdin.includes(state.secret.replace(/\r?\n$/u, "")), true);
    // No Google account, and an OAuth section that keeps what is written to it; neither counts as a pool read or write.
    if (googleRequest(stdin, emit) || panelRequest(stdin, emit)) return { exitCode: 0, stdout: "" };
    if (logsRequest(stdin, emit)) return { exitCode: onLogRead?.() ?? 0, stdout: "" };
    if (serverRequest(stdin, emit)) return { exitCode: onServerRead?.() ?? 0, stdout: "" };
    const config = JSON.parse(state.config) as { "api-keys": { gemini: unknown[] } };
    if (stdin.includes('request = "PUT"')) {
      if (state.conflicts > 0) {
        state.conflicts--;
        emit(`HTTP/1.1 412 Precondition Failed\r\n\r\n{"error":"precondition_failed"}`);
        return { exitCode: 0, stdout: "" };
      }
      if (state.droppedWrites > 0) {
        state.droppedWrites--;
        return { exitCode: 1, stdout: "" };
      }
      state.writes++;
      const data = stdin.split("\n").find(line => line.startsWith("data-binary = "))!;
      config["api-keys"].gemini = JSON.parse(JSON.parse(data.slice("data-binary = ".length)) as string) as unknown[];
      state.config = JSON.stringify(config);
      etag = `"${createHash("sha256").update(etag).digest("hex")}"`;
      if (state.uncertainWrite) return { exitCode: 1, stdout: "", stderr: state.secret };
      emit(`HTTP/1.1 200 OK\r\nETag: ${etag}\r\n\r\n{"status":"ok"}`);
    } else {
      if (state.writes >= state.readsFailFrom) return { exitCode: 1, stdout: "" };
      state.reads++;
      emit(`HTTP/1.1 200 OK\r\nETag: ${etag}\r\n\r\n${JSON.stringify(config["api-keys"].gemini)}`);
      state.onRead();
    }
    return { exitCode: 0, stdout: "" };
  };
  return { docker, state, adapter: createModelGatewayDockerAdapter(platform, run, undefined, withInput) };
}

const geminiStateDirectory = join(tmpdir(), "cairn-gemini-fixture");

void test("Gemini migration updates the same container before starting it and respects ownership", async () => {
  const { adapter, docker } = fakeGemini("darwin");
  const record = emptyRecord();
  const options = { adapter, record, platform: "darwin", stateDirectory: geminiStateDirectory,
    balancers: ["gemini"], rerunCommand: "unused", persist: async () => {}, print: () => {} } as const;
  assert.equal(await installModelGatewayProduction(options), undefined);
  const container = docker.containers.get("cliproxyapi")!;
  const id = container.containerId;
  const update = ["container", "update", "--restart", "always", id];
  container.restart = "unless-stopped";
  docker.calls.length = 0;
  assert.match(await installModelGatewayProduction({ ...options, record: emptyRecord() }) ?? "", /container is not recorded as Cairn-owned/u);
  assert.deepEqual(restartCalls(docker), []);
  for (const failure of [{ exitCode: 1, stdout: "" }, new Error("update failed")]) {
    container.running = false;
    docker.restartUpdateResults.set(id, failure);
    docker.calls.length = 0;
    assert.equal(await installModelGatewayProduction(options), "Docker could not change the restart policy of container cliproxyapi.");
    assert.deepEqual(restartCalls(docker), [update]);
  }
  docker.restartUpdateResults.clear();
  docker.calls.length = 0;
  assert.equal(await installModelGatewayProduction(options), undefined);
  assert.deepEqual(restartCalls(docker), [update, ["container", "start", id]]);
  assert.equal(docker.containers.get(container.name)?.containerId, id);
  container.restart = "unless-stopped";
  docker.calls.length = 0;
  assert.equal(await installModelGatewayProduction(options), undefined);
  assert.deepEqual(restartCalls(docker), [update]);
});

void test("Gemini installs through native and WSL Docker and resumes without replacing credentials", async () => {
  for (const platform of ["darwin", "win32"] as const) {
    const name = "cairn-probe-cafe1234-gateway";
    const { adapter, docker, state } = fakeGemini(platform, name);
    const record = emptyRecord();
    const output: string[] = [];
    const clock = new SteppedAdmissionClock();
    const install = () => installModelGatewayProduction({ adapter, record, platform, stateDirectory: platform === "win32" ? "C:\\cairn-gemini-fixture" : geminiStateDirectory,
      balancers: ["gemini"], clock, planOverride: { cliproxyName: name }, rerunCommand: "unused", persist: async () => {}, print: line => output.push(line) });
    state.interrupt = true;
    const problem = await install();
    assert.match(problem ?? "", /initial config could not be written/u);
    const secret = state.secret;
    assert.ok(secret.length >= 32);
    assert.equal(docker.containers.size, 0);
    state.interrupt = false;
    state.rewrite = true;
    assert.equal(await install(), undefined);
    assert.equal(state.rewrite, false);
    const created = docker.calls.find(call => call.argumentsList[0] === "create")!.argumentsList;
    for (const expected of ["--cap-drop", "ALL", "no-new-privileges", "127.0.0.1:8317:8317", "cliproxyapi-data:/data", GEMINI_IMAGE]) {
      assert.ok(created.includes(expected), expected);
    }
    const restartFlag = created.indexOf("--restart");
    assert.notEqual(restartFlag, -1);
    assert.equal(created[restartFlag + 1], "always");
    assert.equal(state.secret === secret, true);
    assert.deepEqual(record.agentKinds, ["claude", "codex"]);
    assert.deepEqual(record.modelGateway?.balancers, ["gemini"]);
    if (platform === "win32") assert.match(record.modelGateway?.publicCaPath ?? "", /^[A-Za-z]:[\\/]/u);
    const pool = await openInstalledGeminiPool(adapter, record.modelGateway, undefined, name);
    const key = createHash("sha256").update(secret).digest("hex");
    const fingerprint = await addGeminiLoginKey(pool, key);
    const longSecret = secret.padEnd(72, "a");
    state.config = state.config.replace(secret, await hash(longSecret, 4));
    const saved = state.config;
    state.secret = longSecret + "\r\n";
    assert.equal(state.secret.length, 74);
    assert.equal(await install(), undefined);
    assert.equal(state.secret === longSecret + "\r\n" && state.config === saved, true);
    assert.deepEqual(await (await openInstalledGeminiPool(adapter, record.modelGateway, undefined, name)).list(), [fingerprint]);
    assert.ok(state.deadlines > 0);
    assert.equal(output.join("\n").includes(secret) || output.join("\n").includes(key), false);
  }
});

void test("Gemini setup and repair finish while the optional Muse image pull is pending", async context => {
  const { adapter } = fakeGemini("darwin");
  const record = emptyRecord();
  const home = await mkdtemp(join(tmpdir(), "cairn-muse-image-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const environment = { HOME: home, XDG_STATE_HOME: home };
  const imageId = fixtureImageId(CLIPROXY_MUSE_IMAGE);
  for (const result of ["exit", "throw", "stalled", "pulled"] as const) {
    const pulled = Promise.withResolvers<DockerCommandResult>();
    const warning = Promise.withResolvers<string>();
    const pullBegan = Promise.withResolvers<AbortSignal | undefined>();
    let installed = false;
    const docker: ModelGatewayDockerAdapter = { ...adapter, run: (args, mode, signal) => {
      if (args.at(-1) !== CLIPROXY_MUSE_IMAGE) return adapter.run(args, mode, signal);
      if (args[0] === "image") return Promise.resolve(installed ? { exitCode: 0, stdout: imageId } : { exitCode: 1, stdout: "" });
      pullBegan.resolve(signal);
      return pulled.promise;
    } };
    const problem = await installModelGatewayProduction({ adapter: docker, record, platform: "darwin", stateDirectory: geminiStateDirectory,
      balancers: ["gemini"], rerunCommand: "unused", persist: () => Promise.resolve(),
      receipt: receiptSite(environment, "darwin", "model-gateway"),
      print: line => { if (line.startsWith("Muse usage helper")) warning.resolve(line); } });
    assert.equal(problem, undefined);
    const budget = await pullBegan.promise;
    assert.ok(budget, "the optional helper pull must be bounded");
    const drained = finishMuseImageStages(result === "stalled" ? 0 : undefined);
    if (result === "pulled") {
      installed = true;
      pulled.resolve({ exitCode: 0, stdout: "" });
      await drained;
      const receipt = await readReceipt(receiptPath(environment, "darwin")!);
      assert.ok(receipt?.entries.some(entry => entry.kind === "docker" && entry.object === "image" && entry.name === CLIPROXY_MUSE_IMAGE && entry.id === imageId));
      continue;
    }
    if (result === "throw") pulled.reject(new Error("private Docker error"));
    if (result === "exit") pulled.resolve({ exitCode: 1, stdout: "", stderr: "private Docker error" });
    assert.equal(await warning.promise, "Muse usage helper image is unavailable. Retry: cairn model-gateway login");
    await drained;
    if (result === "stalled") {
      assert.equal(budget.aborted, true);
      pulled.resolve({ exitCode: 1, stdout: "" });
    }
  }
});

void test("an update that leaves Gemini running still fetches the Muse usage helper without touching the container", async context => {
  const pin = earlierPin(context, "gemini");
  pin.keys = false;
  const { adapter, docker } = fakeGemini("darwin");
  const record = emptyRecord();
  const home = await mkdtemp(join(tmpdir(), "cairn-muse-kept-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const environment = { HOME: home, XDG_STATE_HOME: home };
  assert.equal(await installModelGatewayProduction({ adapter, record, platform: "darwin", stateDirectory: geminiStateDirectory,
    balancers: ["gemini"], rerunCommand: "unused", persist: () => Promise.resolve(), print: () => {} }), undefined);
  await finishMuseImageStages();
  const container = docker.containers.get("cliproxyapi")!;
  container.image = pin.repoDigest;
  container.imageId = fixtureImageId(pin.repoDigest);
  const gateway = record.modelGateway!;
  assert.ok(gateway.resources.some(item => item.kind === "container" && item.name === "cliproxyapi"));
  record.modelGateway = { ...gateway, resources: gateway.resources.map(item =>
    item.kind === "container" && item.name === "cliproxyapi" ? { ...item, image: pin.repoDigest } : item) };
  const imageId = fixtureImageId(CLIPROXY_MUSE_IMAGE);
  for (const mode of ["missing", "present", "failed"] as const) {
    docker.calls.length = 0;
    const output: string[] = [];
    const museCalls: string[][] = [];
    const pulled = Promise.withResolvers<DockerCommandResult>();
    const pullBegan = Promise.withResolvers<void>();
    let installed = mode === "present";
    const wrapped: ModelGatewayDockerAdapter = { ...adapter, run: (args, outputMode, signal) => {
      if (args.at(-1) !== CLIPROXY_MUSE_IMAGE) return adapter.run(args, outputMode, signal);
      museCalls.push([...args]);
      if (args[0] === "image") return Promise.resolve(installed ? { exitCode: 0, stdout: imageId } : { exitCode: 1, stdout: "" });
      pullBegan.resolve();
      return pulled.promise;
    } };
    const problem = await installModelGatewayProduction({ adapter: wrapped, record, platform: "darwin", stateDirectory: geminiStateDirectory,
      askForSignIn: false, balancers: ["gemini"], rerunCommand: "unused", persist: () => Promise.resolve(),
      receipt: receiptSite(environment, "darwin", "model-gateway"),
      print: line => { output.push(line); } });
    assert.equal(problem, undefined, mode);
    const drained = finishMuseImageStages();
    if (mode !== "present") {
      await pullBegan.promise;
      if (mode === "failed") pulled.resolve({ exitCode: 1, stdout: "", stderr: "registry unreachable" });
      else { installed = true; pulled.resolve({ exitCode: 0, stdout: "Pulled" }); }
    }
    await drained;
    assert.ok(output.includes("Left Docker container cliproxyapi unchanged."), mode);
    assert.deepEqual(docker.calls.filter(changesDocker).map(call => call.argumentsList), [], mode);
    const warnings = output.filter(line => line.startsWith("Muse usage helper"));
    const receipt = await readReceipt(receiptPath(environment, "darwin")!);
    assert.equal(receipt?.runs.every(run => run.ended) ?? true, true, mode);
    if (mode === "missing") {
      assert.deepEqual(museCalls.map(call => call[0]), ["image", "pull", "image"]);
      assert.deepEqual(warnings, []);
      assert.ok(receipt?.entries.some(item => item.kind === "docker" && item.object === "image" && item.name === CLIPROXY_MUSE_IMAGE && item.id === imageId));
    } else if (mode === "present") {
      assert.deepEqual(museCalls.map(call => call[0]), ["image"]);
      assert.deepEqual(warnings, []);
    } else {
      assert.deepEqual(museCalls.map(call => call[0]), ["image", "pull"]);
      assert.deepEqual(warnings, ["Muse usage helper image is unavailable. Retry: cairn model-gateway login"]);
    }
  }
});

void test("a Muse helper receipt end error warns without rejecting or failing the run", async context => {
  const warnings: string[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => { unhandled.push(error); };
  process.on("unhandledRejection", onUnhandled);
  context.after(() => { process.off("unhandledRejection", onUnhandled); });
  const adapter: ModelGatewayDockerAdapter = {
    run: () => Promise.resolve({ exitCode: 0, stdout: fixtureImageId(CLIPROXY_MUSE_IMAGE) }),
    hostPath: path => Promise.resolve(path),
  };
  stageMuseHelperImage(adapter, line => { warnings.push(line); }, undefined, () => Promise.reject(new Error("receipt locked")));
  await finishMuseImageStages();
  await new Promise<void>(resolvePromise => { setImmediate(resolvePromise); });
  assert.deepEqual(unhandled, []);
  assert.deepEqual(warnings, ["Muse usage helper image is unavailable. Retry: cairn model-gateway login"]);
});

for (const mode of ["stops-on-abort", "ignores-abort"] as const) {
  void test(`finishMuseImageStages ends the receipt once when a slow pull ${mode}`, async context => {
    const home = await mkdtemp(join(tmpdir(), `cairn-muse-abort-${mode}-`));
    context.after(() => rm(home, { recursive: true, force: true }));
    const environment = { HOME: home, XDG_STATE_HOME: home };
    const receipt = receiptSite(environment, "darwin", "model-gateway");
    const pulled = Promise.withResolvers<DockerCommandResult>();
    const pullBegan = Promise.withResolvers<void>();
    const warnings: string[] = [];
    let abortedSeen = false;
    let endCalls = 0;
    const base: ModelGatewayDockerAdapter = {
      hostPath: path => Promise.resolve(path),
      run: (args, _mode, signal) => {
        if (args[0] === "image") return Promise.resolve({ exitCode: 1, stdout: "" });
        if (mode === "stops-on-abort") {
          signal?.addEventListener("abort", () => {
            abortedSeen = true;
            pulled.resolve({ exitCode: 1, stdout: "", stderr: "aborted" });
          }, { once: true });
        }
        pullBegan.resolve();
        return pulled.promise;
      },
    };
    const { recordingDockerAdapter } = await import("../src/model-gateway-install.ts");
    const { markInstallReceipt } = await import("../src/install-receipt-writes.ts");
    const adapter = recordingDockerAdapter(base, receipt);
    stageMuseHelperImage(adapter, line => { warnings.push(line); }, undefined, async () => {
      endCalls += 1;
      await markInstallReceipt(receipt, "end");
    });
    await pullBegan.promise;
    await finishMuseImageStages(0, mode === "stops-on-abort" ? 5_000 : 0);
    const saved = await readReceipt(receiptPath(environment, "darwin")!);
    assert.equal(saved?.runs.every(run => run.ended), true, mode);
    assert.equal(endCalls, 1, mode);
    assert.deepEqual(warnings, ["Muse usage helper image is unavailable. Retry: cairn model-gateway login"], mode);
    if (mode === "stops-on-abort") assert.equal(abortedSeen, true);
    else {
      pulled.resolve({ exitCode: 1, stdout: "", stderr: "late failure" });
      await new Promise<void>(resolvePromise => { setImmediate(resolvePromise); });
      assert.equal(endCalls, 1, "late settle must not write a second end mark");
    }
  });
}

void test("Gemini's container keeps its log folder in memory, and one without that is reported as different", async () => {
  const { adapter, docker, state } = fakeGemini("darwin");
  const options = { adapter, record: emptyRecord(), platform: "darwin", stateDirectory: geminiStateDirectory,
    balancers: ["gemini"], rerunCommand: "unused", persist: async () => {}, print: () => {} } as const;
  assert.equal(await installModelGatewayProduction(options), undefined);
  const created = docker.calls.find(call => call.argumentsList[0] === "create")!.argumentsList;
  assert.equal(created[created.indexOf("--tmpfs") + 1], "/data/auth/logs:size=16m");
  const container = docker.containers.get("cliproxyapi")!;
  for (const tmpfs of [undefined, { "/data/auth/logs": "size=1g" }]) {
    if (tmpfs === undefined) delete container.tmpfs;
    else container.tmpfs = tmpfs;
    assert.match(await installModelGatewayProduction(options) ?? "", /differs.*tmpfs at \/data\/auth\/logs.*remove container cliproxyapi and run the same command again/u);
  }
  const volumes = [...docker.volumes];
  const { secret, config } = state;
  docker.containers.delete("cliproxyapi");
  assert.equal(await installModelGatewayProduction(options), undefined);
  assert.deepEqual(docker.containers.get("cliproxyapi")?.tmpfs, { "/data/auth/logs": "size=16m" });
  assert.equal(docker.containers.get("cliproxyapi")?.volume, "cliproxyapi-data");
  assert.deepEqual([...docker.volumes], volumes);
  assert.equal(state.secret === secret && state.config === config, true);
});

void test("Gemini preflight refuses transport debugging before any Docker call", async () => {
  const { adapter, docker } = fakeGemini("darwin");
  const inputs = { adapter, record: emptyRecord(), platform: "darwin", stateDirectory: geminiStateDirectory,
    balancers: ["gemini"], rerunCommand: "unused", persist: async () => {}, print: () => {} } as const;
  const previous = process.env.NODE_DEBUG;
  process.env.NODE_DEBUG = "tls";
  try {
    assert.match(await checkModelGatewayResources(inputs) ?? "", /Disable NODE_DEBUG/u);
    assert.match(await installModelGatewayProduction(inputs) ?? "", /Disable NODE_DEBUG/u);
    assert.equal(docker.calls.length, 0);
  } finally {
    if (previous === undefined) delete process.env.NODE_DEBUG;
    else process.env.NODE_DEBUG = previous;
  }
});

void test("Gemini refuses bad ownership, wrong digest and initialized volume drift", async () => {
  const { adapter, docker, state } = fakeGemini("darwin");
  const record = emptyRecord();
  const options = { adapter, record, platform: "darwin", stateDirectory: geminiStateDirectory,
    balancers: ["gemini"], rerunCommand: "unused", persist: async () => {}, print: () => {} } as const;
  assert.match(await installModelGatewayProduction({ ...options, planOverride: { cliproxyHostPort: 2455 } }) ?? "", /settings are invalid/u);
  assert.match(await installModelGatewayProduction({ ...options, sidecarPort: 8317 }) ?? "", /settings are invalid/u);
  assert.match(await checkModelGatewayResources({ ...options, sidecarPort: 8317 }) ?? "", /settings are invalid/u);
  assert.equal(docker.calls.length, 0);
  docker.imageDigestInspections.set(GEMINI_IMAGE, { exitCode: 0, stdout: '["wrong"]' });
  assert.match(await installModelGatewayProduction(options) ?? "", /does not match its pinned digest/u);
  assert.equal(docker.volumes.size, 0);
  docker.imageDigestInspections.clear();
  docker.volumes.add("cliproxyapi-data");
  const mixed = { ...options, balancers: ["codex", "gemini"] } as const;
  assert.match(await checkModelGatewayResources(mixed) ?? "", /volume is not Cairn-owned/u);
  assert.match(await installModelGatewayProduction(mixed) ?? "", /volume is not Cairn-owned/u);
  assert.deepEqual([...docker.volumes], ["cliproxyapi-data"]);
  docker.volumes.clear();
  assert.equal(await installModelGatewayProduction(options), undefined);
  const { secret, config } = state;
  for (const invalidSecret of ["", "m".repeat(43), secret.slice(0, 20) + "\n" + secret.slice(20)]) {
    state.secret = invalidSecret;
    assert.match(await installModelGatewayProduction(options) ?? "", /secret is missing or mismatched/u);
  }
  state.secret = secret;
  state.config = config.replace('"allow-remote": false', '"allow-remote": true');
  assert.match(await installModelGatewayProduction(options) ?? "", /differs from the managed settings/u);
  state.config = config;
  state.owned = false;
  await assert.rejects(openInstalledGeminiPool(adapter, record.modelGateway), /container identity is unavailable/u);
  assert.match(await checkModelGatewayResources(mixed) ?? "", /container is not recorded as Cairn-owned/u);
  assert.match(await installModelGatewayProduction(mixed) ?? "", /container is not recorded as Cairn-owned/u);
  assert.deepEqual([...docker.volumes], ["cliproxyapi-data"]);
});

void test("Gemini verifies the freshly pulled digest before provisioning when the Claude account is missing", async () => {
  await withTemporaryDirectory(async directory => {
    const { adapter, docker } = fakeGemini("darwin");
    docker.accountFileExists = false;
    const options = { adapter, record: emptyRecord(), platform: "darwin", stateDirectory: directory,
      rerunCommand: "unused", persist: async () => {}, print: () => {}, confirmTeamClaudeLogin: () => Promise.resolve(false) } as const;
    assert.equal(await installModelGatewayProduction({ ...options, balancers: ["claude"] }), "TeamClaude login incomplete.");
    assert.equal(docker.containers.get("teamclaude")?.running, true);
    const existingVolumes = [...docker.volumes];
    docker.missingImages.add(GEMINI_IMAGE);
    docker.imageDigestInspections.set(GEMINI_IMAGE, { exitCode: 0, stdout: '["wrong"]' });
    const problem = await installModelGatewayProduction({ ...options, balancers: ["claude", "gemini"] });
    assert.match(problem ?? "", /does not match its pinned digest/u);
    assert.deepEqual([...docker.volumes], existingVolumes);
  });
});

void test("Gemini login prints the recovery diagnostic and Gemini retry command", async () => {
  await withTemporaryDirectory(async directory => {
    const { adapter, docker, state } = fakeGemini("darwin");
    const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
    const paths = resolveHostInstallPaths(environment, "");
    const record = emptyRecord();
    assert.equal(await installModelGatewayProduction({ adapter, record, platform: "darwin", stateDirectory: paths.cairnState,
      balancers: ["gemini"], rerunCommand: "unused", persist: async () => {}, print: () => {} }), undefined);
    await writeInstallRecord(paths.recordPath, record);
    const secret = state.secret;
    state.secret = "";
    const output: string[] = [];
    const login = () => runModelGatewayLoginCommand(["login", "gemini"],
      { adapter, environment, platform: "darwin", print: line => output.push(line) });
    await docker.run(["container", "stop", "cliproxyapi"]);
    assert.equal(await login(), 1);
    assert.deepEqual(output.slice(-2), ["CLIProxyAPI container is stopped.", "Retry: cairn model-gateway login gemini"]);
    await docker.run(["container", "start", "cliproxyapi"]);
    assert.equal(await login(), 1);
    assert.deepEqual(output.slice(-2), [
      "CLIProxyAPI management secret is missing or mismatched. See docs/gemini-gateway-recovery.md.",
      "Retry: cairn model-gateway login gemini",
    ]);
    state.secret = secret;
    const key = createHash("sha256").update(secret).digest("hex");
    await addGeminiLoginKey(await openInstalledGeminiPool(adapter, record.modelGateway), key);
    const config = JSON.parse(state.config) as { "api-keys": { gemini: unknown[] } };
    config["api-keys"].gemini.push(...config["api-keys"].gemini);
    state.config = JSON.stringify(config);
    assert.equal(await login(), 1);
    assert.deepEqual(output.slice(-2), ["Duplicate key in Gemini key pool.", "Retry: cairn model-gateway login gemini"]);
    assert.equal(output.some(line => line.includes(secret) || line.includes(key)), false);
  });
});

void test("Gemini retries install after a failed container record write or start", async () => {
  const { adapter, docker, state } = fakeGemini("darwin");
  const record = emptyRecord();
  let failWrite = true;
  const install = () => installModelGatewayProduction({ adapter, record, platform: "darwin", stateDirectory: geminiStateDirectory, clock: new SteppedAdmissionClock(),
    balancers: ["gemini"], rerunCommand: "unused", persist: () => failWrite && docker.containers.size > 0
      ? Promise.reject(Object.assign(new Error("Disk full"), { code: "ENOSPC" })) : Promise.resolve(), print: () => {} });
  assert.match(await install() ?? "", /install record could not be saved/u);
  assert.equal(docker.containers.size, 0);
  assert.ok(docker.calls.some(({ argumentsList: args }) => args.join(" ") === `container rm --force ${fakeContainerId("cliproxyapi")}`));
  const { secret, config } = state;
  failWrite = false;
  state.blockedPort = true;
  assert.match(await install() ?? "", /could not start container/u);
  const saved = record.modelGateway?.resources.find(entry => entry.kind === "container");
  assert.equal(saved?.kind === "container" && saved.containerId, fakeContainerId("cliproxyapi"));
  assert.equal(docker.containers.size, 0);
  assert.equal(docker.calls.filter(({ argumentsList: args }) => args.join(" ") === `container rm --force ${fakeContainerId("cliproxyapi")}`).length, 2);
  state.blockedPort = false;
  state.malformed = true;
  assert.match(await install() ?? "", /differs from the managed settings.*gemini-gateway-recovery\.md/u);
  state.malformed = false;
  assert.equal(await install(), undefined);
  assert.equal(docker.containers.get("cliproxyapi")?.running, true);
  assert.equal(state.secret === secret && state.config === config, true);
});

void test("setup install does not report a gateway installed while CLIProxyAPI cannot start", async (context) => withSharedPowerShell(async () => {
  // Every host install needs PowerShell on Windows, and a file may start it only so often (scripts/powershell-start-allowances.json).
  await context.test("CAI-6886 a host install asks nothing about accounts", hostInstallAsksNothing);
  const root = await privateTempDirectory(join(await realpath(tmpdir()), "cairn-gemini-setup-"));
  try {
    const repositoryRoot = join(root, "repository");
    await mkdir(repositoryRoot);
    await writeFile(join(repositoryRoot, ".nvmrc"), "22.23.4\n");
    const home = join(root, "home");
    await mkdir(home, { mode: 0o700 });
    const environment = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), PATH: "" };
    const { adapter, state } = fakeGemini("darwin");
    state.blockedPort = true;
    const { context } = await prepareHostFixture({ environment, platform: fixtureInstallPlatform, repositoryRoot, runningNodeVersion: "v22.23.4", docker: adapter,
      modelGatewayRuntime: { portProblem: () => Promise.resolve(undefined) }, host: { modelRelayDigest: () => "fixture-relay-runtime" } });
    const domain = ["example", "test"].join(".");
    const answersPath = join(root, "answers-file.json");
    await writeConfigFileAtomically(answersPath, JSON.stringify({ confirmed: true, answers: { version: 1, role: "host", nodeId: "host-node", agents: ["claude", "codex"], gatewayKinds: ["gemini"],
      destination: { hostNodeId: "host-node", uplinkUrl: `wss://uplink.${domain}/connector`, reviewResearchHost: "host-node", modelGatewayMachine: "host-node" },
      cloudflare: { domain, browserHostname: `cairn.${domain}`, uplinkHostname: `uplink.${domain}`, relayHostname: `relay.${domain}`, allowedEmail: `op@${domain}` } } }),
      { replaceExisting: false }, process.platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations);
    let installs = 0;
    for (const run of [1, 2]) {
      const lines: string[] = [];
      const exit = await runSetupCommand(["install", "--answers", answersPath], { windowsTokenRunner: standardUser, docker: adapter, environment, platform: context.platform, repositoryRoot, isTTY: true,
        print: (line) => { lines.push(line); }, prompt: () => Promise.resolve(""),
        partSteps: [{ part: "install", step: { id: "host-install", applies: () => true,
          check: (step) => checkSetupHost(setupHostRequest(step.answers, undefined), { ...context, servicePrefix: HOST_INSTALL_SERVICE_PREFIX }, new AbortController().signal),
          action: async (step) => {
            installs += 1;
            const outcome = await runInstall(setupHostRequest(step.answers, undefined), context);
            assert.match(outcome.status === "refused" ? outcome.reason : outcome.status, /could not start container/u);
            throw new Error("Host install refused.");
          } } }] });
      assert.notEqual(exit, 0, lines.join("\n"));
      assert.doesNotMatch(lines.join("\n"), /host-install: Checked/u);
      assert.equal(installs, run, lines.join("\n"));
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}));

void test("a refused CLIProxyAPI record write removes the new container and an unconfirmed one keeps it", async () => {
  for (const outcome of ["confirmed-refused", "unconfirmed"] as const) {
    const { adapter, docker } = fakeGemini("darwin");
    const record = emptyRecord();
    const failure = new ConfigPublicationError(outcome, `${outcome}: move at install-record.json`);
    const result = installModelGatewayProduction({ adapter, record, platform: "darwin", stateDirectory: geminiStateDirectory, clock: new SteppedAdmissionClock(),
      balancers: ["gemini"], rerunCommand: "unused", persist: () => docker.containers.size > 0 ? Promise.reject(failure) : Promise.resolve(), print: () => {} });
    if (outcome === "confirmed-refused") assert.match(await result ?? "", /install record could not be saved/u);
    else await assert.rejects(result, (error) => error === failure);
    const removals = docker.calls.filter(({ argumentsList: args }) => args.join(" ") === `container rm --force ${fakeContainerId("cliproxyapi")}`).length;
    const named = record.modelGateway?.resources.some((entry) => entry.kind === "container" && entry.containerId === fakeContainerId("cliproxyapi"));
    assert.deepEqual([docker.containers.size, removals, named], outcome === "confirmed-refused" ? [0, 1, false] : [1, 0, true]);
  }
});

void test("Gemini login relists after an unconfirmed write and keeps the saved key", async () => {
  const { adapter, state } = fakeGemini("darwin");
  const record = emptyRecord();
  assert.equal(await installModelGatewayProduction({ adapter, record, platform: "darwin", stateDirectory: geminiStateDirectory,
    balancers: ["gemini"], rerunCommand: "unused", persist: async () => {}, print: () => {} }), undefined);
  const pool = await openInstalledGeminiPool(adapter, record.modelGateway);
  state.uncertainWrite = true;
  const key = "gemini-fixture-unconfirmed";
  const fingerprint = createHash("sha256").update(key).digest("hex");
  const reads = state.reads;
  assert.equal(await addGeminiLoginKey(pool, key), fingerprint);
  assert.equal(state.writes, 1);
  assert.equal(state.reads - reads, 2);
});

function losingCreateReply(adapter: ModelGatewayDockerAdapter, name: string): ModelGatewayDockerAdapter {
  let lost = false;
  return Object.create(adapter, { run: { value: async (...args: Parameters<ModelGatewayDockerAdapter["run"]>) => {
    const result = await adapter.run(...args);
    if (lost || !["create", "run"].includes(args[0][0]!) || args[0][args[0].indexOf("--name") + 1] !== name) return result;
    lost = true;
    return { exitCode: 1, stdout: "" };
  } } }) as ModelGatewayDockerAdapter;
}

void test("one rerun adopts a container whose create reply was lost and leaves a foreign one alone", async () => {
  for (const [kind, name] of [["gemini", "cliproxyapi"], ["codex", "codex-lb"]] as const) {
    for (const foreign of [false, true]) {
      const { adapter, docker } = fakeGemini("darwin");
      const record = emptyRecord();
      const output: string[] = [];
      const options = { record, platform: "darwin", stateDirectory: geminiStateDirectory, clock: new SteppedAdmissionClock(),
        balancers: [kind], rerunCommand: "finish-command", persist: async () => {}, print: (line: string) => { output.push(line); },
        confirmCodexLogin: () => Promise.resolve(true), confirmExistingCodexLogin: () => Promise.resolve(true),
        dashboardSessionTransport: () => Promise.resolve({ bootstrapRequired: false, localPasswordConfigured: true }) } as const;
      assert.match(await installModelGatewayProduction({ ...options, adapter: losingCreateReply(adapter, name) }) ?? "", /could not create container/u);
      assert.equal(record.modelGateway?.resources.some((entry) => entry.kind === "container"), false);
      assert.equal(output.includes("Gemini is configured but not running. Finish it with: finish-command"), kind === "gemini");
      output.length = 0;
      const container = docker.containers.get(name)!;
      if (foreign) docker.labelled.delete(name);
      docker.calls.length = 0;
      const problem = await installModelGatewayProduction({ ...options, adapter });
      const recorded = record.modelGateway?.resources.find((entry) => entry.kind === "container");
      if (!foreign) {
        assert.equal(problem, undefined, name);
        assert.deepEqual(recorded?.kind === "container" && [recorded.containerId, recorded.created], [container.containerId, true]);
        assert.equal(docker.containers.get(name)?.running, true);
        continue;
      }
      if (kind === "gemini") {
        assert.equal(problem, "CLIProxyAPI container is not recorded as Cairn-owned.");
        assert.equal(recorded, undefined);
        assert.ok(output.includes("Gemini is configured but not running. Finish it with: finish-command"));
      } else assert.deepEqual(recorded?.kind === "container" && recorded.created, false);
      assert.equal(docker.containers.get(name)?.containerId, container.containerId);
      assert.equal(docker.calls.some(({ argumentsList: args }) => args[1] === "rm" || args[1] === "start" || args[1] === "update"), false);
    }
  }
});

void test("adding Gemini leaves the Claude and Codex containers as they were", async () => {
  await withTemporaryDirectory(async (directory) => {
    const { adapter, docker } = fakeGemini("darwin");
    const output: string[] = [];
    const options = { adapter, record: emptyRecord(), platform: "darwin", stateDirectory: directory, rerunCommand: "unused",
      persist: async () => {}, print: (line: string) => { output.push(line); }, confirmTeamClaudeCompany: () => Promise.resolve(false),
      confirmCodexLogin: () => Promise.resolve(true), confirmExistingCodexLogin: () => Promise.resolve(true),
      dashboardSessionTransport: () => Promise.resolve({ bootstrapRequired: false, localPasswordConfigured: true }) } as const;
    assert.equal(await installModelGatewayProduction({ ...options, balancers: ["claude", "codex"] }), undefined);
    const ids = () => ["teamclaude", "codex-lb"].map((name) => docker.containers.get(name)?.containerId);
    const before = ids();
    assert.equal(output.at(-1), "Gateway sign-in complete.");
    // The account is gone after Cairn confirmed it, and the add does not look.
    docker.codexPresence = { exitCode: 0, stdout: "0\n" };
    docker.calls.length = 0;
    assert.equal(await installModelGatewayProduction({ ...options, balancers: ["claude", "codex", "gemini"] }), undefined);
    assert.equal(output.at(-1), "Ready: Gemini. Not checked: Claude, Codex. Check with: cairn model-gateway login");
    assert.deepEqual(ids(), before);
    assert.equal(docker.calls.some(({ argumentsList: args }) => args.includes("rm") && before.includes(args.at(-1))
      || args[0] === "run" && ["teamclaude", "codex-lb"].includes(args[args.indexOf("--name") + 1]!)), false);
  });
});

const OWN_CODEX_IMAGE = `sha256:${"d".repeat(64)}`;

/** The gateway this was built for: TeamClaude on the pin by tag and digest, and codex-lb made by hand from its owner's build. */
function ownedGateway(directory: string) {
  const gemini = fakeGemini("darwin");
  const { docker } = gemini;
  const pinned = expectedContainer("teamclaude", TEAMCLAUDE_IMAGE, "teamclaude-data", "/data", [{ hostPort: 3456, containerPort: 3456 }]);
  docker.containers.set("teamclaude", { ...pinned, image: `${TEAMCLAUDE_IMAGE}${MODEL_GATEWAY_IMAGES.claude.repoDigest.slice(MODEL_GATEWAY_IMAGES.claude.repoDigest.indexOf("@"))}` });
  const own = expectedContainer("codex-lb", CODEX_LB_IMAGE, "codex-lb-data", "/var/lib/codex-lb",
    [{ hostPort: 2455, containerPort: 2455 }, { hostPort: 1455, containerPort: 1455 }], ["serve"], 2);
  own.ports["2455/tcp"]!.push({ HostIp: "127.0.0.1", HostPort: "2456" });
  docker.containers.set("codex-lb", { ...own, image: OWN_CODEX_IMAGE, imageId: OWN_CODEX_IMAGE, entrypoint: ["/app/own-entrypoint.sh"] });
  docker.builtImages.set(OWN_CODEX_IMAGE, '["/app/own-entrypoint.sh"]|["serve"]|[]');
  for (const volume of ["teamclaude-data", "codex-lb-data"]) docker.volumes.add(volume);
  const container = (name: string, image: string, ports: readonly number[], created: boolean) =>
    ({ kind: "container", name, image, volume: `${name}-data`, ports, containerId: fakeContainerId(name), created }) as const;
  const record: InstallRecord = { ...emptyRecord(), modelGateway: { balancers: ["claude", "codex"], publicCaPath: teamClaudeCaPath(directory),
    resources: [{ kind: "volume", name: "teamclaude-data", created: true }, { kind: "volume", name: "codex-lb-data", created: true },
      container("teamclaude", TEAMCLAUDE_IMAGE, [3456], true), container("codex-lb", CODEX_LB_IMAGE, [2455, 1455], false)],
    codexOnboarding: { confirmed: true, containerId: fakeContainerId("codex-lb") } } };
  assert.equal(validModelGatewayRecord(record.modelGateway), true);
  return { ...gemini, record };
}

const readsOnly = ({ argumentsList: [command, subcommand] }: FakeDockerAdapter["calls"][number]) =>
  command === "info" || ["container", "image", "volume"].includes(command!) && ["ls", "inspect"].includes(subcommand!);

for (const interrupted of ["", "after a failed add", "after CLIProxyAPI started and then failed", "after a lost create reply"] as const) {
  void test(`adding Gemini${interrupted === "" ? "" : ` again ${interrupted}`} touches neither TeamClaude nor a codex-lb on its owner's image`, async () => withTemporaryDirectory(async (directory) => {
    const { adapter, docker, state, record } = ownedGateway(directory);
    for (const pin of [TEAMCLAUDE_IMAGE, CODEX_LB_IMAGE]) docker.missingImages.add(pin);
    docker.accountConfig = "not readable";
    const before = structuredClone(["teamclaude", "codex-lb"].map((name) => docker.containers.get(name)));
    const questions: string[] = [];
    const ask = (question: string) => () => { questions.push(question); return Promise.resolve(true); };
    const output: string[] = [];
    const recordPath = join(directory, "install-record.json");
    await writeInstallRecord(recordPath, record);
    let saved: InstallRecord | undefined;
    // Each run starts from the record on disk, as a later process does.
    const run = async (used: ModelGatewayDockerAdapter = adapter) => { const current = await readInstallRecord(recordPath, []); const problem = await installModelGatewayProduction({ adapter: used, record: current, codexGatewayImage: OWN_CODEX_IMAGE, balancers: ["claude", "codex", "gemini"],
      platform: "darwin", stateDirectory: directory, rerunCommand: "unused", clock: new SteppedAdmissionClock(), stdoutIsTerminal: true,
      persist: () => writeInstallRecord(recordPath, current), print: (line) => { output.push(line); },
      confirmTeamClaudeLogin: ask("TeamClaude"), confirmTeamClaudeCompany: ask("company"), confirmCodexLogin: ask("codex-lb"),
      confirmExistingCodexLogin: ask("codex-lb"), loginPrompt: (question) => { questions.push(question); return Promise.resolve("yes"); },
      dashboardSessionTransport: (url) => { questions.push(url.href); return Promise.resolve(docker.sessionState); },
      dashboardBrowser: recordingBrowser(questions, true) }); saved = await readInstallRecord(recordPath, []); return problem; };
    if (interrupted !== "") {
      state.interrupt = interrupted === "after a failed add";
      state.malformed = interrupted === "after CLIProxyAPI started and then failed";
      const first = await run(interrupted === "after a lost create reply" ? losingCreateReply(adapter, "cliproxyapi") : adapter);
      assert.match(first ?? "", state.interrupt ? /initial config could not be written/u : state.malformed ? /differs from the managed settings/u : /could not create container/u);
      assert.equal(docker.containers.has("cliproxyapi"), !state.interrupt);
      assert.deepEqual([saved?.modelGateway?.balancers, saved?.modelGateway?.unfinished], [["claude", "codex", "gemini"], ["gemini"]]);
      state.interrupt = state.malformed = false;
    }
    assert.equal(await run(), undefined);
    assert.equal(docker.containers.get("cliproxyapi")?.running, true);
    assert.equal(Object.hasOwn(saved!.modelGateway!, "unfinished"), false);
    const gemini = ["cliproxyapi", "cliproxyapi-data", fakeContainerId("cliproxyapi")];
    assert.deepEqual(docker.calls.filter((call) => !readsOnly(call) && !call.argumentsList.some((argument) => gemini.includes(argument)))
      .map((call) => call.argumentsList), []);
    assert.deepEqual(questions, []);
    assert.deepEqual(["teamclaude", "codex-lb"].map((name) => docker.containers.get(name)), before);
    assert.equal(validModelGatewayRecord(saved?.modelGateway), true);
    const codex = saved?.modelGateway?.resources.find((entry) => entry.kind === "container" && entry.name === "codex-lb");
    assert.deepEqual(codex?.kind === "container" && [codex.containerId, codex.created], [fakeContainerId("codex-lb", 2), false]);
    assert.deepEqual(saved?.modelGateway?.codexOnboarding, { confirmed: true, containerId: fakeContainerId("codex-lb", 2) });
    assert.deepEqual(output.filter((line) => line.startsWith("Left") || line.startsWith("codex-lb")),
      Array.from({ length: interrupted === "" ? 1 : 2 }, () => ["Left Docker container teamclaude unchanged.", "Left Docker container codex-lb unchanged."]).flat());
  }));
}

void test("a first install works on each kind until its setup is finished, and then leaves it alone", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, docker } = fakeGemini("darwin");
  const record = emptyRecord();
  const output: string[] = [];
  let codexSignIn = false;
  const askForCodex = () => { output.push("asked for Codex"); return Promise.resolve(codexSignIn); };
  const run = () => { output.length = 0; return installModelGatewayProduction({ adapter, record, balancers: ["claude", "codex", "gemini"], platform: "darwin", stateDirectory: directory,
    rerunCommand: "unused", clock: new SteppedAdmissionClock(), stdoutIsTerminal: true, persist: async () => {}, print: (line) => { output.push(line); },
    confirmTeamClaudeLogin: () => { output.push("asked for Claude"); return Promise.resolve(true); }, confirmTeamClaudeCompany: () => { output.push("asked for a company"); return Promise.resolve(false); },
    confirmCodexLogin: askForCodex, confirmExistingCodexLogin: askForCodex,
    loginPrompt: () => Promise.resolve("no"), dashboardSessionTransport: () => Promise.resolve(docker.sessionState), dashboardBrowser: recordingBrowser([], true) }); };
  const asked = () => output.filter((line) => line.startsWith("asked"));
  docker.accountFileExists = false;
  docker.loginResult = { exitCode: 1, stdout: "" };
  assert.equal(await run(), "codex-lb login incomplete.");
  assert.ok(output.includes("Retry: cairn model-gateway login"), "the sign-in Claude still owes is named too");
  assert.deepEqual(asked(), ["asked for a company", "asked for Claude", "asked for Codex"]);
  assert.deepEqual(record.modelGateway?.unfinished, ["codex", "gemini"]);
  codexSignIn = true;
  assert.equal(await run(), undefined);
  assert.deepEqual(asked(), ["asked for Codex"]);
  assert.ok(output.includes("Left Docker container teamclaude unchanged."));
  assert.equal(output.at(-1), "Ready: Codex, Gemini. Not checked: Claude. Check with: cairn model-gateway login");
  assert.equal(Object.hasOwn(record.modelGateway, "unfinished"), false);
  for (const [unfinished, valid] of [[["codex"], true], [[], false], [["other"], false]] as const) {
    assert.equal(validModelGatewayRecord({ resources: [], publicCaPath: record.modelGateway.publicCaPath, unfinished }), valid, unfinished.join());
  }
  assert.equal(validModelGatewayRecord({ resources: [], publicCaPath: record.modelGateway.publicCaPath }), false);
}));

void test("an add beside a codex-lb whose sign-in is owed names it instead of reporting the sign-ins complete", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, record } = ownedGateway(directory);
  const unconfirmed = { ...record.modelGateway! };
  delete unconfirmed.codexOnboarding;
  record.modelGateway = unconfirmed;
  const output: string[] = [];
  assert.equal(await installModelGatewayProduction({ adapter, record, codexGatewayImage: OWN_CODEX_IMAGE, balancers: ["claude", "codex", "gemini"], platform: "darwin", stateDirectory: directory,
    rerunCommand: "unused", clock: new SteppedAdmissionClock(), persist: async () => {}, print: (line) => { output.push(line); } }), undefined);
  assert.equal(output.at(-1), "codex-lb sign-in is not confirmed. Finish it with: cairn model-gateway login");
  assert.equal(output.includes("Gateway sign-in complete."), false);
}));

void test("an add that fails after starting a stopped TeamClaude goes on with it on the retry", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, docker, record } = ownedGateway(directory);
  docker.containers.get("teamclaude")!.running = false;
  docker.caFileExists = true;
  const losingStart = Object.create(adapter, { run: { value: async (...args: Parameters<ModelGatewayDockerAdapter["run"]>) => {
    const result = await adapter.run(...args);
    return args[0][1] === "start" ? { exitCode: 1, stdout: "" } : result;
  } } }) as ModelGatewayDockerAdapter;
  const run = (used: ModelGatewayDockerAdapter) => installModelGatewayProduction({ adapter: used, record, codexGatewayImage: OWN_CODEX_IMAGE, balancers: ["claude", "codex", "gemini"],
    platform: "darwin", stateDirectory: directory, rerunCommand: "unused", clock: new SteppedAdmissionClock(), persist: async () => {}, print: () => {}, confirmTeamClaudeCompany: () => Promise.resolve(false) });
  assert.match(await run(losingStart) ?? "", /could not start container teamclaude/u);
  assert.equal(docker.containers.get("teamclaude")?.running, true);
  assert.equal(await run(adapter), undefined);
  assert.equal(record.modelGateway?.unfinished, undefined, "the retry left TeamClaude's setup unfinished");
}));

for (const machine of ["a host", "a member"] as const) {
  void test(`the sign-in command on ${machine} finishes an owed Codex sign-in although Gemini keeps failing`, async () => withTemporaryDirectory(async (directory) => {
    const environment = { HOME: directory, XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state") };
    const paths = resolveHostInstallPaths(environment, "host");
    const { adapter, docker, state, record } = ownedGateway(paths.cairnState);
    docker.caFileExists = true;
    record.modelGateway = { ...record.modelGateway!, balancers: ["claude", "codex", "gemini"], unfinished: ["gemini"] };
    delete (record.modelGateway as { codexOnboarding?: unknown }).codexOnboarding;
    if (machine === "a member") record.member = { nodeId: "host", reviewResearchHostNodeId: "research-node", uplinkUrl: "ws://fixture", credentialPath: "/fixture", adopted: false };
    await writeInstallRecord(paths.recordPath, record);
    await mkdir(dirname(paths.configPath), { recursive: true });
    const config = buildInstallConfig({ role: "member", nodeId: "host", uplinkUrl: "wss://localhost/connector", environment });
    await writeFile(paths.configPath, JSON.stringify({ ...config, connector: { ...config.connector, codexGatewayImage: OWN_CODEX_IMAGE } }));
    const output: string[] = [];
    const session = { print: (line: string) => { output.push(line); }, stdoutIsTerminal: true, loginPrompt: (question: string) => Promise.resolve(question.startsWith("Finished codex-lb") ? "yes" : "no"),
      dashboardBrowser: recordingBrowser([], true), dashboardSessionTransport: () => Promise.resolve({ bootstrapRequired: false, localPasswordConfigured: true }) };
    const saved = async () => (await readInstallRecord(paths.recordPath, [])).modelGateway;
    const run = async () => await runModelGatewayLoginCommand(["login"], { ...session, adapter, environment, platform: "darwin" }) === 0;
    state.interrupt = true;
    assert.equal(await run(), false);
    assert.deepEqual((await saved())?.codexOnboarding, { confirmed: true, containerId: fakeContainerId("codex-lb", 2) }, output.join("\n"));
    assert.deepEqual((await saved())?.unfinished, ["gemini"]);
    state.interrupt = false;
    assert.equal(await run(), true, output.join("\n"));
    assert.equal((await saved())?.unfinished, undefined);
    // This machine has no relay, so the Gemini page step after it adds its one line and changes nothing.
    assert.deepEqual(output.slice(-2), ["Gateway sign-in complete.", "Gemini page is not on (Cairn works without it): The model relay did not answer. Retry: cairn model-gateway open gemini"]);
  }));
}

void test("a failed create in place of an owner's container leaves the volume recorded as the owner's", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, docker, record } = ownedGateway(directory);
  docker.containers.delete("codex-lb");
  docker.volumeLabels.set("codex-lb-data", CAIRN_CREATED_LABEL);
  const failing = Object.create(adapter, { run: { value: (...args: Parameters<ModelGatewayDockerAdapter["run"]>) =>
    args[0][0] === "run" ? Promise.resolve({ exitCode: 1, stdout: "" }) : adapter.run(...args) } }) as ModelGatewayDockerAdapter;
  assert.match(await installModelGatewayProduction({ adapter: failing, record, balancers: ["codex"], platform: "darwin", stateDirectory: directory,
    rerunCommand: "unused", clock: new SteppedAdmissionClock(), persist: async () => {}, print: () => {} }) ?? "", /could not create container/u);
  assert.deepEqual(record.modelGateway?.resources.filter((entry) => entry.name.startsWith("codex-lb")), [{ kind: "volume", name: "codex-lb-data", created: false }]);
}));

void test("an owner's missing codex-lb leaves no saved version", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, docker, record } = ownedGateway(directory);
  docker.containers.delete("codex-lb");
  const failing = Object.create(adapter, { run: { value: (...args: Parameters<ModelGatewayDockerAdapter["run"]>) =>
    args[0][0] === "run" ? Promise.resolve({ exitCode: 1, stdout: "" }) : adapter.run(...args) } }) as ModelGatewayDockerAdapter;
  assert.match(await installModelGatewayProduction({ adapter: failing, record, balancers: ["codex"], platform: "darwin", stateDirectory: directory,
    rerunCommand: "unused", clock: new SteppedAdmissionClock(), persist: async () => {}, print: () => {} }) ?? "", /could not create container/u);
  assert.equal(record.modelGateway?.missingImages, undefined);
}));

void test("a container Cairn makes in place of the owner's stays Cairn's when Docker's create reply is lost", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, docker, record } = ownedGateway(directory);
  docker.containers.delete("codex-lb");
  const run = (used: ModelGatewayDockerAdapter) => installModelGatewayProduction({ adapter: used, record, balancers: ["codex"], platform: "darwin", stateDirectory: directory,
    rerunCommand: "unused", clock: new SteppedAdmissionClock(), persist: async () => {}, print: () => {}, confirmExistingCodexLogin: () => Promise.resolve(true),
    dashboardSessionTransport: () => Promise.resolve({ bootstrapRequired: false, localPasswordConfigured: true }) });
  assert.match(await run(losingCreateReply(adapter, "codex-lb")) ?? "", /could not create container/u);
  assert.equal(validModelGatewayRecord(record.modelGateway), true);
  assert.equal(await run(adapter), undefined);
  const codex = record.modelGateway?.resources.find((entry) => entry.kind === "container" && entry.name === "codex-lb");
  assert.deepEqual(codex?.kind === "container" && [codex.containerId, codex.created], [docker.containers.get("codex-lb")?.containerId, true]);
}));

void test("the sign-in command, setup's check and a member install read the codex-lb image from the config", async () => {
  const refusal = "connector.codexGatewayImage is set, but there is no container codex-lb. Start yours, then rerun.";
  await withTemporaryDirectory(async (directory) => {
    const environment = { HOME: directory, XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state") };
    const paths = resolveHostInstallPaths(environment, "host");
    const { adapter, docker, record } = ownedGateway(paths.cairnState);
    record.modelGateway = { ...record.modelGateway!, balancers: ["codex"] };
    await writeInstallRecord(paths.recordPath, record);
    await mkdir(dirname(paths.configPath), { recursive: true });
    const config = buildInstallConfig({ role: "member", nodeId: "host", uplinkUrl: "wss://localhost/connector", environment });
    await writeFile(paths.configPath, JSON.stringify({ ...config, connector: { ...config.connector, codexGatewayImage: OWN_CODEX_IMAGE } }));
    // An account that is missing answers before the check would open the real dashboard port.
    docker.codexPresence = { exitCode: 0, stdout: "0\n" };
    const answers = { gatewayKinds: ["codex"], destination: { modelGatewayMachine: "host" } } as unknown as SetupAnswers;
    assert.deepEqual(await checkSetupGateway({ answers, environment, platform: "darwin", repositoryRoot: "/checkout", docker: adapter },
      { role: "host", nodeId: "host", overwrite: false }, new AbortController().signal), { state: "absent" });
    docker.containers.delete("codex-lb");
    const output: string[] = [];
    const login = () => runModelGatewayLoginCommand(["login"], { adapter, environment, platform: "darwin", print: (line) => output.push(line) });
    assert.equal(await login(), 1);
    assert.ok(output.includes(refusal), output.join("\n"));
    await writeFile(paths.configPath, "{not json");
    output.length = 0;
    docker.calls.length = 0;
    assert.equal(await login(), 1);
    assert.deepEqual(output, ["Cannot read connector.codexGatewayImage from the Cairn config. Fix the config, then retry.", "Retry: cairn model-gateway login"]);
    assert.deepEqual(docker.calls, []);
  });
  const fixture = await memberFixture();
  try {
    fixture.control.admission = { kind: "admitted", nodeId: "member-node", modelGateway: {
      mode: "gateway", gatewayNodeId: "member-node", relayUrl: "wss://localhost", balancers: ["claude"] } };
    const supplied = { ...fixture.context, docker: new FakeDockerAdapter() };
    const install = () => runMemberInstall({ ...memberRequest, modelGateway: true }, supplied);
    assert.equal((await install()).status, "written");
    const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { connector: Record<string, unknown> };
    config.connector.codexGatewayImage = OWN_CODEX_IMAGE;
    await writeFile(fixture.paths.configPath, JSON.stringify(config));
    fixture.control.admission = { kind: "admitted", nodeId: "member-node", modelGateway: {
      mode: "gateway", gatewayNodeId: "member-node", relayUrl: "wss://localhost", balancers: ["claude", "codex"] } };
    const outcome = await install();
    assert.ok(outcome.status === "refused" && outcome.reason.includes(refusal), JSON.stringify(outcome));
  } finally { await fixture.close(); }
});

void test("a named codex-lb image with no container stops before anything is pulled or written", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, docker, record } = ownedGateway(directory);
  docker.containers.delete("codex-lb");
  for (const pin of [TEAMCLAUDE_IMAGE, CODEX_LB_IMAGE, GEMINI_IMAGE]) docker.missingImages.add(pin);
  const before = structuredClone(record);
  const inputs = { adapter, record, codexGatewayImage: OWN_CODEX_IMAGE, balancers: ["claude", "codex", "gemini"], platform: "darwin", stateDirectory: directory,
    rerunCommand: "unused", persist: () => Promise.reject(new Error("the record was written")), print: () => {} } as const;
  const refusal = "connector.codexGatewayImage is set, but there is no container codex-lb. Start yours, then rerun.";
  assert.equal(await checkModelGatewayResources(inputs), refusal);
  assert.equal(await installModelGatewayProduction(inputs), refusal);
  assert.deepEqual(docker.calls.filter((call) => !readsOnly(call)), []);
  assert.deepEqual(record, before);
}));

type Bindings = { HostIp: string; HostPort: string }[];
const loopback = (...ports: readonly string[]): Bindings => ports.map((port) => ({ HostIp: "127.0.0.1", HostPort: port }));
const containerRules: readonly [string, Readonly<{ created?: boolean; sameId?: boolean; image?: string; digests?: string; published?: Bindings; named?: string }>, RegExp | undefined][] = [
  ["the owner's own container under a new ID", {}, undefined],
  ["a container Cairn created under a new ID", { created: true }, /^Container codex-lb changed since Cairn recorded it; no changes were made\. Put the original back, or remove this one and rerun the install\.$/u],
  ["an owner's build that is not the named one", { named: `sha256:${"e".repeat(64)}` }, /image is sha256:d+, expected .* or the one connector\.codexGatewayImage names/u],
  ["the pin's tag on an image without its digest", { image: CODEX_LB_IMAGE, named: `sha256:${"e".repeat(64)}` }, /does not have its pinned digest/u],
  ["the pin's tag on an image with its digest", { image: CODEX_LB_IMAGE, named: `sha256:${"e".repeat(64)}`, digests: JSON.stringify([MODEL_GATEWAY_IMAGES.codex.repoDigest]) }, undefined],
  ["a further loopback port on a container Cairn created", { created: true, sameId: true }, /container port 2455 maps to 2456, expected 2455/u],
  ["the planned port alone on a container Cairn created", { created: true, sameId: true, published: loopback("2455") }, undefined],
  ["a further port open to the network", { published: [...loopback("2455"), { HostIp: "0.0.0.0", HostPort: "2456" }] }, /binds to 0\.0\.0\.0/u],
  ["a further loopback port without the planned one", { published: loopback("2456") }, /container port 2455 maps to 2456, expected 2455/u],
];
for (const [scenario, { created = false, sameId = false, image, digests = "[]", published, named = OWN_CODEX_IMAGE }, refusal] of containerRules) {
  void test(`install, its check and setup agree on ${scenario}`, async () => withTemporaryDirectory(async (directory) => {
    const { adapter, docker, record } = ownedGateway(directory);
    const codex = docker.containers.get("codex-lb")!;
    if (image !== undefined) codex.image = image;
    if (sameId) codex.containerId = fakeContainerId("codex-lb");
    if (published !== undefined) codex.ports["2455/tcp"] = published;
    docker.builtImages.set(OWN_CODEX_IMAGE, `["/app/own-entrypoint.sh"]|["serve"]|${digests}`);
    record.modelGateway = { ...record.modelGateway!, resources: record.modelGateway!.resources.map((entry) => entry.kind === "container" && entry.name === "codex-lb" ? { ...entry, created } : entry) };
    const before = structuredClone(record);
    const configured = () => Promise.resolve({ bootstrapRequired: false, localPasswordConfigured: true });
    const inputs = { adapter, record, codexGatewayImage: named, balancers: ["codex"], platform: "darwin", stateDirectory: directory, rerunCommand: "unused",
      clock: new SteppedAdmissionClock(), persist: async () => {}, print: () => {}, dashboardSessionTransport: configured,
      confirmExistingCodexLogin: () => Promise.reject(new Error("the sign-in was asked again")) } as const;
    const check = await checkModelGatewayResources(inputs);
    const setup = await inspectGatewayBalancer({ adapter, record, codexGatewayImage: named, stateDirectory: directory, balancer: "codex",
      signal: new AbortController().signal, dashboardSessionTransport: configured });
    assert.deepEqual(record, before, "a check changed the record");
    const installed = await installModelGatewayProduction(inputs);
    if (refusal !== undefined) {
      for (const problem of [check, installed]) assert.match(problem ?? "", refusal);
      assert.equal(setup.state, "conflicting");
      assert.deepEqual(record, before);
      return;
    }
    assert.deepEqual([check, setup.state, installed], [undefined, "done-and-ours", undefined]);
    assert.deepEqual(record.modelGateway?.codexOnboarding, { confirmed: true, containerId: codex.containerId });
    assert.equal(validModelGatewayRecord(record.modelGateway), true);
  }));
}

/** A gateway running all three kinds, its record on disk; `run` installs from that saved record as a later process would. */
async function geminiGateway(directory: string, balancers: readonly ("claude" | "codex" | "gemini")[] = ["claude", "codex", "gemini"]) {
  const { adapter, docker, state } = fakeGemini("darwin");
  const recordPath = join(directory, "install-record.json");
  const output: string[] = [];
  const saved = () => readInstallRecord(recordPath, []);
  const run = async (kinds?: readonly ("claude" | "codex" | "gemini")[], overrides: Partial<Parameters<typeof installModelGatewayProduction>[0]> = {}) => {
    const record = await saved();
    record.agentKinds ??= ["claude", "codex"];
    return installModelGatewayProduction({ adapter, record, platform: "darwin", stateDirectory: directory, rerunCommand: "finish-command",
      clock: new SteppedAdmissionClock(), persist: () => writeInstallRecord(recordPath, record), print: (line) => { output.push(line); },
      confirmTeamClaudeCompany: () => Promise.resolve(false), confirmCodexLogin: () => Promise.resolve(true),
      confirmExistingCodexLogin: () => Promise.resolve(true),
      dashboardSessionTransport: () => Promise.resolve({ bootstrapRequired: false, localPasswordConfigured: true }),
      ...(kinds === undefined ? {} : { balancers: kinds }), ...overrides });
  };
  assert.equal(await run(balancers), undefined);
  output.length = 0;
  docker.calls.length = 0;
  const geminiEntries = async () => (await saved()).modelGateway!.resources
    .filter((entry) => entry.name.startsWith("cliproxyapi")).map((entry) => entry.kind).sort();
  const others = () => ["teamclaude", "codex-lb"].map((name) => docker.containers.get(name)?.containerId);
  return { adapter, docker, state, output, recordPath, saved, run, geminiEntries, others };
}

void test("setup's check reads the Gemini container itself", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, docker, state, saved } = await geminiGateway(directory);
  const inspect = async () => inspectGatewayBalancer({ adapter, stateDirectory: directory, record: await saved(), balancer: "gemini", signal: new AbortController().signal });
  assert.deepEqual(await inspect(), { state: "done-and-ours" });
  state.readsFailFrom = 0;
  assert.deepEqual(await inspect(), { state: "unknown", reason: "CLIProxyAPI management helper failed. Check with: cairn model-gateway login" });
  state.readsFailFrom = Infinity;
  const recordPath = join(directory, "install-record.json");
  const finished = await saved();
  await writeInstallRecord(recordPath, { ...finished, modelGateway: { ...finished.modelGateway!, unfinished: ["gemini"] } });
  assert.deepEqual(await inspect(), { state: "absent" });
  await writeInstallRecord(recordPath, finished);
  docker.containers.get("cliproxyapi")!.running = false;
  assert.deepEqual(await inspect(), { state: "absent" });
}));

function hostGatewaySetupFixture() {
  const domain = ["example", "test"].join(".");
  const answers: SetupAnswers = {
    version: 1, role: "host", nodeId: "host", agents: [], gatewayKinds: ["gemini"],
    destination: { hostNodeId: "host", uplinkUrl: `wss://uplink.${domain}/connector`, reviewResearchHost: "host",
      corpusRepository: "unused", modelGatewayMachine: "host" },
    cloudflare: { domain, browserHostname: `browser.${domain}`, uplinkHostname: `uplink.${domain}`,
      relayHostname: `relay.${domain}`, allowedEmail: `tester@${domain}` },
  };
  const hostArgs = ["--tunnel-id", "00000000-0000-4000-8000-000000000001", "--tunnel-credentials-file", "/private/credentials.json",
    "--access-team-domain", ["tester", "cloudflareaccess", "com"].join("."), "--access-audience-tag", "a".repeat(64)];
  return { answers, hostArgs };
}

void test("setup's host-gateway step writes missing Gemini settings on a healthy gateway once without restarting", async () => withTemporaryDirectory(async (directory) => {
  const environment = { HOME: directory, XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state") };
  const paths = resolveHostInstallPaths(environment, "host");
  await mkdir(paths.cairnState, { recursive: true });
  const { adapter, docker, state, saved } = await geminiGateway(paths.cairnState, ["gemini"]);
  await writeInstallRecord(paths.recordPath, await saved());
  const parsed = JSON.parse(state.config) as { server: Record<string, unknown>; observability: { logs: Record<string, unknown> } };
  delete parsed.server["shutdown-timeout"];
  delete parsed.observability.logs["logs-max-total-size-mb"];
  state.config = JSON.stringify(parsed);
  state.settingWrites.length = 0;
  docker.calls.length = 0;
  const { answers, hostArgs } = hostGatewaySetupFixture();
  const context = { answers, environment, platform: "darwin" as const, repositoryRoot: directory };
  const runOnce = async () => {
    const lines: string[] = [];
    const print = (line: string) => { lines.push(line); };
    const steps = setupHostSteps({ hostInstallArguments: () => Promise.resolve(hostArgs), print,
      printJoin: () => assert.fail("A local gateway does not need a join line."),
      runtime: () => createSetupHostRuntime({ ...context, docker: adapter }, print, {
        hostCheck: () => Promise.resolve({ state: "done-and-ours" }),
        keyCheck: () => Promise.resolve({ accepted: true }),
        install: () => assert.fail("A healthy gateway must not rerun install."),
      }) });
    const result = await runSetupSteps(steps.filter(step => step.id === "host-gateway"), context, { mode: "answers", isTTY: false, print });
    return { result, lines };
  };
  const first = await runOnce();
  assert.equal(first.result.exitCode, 0, first.result.reason);
  assert.ok(first.lines.includes("host-gateway: Checked"));
  assert.deepEqual(state.settingWrites, ["shutdown-timeout"]);
  const after = JSON.parse(state.config) as { server: Record<string, unknown>; observability: { logs: Record<string, unknown> } };
  assert.equal(after.observability.logs["logs-max-total-size-mb"], undefined);
  assert.equal(after.server["shutdown-timeout"], 25);
  assert.equal(docker.calls.some(({ argumentsList }) => argumentsList[0] === "container" && ["stop", "restart", "rm", "create"].includes(argumentsList[1]!)), false);
  state.settingWrites.length = 0;
  const second = await runOnce();
  assert.equal(second.result.exitCode, 0, second.result.reason);
  assert.ok(second.lines.includes("host-gateway: Checked"));
  assert.deepEqual(state.settingWrites, []);
}));

void test("setup's host-gateway step stays checked and warns when a Gemini setting fails", async () => withTemporaryDirectory(async (directory) => {
  const environment = { HOME: directory, XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state") };
  const paths = resolveHostInstallPaths(environment, "host");
  await mkdir(paths.cairnState, { recursive: true });
  let serverCalls = 0;
  const { adapter, docker, state } = fakeGemini("darwin", undefined, undefined, () => { serverCalls += 1; return 28; });
  const record = emptyRecord();
  assert.equal(await installModelGatewayProduction({ adapter, record, platform: "darwin", stateDirectory: paths.cairnState,
    balancers: ["gemini"], rerunCommand: "unused", persist: async () => {}, print: () => {} }), undefined);
  await writeInstallRecord(paths.recordPath, record);
  const parsed = JSON.parse(state.config) as { server: Record<string, unknown>; observability: { logs: Record<string, unknown> } };
  delete parsed.server["shutdown-timeout"];
  delete parsed.observability.logs["logs-max-total-size-mb"];
  state.config = JSON.stringify(parsed);
  state.settingWrites.length = 0;
  serverCalls = 0;
  const { answers, hostArgs } = hostGatewaySetupFixture();
  const context = { answers, environment, platform: "darwin" as const, repositoryRoot: directory };
  const lines: string[] = [];
  const print = (line: string) => { lines.push(line); };
  const steps = setupHostSteps({ hostInstallArguments: () => Promise.resolve(hostArgs), print,
    printJoin: () => assert.fail("A local gateway does not need a join line."),
    runtime: () => createSetupHostRuntime({ ...context, docker: adapter }, print, {
      hostCheck: () => Promise.resolve({ state: "done-and-ours" }),
      keyCheck: () => Promise.resolve({ accepted: true }),
      install: () => assert.fail("A healthy gateway must not rerun install."),
    }) });
  const result = await runSetupSteps(steps.filter(step => step.id === "host-gateway"), context, { mode: "answers", isTTY: false, print });
  assert.equal(result.exitCode, 0, result.reason);
  assert.ok(lines.includes("host-gateway: Checked"));
  assert.ok(serverCalls >= 1);
  assert.deepEqual(state.settingWrites, []);
  const after = JSON.parse(state.config) as { observability: { logs: Record<string, unknown> } };
  assert.equal(after.observability.logs["logs-max-total-size-mb"], undefined);
  assert.ok(lines.some(line => line.startsWith("Gemini shutdown timeout could not be confirmed. Run again: ")), lines.join("\n"));
  assert.equal(docker.containers.get("cliproxyapi")?.running, true);
}));

void test("plain gateway check writes no missing Gemini settings", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, state, saved } = await geminiGateway(directory, ["gemini"]);
  const parsed = JSON.parse(state.config) as { server: Record<string, unknown>; observability: { logs: Record<string, unknown> } };
  delete parsed.server["shutdown-timeout"];
  delete parsed.observability.logs["logs-max-total-size-mb"];
  state.config = JSON.stringify(parsed);
  state.settingWrites.length = 0;
  assert.deepEqual(await inspectGatewayBalancer({ adapter, stateDirectory: directory, record: await saved(), balancer: "gemini", signal: new AbortController().signal }),
    { state: "done-and-ours" });
  assert.deepEqual(state.settingWrites, []);
}));

void test("Grok claim names a stopped balancer without exposing the install record", async () => withTemporaryDirectory(async directory => {
  const environment = { HOME: directory, XDG_STATE_HOME: directory };
  const { adapter, docker, saved } = await geminiGateway(directory);
  const { recordPath } = resolveHostInstallPaths(environment, "");
  await writeInstallRecord(recordPath, await saved());
  docker.containers.get("cliproxyapi")!.running = false;
  const lines: string[] = [];
  assert.equal(await runGrokClaimCommand(["claim"], { environment, adapter, print: line => lines.push(line) }), 1);
  assert.deepEqual(lines, ["The Gemini balancer is stopped."]);
}));

/** What the install's own admission probe reads from a composed host whose fleet names these kinds. */
async function composedHostReply(balancers: readonly ("claude" | "gemini")[]) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-host-reply-"));
  const previousStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = directory;
  try {
    const cairnState = dirname(resolveFleetStatePath(undefined));
    await mkdir(cairnState, { recursive: true });
    const credentialPath = join(directory, "member.json");
    const credential = { nodeId: "member-node", secret: ["member", "reply", "fixture", "value"].join("-") };
    await writeFile(credentialPath, JSON.stringify(credential), { mode: 0o600 });
    await writeFile(join(cairnState, "install-record.json"), JSON.stringify({ fleetModelGateway: "gateway" }));
    const base = buildInstallConfig({ role: "host", nodeId: "host-node", browserOrigin: "https://localhost",
      tunnelName: "cairn", environment: { HOME: directory, XDG_STATE_HOME: directory } });
    const host = await composeSidecar(configSchema.parse({ ...base,
      sidecar: { ...base.sidecar, port: 0, fleet: { machines: [{ nodeId: "member-node", credentialPath }],
        statePath: join(directory, "fleet.json"), uplink: { bindHost: "127.0.0.1", port: 0 } } },
      daemon: { ...base.daemon, stateFeedUrl: socketFixtureAddress(process.platform, undefined, directory).socketUrl },
      tunnel: { ...base.tunnel, relayHostname: "localhost" },
      modelRelay: { bindHost: "127.0.0.1", port: 4001, gatewayNodeId: "member-node", balancers },
    }), { localClaudeSessionStatus: "none", onDiagnostic: () => undefined });
    try {
      return await probeAdmission({ url: `ws://127.0.0.1:${host.connectorUplink!.address().port}/connector`, ...credential,
        forkCommit: "8504e5cf", daemonProtocolVersion: 22, ceilingMilliseconds: BACKUP_TEST_HANG_CEILING_MILLISECONDS });
    } finally { await host.close(); }
  } finally {
    if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousStateHome;
    await rm(directory, { recursive: true, force: true });
  }
}

void test("a gateway machine's member install adds Gemini when admitted with it and removes it only when --overwrite names the kinds without it", async () => {
  const fixture = await memberFixture();
  try {
    const { adapter, docker } = fakeGemini(fixture.context.platform === "win32" ? "win32" : "darwin");
    const admit = async (balancers: readonly ("claude" | "gemini")[]) => {
      const reply = await composedHostReply(balancers);
      assert.deepEqual(reply.kind === "admitted" && reply.modelGateway?.mode === "gateway" ? reply.modelGateway.balancers : reply, balancers);
      fixture.control.admission = reply;
    };
    const run = (request: Pick<MemberInstallRequest, "overwrite" | "modelGatewayKinds">) => runMemberInstall({ ...memberRequest, modelGateway: true, ...request }, { ...fixture.context, docker: adapter });
    const install = async (request: Pick<MemberInstallRequest, "overwrite" | "modelGatewayKinds"> = { overwrite: false }) => {
      const outcome = await run(request);
      assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
      const config = JSON.parse(await readFile(fixture.paths.configPath, "utf8")) as { connector: { modelGateway: Record<string, unknown> } };
      return config.connector.modelGateway;
    };
    await admit(["claude", "gemini"]);
    assert.deepEqual((await install()).gemini, { port: 8317 });
    assert.equal(docker.containers.has("cliproxyapi"), true);
    await admit(["claude"]);
    // The troubleshooting page tells people to repair folders with --overwrite alone.
    for (const request of [{ overwrite: false }, { overwrite: true }, { overwrite: false, modelGatewayKinds: ["claude"] }] as const) {
      assert.equal((await install(request)).gemini, undefined);
      assert.deepEqual([docker.containers.has("cliproxyapi"), docker.volumes.has("cliproxyapi-data")], [true, true], JSON.stringify(request));
    }
    const other = await run({ overwrite: true, modelGatewayKinds: ["codex"] });
    assert.match(other.status === "refused" ? other.reason : other.status, /--model-gateway-kinds must name the host's kinds: claude/u);
    assert.equal(docker.volumes.has("cliproxyapi-data"), true);
    const config = configSchema.parse(JSON.parse(await readFile(fixture.paths.configPath, "utf8")));
    const route = readFleetModeRecord(fleetModeRecordPath(config.connector!.paths.stateRoot));
    assert.equal(route.kind === "record" ? route.record.mode : route.kind, "gateway", "the refusal took the route that agents start with");
    assert.equal((await install({ overwrite: true, modelGatewayKinds: ["claude"] })).gemini, undefined);
    assert.equal(docker.containers.has("cliproxyapi"), false);
    assert.equal(docker.volumes.has("cliproxyapi-data"), false);
  } finally { await fixture.close(); }
});

const GEMINI_WARNING = "Removing Gemini deletes its Google keys, Google account, Grok account, paid OpenAI keys and endpoints, and every machine's access to Gemini.";
const GEMINI_REMOVED = "Removed the Gemini gateway and its keys.";

void test("taking Gemini out removes its container, volume and record entries and says so", async () => withTemporaryDirectory(async (directory) => {
  const { docker, output, saved, run, geminiEntries, others } = await geminiGateway(directory);
  const before = others();
  assert.equal(await run(["claude", "codex"], { removeGemini: true }), undefined);
  assert.equal(docker.containers.has("cliproxyapi"), false);
  assert.equal(docker.volumes.has("cliproxyapi-data"), false);
  assert.deepEqual(await geminiEntries(), []);
  assert.deepEqual((await saved()).modelGateway?.balancers, ["claude", "codex"]);
  assert.deepEqual(others(), before);
  const at = (line: string) => output.indexOf(line);
  assert.ok(at(GEMINI_WARNING) >= 0 && at(GEMINI_WARNING) < at("Removed Docker container cliproxyapi."), output.join("\n"));
  assert.ok(at("Removed Docker volume cliproxyapi-data.") < at(GEMINI_REMOVED), output.join("\n"));
  assert.equal(output.includes("Left Docker container cliproxyapi unchanged."), false);
}));

void test("taking Gemini out names the endpoints it deletes, also with the container stopped", async () => {
  for (const [names, line] of [[["local", "lab"], "Any Grok account is deleted too. Endpoints and their keys are deleted too: local, lab. Paid OpenAI keys are deleted too: work."],
    [["not a name"], "Any Grok account is deleted too. Any endpoints and their keys are deleted too. Paid OpenAI keys are deleted too: work."]] as const) {
    await withTemporaryDirectory(async (directory) => {
      const { docker, state, output, recordPath, saved, run } = await geminiGateway(directory);
      const earlier = MODEL_GATEWAY_IMAGES.gemini.earlier[0]!.repoDigest;
      const record = await saved();
      record.modelGateway = { ...record.modelGateway!, resources: record.modelGateway!.resources.map((entry) =>
        entry.kind === "container" && entry.name === "cliproxyapi" ? { ...entry, image: earlier } : entry) };
      await writeInstallRecord(recordPath, record);
      const config = JSON.parse(state.config) as { "api-keys": Record<string, unknown> };
      config["api-keys"]["openai-compatibility"] = names.map((name) => ({ name }));
      config["api-keys"].codex = [{ prefix: "paid-work" }];
      state.config = JSON.stringify(config);
      const live = docker.containers.get("cliproxyapi")!;
      live.image = earlier;
      live.running = false;
      state.helperImages.length = 0;
      assert.equal(await run(["claude", "codex"], { removeGemini: true }), undefined);
      assert.deepEqual([...new Set(state.helperImages)], [earlier]);
      const warned = output.indexOf(line);
      assert.ok(warned >= 0 && warned < output.indexOf("Removed Docker container cliproxyapi."), output.join("\n"));
    });
  }
});

void test("a stopped Gemini gateway on v8.1.23 is started on v8.1.23", async () => withTemporaryDirectory(async (directory) => {
  const { docker, state, recordPath, saved, run } = await geminiGateway(directory);
  const earlier = MODEL_GATEWAY_IMAGES.gemini.earlier[0]!.repoDigest;
  const record = await saved();
  record.modelGateway = { ...record.modelGateway!, resources: record.modelGateway!.resources.map((entry) =>
    entry.kind === "container" && entry.name === "cliproxyapi" ? { ...entry, image: earlier } : entry) };
  await writeInstallRecord(recordPath, record);
  const live = docker.containers.get("cliproxyapi")!;
  const id = live.containerId;
  live.image = earlier;
  live.running = false;
  const config = JSON.parse(state.config) as { server: Record<string, unknown>; observability: { logs: Record<string, unknown> } };
  delete config.observability.logs["logs-max-total-size-mb"];
  delete config.server["shutdown-timeout"];
  state.config = JSON.stringify(config);
  state.settingWrites.length = 0;
  docker.missingImages.add(GEMINI_IMAGE);
  state.helperImages.length = 0;
  assert.equal(await run(), undefined);
  assert.equal(live.running, true);
  assert.equal(live.containerId, id);
  assert.equal(live.image, earlier);
  const updated = JSON.parse(state.config) as { server: Record<string, unknown>; observability: { logs: Record<string, unknown> } };
  assert.equal(updated.observability.logs["logs-max-total-size-mb"], 12);
  assert.equal(updated.server["shutdown-timeout"], 25);
  assert.deepEqual(state.settingWrites, ["logs-max-total-size-mb", "shutdown-timeout"]);
  assert.ok(state.helperImages.length > 0 && state.helperImages.every((image) => image === earlier), state.helperImages.join(", "));
}));

void test("a running Gemini gateway on v8.1.23 gets a missing setting and keeps its container ID", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, docker, state, recordPath, saved } = await geminiGateway(directory);
  const earlier = MODEL_GATEWAY_IMAGES.gemini.earlier[0]!.repoDigest;
  const record = await saved();
  record.modelGateway = { ...record.modelGateway!, resources: record.modelGateway!.resources.map((entry) =>
    entry.kind === "container" && entry.name === "cliproxyapi" ? { ...entry, image: earlier } : entry) };
  await writeInstallRecord(recordPath, record);
  const live = docker.containers.get("cliproxyapi")!;
  const id = live.containerId;
  live.image = earlier;
  const config = JSON.parse(state.config) as { server: Record<string, unknown>; observability: { logs: Record<string, unknown> } };
  delete config.observability.logs["logs-max-total-size-mb"];
  delete config.server["shutdown-timeout"];
  state.config = JSON.stringify(config);
  state.settingWrites.length = 0;
  docker.missingImages.add(GEMINI_IMAGE);
  state.helperImages.length = 0;
  const failures: string[] = [];
  assert.deepEqual(await inspectGatewayBalancer({ adapter, stateDirectory: directory, record: await saved(), balancer: "gemini",
    signal: new AbortController().signal, onSettingFailure: (label) => failures.push(label) }), { state: "done-and-ours" });
  assert.deepEqual(failures, []);
  assert.equal(live.containerId, id);
  assert.equal(live.image, earlier);
  const updated = JSON.parse(state.config) as { server: Record<string, unknown>; observability: { logs: Record<string, unknown> } };
  assert.equal(updated.observability.logs["logs-max-total-size-mb"], undefined);
  assert.equal(updated.server["shutdown-timeout"], 25);
  assert.deepEqual(state.settingWrites, ["shutdown-timeout"]);
  assert.ok(state.helperImages.length > 0 && state.helperImages.every((image) => image === earlier), state.helperImages.join(", "));
}));

void test("CAI-6888 an install without Gemini keeps its keys, and a later one takes them up again", async () => withTemporaryDirectory(async (directory) => {
  const { docker, output, saved, run, geminiEntries } = await geminiGateway(directory);
  const container = docker.containers.get("cliproxyapi")?.containerId;
  for (let install = 0; install < 2; install += 1) assert.equal(await run(["claude", "codex"]), undefined);
  assert.deepEqual([docker.containers.get("cliproxyapi")?.containerId, docker.volumes.has("cliproxyapi-data"), await geminiEntries()], [container, true, ["container", "volume"]]);
  assert.deepEqual((await saved()).modelGateway?.balancers, ["claude", "codex"]);
  assert.ok(output.includes("Left Docker container cliproxyapi unchanged."), output.join("\n"));
  assert.equal(await run(["claude", "codex", "gemini"]), undefined);
  assert.equal(docker.containers.get("cliproxyapi")?.containerId, container);
}));

void test("CAI-6888 choosing Gemini again ends a removal that was stopped", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, docker, saved, run } = await geminiGateway(directory);
  const failing: ModelGatewayDockerAdapter = Object.create(adapter, { run: { value: (...args: Parameters<ModelGatewayDockerAdapter["run"]>) =>
    args[0].join(" ").startsWith("volume rm") ? Promise.reject(new Error("stopped")) : adapter.run(...args) } }) as ModelGatewayDockerAdapter;
  await assert.rejects(run(["claude", "codex"], { removeGemini: true, adapter: failing }), /stopped/u);
  assert.equal((await saved()).modelGateway?.removingGemini, true);
  const silent: ModelGatewayDockerAdapter = Object.create(adapter, { run: { value: () => Promise.resolve({ exitCode: 1, stdout: "" }) } }) as ModelGatewayDockerAdapter;
  assert.notEqual(await run(["claude", "codex", "gemini"], { adapter: silent }), undefined);
  assert.equal(await run(["claude", "codex"]), undefined, "a later run after the choice stopped at Docker");
  assert.equal(docker.volumes.has("cliproxyapi-data"), true);
  assert.equal(await run(["claude", "codex", "gemini"]), undefined);
  assert.equal(await run(["claude", "codex"]), undefined);
  assert.equal(docker.volumes.has("cliproxyapi-data"), true);
}));

void test("CAI-6888 a Gemini removal that Docker refused at the start is finished by the next install", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, docker, run, geminiEntries } = await geminiGateway(directory);
  const silent: ModelGatewayDockerAdapter = Object.create(adapter, { run: { value: () => Promise.resolve({ exitCode: 1, stdout: "" }) } }) as ModelGatewayDockerAdapter;
  assert.notEqual(await run(["claude", "codex"], { removeGemini: true, adapter: silent }), undefined);
  assert.equal(await run(["claude", "codex"]), undefined);
  assert.deepEqual([docker.volumes.has("cliproxyapi-data"), await geminiEntries()], [false, []]);
}));

void test("a rerun finishes a Gemini removal stopped at any step", async () => {
  const stopOn = (adapter: ModelGatewayDockerAdapter, matches: (args: readonly string[]) => boolean): ModelGatewayDockerAdapter =>
    Object.create(adapter, { run: { value: (...args: Parameters<ModelGatewayDockerAdapter["run"]>) =>
      matches(args[0]) ? Promise.reject(new Error("stopped")) : adapter.run(...args) } }) as ModelGatewayDockerAdapter;
  for (const stop of ["behind the container", "behind the volume", "refused last save", "unanswered last save"] as const) {
    await withTemporaryDirectory(async (directory) => {
      const { adapter, docker, recordPath, run, geminiEntries, others } = await geminiGateway(directory);
      const before = others();
      let volumeRemoved = false;
      const interrupted = stop === "behind the container" ? { adapter: stopOn(adapter, (args) => args[0] === "volume" && args[1] === "rm") }
        : stop === "behind the volume" ? { adapter: stopOn(adapter, (args) => {
          if (args[0] === "volume" && args[1] === "rm") volumeRemoved = true;
          return volumeRemoved && args[0] === "volume" && args[1] === "ls";
        }) } : {};
      const record = await readInstallRecord(recordPath, []);
      const failedSave = stop.endsWith("last save") ? { record, persist: async () => {
        const removing = !record.modelGateway!.resources.some((entry) => entry.name.startsWith("cliproxyapi"));
        if (!removing || stop === "unanswered last save") await writeInstallRecord(recordPath, record);
        if (removing) throw new ConfigPublicationError(stop === "refused last save" ? "confirmed-refused" : "unconfirmed", "stopped");
      } } : {};
      await assert.rejects(run(["claude", "codex"], { removeGemini: true, ...interrupted, ...failedSave }), /stopped/u, stop);
      assert.deepEqual(await geminiEntries(), stop === "unanswered last save" ? [] : ["container", "volume"], stop);
      assert.equal(await run(), undefined, stop);
      assert.deepEqual(await geminiEntries(), [], stop);
      assert.equal(docker.containers.has("cliproxyapi") || docker.volumes.has("cliproxyapi-data"), false, stop);
      assert.deepEqual(others(), before, stop);
    });
  }
});

void test("Gemini removal stops, keeps the entries and says how to get past it", async () => {
  const failing = (adapter: ModelGatewayDockerAdapter, command: string): ModelGatewayDockerAdapter =>
    Object.create(adapter, { run: { value: (...args: Parameters<ModelGatewayDockerAdapter["run"]>) =>
      args[0].slice(0, 2).join(" ") === command && (command.endsWith(" rm") || args[0].some((argument) => argument.includes("cliproxyapi")))
      ? Promise.resolve({ exitCode: 1, stdout: "" }) : adapter.run(...args) } }) as ModelGatewayDockerAdapter;
  const retry = (what: string) => `${what}. Run again: finish-command. A Gemini revoke is not confirmed until then.`;
  const byHand = (what: string, look: string, remove: string) =>
    `${what}, so Cairn left it. Check: docker ${look}. Remove by hand: ${remove}. Then run: finish-command. A Gemini revoke is not confirmed until then.`;
  const container = (why: string) => byHand(`Docker container cliproxyapi ${why}`, "container inspect cliproxyapi", "docker container rm --force cliproxyapi");
  const volume = (why: string, users: readonly string[]) => byHand(`Docker volume cliproxyapi-data ${why}`, "volume inspect cliproxyapi-data",
    [...users.map((name) => `docker container rm --force ${name}`), "docker volume rm cliproxyapi-data"].join(", "));
  type Gateway = Awaited<ReturnType<typeof geminiGateway>>;
  const editEntries = async (gateway: Gateway, change: (entry: ModelGatewayResourceRecord) => ModelGatewayResourceRecord[]) => {
    const record = await readInstallRecord(gateway.recordPath, []);
    record.modelGateway = { ...record.modelGateway!, resources: record.modelGateway!.resources.flatMap(change) };
    await writeInstallRecord(gateway.recordPath, record);
  };
  const volumeOnly = (gateway: Gateway) => editEntries(gateway, (entry) => entry.kind === "container" && entry.name === "cliproxyapi" ? [] : [entry]);
  const both = ["container", "volume"];
  const cases: readonly Readonly<{ name: string; problem: string; entries?: string[]; command?: string; arrange?: (gateway: Gateway) => unknown }>[] = [
    { name: "a replaced container", problem: container("was replaced"),
      arrange: ({ docker }) => { docker.containers.get("cliproxyapi")!.containerId = fakeContainerId("cliproxyapi", 2); } },
    { name: "a container entry the install did not create", problem: container("was not created by the install"),
      arrange: (gateway) => editEntries(gateway, (entry) => [entry.name === "cliproxyapi" ? { ...entry, created: false } : entry]) },
    { name: "a container entry without an ID", problem: container("has no recorded ID"),
      arrange: (gateway) => editEntries(gateway, (entry) => {
        if (entry.kind !== "container" || entry.name !== "cliproxyapi") return [entry];
        return [{ ...entry, containerId: undefined } as unknown as ModelGatewayResourceRecord];
      }) },
    { name: "a volume entry the install did not create", problem: volume("was not created by the install", ["cliproxyapi"]),
      arrange: (gateway) => editEntries(gateway, (entry) => [entry.name === "cliproxyapi-data" ? { ...entry, created: false } : entry]) },
    { name: "a volume without the label", problem: volume("does not carry Cairn's label", ["cliproxyapi"]),
      arrange: ({ docker }) => { docker.volumeLabels.delete("cliproxyapi-data"); } },
    { name: "a volume another container mounts", problem: volume("is used by borrower", ["borrower"]), entries: both,
      arrange: ({ docker }) => { docker.containers.set("borrower", { ...docker.containers.get("cliproxyapi")!, name: "borrower", containerId: fakeContainerId("borrower") }); } },
    { name: "an unconfirmed container behind a volume entry", problem: container("is not confirmed as Cairn's"), entries: ["volume"],
      arrange: async (gateway) => { await volumeOnly(gateway); gateway.docker.labelled.delete("cliproxyapi"); } },
    { name: "an unconfirmed container after its volume is gone", problem: container("is not confirmed as Cairn's"), entries: ["volume"],
      arrange: async (gateway) => { await volumeOnly(gateway); gateway.docker.labelled.delete("cliproxyapi"); gateway.docker.volumes.delete("cliproxyapi-data"); } },
    { name: "containers that cannot be listed", problem: retry("Docker container cliproxyapi could not be listed"), command: "container ls" },
    { name: "a volume that cannot be listed", problem: retry("Docker volume cliproxyapi-data could not be listed"), command: "volume ls" },
    { name: "a volume that cannot be inspected", problem: retry("Docker volume cliproxyapi-data could not be inspected"), command: "volume inspect" },
    { name: "a failed container removal", problem: retry("Docker container cliproxyapi removal failed"), command: "container rm" },
    { name: "a failed volume removal", problem: retry("Docker volume cliproxyapi-data removal failed"), command: "volume rm" },
  ];
  for (const { name, problem, entries = both, command, arrange } of cases) {
    await withTemporaryDirectory(async (directory) => {
      const gateway = await geminiGateway(directory);
      const { adapter, docker, output, run, geminiEntries } = gateway;
      await arrange?.(gateway);
      assert.equal(await run(["claude", "codex"], { removeGemini: true, ...(command === undefined ? {} : { adapter: failing(adapter, command) }) }), problem, name);
      assert.deepEqual(await geminiEntries(), entries, name);
      assert.equal(output.includes(GEMINI_REMOVED), false, name);
      // What the message says to remove by hand is enough for the next run to finish.
      for (const [, target] of problem.matchAll(/docker container rm --force ([\w-]+)/gu)) docker.containers.delete(target!);
      if (problem.includes("docker volume rm ")) docker.volumes.delete("cliproxyapi-data");
      assert.equal(await run(), undefined, name);
      assert.deepEqual(await geminiEntries(), [], name);
    });
  }
});

void test("a Gemini removal writes the receipt's end mark only when it finishes", async () => {
  for (const stopped of [true, false]) {
    await withTemporaryDirectory(async (directory) => {
      const { docker, run } = await geminiGateway(directory);
      // A receipt that has recorded nothing yet, so this run has writes to mark as ended.
      const environment = { HOME: join(directory, "home") };
      if (stopped) docker.volumeLabels.delete("cliproxyapi-data");
      assert.equal(await run(["claude", "codex"], { removeGemini: true, receipt: receiptSite(environment, "darwin", "model-gateway") }) === undefined, !stopped);
      const marks = (await readFile(receiptPath(environment, "darwin")!, "utf8")).split("\n").filter((line) => line !== "")
        .map((line) => (JSON.parse(line) as { kind: string }).kind).filter((kind) => kind === "begin" || kind === "end");
      assert.deepEqual(marks, stopped ? ["begin"] : ["begin", "end"]);
    });
  }
});

void test("Gemini removal adopts a container whose create reply was lost", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, docker, run, geminiEntries } = await geminiGateway(directory, ["claude", "codex"]);
  assert.match(await run(["claude", "codex", "gemini"], { adapter: losingCreateReply(adapter, "cliproxyapi") }) ?? "", /could not create container/u);
  assert.deepEqual(await geminiEntries(), ["volume"]);
  assert.equal(await run(["claude", "codex"], { removeGemini: true }), undefined);
  assert.equal(docker.containers.has("cliproxyapi"), false);
  assert.deepEqual(await geminiEntries(), []);
}));

void test("the resource check refuses a taken port only for a container it would create", async () => {
  const { adapter } = fakeGemini("darwin");
  const record = emptyRecord();
  const options = { adapter, record, platform: "darwin", stateDirectory: geminiStateDirectory, balancers: ["gemini"],
    rerunCommand: "unused", persist: async () => {}, print: () => {} } as const;
  const taken = () => Promise.resolve("held by another program");
  assert.match(await checkModelGatewayResources({ ...options, portProblem: taken }) ?? "", /Port 8317, which container cliproxyapi needs, is not free/u);
  assert.equal(await installModelGatewayProduction(options), undefined);
  assert.equal(await checkModelGatewayResources({ ...options, portProblem: taken }), undefined);
});

void test("adoption keeps the recorded CA path for the check that refuses another one", async () => {
  await withTemporaryDirectory(async (directory) => {
    const { adapter, docker } = fakeGemini("darwin");
    const record = emptyRecord();
    const options = { adapter, record, platform: "darwin", stateDirectory: directory, rerunCommand: "unused", persist: async () => {}, print: () => {},
      confirmCodexLogin: () => Promise.resolve(true), confirmExistingCodexLogin: () => Promise.resolve(true),
      dashboardSessionTransport: () => Promise.resolve({ bootstrapRequired: false, localPasswordConfigured: true }) } as const;
    assert.equal(await installModelGatewayProduction({ ...options, balancers: ["codex"] }), undefined);
    assert.ok(docker.containers.has("codex-lb"));
    record.modelGateway = { resources: [{ kind: "volume", name: "codex-lb-data", created: true }], publicCaPath: join(directory, "other-ca.pem") };
    const mixed = { ...options, balancers: ["claude", "codex"] } as const;
    assert.match(await checkModelGatewayResources(mixed) ?? "", /different TeamClaude CA path/u);
    assert.match(await installModelGatewayProduction(mixed) ?? "", /different TeamClaude CA path/u);
  });
});

void test("Gemini is reported as not running only when that is confirmed, and a thrown failure keeps its error", async () => {
  const line = "Gemini is configured but not running. Finish it with: finish-command";
  const failure = new Error("record write failed");
  for (const inspect of ["absent", "failed", "hung"] as const) {
    const { adapter } = fakeGemini("darwin");
    const clock = new SteppedAdmissionClock();
    const output: string[] = [];
    let thrown = false;
    let settleCalls = 0;
    const docker = Object.assign(Object.create(adapter, { run: { value: (...args: Parameters<ModelGatewayDockerAdapter["run"]>) => {
      if (!thrown || args[0][1] !== "ls" || args[0][0] !== "container" || inspect === "absent") return adapter.run(...args);
      if (inspect === "failed") return Promise.resolve({ exitCode: 1, stdout: "" });
      queueMicrotask(() => clock.step(5_000));
      return new Promise<never>(() => {});
    } } }), { settleDocker: () => { settleCalls += 1; return Promise.resolve(); } }) as ModelGatewayDockerAdapter;
    await assert.rejects(installModelGatewayProduction({ adapter: docker, record: emptyRecord(), platform: "darwin", stateDirectory: geminiStateDirectory, clock,
      balancers: ["gemini"], rerunCommand: "finish-command", print: (text) => { output.push(text); },
      persist: () => { thrown = true; return Promise.reject(failure); } }), (error) => error === failure);
    assert.equal(output.includes(line), inspect === "absent", inspect);
    assert.equal(settleCalls, 0);
  }
});

void test("legacy install record still plans only Claude and Codex", async () => {
  await withTemporaryDirectory(async directory => {
    const path = join(directory, "install-record.json");
    const record = { version: 1, services: {}, pendingRestarts: [], tunnelDigest: null, modelGateway: {
      resources: [{ kind: "volume", name: "codex-lb-data", created: true }],
      publicCaPath: join(directory, "model-gateway", "teamclaude-ca.pem"),
    }};
    await writeFile(path, JSON.stringify(record));
    const problems: string[] = [];
    const saved = await readInstallRecord(path, problems);
    assert.deepEqual(problems, []);
    assert.equal(saved.modelGateway?.balancers, undefined);
    const docker = new FakeDockerAdapter();
    const problem = await installModelGateway({ adapter: docker, record: saved, platform: "darwin", stateDirectory: directory,
      rerunCommand: "unused", persist: async () => {}, print: () => {}, confirmCodexLogin: () => Promise.resolve(true), stdoutIsTerminal: true });
    assert.equal(problem, undefined);
    assert.deepEqual(saved.modelGateway?.balancers, ["claude", "codex"]);
    assert.deepEqual([...docker.containers.keys()].sort(), ["codex-lb", "teamclaude"]);
    assert.equal(docker.calls.some(call => call.argumentsList.join(" ").includes("cliproxyapi")), false);
  });
});

type StoredPool = { "api-keys": { gemini: Array<{ models: unknown[]; keys: Array<{ "api-key": string }> }> } };
const storedPool = (config: string) => (JSON.parse(config) as StoredPool)["api-keys"].gemini;
const storedKeys = (config: string) => storedPool(config).map(entry => entry.keys[0]!["api-key"]);
const fingerprintOf = (key: string) => createHash("sha256").update(key).digest("hex");

function typedKey(key: string): ReadStream {
  const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(raw: boolean) {
    if (raw) setImmediate(() => input.write(`${key}\r`));
    return input;
  } });
  return input as unknown as ReadStream;
}

async function geminiCommands(context: TestContext, directory: string) {
  const gateway = fakeGemini("darwin");
  const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
  const paths = resolveHostInstallPaths(environment, "");
  const record = emptyRecord();
  assert.equal(await installModelGatewayProduction({ adapter: gateway.adapter, record, platform: "darwin", stateDirectory: paths.cairnState,
    balancers: ["gemini"], rerunCommand: "unused", persist: async () => {}, print: () => {} }), undefined);
  await writeInstallRecord(paths.recordPath, record);
  const keys = [randomBytes(32).toString("base64url"), randomBytes(32).toString("base64url")] as const;
  const pool = await openInstalledGeminiPool(gateway.adapter, record.modelGateway);
  for (const key of keys) await addGeminiLoginKey(pool, key);
  const output: string[] = [];
  context.mock.method(process.stderr, "write", (text: string) => { output.push(String(text)); return true; });
  const argumentLists: string[] = [];
  const adapter = Object.create(gateway.adapter, { runWithInput: { value: (...args: Parameters<NonNullable<ModelGatewayDockerAdapter["runWithInput"]>>) => {
    argumentLists.push(args[0].join(" "));
    return gateway.adapter.runWithInput!(...args);
  } } }) as ModelGatewayDockerAdapter;
  const run = (args: readonly string[], options: { typed?: string; keyInput?: ReadStream; answer?: string } = {}) => {
    output.length = 0;
    return runModelGatewayLoginCommand(args, { adapter, environment, platform: "darwin", print: line => output.push(line),
      ...(options.typed === undefined ? {} : { keyInput: typedKey(options.typed) }),
      ...(options.keyInput === undefined ? {} : { keyInput: options.keyInput }),
      ...(options.answer === undefined ? {} : { loginPrompt: (question: string) => { output.push(question); return Promise.resolve(options.answer!); } }) });
  };
  const assertHidden = (secrets: readonly string[]) => {
    const seen = [...output, ...argumentLists].join("\n");
    assert.equal(secrets.some(secret => seen.includes(secret)), false, "a key reached output or arguments");
  };
  return { ...gateway, keys, output, run, assertHidden };
}

void test("a gateway install writes the Google model names with paid credits off, and a second one writes nothing", async () => {
  const { adapter, state } = fakeGemini("darwin");
  const options = { adapter, record: emptyRecord(), platform: "darwin", stateDirectory: geminiStateDirectory,
    balancers: ["gemini"], rerunCommand: "unused", persist: async () => {}, print: () => {} } as const;
  assert.equal(await installModelGatewayProduction(options), undefined);
  assert.deepEqual(JSON.parse(state.oauth), {
    "model-alias": { antigravity: [
      { name: "gemini-4-neon-high", alias: "gemini-4-neon", fork: true },
      { name: "gemini-4-hydrogen-high", alias: "gemini-4-hydrogen", fork: true },
      { name: "gemini-helium-high", alias: "gemini-helium", fork: true },
      { name: "gemini-3.8-flash-tiered", alias: "gemini-3.8-flash", fork: true },
    ] },
    providers: { antigravity: { "antigravity-credits": false } },
  });
  const writes = state.oauthWrites;
  assert.equal(await installModelGatewayProduction(options), undefined);
  assert.equal(state.oauthWrites, writes);
});

void test("gateway setup finishes and names the log limit retry when its helper fails", async () => {
  const { adapter, state } = fakeGemini("darwin", undefined, () => 28);
  const output: string[] = [];
  const record = emptyRecord();
  const rerunCommand = "cairn setup";
  const problem = await installModelGatewayProduction({ adapter, record, platform: "darwin", stateDirectory: geminiStateDirectory,
    balancers: ["gemini"], rerunCommand, persist: async () => {}, print: line => output.push(line) });
  assert.equal(problem, undefined);
  assert.equal(state.oauthWrites, 1);
  assert.deepEqual(record.modelGateway?.balancers, ["gemini"]);
  assert.deepEqual(output.filter(line => line.includes("log limit")),
    [`Gemini log limit could not be confirmed. Run again: ${rerunCommand}`]);
});

void test("cancelling the log limit check stops gateway setup", async () => {
  const controller = new AbortController();
  const { adapter } = fakeGemini("darwin", undefined, () => { controller.abort(); return 1; });
  const output: string[] = [];
  await assert.rejects(installModelGatewayProduction({ adapter, record: emptyRecord(), platform: "darwin", stateDirectory: geminiStateDirectory,
    balancers: ["gemini"], rerunCommand: "cairn setup", signal: controller.signal, persist: async () => {}, print: line => output.push(line) }),
  { name: "AbortError" });
  assert.deepEqual(output.filter(line => line.includes("log limit")), []);
});

void test("gateway setup finishes and names the shutdown timeout retry when its helper fails", async () => {
  const { adapter, state } = fakeGemini("darwin", undefined, undefined, () => 28);
  const output: string[] = [];
  const record = emptyRecord();
  const rerunCommand = "cairn setup";
  const problem = await installModelGatewayProduction({ adapter, record, platform: "darwin", stateDirectory: geminiStateDirectory,
    balancers: ["gemini"], rerunCommand, persist: async () => {}, print: line => output.push(line) });
  assert.equal(problem, undefined);
  assert.equal(state.oauthWrites, 1);
  assert.deepEqual(record.modelGateway?.balancers, ["gemini"]);
  assert.deepEqual(output.filter(line => line.includes("shutdown timeout")),
    [`Gemini shutdown timeout could not be confirmed. Run again: ${rerunCommand}`]);
});

void test("cancelling the shutdown timeout check stops gateway setup", async () => {
  const controller = new AbortController();
  const { adapter } = fakeGemini("darwin", undefined, undefined, () => { controller.abort(); return 1; });
  const output: string[] = [];
  await assert.rejects(installModelGatewayProduction({ adapter, record: emptyRecord(), platform: "darwin", stateDirectory: geminiStateDirectory,
    balancers: ["gemini"], rerunCommand: "cairn setup", signal: controller.signal, persist: async () => {}, print: line => output.push(line) }),
  { name: "AbortError" });
  assert.deepEqual(output.filter(line => line.includes("shutdown timeout")), []);
});

void test("the Gemini key command refuses a signed-in Google account before it asks for a key", async context => {
  await withTemporaryDirectory(async directory => {
    const { state, output, run } = await geminiCommands(context, directory);
    state.googleAccount = true;
    let asked = false;
    const keyInput = Object.assign(typedKey(randomBytes(32).toString("base64url")), { setRawMode() { asked = true; return keyInput; } });
    assert.equal(await run(["login", "gemini"], { keyInput }), 1);
    assert.equal(asked, false);
    assert.ok(output.includes("Remove the Google account first"), output.join("\n"));
  });
});

void test("Gemini keys are replaced and removed by fingerprint without showing a key", async context => {
  await withTemporaryDirectory(async directory => {
    const { state, keys: [first, second], output, run, assertHidden } = await geminiCommands(context, directory);
    const replacement = randomBytes(32).toString("base64url");
    assert.equal(await run(["replace", "gemini", fingerprintOf(first)], { typed: replacement }), 0);
    assert.ok(output.includes(`Gemini key replaced: ${fingerprintOf(replacement)}`));
    assert.deepEqual(storedKeys(state.config), [second, replacement]);
    assertHidden([first, second, replacement]);
    assert.equal(await run(["remove", "gemini", fingerprintOf(second)]), 0);
    assert.ok(output.includes(`Gemini key removed: ${fingerprintOf(second)}`));
    assert.deepEqual(storedKeys(state.config), [replacement]);
    assertHidden([first, second, replacement]);
  });
});

void test("Gemini key commands refuse an unknown fingerprint or a typed key and write nothing", async context => {
  await withTemporaryDirectory(async directory => {
    const { state, keys: [first], output, run, assertHidden } = await geminiCommands(context, directory);
    const writes = state.writes;
    for (const action of ["remove", "replace"] as const) {
      assert.equal(await run([action, "gemini", "0".repeat(64)]), 1);
      assert.ok(output.includes("Gemini key fingerprint was not found. List keys: cairn model-gateway usage gemini"));
      assert.equal(output.includes("Gemini API key: "), false);
      assert.equal(await run([action, "gemini", first]), 2);
      assert.deepEqual(output, ["Invalid Gemini key fingerprint."]);
      assert.equal(await run([action, "gemini", fingerprintOf(first), first]), 2);
      assert.equal(output.length, 1);
      assert.ok(output[0]!.startsWith(`Usage: cairn model-gateway ${action} gemini <fingerprint>`));
      assertHidden([first]);
    }
    assert.equal(state.writes, writes);
  });
});

void test("removing the last Gemini key needs a yes", async context => {
  await withTemporaryDirectory(async directory => {
    const { state, keys: [first, second], output, run } = await geminiCommands(context, directory);
    const remove = ["remove", "gemini", fingerprintOf(second)];
    assert.equal(await run(["remove", "gemini", fingerprintOf(first)]), 0);
    const writes = state.writes;
    const kept = "Last Gemini key kept. Add --yes to remove it.";
    for (const answer of [undefined, "", "n"]) {
      assert.equal(await run(remove, answer === undefined ? {} : { answer }), 1);
      assert.ok(output.includes(kept), String(answer));
    }
    assert.ok(output.includes("Remove the last Gemini key? Gemini then stops for every machine. [y/N] "));
    assert.equal(state.writes, writes);
    assert.equal(await run(remove, { answer: "y" }), 0);
    assert.deepEqual(storedKeys(state.config), []);
    assert.equal(await run(["login", "gemini"], { typed: second }), 0);
    assert.equal(await run([...remove, "--yes"]), 0);
    assert.deepEqual(storedKeys(state.config), []);
  });
});

void test("a Gemini key command says to retry when the pool changed and survives a lost reply", async context => {
  await withTemporaryDirectory(async directory => {
    const { state, keys: [first, second], output, run } = await geminiCommands(context, directory);
    const remove = ["remove", "gemini", fingerprintOf(first)];
    state.conflicts = 1;
    assert.equal(await run(remove), 1);
    assert.deepEqual(output.filter(line => line.trim() !== "").slice(-2),
      ["Gemini key pool changed. Retry the operation.", "Retry: cairn model-gateway remove gemini <fingerprint>"]);
    assert.deepEqual(storedKeys(state.config), [first, second]);
    state.uncertainWrite = true;
    const writes = state.writes;
    assert.equal(await run(remove), 0);
    assert.ok(output.includes(`Gemini key removed: ${fingerprintOf(first)}`));
    assert.equal(state.writes, writes + 1);
  });
});

void test("setup writes the current model list to stored Gemini keys once and recovers one changed pool", async context => {
  await withTemporaryDirectory(async directory => {
    const { adapter, state, keys } = await geminiCommands(context, directory);
    const record = await readInstallRecord(resolveHostInstallPaths({ HOME: directory, XDG_STATE_HOME: join(directory, "state") }, "").recordPath, []);
    const setup = () => installModelGatewayProduction({ adapter, record, platform: "darwin", stateDirectory: geminiStateDirectory,
      balancers: ["gemini"], rerunCommand: "unused", persist: async () => {}, print: () => {} });
    const current = storedPool(state.config)[0]!.models;
    const age = () => {
      const config = JSON.parse(state.config) as StoredPool;
      config["api-keys"].gemini[1]!.models = current.slice(0, -1);
      state.config = JSON.stringify(config);
    };
    age();
    let writes = state.writes;
    assert.equal(await setup(), undefined);
    assert.equal(state.writes, writes + 1);
    assert.deepEqual(storedPool(state.config).map(entry => entry.models), [current, current]);
    assert.deepEqual(storedKeys(state.config), [...keys]);
    assert.equal(await setup(), undefined);
    assert.equal(state.writes, writes + 1);
    age();
    writes = state.writes;
    state.conflicts = 1;
    assert.equal(await setup(), undefined);
    assert.equal(state.writes, writes + 1);
    age();
    state.conflicts = 2;
    assert.equal(await setup(), "Gemini key pool changed. Retry the operation.");
  });
});

void test("a Gemini key replace that landed with its reply lost is reported as done", async context => {
  await withTemporaryDirectory(async directory => {
    const { state, keys: [first, second], output, run } = await geminiCommands(context, directory);
    const replacement = randomBytes(32).toString("base64url");
    state.droppedWrites = 1;
    state.uncertainWrite = true;
    assert.equal(await run(["replace", "gemini", fingerprintOf(first)], { typed: replacement }), 0);
    assert.ok(output.includes(`Gemini key replaced: ${fingerprintOf(replacement)}`));
    assert.deepEqual(storedKeys(state.config), [second, replacement]);
  });
});

void test("a Gemini key remove that cannot be read back reports an unknown result", async context => {
  await withTemporaryDirectory(async directory => {
    const { state, keys: [first], output, run } = await geminiCommands(context, directory);
    state.uncertainWrite = true;
    state.readsFailFrom = state.writes + 1;
    assert.equal(await run(["remove", "gemini", fingerprintOf(first)]), 1);
    assert.equal(output.at(-1), "Result unknown. Check with: cairn model-gateway usage gemini");
    assert.equal(output.some(line => line.startsWith("Retry:")), false);
  });
});

void test("an unknown Gemini fingerprint is not echoed back in a retry line", async context => {
  await withTemporaryDirectory(async directory => {
    const { output, run } = await geminiCommands(context, directory);
    const typed = randomBytes(32).toString("hex");
    for (const action of ["remove", "replace"] as const) {
      assert.equal(await run([action, "gemini", typed]), 1);
      assert.equal(output.some(line => line.includes(typed)), false);
    }
  });
});

void test("replacing a Gemini key without a terminal says it needs one", async context => {
  await withTemporaryDirectory(async directory => {
    const { keys: [first], output, run } = await geminiCommands(context, directory);
    assert.equal(await run(["replace", "gemini", fingerprintOf(first)], { keyInput: new PassThrough() as unknown as ReadStream }), 1);
    assert.equal(output.at(-1), "Replacing a Gemini key needs a terminal.");
    assert.equal(output.some(line => line.startsWith("Retry:")), false);
  });
});

void test("a Gemini key stays when another one goes away during its removal", async context => {
  await withTemporaryDirectory(async directory => {
    const { state, keys: [first], run } = await geminiCommands(context, directory);
    state.onRead = () => {
      state.onRead = () => {};
      const config = JSON.parse(state.config) as StoredPool;
      config["api-keys"].gemini.pop();
      state.config = JSON.stringify(config);
    };
    assert.equal(await run(["remove", "gemini", fingerprintOf(first)]), 1);
    assert.deepEqual(storedKeys(state.config), [first]);
  });
});

void test("a stopped gateway prints a key command retry without what was typed", async context => {
  await withTemporaryDirectory(async directory => {
    const { docker, state, output, run } = await geminiCommands(context, directory);
    await docker.run(["container", "stop", "cliproxyapi"]);
    const typed = randomBytes(32).toString("hex");
    const writes = state.writes;
    for (const [action, flags] of [["remove", []], ["remove", ["--yes"]], ["replace", []]] as const) {
      assert.equal(await run([action, "gemini", typed, ...flags]), 1);
      assert.equal(output.at(-1), ["Retry: cairn model-gateway", action, "gemini <fingerprint>", ...flags].join(" "));
      assert.equal(output.some(line => line.includes(typed)), false);
    }
    assert.equal(state.writes, writes);
  });
});

void test("a pool read that fails before a Gemini key write is a plain failure with a retry", async context => {
  await withTemporaryDirectory(async directory => {
    const { state, keys: [first, second], output, run, assertHidden } = await geminiCommands(context, directory);
    const replacement = randomBytes(32).toString("base64url");
    const writes = state.writes;
    const cases = [
      { args: ["remove", "gemini", fingerprintOf(first)], retry: "remove gemini <fingerprint>", listsFirst: true },
      { args: ["replace", "gemini", fingerprintOf(first)], retry: "replace gemini <fingerprint>", listsFirst: true },
      { args: ["login", "gemini"], retry: "login gemini", listsFirst: false },
    ];
    for (const { args, retry, listsFirst } of cases) {
      state.readsFailFrom = listsFirst ? Infinity : state.writes;
      state.onRead = () => { state.readsFailFrom = state.writes; };
      assert.equal(await run(args, { typed: replacement }), 1);
      assert.deepEqual(output.filter(line => line.trim() !== "" && line !== "Gemini API key: ").slice(-2),
        ["CLIProxyAPI management helper failed.", `Retry: cairn model-gateway ${retry}`]);
      assertHidden([first, second, replacement]);
    }
    assert.deepEqual(storedKeys(state.config), [first, second]);
    assert.equal(state.writes, writes);
  });
});

/** A made-up earlier pin, on the list for one test. */
function earlierPin(t: TestContext, kind: "claude" | "codex" | "gemini") {
  const repository = MODEL_GATEWAY_IMAGES[kind].reference.split(":")[0]!;
  const pin = { reference: `${repository}:1.0.0`, repoDigest: `${repository}@sha256:${"e".repeat(64)}`, keys: true };
  const list = MODEL_GATEWAY_IMAGES[kind].earlier as (typeof pin)[];
  const listed = [...list];
  list.push(pin);
  t.after(() => { list.splice(0, Infinity, ...listed); });
  return pin;
}

void test("a gateway record under an earlier pin loads, with and without a confirmed Codex sign-in", (t) => {
  const pin = earlierPin(t, "codex");
  const containerId = fakeContainerId("codex-lb");
  const record = { publicCaPath: "/state/ca.pem", resources: [{ kind: "container", name: "codex-lb", image: pin.reference,
    volume: "codex-lb-data", ports: [2455, 1455], containerId, created: true }] };
  assert.equal(validModelGatewayRecord(record), true);
  assert.equal(validModelGatewayRecord({ ...record, codexOnboarding: { confirmed: true, containerId } }), true);
});

void test("a gateway record with a malformed TeamClaude update is refused", () => {
  const move = { step: "starting", oldId: fakeContainerId("teamclaude", 9), newId: fakeContainerId("teamclaude"), oldImage: "old:1", oldDigest: "old@sha256:1",
    newImage: "new:2", newDigest: "new@sha256:2", accounts: [{ name: "a".repeat(64), state: "active", disabled: false }], keyRequired: true };
  const record = { publicCaPath: "/state/ca.pem", resources: [{ kind: "volume", name: "teamclaude-data", created: true }] };
  assert.equal(validModelGatewayRecord({ ...record, move }), true);
  assert.equal(validModelGatewayRecord({ ...record, move: { ...move, accounts: [] } }), true, "a gateway with no account");
  for (const change of [{ step: "done" }, { oldId: "teamclaude" }, { newId: "" }, { newImage: undefined }, { accounts: [{ name: "a".repeat(64) }] }, { accounts: [{ name: "person@host", state: "active", disabled: false }] }, { keyRequired: undefined }]) {
    assert.equal(validModelGatewayRecord({ ...record, move: { ...move, ...change } }), false, JSON.stringify(change));
  }
});

/** TeamClaude as an earlier release left it, and a record that names that release's pin. */
function earlierTeamClaude(t: TestContext, directory: string) {
  const pin = earlierPin(t, "claude");
  const adapter = new FakeDockerAdapter();
  const server = { ...expectedContainer("teamclaude", TEAMCLAUDE_IMAGE, "teamclaude-data", "/data", [{ hostPort: 3456, containerPort: 3456 }]), image: pin.reference };
  adapter.containers.set("teamclaude", server);
  adapter.volumes.add("teamclaude-data");
  adapter.volumeLabels.set("teamclaude-data", CAIRN_CREATED_LABEL);
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["claude"], modelGateway: { balancers: ["claude"], publicCaPath: teamClaudeCaPath(directory),
    resources: [{ kind: "volume", name: "teamclaude-data", created: true },
      { kind: "container", name: "teamclaude", image: pin.reference, volume: "teamclaude-data", ports: [3456], containerId: server.containerId, created: true }] } };
  return { pin, adapter, server, record };
}

for (const [label, state] of [["running", {}], ["stopped", { running: false }], ["on the old restart policy", { restart: "unless-stopped" }], ["blocked by a stop", { restart: "no" }]] as const) {
  void test(`an install leaves a TeamClaude ${label} on an earlier pin alone with the registry unreachable`, async (t) => withTemporaryDirectory(async (directory) => {
    const { pin, adapter, server, record } = earlierTeamClaude(t, directory);
    Object.assign(server, state);
    adapter.missingImages.add(TEAMCLAUDE_IMAGE);
    adapter.pullFailure = new Error("registry unreachable");
    const output: string[] = [];
    assert.equal(await install(adapter, directory, record, output), undefined);
    // A running server is read for its account; nothing is changed.
    assert.deepEqual(adapter.calls.filter(changesDocker).map((call) => call.argumentsList), []);
    assert.ok(output.includes(`TeamClaude runs 1.0.0; this Cairn has ${MODEL_GATEWAY_IMAGES.claude.reference.split(":").at(-1)}. Update with: cairn model-gateway update`), output.join("\n"));
    assert.equal(output.some((line) => line.startsWith("Ready: none. Not checked: Claude.")), true);
    assert.equal(savedImage(record), pin.reference);
    assert.equal(output.includes("teamclaude doesn't start with the computer. Run: cairn model-gateway start"), label === "blocked by a stop", output.join("\n"));
  }));
}

void test("a missing TeamClaude is created from the earlier pin in its record", async (t) => withTemporaryDirectory(async (directory) => {
  const { pin, adapter, record } = earlierTeamClaude(t, directory);
  adapter.containers.clear();
  adapter.caFileExists = true;
  const output: string[] = [];
  assert.equal(await install(adapter, directory, record, output), undefined);
  const line = `TeamClaude runs 1.0.0; this Cairn has ${MODEL_GATEWAY_IMAGES.claude.reference.split(":").at(-1)}. Update with: cairn model-gateway update`;
  assert.equal(output.filter((printed) => printed === line).length, 1, output.join("\n"));
  const created = adapter.calls.filter((call) => call.argumentsList[0] === "run" && !call.argumentsList.includes("--rm"));
  assert.deepEqual(created.map((call) => [call.argumentsList.includes(pin.reference), call.argumentsList.includes(TEAMCLAUDE_IMAGE)]), [[true, false]]);
  assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "pull"), false);
  assert.equal(savedImage(record), pin.reference);
}));

void test("an earlier pin's local tag that points to another image is refused", async (t) => withTemporaryDirectory(async (directory) => {
  const { pin, adapter, record } = earlierTeamClaude(t, directory);
  adapter.imageDigestInspections.set(pin.reference, { exitCode: 0, stdout: JSON.stringify([MODEL_GATEWAY_IMAGES.claude.repoDigest]) });
  assert.match(await install(adapter, directory, record, []) ?? "", /does not have its pinned digest/u);
  assert.deepEqual(adapter.calls.filter((call) => !readsOnly(call)), []);
}));

void test("setup reads the accounts of a TeamClaude on an earlier pin", async (t) => withTemporaryDirectory(async (directory) => {
  const { adapter, record } = earlierTeamClaude(t, directory);
  await mkdir(dirname(teamClaudeCaPath(directory)), { recursive: true });
  await writeFile(teamClaudeCaPath(directory), PUBLIC_CA_FIXTURE);
  const reading = await inspectGatewayBalancer({ adapter, stateDirectory: directory, record, balancer: "claude", signal: new AbortController().signal });
  assert.equal(reading.state, "done-and-ours", JSON.stringify(reading));
}));

/** A member's gateway with everything installed, codex-lb on an earlier pin. Its only sign-in command is this install. */
function earlierCodex(t: TestContext, directory: string, confirmed: boolean) {
  const pin = earlierPin(t, "codex");
  const adapter = new FakeDockerAdapter();
  const server = { ...expectedContainer("codex-lb", CODEX_LB_IMAGE, "codex-lb-data", "/var/lib/codex-lb",
    [{ hostPort: 2455, containerPort: 2455 }, { hostPort: 1455, containerPort: 1455 }]), image: pin.reference };
  adapter.containers.set("codex-lb", server);
  adapter.volumes.add("codex-lb-data");
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["codex"], member: { nodeId: "test-member" } as NonNullable<InstallRecord["member"]>,
    modelGateway: { balancers: ["codex"], publicCaPath: teamClaudeCaPath(directory), resources: [{ kind: "volume", name: "codex-lb-data", created: true },
      { kind: "container", name: "codex-lb", image: pin.reference, volume: "codex-lb-data", ports: [2455, 1455], containerId: server.containerId, created: true }],
      ...(confirmed ? { codexOnboarding: { confirmed: true as const, containerId: server.containerId } } : {}) } };
  return { pin, adapter, server, record };
}

const changesDocker = ({ argumentsList: [command, subcommand] }: FakeDockerAdapter["calls"][number]) =>
  ["pull", "run", "create"].includes(command!) || command === "container" && ["start", "stop", "update", "rm"].includes(subcommand!);

for (const [label, confirmed, restart, accounts] of [["never confirmed", false, "always", "1"], ["never confirmed, on the old restart policy", false, "unless-stopped", "1"],
  ["whose account was removed", true, "always", "0"]] as const) {
  void test(`the sign-in command finishes a Codex sign-in ${label} on a member's earlier pin without touching the container`, async (t) => withTemporaryDirectory(async (directory) => {
    const { pin, adapter, server, record } = earlierCodex(t, directory, confirmed);
    server.restart = restart;
    adapter.codexPresence = { exitCode: 0, stdout: `${accounts}\n` };
    adapter.sessionState = { bootstrapRequired: false, localPasswordConfigured: true };
    let asked = 0;
    assert.equal(await memberRerun(adapter, record, directory, { confirmExistingCodexLogin: () => { asked += 1; adapter.codexPresence = { exitCode: 0, stdout: "1\n" }; return Promise.resolve(true); },
      confirmCodexLogin: () => { asked += 1; return Promise.resolve(true); } }), undefined);
    assert.equal(record.modelGateway?.codexOnboarding?.confirmed, true);
    assert.equal(asked, 1);
    assert.deepEqual(adapter.calls.filter(changesDocker).map((call) => call.argumentsList), []);
    assert.equal(savedImage(record), pin.reference);
  }));
}

function runAccountQuery(script: string, statuses: readonly string[]): DockerCommandResult {
  const query = /database\.execute\("([^"]+)"\)/u.exec(script)![1]!;
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("create table accounts (status text not null)");
    for (const status of statuses) database.prepare("insert into accounts values (?)").run(status);
    return { exitCode: 0, stdout: `${String(Object.values(database.prepare(query).get()!)[0])}\n` };
  } finally { database.close(); }
}

for (const answered of [true, false]) {
  void test(`CAI-6940 a Codex account that needs a new sign-in counts only when the person ${answered ? "confirms" : "does not confirm"}`, async (t) => withTemporaryDirectory(async (directory) => {
    const { adapter, record } = earlierCodex(t, directory, false);
    adapter.codexAccountStatuses = ["reauth_required"];
    adapter.sessionState = { bootstrapRequired: false, localPasswordConfigured: true };
    const answer = () => Promise.resolve(answered);
    const outcome = await memberRerun(adapter, record, directory, { confirmExistingCodexLogin: answer, confirmCodexLogin: answer });
    assert.equal(outcome === undefined, answered, outcome);
    assert.equal(record.modelGateway?.codexOnboarding?.confirmed === true, answered);
  }));
}

type CodexLogin = "admin" | "operator" | "guest";
/** A codex-only gateway: `run` installs or reruns it, and `held` tells which login files codex-lb accepts. */
function codexGateway(directory: string, adapter = new FakeDockerAdapter()) {
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["codex"] };
  const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
  const paths = codexLoginPaths(directory), clock = new SteppedAdmissionClock(), output: string[] = [];
  const passwords = async () => {
    const saved = JSON.parse(await readFile(paths.saved, "utf8").catch(() => "{}")) as Partial<Record<CodexLogin, { password: string }>>;
    return Object.values(saved).map(({ password }) => password);
  };
  const held = async () => (await Promise.all((["operator", "guest"] as const).map(async (who) => {
    const text = await readFile(paths[who], "utf8").catch(() => undefined);
    return text === undefined ? [] : [(JSON.parse(text) as { password: string }).password === adapter.codexPasswords.get(who) ? who : `${who} wrong`];
  }))).flat();
  const run = (options: Partial<Parameters<typeof installModelGateway>[0]> = {}) => {
    output.length = 0;
    return installModelGateway({ adapter, record, stateDirectory: directory, platform: "darwin", rerunCommand: "unused", clock, stdoutIsTerminal: true,
      persist: () => Promise.resolve(), print: (line) => output.push(line), receipt: receiptSite(environment, "darwin", "model-gateway"),
      confirmCodexLogin: () => Promise.resolve(true), confirmExistingCodexLogin: () => Promise.resolve(true), ...options });
  };
  return { adapter, record, environment, paths, clock, output, passwords, held, run };
}

void test("CAI-7099 a new gateway sets the Codex connection default", async () => withTemporaryDirectory(async directory => {
  const gateway = codexGateway(directory);
  const { adapter } = gateway;
  assert.equal(await gateway.run(), undefined);
  const codexRun = adapter.calls.find(({ argumentsList }) => argumentsList[0] === "run" && argumentsList.includes(CODEX_LB_IMAGE));
  assert.deepEqual(codexRun?.argumentsList.flatMap((argument, index, args) => argument === "--env" ? [args[index + 1]] : []),
    ["CODEX_LB_PROXY_ACCOUNT_STREAM_LIMIT=16"]);
}));

void test("CAI-7099 a repeat install leaves the Codex dashboard's connection limit alone", async () => withTemporaryDirectory(async directory => {
  const gateway = codexGateway(directory);
  const { adapter } = gateway;
  adapter.codexLoginAnswers.push({ admin: "ok", failed: "settings 500" });
  assert.equal(await gateway.run(), "codex-lb login incomplete.");
  adapter.calls.length = 0;
  assert.equal(await gateway.run(), undefined);
  assert.equal(adapter.codexLoginSetups, 2);
  assert.equal(adapter.calls.some(({ argumentsList }) => argumentsList.some(argument => /proxyAccountStreamLimit|CODEX_LB_PROXY_ACCOUNT_STREAM_LIMIT/u.test(argument))), false);
}));

void test("CAI-7099 a recorded Codex container without the new environment setting stays owned", async () => withTemporaryDirectory(async directory => {
  const gateway = codexGateway(directory);
  const { adapter, record } = gateway;
  assert.equal(await gateway.run(), undefined);
  const original = codexContainer();
  adapter.containers.set("codex-lb", original);
  adapter.calls.length = 0;
  assert.equal(await gateway.run(), undefined);
  assert.equal(adapter.containers.get("codex-lb"), original);
  assert.equal(adapter.calls.some(({ argumentsList }) => argumentsList[0] === "run" && argumentsList.includes(CODEX_LB_IMAGE)), false);
  await removeGateway(record.modelGateway, adapter, () => undefined, []);
  assert.equal(adapter.containers.has("codex-lb"), false);
}));

void test("a new codex-lb gets Cairn's logins in private, recorded files, and no password is shown", async () => withTemporaryDirectory(async (directory) => {
  const gateway = codexGateway(directory);
  assert.equal(await gateway.run(), undefined);
  const secrets = await gateway.passwords();
  assert.equal(new Set(secrets).size, 3);
  const operator = JSON.parse(await readFile(gateway.paths.operator, "utf8")) as object;
  assert.deepEqual([Object.keys(operator).sort(), Object.keys(JSON.parse(await readFile(gateway.paths.guest, "utf8")) as object)], [["password", "username"], ["password"]]);
  // The connector refuses a login file with a space in it.
  for (const path of [gateway.paths.operator, gateway.paths.guest]) assert.match(await readFile(path, "utf8"), /^[\x21-\x7e]{1,1024}\n$/u);
  if (process.platform !== "win32") for (const path of Object.values(gateway.paths)) assert.equal((await stat(path)).mode & 0o777, 0o600, path);
  const receipt = await readReceipt(receiptPath(gateway.environment, "darwin")!);
  assert.deepEqual(receipt?.entries.flatMap((entry) => entry.kind === "file" && entry.ownership === "created" ? [entry.path] : []).sort(), Object.values(gateway.paths).sort());
  const shown = JSON.stringify([gateway.output, gateway.adapter.calls, gateway.record, receipt]);
  assert.equal(secrets.some((secret) => shown.includes(secret)), false);
  assert.equal(gateway.output.some((line) => line.startsWith("Bootstrap token")), false);
  assert.equal(await gateway.run(), undefined);
  assert.equal(gateway.adapter.codexLoginSetups, 1, "a finished login was set up again");
}));

for (const [stopped, answer, reached] of [["after the passwords are saved", new Error("stopped"), []], ["after the first password", { admin: "ok", failed: "users 500" }, ["admin"]],
  ["after the Operator", { admin: "ok", operator: "ok", failed: "settings 500" }, ["admin", "operator"]]] as const) {
  void test(`a codex-lb login setup stopped ${stopped} is finished by a rerun with the same passwords`, async () => withTemporaryDirectory(async (directory) => {
    const gateway = codexGateway(directory);
    const { adapter } = gateway;
    adapter.codexLoginAnswers.push(answer);
    const setUp = adapter.runWithInput;
    adapter.runWithInput = async (argumentsList, input, signal, output) => setUp(argumentsList, async (inner) => {
      const text = await input(inner);
      if (adapter.codexLoginAnswers.length > 0) for (const who of reached) adapter.codexPasswords.set(who, (JSON.parse(text) as Record<CodexLogin, { password: string }>)[who].password);
      return text;
    }, signal, output);
    assert.equal(await gateway.run(), "codex-lb login incomplete.");
    if (answer instanceof Error) assert.ok(gateway.output.includes(`Missing: Operator and guest logins (no answer). Cairn's passwords are in ${gateway.paths.saved}.`), gateway.output.join("\n"));
    const saved = await gateway.passwords();
    assert.equal(saved.length, 3);
    assert.deepEqual(await gateway.held(), reached.filter((who) => who !== "admin"));
    assert.equal(await gateway.run(), undefined);
    assert.deepEqual(await gateway.passwords(), saved);
    assert.deepEqual(await gateway.held(), ["operator", "guest"]);
  }));
}

for (const [whose, arrange] of [
  ["whose password a person set", (adapter: FakeDockerAdapter) => { adapter.containers.set("codex-lb", codexContainer()); adapter.labelled.add("codex-lb"); adapter.sessionState = { bootstrapRequired: false, localPasswordConfigured: true }; }],
  ["that Cairn did not create", (adapter: FakeDockerAdapter) => { adapter.containers.set("codex-lb", codexContainer()); }],
] as const) void test(`a codex-lb ${whose} gets no login from Cairn`, async () => withTemporaryDirectory(async (directory) => {
  const gateway = codexGateway(directory);
  arrange(gateway.adapter);
  assert.equal(await gateway.run(), undefined);
  assert.equal(gateway.adapter.codexLoginSetups, 0);
  assert.deepEqual([await gateway.passwords(), await gateway.held()], [[], []]);
}));

void test("a codex-lb on its owner's image or an earlier pin gets no login from Cairn", async (context) => {
  for (const image of ["owner", "earlier"] as const) await withTemporaryDirectory(async (directory) => {
    const { adapter, server, record } = earlierCodex(context, directory, false);
    if (image === "owner") {
      Object.assign(server, { image: OWN_CODEX_IMAGE, imageId: OWN_CODEX_IMAGE });
      adapter.builtImages.set(OWN_CODEX_IMAGE, '["/app/scripts/docker-entrypoint.sh"]|null|[]');
    }
    await memberRerun(adapter, record, directory, { stdoutIsTerminal: true, confirmCodexLogin: () => Promise.resolve(true), ...(image === "owner" ? { codexGatewayImage: OWN_CODEX_IMAGE } : {}) });
    assert.equal(record.modelGateway?.codexOnboarding?.confirmed, true, image);
    assert.equal(adapter.codexLoginSetups, 0, image);
  });
});

void test("Cairn waits as long as codex-lb asks after refused logins, once", async () => withTemporaryDirectory(async (directory) => {
  const gateway = codexGateway(directory);
  gateway.adapter.codexLoginAnswers.push({ wait: 30 });
  assert.equal(await gateway.run(), undefined);
  assert.equal(gateway.clock.now(), 31_000);
  assert.deepEqual(await gateway.held(), ["operator", "guest"]);
  await rm(gateway.paths.guest);
  gateway.adapter.codexLoginAnswers.push({ admin: "ok", wait: 30 }, { wait: 30 });
  assert.equal(await gateway.run({ everyKind: true }), "codex-lb login incomplete.");
  assert.equal(gateway.adapter.codexLoginSetups, 4);
  assert.ok(gateway.output.includes(`Missing: guest login (codex-lb still limits logins, try again in a few minutes). Cairn's passwords are in ${gateway.paths.saved}.`), gateway.output.join("\n"));
}));

void test("a password somebody changed is tried once and left, and the sign-in goes on", async () => withTemporaryDirectory(async (directory) => {
  const gateway = codexGateway(directory);
  gateway.adapter.codexLoginAnswers.push(new Error("stopped"));
  assert.equal(await gateway.run(), "codex-lb login incomplete.");
  gateway.adapter.codexPasswords.set("admin", "changed by a person");
  gateway.adapter.sessionState = { bootstrapRequired: false, localPasswordConfigured: true };
  assert.equal(await gateway.run(), undefined);
  assert.equal(gateway.adapter.codexLoginSetups, 2);
  assert.ok(gateway.output.includes("codex-lb refused Cairn's saved admin password. Missing: Operator and guest logins."));
  assert.ok(gateway.output.includes("1. Sign in with your dashboard password."));
  assert.deepEqual([gateway.adapter.codexPasswords.get("admin"), await gateway.held()], ["changed by a person", []]);
}));

for (const [step, answer, missing, refused] of [
  ["the Operator", { admin: "ok", failed: "users 500" }, "Operator and guest logins (users 500)", undefined],
  ["the guest", { admin: "ok", operator: "ok", failed: "settings 500" }, "guest login (settings 500)", undefined],
  ["the guest, with the Operator refused,", { admin: "ok", operator: "refused", failed: "settings 500" }, "guest login (settings 500)", "codex-lb refused Cairn's saved Operator password. Missing: Operator login."],
] as const) void test(`a codex-lb setup that fails at ${step} names each missing login and the file with a password that works, then the retry`, async () => withTemporaryDirectory(async (directory) => {
  const gateway = codexGateway(directory);
  gateway.adapter.codexLoginAnswers.push(answer);
  assert.equal(await gateway.run(), "codex-lb login incomplete.");
  const expected = [`Missing: ${missing}. Sign in with the user name and password under "admin" in ${gateway.paths.saved}.`, "Retry: cairn model-gateway login"];
  assert.deepEqual(gateway.output.slice(-2), expected);
  if (refused !== undefined) assert.equal(gateway.output.at(-3), refused);
}));

for (const [state, arrange, step, refused] of [
  ["the Operator password was changed", ({ adapter }) => { adapter.codexPasswords.set("operator", "changed"); }, 'Sign in with the user name and password under "admin" in SAVED.', true],
  ["both passwords were changed", ({ adapter }) => { adapter.codexPasswords.set("operator", "changed").set("admin", "changed"); }, "Sign in with your dashboard password.", true],
  ["the Operator password was changed and the saved file deleted", async ({ adapter, paths }) => { adapter.codexPasswords.set("operator", "changed"); await rm(paths.saved); }, "Sign in with your dashboard password.", true],
  ["only the saved file was deleted", ({ paths }) => rm(paths.saved), "Sign in with the user name and password in OPERATOR.", false],
  ["codex-lb limits logins", ({ adapter }) => { adapter.codexLoginAnswers.push({ wait: 30 }); }, "Sign in with your dashboard password, or try the one in OPERATOR.", false],
  ["the install record no longer names the container as Cairn's", ({ adapter, record }) => { delete record.modelGateway; adapter.labelled.clear(); }, "Sign in with your dashboard password, or try the one in OPERATOR.", false],
] as readonly (readonly [string, (gateway: ReturnType<typeof codexGateway>) => unknown, string, boolean])[]) void test(`after ${state}, the sign-in step names only a password that works`, async () => withTemporaryDirectory(async (directory) => {
  const gateway = codexGateway(directory);
  assert.equal(await gateway.run(), undefined);
  await arrange(gateway);
  const before = [await readFile(gateway.paths.operator, "utf8"), await readFile(gateway.paths.guest, "utf8"), new Map(gateway.adapter.codexPasswords)];
  assert.equal(await gateway.run({ everyKind: true }), undefined, gateway.output.join("\n"));
  assert.deepEqual(gateway.output.filter((line) => line.includes("Sign in with")).map((line) => line.replace(/^1\. /u, "")), [step.replace("SAVED", gateway.paths.saved).replace("OPERATOR", gateway.paths.operator)]);
  assert.equal(gateway.output.includes(`codex-lb refused the password in ${gateway.paths.operator}.`), refused);
  assert.deepEqual([await readFile(gateway.paths.operator, "utf8"), await readFile(gateway.paths.guest, "utf8"), gateway.adapter.codexPasswords], before);
}));

void test("a reinstall over a codex-lb volume that uninstall left signs in with the saved file", async () => {
  for (const container of ["kept", "gone", "changed", "with a new admin password"] as const) await withTemporaryDirectory(async (directory) => {
    const gateway = codexGateway(directory), { adapter, paths } = gateway;
    assert.equal(await gateway.run(), undefined);
    const saved = await gateway.passwords();
    // What that uninstall leaves: the volume, the saved file, and with Docker stopped the container too.
    delete gateway.record.modelGateway;
    for (const path of [paths.operator, paths.guest]) await rm(path);
    if (container === "gone") adapter.containers.clear();
    if (container === "changed") adapter.labelled.clear();
    if (container === "with a new admin password") adapter.codexPasswords.set("admin", "changed");
    assert.equal(await gateway.run(), undefined, container);
    assert.deepEqual(await gateway.passwords(), saved);
    assert.deepEqual(await gateway.held(), container === "changed" ? [] : ["operator", "guest"], container);
    assert.ok(gateway.output.some((line) => line.endsWith(container === "changed" ? `or try the one under "admin" in ${paths.saved}.` : `user name and password in ${paths.operator}.`)), gateway.output.join("\n"));
    assert.equal(gateway.output.some((line) => /missing|refused/iu.test(line)), false, gateway.output.join("\n"));
  });
});

void test("a codex-lb made again without its data gets its logins again", async () => withTemporaryDirectory(async (directory) => {
  const gateway = codexGateway(directory);
  assert.equal(await gateway.run(), undefined);
  gateway.adapter.containers.clear();
  gateway.adapter.codexPasswords.clear();
  gateway.adapter.sessionState = { bootstrapRequired: true, localPasswordConfigured: false };
  gateway.adapter.codexLoginAnswers.push({ admin: "ok", failed: "users 500" });
  assert.equal(await gateway.run(), "codex-lb login incomplete.");
  assert.deepEqual(await gateway.held(), [], "a login file of the old codex-lb stayed");
  assert.equal(await gateway.run(), undefined);
  assert.deepEqual(await gateway.held(), ["operator", "guest"]);
}));

void test("an unreadable saved file costs no finished login file", async () => withTemporaryDirectory(async (directory) => {
  const gateway = codexGateway(directory);
  assert.equal(await gateway.run(), undefined);
  await writeFile(gateway.paths.saved, "{");
  gateway.adapter.sessionState = { bootstrapRequired: true, localPasswordConfigured: false };
  assert.equal(await gateway.run(), "codex-lb login incomplete.");
  assert.ok(gateway.output.includes(`${gateway.paths.saved} cannot be read.`));
  assert.deepEqual(await gateway.held(), ["operator", "guest"]);
}));

void test("saved codex-lb logins that are malformed or open to others are refused by name, without their text", async () => {
  for (const [text, mode] of [[`{"admin":"${SECRET_SENTINEL}"}`, 0o600], [`${SECRET_SENTINEL}{`, 0o600], ["", 0o600], [SECRET_SENTINEL, 0o644]] as const) await withTemporaryDirectory(async (directory) => {
    if (mode === 0o644 && process.platform === "win32") return;
    const gateway = codexGateway(directory);
    await mkdir(dirname(gateway.paths.saved), { mode: 0o700 });
    await writeFile(gateway.paths.saved, text);
    await chmod(gateway.paths.saved, mode);
    assert.equal(await gateway.run(), "codex-lb login incomplete.");
    assert.equal(gateway.output.find((line) => line.startsWith(gateway.paths.saved)), `${gateway.paths.saved} ${mode === 0o600 ? "cannot be read" : "is not private to this user"}.`);
    assert.equal(gateway.output.join().includes(SECRET_SENTINEL), false);
    assert.equal(await readFile(gateway.paths.saved, "utf8"), text);
    assert.equal(gateway.adapter.codexLoginSetups, 0);
  });
});

void test("CAI-6940 a gateway is ready without an account", async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  const record = emptyRecord();
  assert.equal(await install(adapter, directory, record, []), undefined);
  adapter.accountConfig = JSON.stringify({ accounts: [] });
  adapter.codexPresence = { exitCode: 0, stdout: "0\n" };
  const read = async (balancer: "claude" | "codex") => (await inspectGatewayBalancer({ adapter, record, stateDirectory: directory, balancer, signal: new AbortController().signal,
    dashboardSessionTransport: () => adapter.sessionState instanceof Error ? Promise.reject(adapter.sessionState) : Promise.resolve(adapter.sessionState) })).state;
  adapter.sessionState = { bootstrapRequired: true, localPasswordConfigured: false };
  assert.deepEqual([await read("claude"), await read("codex")], ["done-and-ours", "done-and-ours"]);
  // What Settings leaves when the last account is removed.
  adapter.accountConfig = JSON.stringify({ accounts: [PLACEHOLDER_ROW] });
  assert.equal(await read("claude"), "done-and-ours");
  adapter.healthInspectOutput = "true|starting";
  adapter.sessionState = new Error("not listening");
  assert.deepEqual([await read("claude"), await read("codex")], ["absent", "absent"]);
  adapter.healthInspectOutput = undefined;
  await rm(teamClaudeCaPath(directory));
  assert.equal(await read("claude"), "absent");
}));

void test("a stopped codex-lb on its owner's image is started whatever pin its record names", async (t) => withTemporaryDirectory(async (directory) => {
  const { adapter, server, record } = earlierCodex(t, directory, true);
  Object.assign(server, { image: OWN_CODEX_IMAGE, imageId: OWN_CODEX_IMAGE, running: false, command: ["serve"], entrypoint: ["/app/own-entrypoint.sh"] });
  adapter.builtImages.set(OWN_CODEX_IMAGE, '["/app/own-entrypoint.sh"]|["serve"]|[]');
  adapter.sessionState = { bootstrapRequired: false, localPasswordConfigured: true };
  const output: string[] = [];
  assert.equal(await memberRerun(adapter, record, directory, { codexGatewayImage: OWN_CODEX_IMAGE, print: (line) => output.push(line) }), undefined);
  assert.equal(server.running, true);
  assert.equal(output.some((line) => line.startsWith("codex-lb runs")), false);
}));

void test("setup reads the accounts of an earlier pin's codex-lb on the old restart policy", async (t) => withTemporaryDirectory(async (directory) => {
  const { adapter, server, record } = earlierCodex(t, directory, true);
  server.restart = "unless-stopped";
  const reading = await inspectGatewayBalancer({ adapter, stateDirectory: directory, record, balancer: "codex", signal: new AbortController().signal,
    dashboardSessionTransport: () => Promise.resolve({ bootstrapRequired: false, localPasswordConfigured: true }) });
  assert.equal(reading.state, "done-and-ours", JSON.stringify(reading));
}));

function savedImage(record: InstallRecord) {
  const saved = record.modelGateway?.resources.find((entry) => entry.kind === "container");
  return saved?.kind === "container" ? saved.image : undefined;
}

/** Fails the Docker calls that match, until the returned function is called. */
function failDocker(adapter: FakeDockerAdapter, matches: (argumentsList: readonly string[]) => boolean): () => void {
  const run = adapter.run.bind(adapter);
  let failing = true;
  adapter.run = (argumentsList, outputMode) => failing && matches(argumentsList) ? Promise.resolve({ exitCode: 1, stdout: "" }) : run(argumentsList, outputMode);
  return () => { failing = false; };
}
const serverCreate = ([verb, ...rest]: readonly string[]) => verb === "run" && !rest.includes("--rm");

/** A member's rerun of the install, which is also its sign-in command. */
function memberRerun(adapter: FakeDockerAdapter, record: InstallRecord, directory: string, options: Partial<Parameters<typeof installModelGateway>[0]>) {
  record.member = { nodeId: "test-member" } as NonNullable<InstallRecord["member"]>;
  return installModelGateway({ adapter, record, stateDirectory: directory, platform: "darwin", rerunCommand: "rerun", stdoutIsTerminal: true,
    persist: () => Promise.resolve(), print: () => undefined, clock: new SteppedAdmissionClock(), confirmTeamClaudeCompany: () => Promise.resolve(false), ...options }, adapter);
}

type EarlierClaude = ReturnType<typeof earlierTeamClaude>;
/** The account is there once the login command has run, not when the person agrees to it. */
function signingInSaves(adapter: FakeDockerAdapter): void {
  const run = adapter.run.bind(adapter);
  adapter.run = (argumentsList, outputMode) => {
    if (argumentsList.includes("login") && !(adapter.loginResult instanceof Error) && adapter.loginResult.exitCode === 0) {
      adapter.accountFileExists = true;
      adapter.teamClaudeStatus = TEAMCLAUDE_SERVING_STATUS;
    }
    return run(argumentsList, outputMode);
  };
}

type FakeRow = Readonly<{ name?: string; type: string; apiKey?: string; disabled?: boolean }>;
const PLACEHOLDER_ROW = { name: TEAMCLAUDE_PLACEHOLDER_ACCOUNT, type: "apikey", apiKey: "switched-off", disabled: true };
const accountRows = (adapter: FakeDockerAdapter) => (JSON.parse(adapter.accountConfig) as { accounts: FakeRow[] }).accounts;
const serverChanges = (adapter: FakeDockerAdapter) => adapter.calls.flatMap(({ argumentsList: [command, verb, id] }) =>
  command === "container" && ["start", "stop", "rm"].includes(verb!) && id === fakeContainerId("teamclaude") ? [verb] : []);

void test("CAI-6884 a declined sign-in leaves a new TeamClaude running without an account, and Codex and Gemini finished", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, docker, state } = fakeGemini("darwin");
  docker.accountFileExists = false;
  const record = emptyRecord();
  const atQuestion: unknown[] = [];
  const run = () => installModelGatewayProduction({ adapter, record, balancers: ["claude", "codex", "gemini"], platform: "darwin", stateDirectory: directory, rerunCommand: "unused",
    clock: new SteppedAdmissionClock(), stdoutIsTerminal: true, persist: () => Promise.resolve(), print: () => undefined,
    confirmTeamClaudeCompany: () => Promise.resolve(false), confirmTeamClaudeLogin: async () => {
      atQuestion.push([docker.containers.get("teamclaude")?.running, docker.containers.has("teamclaude-login"), record.modelGateway?.unfinished?.includes("claude") === true,
        await readFile(teamClaudeCaPath(directory), "utf8") === PUBLIC_CA_FIXTURE]);
      return false;
    }, confirmCodexLogin: () => Promise.resolve(true), confirmExistingCodexLogin: () => Promise.resolve(true),
    dashboardSessionTransport: () => Promise.resolve(docker.sessionState), dashboardBrowser: recordingBrowser([], true) });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal(await run(), "TeamClaude login incomplete.");
    assert.deepEqual(atQuestion.at(-1), [true, false, false, true]);
    assert.deepEqual(accountRows(docker), [PLACEHOLDER_ROW]);
    assert.ok(accountRows(docker).every(({ name, apiKey }) => !name!.includes(apiKey!)), "Settings blanks a name that contains a stored key");
    assert.equal(record.modelGateway?.unfinished, undefined);
  }
  assert.deepEqual([docker.containers.get("cliproxyapi")?.running, record.modelGateway?.codexOnboarding?.confirmed], [true, true]);
  assert.deepEqual(serverChanges(docker), []);
  // A kind that failed is the news; the sign-in still owed must not make it look like one.
  docker.containers.get("cliproxyapi")!.running = false;
  state.blockedPort = true;
  record.modelGateway = { ...record.modelGateway!, unfinished: ["claude", "gemini"] };
  assert.match(await run() ?? "", /could not start container cliproxyapi/u);
  assert.equal(atQuestion.length, 3);
}));

for (const { label, rows, owned, expected, serves } of [
  { label: "a crash-looping server on Cairn's volume without a row", rows: [], owned: true, expected: [PLACEHOLDER_ROW], serves: true },
  { label: "a crash-looping server on an owner's volume without a row", rows: [], owned: false, expected: [], serves: false },
  { label: "a crash-looping server on Cairn's volume with a row that cannot sign in", rows: [{ name: "old", type: "apikey" }], owned: true, expected: [{ name: "old", type: "apikey" }], serves: false },
  { label: "a crash-looping server that has the placeholder", rows: [PLACEHOLDER_ROW], owned: true, expected: [PLACEHOLDER_ROW], serves: true },
]) void test(`CAI-6884 ${label} ${serves ? "runs again" : "waits for a sign-in"} and gets ${expected.length > rows.length ? "one" : "no"} new row`, async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  const server = expectedContainer("teamclaude", TEAMCLAUDE_IMAGE, "teamclaude-data", "/data", [{ hostPort: 3456, containerPort: 3456 }]);
  server.restarting = true;
  adapter.containers.set("teamclaude", server);
  adapter.volumes.add("teamclaude-data");
  adapter.accountConfig = JSON.stringify({ accounts: rows });
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["claude"], modelGateway: { balancers: ["claude"], publicCaPath: teamClaudeCaPath(directory), resources: [
    { kind: "volume", name: "teamclaude-data", created: owned },
    { kind: "container", name: "teamclaude", image: TEAMCLAUDE_IMAGE, volume: "teamclaude-data", ports: [3456], containerId: server.containerId, created: true }] } };
  const run = (signIn: boolean) => installModelGateway({ adapter, record, stateDirectory: directory, platform: "darwin", rerunCommand: "unused", clock: new SteppedAdmissionClock(),
    persist: () => Promise.resolve(), print: () => undefined, confirmTeamClaudeLogin: () => Promise.resolve(signIn) });
  assert.equal(await run(false), "TeamClaude login incomplete.");
  assert.deepEqual([server.running, server.restarting, accountRows(adapter)], [serves, false, expected]);
  assert.equal(await run(true), undefined);
  assert.deepEqual([server.running, adapter.containers.has("teamclaude-login")], [true, false]);
}));

for (const version of ["the current", "an earlier"] as const)
void test(`CAI-6884 a crash-looping server on ${version} version that looks running at first is repaired`, async (testContext) => withTemporaryDirectory(async (directory) => {
  const { adapter, server, record } = earlierTeamClaude(testContext, directory);
  if (version === "the current") {
    server.image = TEAMCLAUDE_IMAGE;
    record.modelGateway = { ...record.modelGateway!, resources: record.modelGateway!.resources.map((entry) => entry.kind === "container" ? { ...entry, image: TEAMCLAUDE_IMAGE } : entry) };
  }
  adapter.accountFileExists = false;
  const run = adapter.run.bind(adapter);
  let looping = true;
  adapter.run = (argumentsList, mode) => {
    if (argumentsList[1] === "start") looping = false;
    if (!looping || argumentsList[0] !== "exec" || !argumentsList.includes(server.containerId)) return run(argumentsList, mode);
    server.restarting = true;
    return Promise.resolve({ exitCode: 1, stdout: "" });
  };
  assert.equal(await memberRerun(adapter, record, directory, { confirmTeamClaudeLogin: () => Promise.resolve(false) }), "TeamClaude login incomplete.");
  assert.deepEqual([server.running, server.restarting, accountRows(adapter)], [true, false, [PLACEHOLDER_ROW]]);
}));

void test("CAI-6884 a sign-in ended by force leaves a start owed, and the next run starts the server and removes the helper", async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  adapter.accountFileExists = false;
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["claude"] };
  let saved = structuredClone(record);
  let killed = false;
  const run = adapter.run.bind(adapter);
  // After a kill nothing more reaches Docker, not even the cleanup.
  adapter.run = (argumentsList, mode) => {
    if (argumentsList.includes("login")) killed = true;
    return killed ? Promise.reject(new Error("killed")) : run(argumentsList, mode);
  };
  const attempt = (from: InstallRecord, signIn: boolean) => installModelGateway({ adapter, record: from, stateDirectory: directory, platform: "darwin", rerunCommand: "unused",
    clock: new SteppedAdmissionClock(), print: () => undefined, loginPrompt: () => Promise.resolve("no"), confirmTeamClaudeLogin: () => Promise.resolve(signIn),
    persist: () => { if (!killed) saved = structuredClone(from); return Promise.resolve(); } });
  await attempt(record, true).catch(() => undefined);
  assert.deepEqual([adapter.containers.get("teamclaude")?.running, adapter.containers.has("teamclaude-login"), saved.modelGateway?.unfinished], [false, true, ["claude"]]);
  killed = false;
  adapter.calls.length = 0;
  assert.equal(await attempt(saved, false), "TeamClaude login incomplete.");
  assert.deepEqual([adapter.containers.get("teamclaude")?.running, adapter.containers.has("teamclaude-login"), saved.modelGateway?.unfinished], [true, false, undefined]);
  assert.deepEqual(serverChanges(adapter), ["start"]);
}));

for (const { label, answers, running, unfinished } of [
  { label: "is waited out before the start", answers: true, running: true, unfinished: undefined },
  { label: "that Docker never confirms leaves a start owed for the next run", answers: false, running: false, unfinished: ["claude"] },
]) void test(`CAI-6884 a cancelled stop ${label}`, async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  adapter.accountFileExists = false;
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["claude"] };
  const run = adapter.run.bind(adapter);
  const stop = ["container", "stop", fakeContainerId("teamclaude"), "--time", String(MODEL_GATEWAY_STOP_SECONDS.claude)];
  let stops = 0;
  adapter.run = (argumentsList, mode) => {
    if (argumentsList[1] !== "stop") return run(argumentsList, mode);
    assert.deepEqual(argumentsList, stop);
    stops += 1;
    if (stops === 1) process.emit("SIGINT");
    return stops > 1 && answers ? run(argumentsList, mode) : Promise.resolve({ exitCode: 130, stdout: "" });
  };
  const attempt = (signIn: boolean) => installModelGateway({ adapter, record, stateDirectory: directory, platform: "darwin", rerunCommand: "unused",
    clock: new SteppedAdmissionClock(), persist: () => Promise.resolve(), print: () => undefined, confirmTeamClaudeLogin: () => Promise.resolve(signIn) });
  assert.notEqual(await attempt(true), undefined);
  // Docker finishes a stop after its client is gone.
  if (stops === 1 || !answers) await run(stop);
  assert.deepEqual([adapter.containers.get("teamclaude")?.running, record.modelGateway?.unfinished], [running, unfinished]);
  assert.equal(await attempt(false), "TeamClaude login incomplete.");
  assert.deepEqual([adapter.containers.get("teamclaude")?.running, record.modelGateway?.unfinished], [true, undefined]);
}));

void test("CAI-6884 a new volume that cannot be prepared ends the install before a server is made", async () => withTemporaryDirectory(async (directory) => {
  const adapter = Object.assign(new FakeDockerAdapter(), { accountFileExists: false, prepareExitCode: 1 });
  const output: string[] = [];
  assert.equal(await install(adapter, directory, { ...emptyRecord(), agentKinds: ["claude"] }, output), "TeamClaude could not be prepared.");
  assert.deepEqual([adapter.containers.size, output], [0, []]);
}));

void test("CAI-6884 a server that never ran gets the current version, whatever version an old login helper has", async (testContext) => withTemporaryDirectory(async (directory) => {
  const { pin, adapter, server, record } = earlierTeamClaude(testContext, directory);
  const helper = { ...server, name: "teamclaude-login", containerId: fakeContainerId("teamclaude-login"), restart: "no", ports: {}, effectivePorts: {},
    command: ["/bin/sleep", "infinity"], entrypoint: ["/usr/local/bin/docker-entrypoint.sh"] };
  adapter.containers.clear();
  adapter.accountFileExists = false;
  record.modelGateway = { ...record.modelGateway!, resources: [record.modelGateway!.resources[0]!,
    { kind: "container", name: "teamclaude-login", image: pin.reference, volume: "teamclaude-data", ports: [], containerId: helper.containerId, created: true }] };
  adapter.containers.set("teamclaude-login", helper);
  assert.equal(await install(adapter, directory, record, []), undefined);
  assert.equal(adapter.containers.get("teamclaude")?.image, TEAMCLAUDE_IMAGE);
  assert.equal(adapter.containers.has("teamclaude-login"), false);
  const signedInWith = adapter.calls.filter(({ argumentsList }) => argumentsList[0] === "run" && argumentsList.includes("teamclaude-login"));
  assert.deepEqual(signedInWith.map(({ argumentsList }) => argumentsList.includes(TEAMCLAUDE_IMAGE)), [true], "the new login container has the server's version");
}));

void test("CAI-6884 an account saved before the server ever started gets its certificate from the first start", async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  adapter.volumes.add("teamclaude-data");
  adapter.volumeLabels.set("teamclaude-data", CAIRN_CREATED_LABEL);
  const rows = accountRows(adapter);
  assert.equal(await install(adapter, directory, { ...emptyRecord(), agentKinds: ["claude"] }, []), undefined);
  assert.equal(await readFile(teamClaudeCaPath(directory), "utf8"), PUBLIC_CA_FIXTURE);
  assert.deepEqual(accountRows(adapter), rows, "a volume with an account gets no placeholder");
}));

void test("CAI-6884 the company account's name cannot be the placeholder's", async () => {
  assert.deepEqual([companyName(TEAMCLAUDE_PLACEHOLDER_ACCOUNT), companyName(""), companyName("mine")], [undefined, "company", "mine"]);
  // The container's copy checks again. Outside a container an accepted name gets as far as TeamClaude's missing files.
  const script = runInThisContext(`(async (process) => {${TEAMCLAUDE_COMPANY_ACCOUNT_SCRIPT}\n})`,
    { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }) as (process: object) => Promise<void>;
  const answers: string[] = [];
  for (const name of [TEAMCLAUDE_PLACEHOLDER_ACCOUNT, "mine"]) {
    const account = { name, upstream: "http://127.0.0.1:4141", modelMap: null, order: "last", apiKey: "fixture" };
    await script({ argv: ["node", "save", "0"], stdin: Readable.from([JSON.stringify(account)]), stdout: { write: (line: string) => answers.push(line.trim()) } });
  }
  assert.deepEqual(answers, ["Company account input is invalid.", "Could not save the company account."]);
});

const PAID_LOGIN_ROW = { name: "paid-fixture-account", type: "apikey", apiKey: "fixture-paid-credential", disabled: true };

const earlierClaudeSignIns: readonly Readonly<{ label: string; change: (gateway: EarlierClaude) => void; signIn: boolean; atConsent?: (adapter: FakeDockerAdapter) => void;
  outcome?: string; server: readonly string[] }>[] = [
  { label: "without an account", change: ({ adapter, server }) => { adapter.accountFileExists = false; server.restart = "unless-stopped"; }, signIn: true, server: ["stop", "start"] },
  { label: "restarting without an account", change: ({ adapter, server }) => { adapter.accountFileExists = false; server.restarting = true; }, signIn: true, server: ["stop", "start", "stop", "start"] },
  { label: "restarting with only a paid key", change: ({ adapter, server }) => {
    adapter.accountConfig = JSON.stringify({ accounts: [PAID_LOGIN_ROW] });
    server.restarting = true;
  }, signIn: true, server: [] },
  { label: "whose account is rejected", change: ({ adapter }) => { adapter.teamClaudeStatus = TEAMCLAUDE_REJECTED_STATUS; }, signIn: true, server: ["stop", "start"] },
  { label: "whose sign-in is declined", change: ({ adapter, server }) => { adapter.accountFileExists = false; server.restart = "unless-stopped"; }, signIn: false,
    outcome: "TeamClaude login incomplete.", server: [] },
  { label: "whose sign-in fails", change: ({ adapter }) => { adapter.accountFileExists = false; adapter.loginResult = { exitCode: 1, stdout: "" }; }, signIn: true,
    outcome: "TeamClaude login incomplete.", server: ["stop", "start"] },
  { label: "whose account cannot be read", change: ({ adapter }) => { adapter.accountConfig = "not readable"; }, signIn: true, server: [] },
  { label: "with a company account", change: ({ adapter }) => { adapter.accountConfig = JSON.stringify({ accounts: [{ type: "apikey", apiKey: "fixture-company-key" }] }); }, signIn: true, server: [] },
  { label: "whose account appears before the stop", change: ({ adapter }) => { adapter.accountFileExists = false; }, signIn: true,
    atConsent: (adapter) => { adapter.accountConfig = TEAMCLAUDE_CONFIG_FIXTURE; }, server: [] },
  { label: "whose account cannot be read before the stop", change: ({ adapter }) => { adapter.accountFileExists = false; }, signIn: true,
    atConsent: (adapter) => { adapter.accountFileExists = true; adapter.accountConfig = "not readable"; }, outcome: "TeamClaude account state could not be checked.", server: [] },
];

for (const { label, change, signIn, atConsent, outcome, server: expected } of earlierClaudeSignIns) {
  void test(`the sign-in command on a member's TeamClaude ${label} on an earlier pin keeps the same server`, async (t) => withTemporaryDirectory(async (directory) => {
    const gateway = earlierTeamClaude(t, directory);
    const { pin, adapter, server, record } = gateway;
    adapter.caFileExists = true;
    change(gateway);
    signingInSaves(adapter);
    const problem = await memberRerun(adapter, record, directory, { confirmTeamClaudeLogin: () => { atConsent?.(adapter); return Promise.resolve(signIn); } });
    assert.equal(problem, outcome);
    if (!signIn) assert.equal(record.modelGateway?.unfinished, undefined);
    const onServer = adapter.calls.map((call) => call.argumentsList).filter(([command, verb, ...rest]) => command === "container"
      && ["start", "stop", "update", "rm"].includes(verb!) && rest.includes(server.containerId));
    assert.deepEqual(onServer.map(([, verb]) => verb), expected);
    assert.equal(adapter.calls.some((call) => call.argumentsList[0] === "pull" || call.argumentsList[0] === "create"), false);
    assert.deepEqual([adapter.containers.get("teamclaude")?.containerId, adapter.containers.get("teamclaude")?.running], [server.containerId, true]);
    assert.equal(savedImage(record), pin.reference);
  }));
}

void test("a TeamClaude that would not start again after a sign-in is started by the next run", async (t) => withTemporaryDirectory(async (directory) => {
  const { adapter, server, record } = earlierTeamClaude(t, directory);
  adapter.caFileExists = true;
  adapter.accountFileExists = false;
  adapter.loginResult = { exitCode: 1, stdout: "" };
  const startWorks = failDocker(adapter, (args) => args[1] === "start" && args.includes(server.containerId));
  const attempt = (signIn: boolean) => memberRerun(adapter, record, directory, { confirmTeamClaudeLogin: () => Promise.resolve(signIn) });
  assert.equal(await attempt(true), "TeamClaude login incomplete.");
  assert.deepEqual([server.running, record.modelGateway?.unfinished], [false, ["claude"]]);
  startWorks();
  assert.equal(await attempt(false), "TeamClaude login incomplete.");
  assert.equal(server.running, true);
}));

void test("a login helper that could not be removed after a sign-in is removed by the next run", async (t) => withTemporaryDirectory(async (directory) => {
  const { adapter, server, record } = earlierTeamClaude(t, directory);
  adapter.caFileExists = true;
  adapter.accountFileExists = false;
  server.restarting = true;
  signingInSaves(adapter);
  const removalWorks = failDocker(adapter, (args) => args[1] === "rm" && args.at(-1) === adapter.containers.get("teamclaude-login")?.containerId);
  const attempt = () => memberRerun(adapter, record, directory, { confirmTeamClaudeLogin: () => Promise.resolve(true) });
  assert.notEqual(await attempt(), undefined);
  assert.deepEqual([server.running, record.modelGateway?.unfinished], [true, ["claude"]]);
  removalWorks();
  assert.equal(await attempt(), undefined);
  assert.deepEqual([adapter.containers.has("teamclaude-login"), record.modelGateway?.unfinished], [false, undefined]);
}));

void test("a failed recreation keeps the earlier pin for the next run", async (t) => withTemporaryDirectory(async (directory) => {
  const { pin, adapter, record } = earlierTeamClaude(t, directory);
  adapter.containers.clear();
  adapter.caFileExists = true;
  const createWorks = failDocker(adapter, serverCreate);
  for (const attempt of ["first", "second"]) {
    assert.match(await install(adapter, directory, record, []) ?? "", /could not create container/u, attempt);
  }
  createWorks();
  adapter.calls.length = 0;
  assert.equal(await install(adapter, directory, record, []), undefined);
  const volume = record.modelGateway!.resources.find((entry) => entry.kind === "volume");
  assert.equal(volume?.kind === "volume" && volume.created, true);
  const created = adapter.calls.filter((call) => call.argumentsList[0] === "run" && !call.argumentsList.includes("--rm"));
  assert.deepEqual(created.map((call) => call.argumentsList.includes(pin.reference)), [true]);
}));

void test("a kept codex-lb stays stopped while another kind is added, and the retry names its start", async (t) => withTemporaryDirectory(async (directory) => {
  const { adapter, server, record } = earlierCodex(t, directory, false);
  server.running = false;
  record.modelGateway = { ...record.modelGateway!, balancers: ["claude", "codex"] };
  const output: string[] = [];
  await installModelGatewayProduction({ adapter, record, balancers: ["claude", "codex"], stateDirectory: directory, platform: "darwin", rerunCommand: "rerun",
    stdoutIsTerminal: true, persist: () => Promise.resolve(), print: (line) => output.push(line), clock: new SteppedAdmissionClock(),
    confirmTeamClaudeLogin: () => Promise.resolve(true) });
  assert.equal(server.running, false);
  assert.ok(output.includes("Start it first: docker container start codex-lb"), output.join("\n"));
}));

void test("an added kind is not refused over the port of a kept, stopped balancer", async (t) => withTemporaryDirectory(async (directory) => {
  const { adapter, server, record } = earlierTeamClaude(t, directory);
  server.running = false;
  assert.equal(await checkModelGatewayResources({ adapter, record, balancers: ["claude", "codex"], stateDirectory: directory,
    portProblem: (kind) => Promise.resolve(kind === "claude" ? "in use" : undefined) }), undefined);
}));

void test("a container a person starts after a failed recreation is theirs", async (t) => withTemporaryDirectory(async (directory) => {
  const { pin, adapter, server, record } = earlierTeamClaude(t, directory);
  adapter.containers.clear();
  adapter.caFileExists = true;
  const createWorks = failDocker(adapter, serverCreate);
  assert.match(await install(adapter, directory, record, []) ?? "", /could not create container/u);
  createWorks();
  const own = { ...server, containerId: fakeContainerId("teamclaude", 5) };
  adapter.containers.set("teamclaude", own);
  const uninstall = () => removeGateway(structuredClone(record.modelGateway), adapter, () => undefined, []);
  await uninstall();
  assert.equal(adapter.containers.get("teamclaude")?.containerId, own.containerId);
  assert.equal(await install(adapter, directory, record, []), undefined);
  await uninstall();
  assert.equal(adapter.containers.get("teamclaude")?.containerId, own.containerId);
  const saved = record.modelGateway?.resources.find((entry) => entry.kind === "container" && entry.name === "teamclaude");
  assert.deepEqual(saved?.kind === "container" && [saved.image, saved.created], [pin.reference, false]);
}));

void test("a TeamClaude its owner stops while the sign-in question waits stays stopped", async (t) => withTemporaryDirectory(async (directory) => {
  const { adapter, server, record } = earlierTeamClaude(t, directory);
  adapter.caFileExists = true;
  adapter.accountFileExists = false;
  assert.equal(await memberRerun(adapter, record, directory, { confirmTeamClaudeLogin: () => { server.running = false; return Promise.resolve(false); } }),
    "TeamClaude login incomplete.");
  assert.equal(server.running, false);
}));

/** Docker's side of the network check, with a real loopback port standing in for the published one. */
function fakeNewContainerNetwork(t: TestContext, adapter: FakeDockerAdapter) {
  const network = { answers: true, starts_: true, publishes: true, reaches: true, removable: true, hangsRemoval: 0, failsRemoval: 0,
    onReach: () => undefined as void, removals: 0, reaches_: 0,
    probes: new Map<string, Server>(), starts: [] as (readonly string[])[] };
  const close = (server: Server) => new Promise<void>((resolve) => { server.close(() => resolve()); });
  t.after(() => Promise.all([...network.probes.values()].map(close)));
  const run = adapter.run.bind(adapter);
  adapter.run = async (argumentsList, outputMode, signal?: AbortSignal) => {
    const name = argumentsList.find((argument) => argument.startsWith("cairn-network-probe-"));
    if (argumentsList[0] === "info" && !network.answers) return { exitCode: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
    if (name === undefined) return run(argumentsList, outputMode);
    if (argumentsList[0] === "run") {
      if (!network.starts_) return { exitCode: 125, stdout: "", stderr: "docker: network bridge not found\nRun 'docker run --help'" };
      network.starts.push(argumentsList);
      const server = createServer((socket) => socket.on("error", () => undefined).end(network.publishes ? argumentsList.at(-1)! : ""));
      await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
      network.probes.set(name, server);
    }
    if (argumentsList[0] === "port") return { exitCode: 0, stdout: `127.0.0.1:${(network.probes.get(name)!.address() as AddressInfo).port}\n` };
    if (argumentsList[0] === "exec") {
      network.reaches_ += 1;
      network.onReach();
      // A call that the limit ends is Docker's failure, not the request script's.
      return { exitCode: signal?.aborted ? 1 : network.reaches ? 0 : 2, stdout: "" };
    }
    if (argumentsList[0] === "rm") {
      network.removals += 1;
      if (network.removals <= network.hangsRemoval) {
        await new Promise<void>((resolve) => { if (signal!.aborted) resolve(); else signal!.addEventListener("abort", () => resolve()); });
        throw new Error("The removal was stopped.");
      }
      if (!network.removable || network.removals <= network.failsRemoval) return { exitCode: 1, stdout: "" };
      await close(network.probes.get(name)!);
      network.probes.delete(name);
    }
    return { exitCode: 0, stdout: "" };
  };
  return network;
}

/** A TeamClaude on an earlier pin with its record and certificate on disk, as the update command finds it. */
async function movable(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-gateway-update-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
  const paths = resolveHostInstallPaths(environment, "");
  const { pin, adapter, server, record } = earlierTeamClaude(t, paths.cairnState);
  // The new container takes the name, and so the fake's default ID for it.
  server.containerId = fakeContainerId("teamclaude", 9);
  const resources = record.modelGateway!.resources.map((entry) => entry.kind === "container" ? { ...entry, containerId: server.containerId } : entry);
  record.modelGateway = { ...record.modelGateway!, resources };
  adapter.caFileExists = true;
  // The record says Cairn created this volume, and Cairn creates one with its label.
  adapter.volumeLabels.set("teamclaude-data", CAIRN_CREATED_LABEL);
  await mkdir(dirname(teamClaudeCaPath(paths.cairnState)), { recursive: true });
  await writeFile(teamClaudeCaPath(paths.cairnState), PUBLIC_CA_FIXTURE);
  await writeInstallRecord(paths.recordPath, record);
  const output: string[] = [];
  let now = 0;
  const context: GatewayUpdateContext = { environment, platform: "darwin", adapter, print: (line) => output.push(line), stdinIsTerminal: false,
    progress: { write: () => undefined, isTerminal: false },
    clock: { now: () => now, wait: (milliseconds: number) => { now += milliseconds; return Promise.resolve(); }, schedule: () => () => undefined },
    probeKey: (_port, key) => Promise.resolve(key === "fixture-key" ? "accepted" : "rejected") };
  await mkdir(dirname(clientKeyPath(paths.cairnState)), { recursive: true });
  await writeFile(clientKeyPath(paths.cairnState), "fixture-key\n");
  const saved = async () => (await readInstallRecord(paths.recordPath, [])).modelGateway!;
  const update = (changes: Partial<GatewayUpdateContext> = {}, args = ["update", "--yes"]) => runModelGatewayUpdateCommand(args, { ...context, ...changes });
  const network = fakeNewContainerNetwork(t, adapter);
  return { pin, adapter, server, record, paths, output, context, saved, update, directory, network };
}

type Movable = Awaited<ReturnType<typeof movable>>;
const current = () => MODEL_GATEWAY_IMAGES.claude.reference;
const newServerId = fakeContainerId("teamclaude");
/** The one running TeamClaude, by everything a person would see of it. */
const serving = ({ adapter }: Movable) => [...adapter.containers.values()].map((entry) => [entry.name, entry.containerId, entry.restart, entry.running]);
const oldBack = (gateway: Movable) => [["teamclaude", gateway.server.containerId, "always", true]];
const newServing = [["teamclaude", newServerId, "always", true]];

const PLACEHOLDER = { name: "cairn-placeholder", status: "active", type: "apikey", disabled: true };
const PAID_KEY = { name: "paid-work", status: "active", type: "apikey", disabled: true };
const NO_ACCOUNT_LINE = () => `TeamClaude now runs ${current().split(":").at(-1)}. It has no account yet.`;
const counted = (count: number) => `TeamClaude now runs ${current().split(":").at(-1)} with ${count} account${count === 1 ? "" : "s"}.`;

for (const [label, accounts, last] of [
  ["only the placeholder", [PLACEHOLDER], NO_ACCOUNT_LINE],
  ["an empty list", [], NO_ACCOUNT_LINE],
  ["the placeholder beside two accounts", [PLACEHOLDER, ...MOVE_ACCOUNTS], () => counted(2)],
  ["no usable account before the move", [PLACEHOLDER, MOVE_ACCOUNTS[1]!], () => counted(1)],
  ["only a paid key", [PAID_KEY], NO_ACCOUNT_LINE],
  ["a paid key, switched on, beside two accounts", [{ ...PAID_KEY, disabled: false }, ...MOVE_ACCOUNTS], () => counted(2)],
  ["a person's signed-in account under the placeholder's name", [{ ...PLACEHOLDER, type: "oauth" }], () => counted(1)],
  ["a person's switched-on key under the placeholder's name", [{ ...PLACEHOLDER, disabled: false }], () => counted(1)],
] as const) {
  void test(`update moves a TeamClaude with ${label}`, async (t) => {
    const gateway = await movable(t);
    gateway.adapter.accountsOf = () => accounts;
    assert.equal(await gateway.update(), 0, gateway.output.join("\n"));
    assert.deepEqual(serving(gateway), newServing);
    assert.equal(gateway.output.at(-1), last());
  });
}

void test("update puts back a TeamClaude with no account when the new server fails its check", async (t) => {
  const gateway = await movable(t);
  gateway.adapter.accountsOf = () => [PLACEHOLDER];
  gateway.adapter.healthOf = (id) => id === newServerId ? "starting" : undefined;
  assert.equal(await gateway.update(), 1);
  assert.match(gateway.output.join("\n"), /did not become healthy/u);
  assert.deepEqual(serving(gateway), oldBack(gateway), gateway.output.join("\n"));
  assert.equal(gateway.output.at(-1), `TeamClaude runs ${gateway.pin.reference.split(":").at(-1)} again.`);
  assert.equal((await gateway.saved()).move, undefined);
});

for (const type of ["oauth", "apikey"] as const) {
  void test(`a person's ${type} account under the placeholder's name is missed when the new server loses it`, async (t) => {
    const gateway = await movable(t);
    const own = { ...PLACEHOLDER, type, disabled: type !== "apikey" };
    gateway.adapter.accountsOf = (id) => id === newServerId ? [] : [own];
    assert.equal(await gateway.update(), 1);
    assert.match(gateway.output.join("\n"), /missing or changed/u);
    assert.deepEqual(serving(gateway), oldBack(gateway));
  });
}

void test("an update saved with the placeholder among its accounts is finished and counts only the others", async (t) => {
  const gateway = await movable(t);
  gateway.adapter.accountsOf = () => [PLACEHOLDER, ...MOVE_ACCOUNTS];
  const points = await killPoints(gateway, () => undefined);
  await restore(gateway, points.findLast((entry) => entry.step === "starting")!);
  assert.equal((await gateway.saved()).move?.accounts.length, 3);
  assert.equal(await gateway.update({}, ["update"]), 0, gateway.output.join("\n"));
  assert.equal(gateway.output.at(-1), counted(2));
});

void test("a person's switched-off sign-in under the placeholder's name is missed although the placeholder stays", async (t) => {
  const gateway = await movable(t);
  const own = { ...PLACEHOLDER, type: "oauth" };
  gateway.adapter.accountsOf = (id) => id === newServerId ? [PLACEHOLDER] : [PLACEHOLDER, own];
  assert.equal(await gateway.update(), 1, gateway.output.join("\n"));
  assert.match(gateway.output.join("\n"), /missing or changed/u);
  assert.deepEqual(serving(gateway), oldBack(gateway));
});

void test("a count that throws at the very end leaves the update finished, and its wait is shown", async (t) => {
  const gateway = await movable(t);
  const removed = () => gateway.adapter.calls.some((call) => call.argumentsList[1] === "rm" && call.argumentsList.at(-1) === gateway.server.containerId);
  // A row without a name makes the read throw rather than answer "no list".
  gateway.adapter.accountsOf = () => removed() ? [{ status: "active" } as { name: string; status: string }] : MOVE_ACCOUNTS;
  const shown: string[] = [];
  assert.equal(await gateway.update({ progress: { write: (line: string) => { shown.push(line); }, isTerminal: false } }), 0, gateway.output.join("\n"));
  assert.equal(gateway.output.at(-1), `TeamClaude now runs ${current().split(":").at(-1)}.`);
  assert.match(shown.join(""), /counting TeamClaude accounts/u);
});

void test("an update whose account list cannot be read at the very end says no number", async (t) => {
  const gateway = await movable(t);
  const removed = () => gateway.adapter.calls.some((call) => call.argumentsList[1] === "rm" && call.argumentsList.at(-1) === gateway.server.containerId);
  gateway.adapter.accountsOf = () => removed() ? undefined : MOVE_ACCOUNTS;
  assert.equal(await gateway.update(), 0, gateway.output.join("\n"));
  assert.equal(gateway.output.at(-1), `TeamClaude now runs ${current().split(":").at(-1)}.`);
});

void test("the script in the container reports each account's type, which tells the placeholder apart", async (t) => {
  const gateway = await movable(t);
  assert.equal(await gateway.update(), 0, gateway.output.join("\n"));
  const script = gateway.adapter.calls.find((call) => call.argumentsList.at(-1) === "status")!.argumentsList.at(-2)!;
  const written = await new Promise<string>((resolve) => {
    runInNewContext(script, { AbortSignal, JSON, Array, String,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ accounts: [PLACEHOLDER], drain: { draining: false, inFlight: 0 } }) }),
    process: { argv: ["node", "status"], stdout: { write: resolve }, exit: () => resolve("exited") } });
  });
  assert.deepEqual(JSON.parse(written), { draining: false, inFlight: 0, accounts: [{ name: PLACEHOLDER.name, state: "active", type: "apikey", disabled: true }] });
});

void test("update moves TeamClaude to the current pin and never prints an account", async (t) => {
  const gateway = await movable(t);
  gateway.adapter.missingImages.add(current());
  assert.equal(await gateway.update(), 0, gateway.output.join("\n"));
  assert.deepEqual(serving(gateway), newServing);
  const record = await gateway.saved();
  assert.deepEqual([record.move, savedImage({ ...gateway.record, modelGateway: record })], [undefined, current()]);
  assert.equal(gateway.adapter.volumes.has("teamclaude-data"), true);
  assert.equal(gateway.output.at(-1), `TeamClaude now runs ${current().split(":").at(-1)} with 2 accounts.`);
  assert.equal(gateway.output.join("\n").includes("private-account"), false);
  const verbs = gateway.adapter.calls.map((call) => call.argumentsList.slice(0, 2).join(" "));
  assert.ok(verbs.indexOf("container stop") < verbs.findIndex((verb) => verb.startsWith("create")), verbs.join(", "));
});

const untouched: readonly [string, (gateway: Movable) => Partial<GatewayUpdateContext> | void | Promise<void | Partial<GatewayUpdateContext>>, string[], RegExp][] = [
  ["an image that cannot be pulled", ({ adapter }) => { adapter.missingImages.add(current()); adapter.pullFailure = new Error("registry unreachable"); }, ["update", "--yes"], /could not pull/u],
  ["an account list that cannot be read", ({ adapter }) => { adapter.accountsOf = () => undefined; }, ["update", "--yes"], /^The TeamClaude accounts could not be read; nothing changed\.$/mu],
  ["no terminal and no --yes", () => undefined, ["update"], /Add --yes/u],
  ["an answer of Enter", () => ({ stdinIsTerminal: true, loginPrompt: () => Promise.resolve("") }), ["update"], /Nothing changed/u],
  ["an unfinished setup", async ({ paths, record }) => { record.modelGateway = { ...record.modelGateway!, unfinished: ["claude"] }; await writeInstallRecord(paths.recordPath, record); }, ["update", "--yes"], /setup is not finished/u],
  ["a key the running server already refuses", () => ({ probeKey: () => Promise.resolve("rejected") }), ["update", "--yes"], /refused this machine's key/u],
  ["a port that never answers a CONNECT", async ({ paths }) => { await rm(clientKeyPath(paths.cairnState)); return { probeKey: () => Promise.resolve("unknown") }; }, ["update", "--yes"], /did not answer on its port/u],
  ["a configured key the server refuses", async ({ context, directory }) => {
    const keyPath = join(directory, "elsewhere-key");
    await writeFile(keyPath, "refused-key");
    const configPath = resolveConfigFilePath(context.environment);
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify({ connector: { modelGateway: { clientKeyPath: keyPath } } }));
  }, ["update", "--yes"], /refused this machine's key/u],
  ["an image its owner chose", ({ server }) => { server.image = "own-teamclaude:1"; }, ["update", "--yes"], /image you chose/u],
];

for (const [label, arrange, args, message] of untouched) {
  void test(`update changes nothing with ${label}`, async (t) => {
    const gateway = await movable(t);
    const changes = await arrange(gateway);
    assert.equal(await gateway.update(changes ?? {}, args), 1);
    assert.match(gateway.output.join("\n"), message);
    assert.deepEqual(serving(gateway), oldBack(gateway));
    assert.equal(gateway.adapter.draining.size, 0);
    // A rollback would end the same way, after an outage.
    assert.equal(gateway.adapter.calls.some((call) => call.argumentsList[1] === "stop"), false);
    assert.equal((await gateway.saved()).move, undefined);
  });
}

const after = (step: string) => `\n${step}, then run: cairn model-gateway update`;
/** The last number is how often the request to the provider may start. */
const noNetwork: readonly [string, (network: Movable["network"], gateway: Movable) => Partial<GatewayUpdateContext> | void, string, number][] = [
  ["Docker does not answer", (network) => { network.answers = false; },
    `Docker doesn't answer (Cannot connect to the Docker daemon); nothing changed.${after("Start Docker")}`, 0],
  ["a new container does not start", (network) => { network.starts_ = false; },
    `Docker couldn't start a new container (docker: network bridge not found); nothing changed.${after("Restart Docker")}`, 0],
  ["a new container's port gives nothing", (network) => { network.publishes = false; },
    `A new container's port gave nothing; nothing changed.${after("Restart Docker")}`, 0],
  ["a new container can't reach the provider", (network) => { network.reaches = false; },
    `A new container can't reach api.anthropic.com; nothing changed.${after("Check the Docker machine's internet connection")}`, 1],
  // A failed request is what a repeating adapter would start again.
  ["Ctrl+C arrives during the network check", (network) => {
    network.reaches = false;
    network.onReach = () => { if (network.reaches_ === 1) process.emit("SIGINT"); };
  }, "The update was interrupted.", 1],
  ["Ctrl+C arrives while the port is awaited", (network, gateway) => {
    network.publishes = false;
    const clock = gateway.context.clock!;
    return { clock: { ...clock, wait: (milliseconds: number, signal: AbortSignal) => {
      // The next read succeeds, so only the stop can keep the request from starting.
      network.publishes = true;
      process.emit("SIGINT");
      return clock.wait(milliseconds, signal);
    } } };
  }, "The update was interrupted.", 0],
];

for (const [label, arrange, message, requests] of noNetwork) {
  void test(`update leaves the running TeamClaude alone when ${label}`, async (t) => {
    const gateway = await movable(t);
    const changes = arrange(gateway.network, gateway);
    assert.equal(await gateway.update(changes ?? {}), 1);
    assert.equal(gateway.output.at(-1), message);
    assert.deepEqual(serving(gateway), oldBack(gateway));
    assert.equal(gateway.adapter.draining.size, 0);
    assert.equal(gateway.adapter.calls.some((call) => call.argumentsList[1] === "stop"), false);
    assert.equal((await gateway.saved()).move, undefined);
    assert.equal(gateway.network.probes.size, 0);
    assert.equal(gateway.network.reaches_, requests);
    // A probe that was never started is neither removed nor named.
    if (!gateway.network.answers) assert.equal(gateway.network.removals, 0);
  });
}

/** Fires the limit of `milliseconds` at once when `when` says so; every other limit stays open. */
function firing(gateway: Movable, milliseconds: number, when: () => boolean): Partial<GatewayUpdateContext> {
  return { clock: { ...gateway.context.clock!, schedule: (callback, delay) => {
    if (delay === milliseconds && when()) queueMicrotask(callback);
    return () => undefined;
  } } };
}

void test("update names the step that was running when the network check's time runs out", async (t) => {
  const gateway = await movable(t);
  let expire = () => undefined as void;
  gateway.network.onReach = () => { expire(); };
  const clock = { ...gateway.context.clock!, schedule: (callback: () => void, delay: number) => {
    if (delay === 20_000) expire = callback;
    return () => undefined;
  } };
  assert.equal(await gateway.update({ clock }), 1);
  assert.equal(gateway.output.at(-1),
    `Docker stopped answering (no answer in 20 seconds); nothing changed.${after("Restart Docker")}`);
});

void test("update tries a failed probe removal once more", async (t) => {
  const gateway = await movable(t);
  gateway.network.failsRemoval = 1;
  assert.equal(await gateway.update(), 0, gateway.output.join("\n"));
  assert.equal(gateway.network.probes.size, 0);
  assert.doesNotMatch(gateway.output.join("\n"), /Could not remove/u);
});

void test("update prints its refusal when Docker never answers the probe's removal", async (t) => {
  const gateway = await movable(t);
  gateway.network.reaches = false;
  gateway.network.hangsRemoval = 2;
  // The check's own limit has the same length, so only the removal's limits fire.
  assert.equal(await gateway.update(firing(gateway, 20_000, () => gateway.network.reaches_ > 0)), 1);
  assert.equal(gateway.network.removals, 2);
  assert.match(gateway.output.join("\n"), /Could not remove container cairn-network-probe-\S+: The removal was stopped\./u);
  assert.match(gateway.output.at(-1)!, /^A new container can't reach api\.anthropic\.com; nothing changed\./u);
});

void test("update through Docker over SSH leaves out only the read on this machine's loopback", async (t) => {
  const gateway = await movable(t);
  Object.assign(gateway.adapter, { commandPrefix: "docker --host ssh://user@gateway.example" });
  gateway.network.publishes = false;
  assert.equal(await gateway.update(), 0, gateway.output.join("\n"));
  assert.equal(gateway.network.starts[0]!.includes("--publish"), true);
  assert.equal(gateway.network.reaches_, 1);
});

void test("update checks the network with one volumeless container of the new image and removes it", async (t) => {
  const gateway = await movable(t);
  assert.equal(await gateway.update(), 0, gateway.output.join("\n"));
  assert.deepEqual(serving(gateway), newServing);
  const [start, ...more] = gateway.network.starts;
  assert.deepEqual([more.length, start!.includes(current()), start!.includes("--volume"), start!.includes("--rm"), start![start!.indexOf("--network") + 1]],
    [0, true, false, true, "bridge"]);
  assert.equal(gateway.network.probes.size, 0);
});

void test("update names a network probe that Docker cannot remove", async (t) => {
  const gateway = await movable(t);
  gateway.network.removable = false;
  assert.equal(await gateway.update(), 0, gateway.output.join("\n"));
  const [name] = gateway.network.probes.keys();
  assert.match(gateway.output.join("\n"), new RegExp(`^Could not remove container ${name}: `, "mu"));
});

const failures: readonly [string, (gateway: Movable) => Partial<GatewayUpdateContext> | void | Promise<void | Partial<GatewayUpdateContext>>, RegExp][] = [
  ["the new server never gets healthy", ({ adapter }) => { adapter.healthOf = (id) => id === newServerId ? "starting" : undefined; }, /did not become healthy/u],
  ["the new server lost an account", ({ adapter }) => { adapter.accountsOf = (id) => id === newServerId ? MOVE_ACCOUNTS.slice(1) : MOVE_ACCOUNTS; }, /missing or changed/u],
  ["an account newly fails", ({ adapter }) => { adapter.accountsOf = (id) => id === newServerId ? [{ name: "private-account-one", status: "error" }, MOVE_ACCOUNTS[1]!] : MOVE_ACCOUNTS; }, /newly fails/u],
  ["the new server answers no wrong key", ({ adapter }) => ({
    probeKey: (_port, key) => Promise.resolve(key === "fixture-key" ? "accepted" : adapter.containers.get("teamclaude")?.containerId === newServerId ? "unknown" : "rejected"),
  }), /did not answer on its port/u],
  ["the certificate changed", ({ adapter }) => { adapter.healthOf = (id) => { adapter.caContentsAtNodeRead = id === newServerId ? `${PUBLIC_CA_FIXTURE}${PUBLIC_CA_FIXTURE}` : PUBLIC_CA_FIXTURE; return undefined; }; }, /certificate changed/u],
  ["this machine's key is refused once", () => { let asked = 0; return { probeKey: (_port, key) => Promise.resolve(key === "fixture-key" && asked++ !== 1 ? "accepted" : "rejected") }; }, /refused this machine's key/u],
  ["the new server lets a wrong key in, with no key on this machine", async ({ adapter, paths }) => {
    await rm(clientKeyPath(paths.cairnState));
    return { probeKey: () => Promise.resolve(adapter.containers.get("teamclaude")?.containerId === newServerId ? "accepted" : "rejected") };
  }, /did not refuse a wrong key/u],
  ["Ctrl+C ends the create and a later call on the way back", ({ adapter }) => {
    const run = adapter.run.bind(adapter);
    const interrupted = new Set<string>();
    adapter.run = (argumentsList, outputMode) => {
      const call = argumentsList[0] === "create" ? "create" : argumentsList[1] === "rename" && argumentsList[3] === "teamclaude" ? "rename" : undefined;
      if (call === undefined || interrupted.has(call)) return run(argumentsList, outputMode);
      interrupted.add(call);
      process.emit("SIGINT");
      return Promise.resolve({ exitCode: 130, stdout: "" });
    };
  }, /could not create/u],
];

for (const [label, arrange, message] of failures) {
  void test(`update puts the old TeamClaude back when ${label}`, async (t) => {
    const gateway = await movable(t);
    const changes = await arrange(gateway);
    assert.equal(await gateway.update(changes ?? {}), 1);
    assert.match(gateway.output.join("\n"), message);
    assert.deepEqual(serving(gateway), oldBack(gateway), gateway.output.join("\n"));
    assert.equal(gateway.adapter.draining.size, 0);
    assert.equal((await gateway.saved()).move, undefined);
    assert.equal(gateway.adapter.volumes.has("teamclaude-data"), true);
    assert.equal(gateway.output.join("\n").includes("private-account"), false);
  });
}

/** Containers that exist and still refuse requests. */
const refusing = ({ adapter }: Movable) => [...adapter.containers.values()].filter((entry) => adapter.draining.has(entry.containerId)).map((entry) => entry.name);

/** The engine and record as they stood before each Docker call: what a kill at that point leaves behind. */
async function killPoints(gateway: Movable, changes: () => void) {
  changes();
  const { adapter, paths } = gateway;
  const run = adapter.run.bind(adapter);
  const points: { step: string; call: string; record: string; containers: FakeContainer[]; draining: string[] }[] = [];
  adapter.run = async (argumentsList, outputMode) => {
    const record = await readFile(paths.recordPath, "utf8");
    const step = (await gateway.saved()).move?.step;
    const take = (when: string) => { if (step !== undefined) points.push({ step, call: `${when} ${argumentsList.slice(0, 2).join(" ")}`, record, containers: structuredClone([...adapter.containers.values()]), draining: [...adapter.draining] }); };
    take("before");
    const result = await run(argumentsList, outputMode);
    take("after");
    return result;
  };
  await gateway.update();
  adapter.run = run;
  assert.notEqual(points.length, 0, gateway.output.join("\n"));
  return points;
}

async function restore(gateway: Movable, point: Awaited<ReturnType<typeof killPoints>>[number]) {
  const { adapter, paths } = gateway;
  await writeFile(paths.recordPath, point.record);
  adapter.containers.clear();
  for (const container of structuredClone(point.containers)) adapter.containers.set(container.name, container);
  adapter.draining.clear();
  for (const id of point.draining) adapter.draining.add(id);
}

for (const [label, broken, steps] of [
  ["on the way forward", false, ["draining", "stopping", "renaming", "creating", "starting", "accepted"]],
  ["on the way back", true, ["draining", "stopping", "renaming", "creating", "starting", "returning"]],
] as const) {
  for (const [holds, accounts] of [["accounts", MOVE_ACCOUNTS], ["only the placeholder", [PLACEHOLDER]]] as const) void test(`an update of a TeamClaude with ${holds}, killed ${label}, is finished by the next one, from every saved step`, async (t) => {
    const gateway = await movable(t);
    gateway.adapter.accountsOf = () => accounts;
    const health = (id: string) => broken && id === newServerId ? "unhealthy" : undefined;
    const points = await killPoints(gateway, () => { gateway.adapter.healthOf = health; });
    assert.deepEqual([...new Set(points.map((point) => point.step))], steps);
    for (const point of points) {
      await restore(gateway, point);
      const at = `${point.step}, ${point.call}`;
      const code = await gateway.update({}, ["update"]);
      const moved = gateway.adapter.containers.get("teamclaude")?.containerId === newServerId;
      assert.deepEqual(serving(gateway), moved ? newServing : oldBack(gateway), `${at}\n${gateway.output.join("\n")}`);
      assert.equal(code, moved ? 0 : 1, at);
      assert.deepEqual(refusing(gateway), [], at);
      assert.equal((await gateway.saved()).move, undefined, at);
    }
  });
}

void test("an old server whose account failed during the update is put back, and the update is closed", async (t) => {
  const gateway = await movable(t);
  const { adapter, paths } = gateway;
  let failed = false;
  adapter.accountsOf = (id) => {
    if (id === newServerId) { failed = true; return MOVE_ACCOUNTS.slice(1); }
    return failed ? [{ name: "private-account-one", status: "error" }, MOVE_ACCOUNTS[1]!] : MOVE_ACCOUNTS;
  };
  assert.equal(await gateway.update(), 1);
  assert.deepEqual(serving(gateway), oldBack(gateway), gateway.output.join("\n"));
  assert.equal(gateway.output.at(-1), "Check the accounts with: cairn model-gateway login");
  assert.equal((await gateway.saved()).move, undefined);
  const record = await readInstallRecord(paths.recordPath, []);
  assert.equal(await checkModelGatewayResources({ adapter, record, balancers: ["claude"], stateDirectory: paths.cairnState }), undefined);
});

void test("a record that cannot be written once the old server is stopped still leaves it running", async (t) => {
  const gateway = await movable(t);
  const { adapter, paths } = gateway;
  let failing = false;
  const run = adapter.run.bind(adapter);
  adapter.run = (argumentsList, outputMode) => {
    if (argumentsList[1] === "stop") failing = true;
    return run(argumentsList, outputMode);
  };
  const refused = refusePublication(paths.recordPath, "confirmed-refused");
  const writeOperations = { ...nodeConfigWriteOperations,
    commitReplacing: (...commit: Parameters<typeof nodeConfigWriteOperations.commitReplacing>) => (failing ? refused : nodeConfigWriteOperations).commitReplacing(...commit) };
  assert.equal(await gateway.update({ writeOperations }), 1);
  assert.deepEqual(serving(gateway), oldBack(gateway), gateway.output.join("\n"));
  assert.equal((await gateway.saved()).move?.step, "stopping");
  // The next update finds it running and closes the record.
  assert.equal(await gateway.update(), 1);
  assert.equal((await gateway.saved()).move, undefined);
});

void test("while an update is open, install and setup leave TeamClaude alone and uninstall removes both containers", async (t) => {
  const gateway = await movable(t);
  const points = await killPoints(gateway, () => undefined);
  const { adapter, directory, paths } = gateway;
  await restore(gateway, points.find((point) => point.step === "starting" && point.call === "before container start")!);
  const record = await readInstallRecord(paths.recordPath, []);
  const open = "A TeamClaude update is not finished. Run: cairn model-gateway update";
  adapter.calls.length = 0;
  const output: string[] = [];
  assert.equal(await installModelGatewayProduction({ adapter, record, stateDirectory: paths.cairnState, platform: "darwin", rerunCommand: "unused",
    persist: () => Promise.resolve(), print: (line) => output.push(line) }), open);
  assert.equal(await checkModelGatewayResources({ adapter, record, balancers: ["claude"], stateDirectory: paths.cairnState }), open);
  assert.deepEqual(await inspectGatewayBalancer({ adapter, record, stateDirectory: paths.cairnState, balancer: "claude", signal: new AbortController().signal }),
    { state: "conflicting", reason: open });
  assert.deepEqual([adapter.calls, output.includes("Gateway sign-in complete.")], [[], false]);
  await removeGateway(record.modelGateway, adapter, () => undefined, []);
  assert.deepEqual([adapter.containers.size, adapter.volumes.has("teamclaude-data")], [0, false], directory);

  await restore(gateway, points.find((point) => point.step === "accepted")!);
  const accepted = await readInstallRecord(paths.recordPath, []);
  assert.equal(await install(adapter, paths.cairnState, accepted, []), undefined);
});

/** Writes fail for good once the saved record is at `step`. */
function writesFailFrom(gateway: Movable, step: string): Partial<GatewayUpdateContext> {
  const refused = refusePublication(gateway.paths.recordPath, "confirmed-refused");
  return { writeOperations: { ...nodeConfigWriteOperations, commitReplacing: async (...commit) => {
    const reached = (await gateway.saved()).move?.step === step;
    await (reached ? refused : nodeConfigWriteOperations).commitReplacing(...commit);
  } } };
}

for (const step of ["creating", "starting", "returning"]) {
  void test(`with no write possible after ${step} is saved, the old server runs`, async (t) => {
    const gateway = await movable(t);
    gateway.adapter.healthOf = (id) => id === newServerId ? "unhealthy" : undefined;
    assert.equal(await gateway.update(writesFailFrom(gateway, step)), 1);
    assert.deepEqual(serving(gateway), oldBack(gateway), gateway.output.join("\n"));
    // The next run, still unable to write, keeps it running and does not write "returning" again.
    const before = gateway.output.length;
    assert.equal(await gateway.update(writesFailFrom(gateway, step)), 1);
    // One refused write to close the record, and one more only if "returning" still had to be saved.
    assert.equal(gateway.output.slice(before).filter((line) => line.startsWith("confirmed-refused")).length, step === "returning" ? 1 : 2, gateway.output.join("\n"));
    assert.deepEqual(serving(gateway), oldBack(gateway), gateway.output.join("\n"));
  });
}

void test("a write of accepted that landed but was reported as failed never leaves both containers gone", async (t) => {
  const gateway = await movable(t);
  let failing = false;
  const writeOperations = { ...nodeConfigWriteOperations, commitReplacing: async (...commit: Parameters<typeof nodeConfigWriteOperations.commitReplacing>) => {
    const refused = refusePublication(gateway.paths.recordPath, "confirmed-refused");
    if (failing) return refused.commitReplacing(...commit);
    await nodeConfigWriteOperations.commitReplacing(...commit);
    if ((await gateway.saved()).move?.step === "accepted") {
      failing = true;
      throw new ConfigPublicationError("confirmed-refused", "the write was reported as failed");
    }
  } };
  assert.equal(await gateway.update({ writeOperations }), 1);
  assert.equal(await gateway.update(), 0, gateway.output.join("\n"));
  assert.deepEqual(serving(gateway), newServing);
});

void test("an old container removed by hand leaves the new one kept, and it is checked", async (t) => {
  const gateway = await movable(t);
  const points = await killPoints(gateway, () => undefined);
  const { adapter } = gateway;
  await restore(gateway, points.find((point) => point.step === "starting" && point.call === "after container start")!);
  adapter.containers.delete("teamclaude-previous");
  adapter.accountsOf = () => MOVE_ACCOUNTS.slice(1);
  assert.equal(await gateway.update(), 1);
  assert.deepEqual(serving(gateway), newServing, gateway.output.join("\n"));
  assert.deepEqual(gateway.output.slice(-3), ["The old TeamClaude container is gone; the new one was kept.",
    "A TeamClaude account is missing or changed.", "Check the accounts with: cairn model-gateway login"]);
  assert.equal((await gateway.saved()).move, undefined);
});

const bothGone: readonly [string, (gateway: Movable) => void][] = [
  ["before the way back", ({ adapter }) => { adapter.containers.clear(); }],
  ["while the new one is removed", ({ adapter }) => {
    adapter.containers.get("teamclaude")!.running = false;
    const run = adapter.run.bind(adapter);
    adapter.run = (argumentsList, outputMode) => {
      if (argumentsList[1] === "rm") adapter.containers.delete("teamclaude-previous");
      return run(argumentsList, outputMode);
    };
  }],
];

for (const [when, lose] of bothGone) {
  void test(`with both containers gone ${when}, a sign-in makes TeamClaude again on the same volume`, async (t) => {
    const gateway = await movable(t);
    const points = await killPoints(gateway, () => undefined);
    const { adapter, context, output } = gateway;
    await restore(gateway, points.find((point) => point.step === "starting" && point.call === "after container start")!);
    adapter.volumes.add("teamclaude-data");
    lose(gateway);
    assert.equal(await gateway.update(), 1);
    assert.equal(output.at(-1), "Both TeamClaude containers are gone. Run: cairn model-gateway login", output.join("\n"));
    assert.equal(await runModelGatewayLoginCommand(["login"], { adapter, environment: context.environment, platform: "darwin",
      print: context.print, loginPrompt: () => Promise.resolve("yes") }), 0, output.join("\n"));
    assert.deepEqual([...adapter.containers.values()].map((entry) => [entry.name, entry.image, entry.volume]),
      [["teamclaude", current(), "teamclaude-data"]]);
    const record = await gateway.saved();
    assert.equal(record.move, undefined);
    await removeGateway(record, adapter, () => undefined, []);
    assert.deepEqual([adapter.containers.size, adapter.volumes.has("teamclaude-data")], [0, false]);
  });
}

void test("each key probe has its own time limit", async (t) => {
  const gateway = await movable(t);
  const probeKey: GatewayUpdateContext["probeKey"] = async (_port, key, milliseconds) => {
    if (key === "fixture-key") return milliseconds > 1_000 ? "accepted" : "unknown";
    await gateway.context.clock!.wait(milliseconds - 1, new AbortController().signal);
    return "rejected";
  };
  assert.equal(await gateway.update({ probeKey }), 0, gateway.output.join("\n"));
});

void test("update says when this machine has no key to check", async (t) => {
  const gateway = await movable(t);
  await rm(clientKeyPath(gateway.paths.cairnState));
  assert.equal(await gateway.update(), 0, gateway.output.join("\n"));
  assert.ok(gateway.output.includes("This machine's key was not checked."), gateway.output.join("\n"));
});

void test("a Windows Docker check that hangs ends with the call that started it", async () => {
  const limit = new AbortController();
  const adapter = createModelGatewayDockerAdapter("win32", (_program, _argumentsList, _outputMode, signal) => new Promise((resolve) => {
    const end = () => resolve({ exitCode: 1, stdout: "" });
    if (signal === undefined) return resolve({ exitCode: 0, stdout: "1" });
    if (signal.aborted) return end();
    signal.addEventListener("abort", end);
    limit.abort();
  }));
  await assert.rejects(adapter.run(["container", "ls"], "capture", limit.signal), /missing or unreachable/u);
  assert.equal(limit.signal.aborted, true);
});

void test("a Docker call that hangs counts as failed, and the old server is put back", async (t) => {
  const gateway = await movable(t);
  const { adapter } = gateway;
  const run = adapter.run.bind(adapter);
  let fire: (() => void) | undefined;
  let hung = false;
  adapter.run = (argumentsList, outputMode, signal?: AbortSignal) => {
    if (hung || argumentsList[1] !== "rename") return run(argumentsList, outputMode);
    hung = true;
    // With no limit on the call, it goes through and the update succeeds.
    if (fire === undefined) return run(argumentsList, outputMode);
    const limit = fire;
    return new Promise((resolve) => {
      signal?.addEventListener("abort", () => resolve({ exitCode: 1, stdout: "" }));
      limit();
    });
  };
  const clock = { ...gateway.context.clock!, schedule: (callback: () => void) => { fire = callback; return () => undefined; } };
  assert.equal(await gateway.update({ clock }), 1);
  assert.deepEqual(serving(gateway), oldBack(gateway), gateway.output.join("\n"));
});

void test("a pending move saves no account name, and a removed login helper leaves the record", async (t) => {
  const gateway = await movable(t);
  const { adapter, paths, record } = gateway;
  const helper = { ...expectedContainer("teamclaude-login", TEAMCLAUDE_IMAGE, "teamclaude-data", "/data", []), containerId: fakeContainerId("teamclaude-login") };
  adapter.containers.set(helper.name, helper);
  record.modelGateway = { ...record.modelGateway!, resources: [...record.modelGateway!.resources,
    { kind: "container", name: helper.name, image: helper.image, volume: helper.volume, ports: [], containerId: helper.containerId, created: true }] };
  await writeInstallRecord(paths.recordPath, record);
  const points = await killPoints(gateway, () => undefined);
  assert.equal(points.some((point) => point.record.includes("private-account") || point.record.includes("teamclaude-login")), false);
});

void test("the uninstall preview of an open update matches what the removal does, at every saved step", async (t) => {
  const gateway = await movable(t);
  const points = await killPoints(gateway, () => undefined);
  for (const point of points) {
    await restore(gateway, point);
    gateway.adapter.volumes.add("teamclaude-data");
    const record = await gateway.saved();
    const preview = await previewGateway(record, gateway.adapter);
    const removal: string[] = [];
    await removeGateway(record, gateway.adapter, (line) => removal.push(line), []);
    assert.deepEqual(preview.map((line) => line.replace(/^Would remove/u, "Removed")).sort(), removal.sort(), `${point.step}, ${point.call}`);
  }
});

void test("an uninstall with Docker down names both containers of an open update", async (t) => {
  const gateway = await movable(t);
  const points = await killPoints(gateway, () => undefined);
  await restore(gateway, points.find((point) => point.step === "starting")!);
  const record = await gateway.saved();
  gateway.adapter.run = () => Promise.resolve({ exitCode: 1, stdout: "", stderr: "Cannot connect to the Docker daemon. Is the docker daemon running?" });
  const lines: string[] = [];
  await removeGateway(record, gateway.adapter, (line) => lines.push(line), []);
  for (const name of ["teamclaude-previous", gateway.server.containerId, newServerId]) {
    assert.ok(lines.includes(`Left Docker container ${name}: server unreachable.`), lines.join("\n"));
  }
});

/** A later release: today's pin moves to the earlier list and another takes its place. */
function shipNewPin(t: TestContext, kind: "gemini") {
  const table = MODEL_GATEWAY_IMAGES[kind] as { reference: string; repoDigest: string; earlier: Array<{ reference: string; repoDigest: string; keys: boolean }> };
  const { reference, repoDigest } = table;
  const listed = [...table.earlier];
  table.earlier.push({ reference, repoDigest, keys: true });
  const repository = reference.split(":")[0]!;
  Object.assign(table, { reference: `${repository}:9.0.0`, repoDigest: `${repository}@sha256:${"f".repeat(64)}` });
  t.after(() => { Object.assign(table, { reference, repoDigest }); table.earlier.splice(0, Infinity, ...listed); });
  return repoDigest;
}

/** Fails Gemini's create before Docker makes anything. */
function refusingGeminiCreate(adapter: ModelGatewayDockerAdapter): ModelGatewayDockerAdapter {
  return Object.create(adapter, { run: { value: (...args: Parameters<ModelGatewayDockerAdapter["run"]>) =>
    ["create", "run"].includes(args[0][0]!) && args[0][args[0].indexOf("--name") + 1] === "cliproxyapi"
      ? Promise.resolve({ exitCode: 1, stdout: "" }) : adapter.run(...args) } }) as ModelGatewayDockerAdapter;
}

void test("an uninstall after a failed recreation removes the volume Cairn created", async (t) => withTemporaryDirectory(async (directory) => {
  const { pin, adapter, record } = earlierTeamClaude(t, directory);
  adapter.containers.clear();
  adapter.caFileExists = true;
  failDocker(adapter, serverCreate);
  assert.match(await install(adapter, directory, record, []) ?? "", /could not create container/u);
  assert.deepEqual(record.modelGateway?.missingImages, { claude: pin.reference });
  const problems: string[] = [];
  await removeGateway(record.modelGateway, adapter, () => undefined, problems);
  assert.deepEqual([adapter.volumes.has("teamclaude-data"), problems], [false, []]);
}));

void test("a missing server is made on its saved version, not a login helper's, and saving it ends that version", async (t) => withTemporaryDirectory(async (directory) => {
  const { pin, adapter, record } = earlierTeamClaude(t, directory);
  adapter.containers.clear();
  adapter.caFileExists = true;
  const volume = record.modelGateway!.resources.filter((entry) => entry.kind === "volume");
  record.modelGateway = { ...record.modelGateway!, missingImages: { claude: pin.reference }, resources: [...volume,
    { kind: "container", name: "teamclaude-login", image: TEAMCLAUDE_IMAGE, volume: "teamclaude-data", ports: [], containerId: fakeContainerId("teamclaude-login"), created: true }] };
  // What the first write naming the server holds: a later failure must find the saved version already ended.
  let first: Readonly<{ image: string; missingImages: unknown }> | undefined;
  assert.equal(await memberRerun(adapter, record, directory, { persist: () => {
    const server = record.modelGateway?.resources.find((entry) => entry.kind === "container" && entry.name === "teamclaude");
    if (server?.kind === "container") first ??= { image: server.image, missingImages: record.modelGateway?.missingImages };
    return Promise.resolve();
  } }), undefined);
  assert.deepEqual(first, { image: pin.reference, missingImages: undefined });
}));

void test("a Gemini replacement on an earlier version with a lost create reply is removed when Gemini is deselected", async (t) => withTemporaryDirectory(async (directory) => {
  const { adapter, docker, saved, run, geminiEntries } = await geminiGateway(directory);
  const earlier = shipNewPin(t, "gemini");
  docker.containers.delete("cliproxyapi");
  assert.match(await run(undefined, { adapter: losingCreateReply(adapter, "cliproxyapi") }) ?? "", /could not create container/u);
  assert.equal(docker.containers.get("cliproxyapi")?.image, earlier);
  assert.deepEqual([(await saved()).modelGateway?.missingImages, await geminiEntries()], [{ gemini: earlier }, ["volume"]]);
  assert.equal(await run(["claude", "codex"], { removeGemini: true }), undefined);
  assert.deepEqual([docker.containers.has("cliproxyapi"), docker.volumes.has("cliproxyapi-data"), await geminiEntries(), (await saved()).modelGateway?.missingImages],
    [false, false, [], undefined]);
}));

void test("a missing Gemini on the current pin is made on the same version after a pin change", async (t) => withTemporaryDirectory(async (directory) => {
  const { adapter, docker, saved, run } = await geminiGateway(directory);
  docker.containers.delete("cliproxyapi");
  assert.match(await run(undefined, { adapter: refusingGeminiCreate(adapter) }) ?? "", /could not create container/u);
  assert.equal(docker.containers.has("cliproxyapi"), false);
  const earlier = shipNewPin(t, "gemini");
  assert.equal(await run(), undefined);
  assert.equal(docker.containers.get("cliproxyapi")?.image, earlier);
  assert.equal((await saved()).modelGateway?.missingImages, undefined);
}));

void test("taking Gemini out after a failed recreation drops its saved version", async () => {
  for (const volumeRecorded of [true, false]) await withTemporaryDirectory(async (directory) => {
    const { adapter, docker, recordPath, saved, run, geminiEntries } = await geminiGateway(directory);
    docker.containers.delete("cliproxyapi");
    assert.match(await run(undefined, { adapter: refusingGeminiCreate(adapter) }) ?? "", /could not create container/u);
    const record = await saved();
    assert.deepEqual(record.modelGateway?.missingImages, { gemini: MODEL_GATEWAY_IMAGES.gemini.repoDigest });
    if (!volumeRecorded) {
      docker.volumes.delete("cliproxyapi-data");
      record.modelGateway = { ...record.modelGateway, resources: record.modelGateway.resources.filter((entry) => entry.name !== "cliproxyapi-data") };
      await writeInstallRecord(recordPath, record);
    }
    assert.equal(await run(["claude", "codex"], { removeGemini: true }), undefined);
    assert.deepEqual([await geminiEntries(), (await saved()).modelGateway?.missingImages], [[], undefined], `volume recorded: ${volumeRecorded}`);
  });
});

void test("a record's missing images are checked for shape only", () => {
  const record = { publicCaPath: "/state/ca.pem", resources: [{ kind: "volume", name: "codex-lb-data", created: true }] };
  for (const missingImages of [{}, { codex: "unlisted/codex-lb:9" }]) assert.equal(validModelGatewayRecord({ ...record, missingImages }), true, JSON.stringify(missingImages));
  for (const missingImages of [null, [], "codex-lb:9", { other: "codex-lb:9" }, { codex: "" }, { codex: 9 }, { codex: "codex lb" }]) {
    assert.equal(validModelGatewayRecord({ ...record, missingImages }), false, JSON.stringify(missingImages));
  }
});

type HostRun = Readonly<{ adapter: FakeDockerAdapter; record: InstallRecord; directory: string }>;
/** A host install that may ask nobody: every question is counted and refused. */
function unaskedInstall({ adapter, record, directory }: HostRun, options: Partial<Parameters<typeof installModelGatewayProduction>[0]> = {}) {
  const output: string[] = [], questions: string[] = [], opened: string[] = [];
  const refuse = (question: string) => () => { questions.push(question); return Promise.reject(new Error("asked")); };
  const run = () => installModelGatewayProduction({ adapter, record, stateDirectory: directory, platform: "darwin", rerunCommand: "cairn install", askForSignIn: false, stdoutIsTerminal: true,
    clock: new SteppedAdmissionClock(), persist: () => Promise.resolve(), print: (line) => { output.push(line); }, dashboardBrowser: recordingBrowser(opened, true),
    dashboardSessionTransport: () => Promise.resolve(adapter.sessionReads.shift() ?? adapter.sessionState).then((state) => { if (state instanceof Error) throw state; return state; }),
    confirmTeamClaudeCompany: refuse("company"), confirmTeamClaudeLogin: refuse("claude"), confirmCodexLogin: refuse("codex"), confirmExistingCodexLogin: refuse("codex again"),
    loginPrompt: refuse("terminal"), readCode: refuse("code"), ...options });
  return { run, output, asked: () => [...questions, ...opened] };
}
const containerChanges = (adapter: FakeDockerAdapter) => adapter.calls.map(({ argumentsList }) => argumentsList)
  .filter(([command, verb]) => command === "create" || command === "container" && ["start", "stop", "rm", "update"].includes(verb!));

void test("CAI-6886 a host install that may ask nobody makes every gateway ready without an account, and a rerun changes nothing", async () => withTemporaryDirectory(async (directory) => {
  const { adapter, docker } = fakeGemini("darwin");
  docker.accountFileExists = false;
  docker.codexPresence = { exitCode: 0, stdout: "0\n" };
  const record = emptyRecord();
  const host = unaskedInstall({ adapter: docker, record, directory }, { adapter, balancers: ["claude", "codex", "gemini"] });
  assert.equal(await host.run(), undefined);
  assert.deepEqual(["teamclaude", "codex-lb", "cliproxyapi", "teamclaude-login"].map((name) => docker.containers.get(name)?.running), [true, true, true, undefined]);
  assert.deepEqual([accountRows(docker), record.modelGateway?.unfinished], [[PLACEHOLDER_ROW], undefined]);
  assert.equal(await readFile(teamClaudeCaPath(directory), "utf8"), PUBLIC_CA_FIXTURE);
  assert.deepEqual([...docker.codexPasswords.keys()].sort(), ["admin", "guest", "operator"]);
  assert.deepEqual(host.output.slice(-2), ["Gateways running. Add accounts with: cairn model-gateway login", "Add a Gemini key with: cairn model-gateway login gemini"]);
  docker.calls.length = 0;
  const before = structuredClone(record);
  assert.equal(await host.run(), undefined);
  assert.deepEqual([containerChanges(docker), record, host.asked()], [[], before, []]);
}));

const TEAMCLAUDE_UP = "TeamClaude is running.", TEAMCLAUDE_ACCOUNTLESS = "TeamClaude is running without a Claude account.", TEAMCLAUDE_UNREAD = "TeamClaude is running. Its accounts could not be checked.";
for (const { label, change, line = TEAMCLAUDE_UP } of ([
  { label: "a rejected Claude account", change: ({ adapter }) => { adapter.teamClaudeStatus = TEAMCLAUDE_REJECTED_STATUS; } },
  { label: "a Claude account that cannot be read", line: TEAMCLAUDE_UNREAD, change: ({ adapter }) => { adapter.accountConfig = "not readable"; } },
  { label: "a Claude row that cannot sign in", line: TEAMCLAUDE_ACCOUNTLESS, change: ({ adapter }) => { adapter.accountConfig = JSON.stringify({ accounts: [{ name: "old", type: "apikey" }] }); } },
  { label: "an owner's TeamClaude without a usable account", line: TEAMCLAUDE_ACCOUNTLESS, change: ({ adapter, record }) => {
    adapter.accountConfig = JSON.stringify({ accounts: [{ name: "old", type: "apikey" }] });
    record.modelGateway = { ...record.modelGateway!, resources: record.modelGateway!.resources.map((entry) => entry.name === "teamclaude" ? { ...entry, created: false } : entry) };
  } },
  { label: "a codex-lb without an account", change: ({ adapter }) => { adapter.codexPresence = { exitCode: 0, stdout: "0\n" }; } },
  { label: "a codex-lb whose accounts cannot be read", change: ({ adapter }) => { adapter.codexPresence = new Error("unreadable"); } },
  { label: "a codex-lb sign-in that nobody confirmed", change: ({ record }) => { delete (record.modelGateway as { codexOnboarding?: unknown }).codexOnboarding; } },
] satisfies readonly { label: string; line?: string; change: (host: HostRun) => void }[] as readonly { label: string; line?: string; change: (host: HostRun) => void }[])) void test(`CAI-6886 ${label} neither stops nor changes a host install, and its check passes`, async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  const record = emptyRecord();
  assert.equal(await install(adapter, directory, record, []), undefined);
  change({ adapter, record, directory });
  const { accountConfig } = adapter;
  adapter.calls.length = 0;
  const host = unaskedInstall({ adapter, record, directory });
  assert.equal(await checkModelGatewayResources({ adapter, record, stateDirectory: directory, askForSignIn: false }), undefined);
  assert.equal(await host.run(), undefined);
  assert.deepEqual([containerChanges(adapter), adapter.accountConfig, host.asked()], [[], accountConfig, []]);
  assert.deepEqual(host.output.filter((entry) => entry.startsWith("TeamClaude is ")), [line]);
  assert.equal(host.output.at(-1), "Gateways running. Add accounts with: cairn model-gateway login");
}));

for (const { label, state } of [
  { label: "before a password exists", state: { bootstrapRequired: true, localPasswordConfigured: false } },
  { label: "with passwords turned off", state: { bootstrapRequired: false, localPasswordConfigured: false } },
]) void test(`CAI-6886 an owner's codex-lb ${label} is ready once it answers, and unfinished while it does not`, async () => withTemporaryDirectory(async (directory) => {
  const adapter = ownersCodexLb();
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["codex"] };
  adapter.containers.get("codex-lb")!.running = false;
  adapter.sessionState = new Error("not listening");
  const host = unaskedInstall({ adapter, record, directory }, { balancers: ["codex"] });
  assert.equal(await host.run(), "codex-lb is not ready. Run again: cairn install");
  assert.deepEqual(record.modelGateway?.unfinished, ["codex"]);
  adapter.sessionState = state;
  adapter.sessionReads = [new Error("not listening")];
  assert.equal(await host.run(), undefined);
  assert.deepEqual([record.modelGateway?.unfinished, record.modelGateway?.codexOnboarding, host.asked()], [undefined, undefined, []]);
}));

void test("CAI-6886 a TeamClaude that cannot run without an account is judged by its health, and the message names the sign-in", async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  adapter.volumes.add("teamclaude-data");
  adapter.accountConfig = JSON.stringify({ accounts: [] });
  adapter.healthInspectOutput = "false|starting";
  const host = unaskedInstall({ adapter, record: { ...emptyRecord(), agentKinds: ["claude"] }, directory }, { balancers: ["claude"] });
  assert.equal(await host.run(), "TeamClaude server is not running. Sign in with: cairn model-gateway login");
  assert.deepEqual([accountRows(adapter), host.asked()], [[], []]);
}));

for (const version of ["the current", "an earlier"] as const) for (const seen of ["at the first look", "only at the second look"] as const)
void test(`CAI-6886 a crash loop on ${version} version seen ${seen} is repaired without a question`, async (testContext) => withTemporaryDirectory(async (directory) => {
  const { adapter, server, record } = earlierTeamClaude(testContext, directory);
  if (version === "the current") {
    server.image = TEAMCLAUDE_IMAGE;
    record.modelGateway = { ...record.modelGateway!, resources: record.modelGateway!.resources.map((entry) => entry.kind === "container" ? { ...entry, image: TEAMCLAUDE_IMAGE } : entry) };
  }
  adapter.accountFileExists = false;
  server.restarting = seen === "at the first look";
  const run = adapter.run.bind(adapter);
  let looping = true;
  adapter.run = (argumentsList, mode) => {
    if (argumentsList[1] === "start") looping = false;
    if (!looping || argumentsList[0] !== "exec" || !argumentsList.includes(server.containerId)) return run(argumentsList, mode);
    server.restarting = true;
    return Promise.resolve({ exitCode: 1, stdout: "" });
  };
  const host = unaskedInstall({ adapter, record, directory }, { balancers: ["claude"] });
  assert.equal(await host.run(), undefined);
  assert.deepEqual([server.running, server.restarting, accountRows(adapter), host.asked()], [true, false, [PLACEHOLDER_ROW], []]);
}));

function leaveLoginContainer({ adapter, record }: HostRun, state: Readonly<{ running: boolean; status?: string }>): void {
  const containerId = fakeContainerId("teamclaude-login");
  adapter.containers.set("teamclaude-login", { ...adapter.containers.get("teamclaude")!, name: "teamclaude-login", containerId, restart: "no", ports: {}, effectivePorts: {},
    command: ["/bin/sleep", "infinity"], entrypoint: ["/usr/local/bin/docker-entrypoint.sh"], ...state });
  record.modelGateway = { ...record.modelGateway!, resources: [...record.modelGateway!.resources,
    { kind: "container", name: "teamclaude-login", image: TEAMCLAUDE_IMAGE, volume: "teamclaude-data", ports: [], containerId, created: true }] };
}

for (const helper of ["", ", also beside a left login container"]) void test(`CAI-6886 a stopped TeamClaude whose accounts cannot be told is started${helper}`, async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["claude"] };
  assert.equal(await install(adapter, directory, record, []), undefined);
  const server = adapter.containers.get("teamclaude")!;
  server.running = false;
  adapter.accountConfig = JSON.stringify({ accounts: [{ name: "imported", type: "oauth", importFrom: "elsewhere" }] });
  if (helper !== "") leaveLoginContainer({ adapter, record, directory }, { running: true });
  const host = unaskedInstall({ adapter, record, directory }, { balancers: ["claude"] });
  assert.equal(await host.run(), undefined);
  assert.deepEqual([server.running, adapter.containers.has("teamclaude-login"), host.asked()], [true, false, []]);
  assert.ok(host.output.includes(TEAMCLAUDE_UNREAD), host.output.join("\n"));
}));

void test("CAI-6940 an install waits until a TeamClaude it started is healthy, and does not wait for one that already is", async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["claude"] };
  assert.equal(await install(adapter, directory, record, []), undefined);
  let waited = 0;
  const healthPolling = { now: () => waited, wait: (milliseconds: number) => { waited += milliseconds; return Promise.resolve(); } };
  const start = async (...statuses: string[]) => {
    adapter.containers.get("teamclaude")!.running = false;
    adapter.healthStatuses = statuses; waited = 0;
    const host = unaskedInstall({ adapter, record, directory }, { balancers: ["claude"], healthPolling });
    return { problem: await host.run(), waited, last: host.output.at(-1) };
  };
  const running = "Gateways running. Add accounts with: cairn model-gateway login";
  assert.deepEqual(await start("starting", "starting", "healthy"), { problem: undefined, waited: 1_000, last: running });
  const again = unaskedInstall({ adapter, record, directory }, { balancers: ["claude"], healthPolling });
  assert.deepEqual([await again.run(), waited, again.output.at(-1)], [undefined, 1_000, running]);
  const failed = await start("starting", "unhealthy");
  assert.equal(failed.problem, "TeamClaude server is unhealthy.");
  assert.notEqual(failed.last, running);
}));

for (const status of ["dead", "removing"]) for (const asks of [false, true])
void test(`CAI-6731 a login container that Docker reports as ${status} does not end ${asks ? "a sign-in" : "a host install"}`, async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["claude"] };
  assert.equal(await install(adapter, directory, record, []), undefined);
  leaveLoginContainer({ adapter, record, directory }, { running: false, status });
  const run = adapter.run.bind(adapter);
  // Docker refuses to remove a container whose removal is under way.
  if (status === "removing") adapter.run = (argumentsList, mode) => argumentsList[1] === "rm" ? Promise.resolve({ exitCode: 1, stdout: "" }) : run(argumentsList, mode);
  const again = () => asks ? install(adapter, directory, record, []) : unaskedInstall({ adapter, record, directory }, { balancers: ["claude"] }).run();
  const left = () => [adapter.containers.has("teamclaude-login"), record.modelGateway?.resources.some(({ name }) => name === "teamclaude-login")];
  assert.equal(await again(), undefined);
  assert.deepEqual(left(), status === "removing" ? [true, true] : [false, false]);
  assert.equal(await again(), undefined, "The container in the record is still Cairn's.");
  adapter.containers.delete("teamclaude-login");
  assert.equal(await again(), undefined);
  assert.deepEqual(left(), [false, false]);
}));

void test("CAI-6886 a dead login container that Docker cannot remove ends the run with the command", async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["claude"] };
  assert.equal(await install(adapter, directory, record, []), undefined);
  leaveLoginContainer({ adapter, record, directory }, { running: false, status: "dead" });
  const run = adapter.run.bind(adapter);
  adapter.run = (argumentsList, mode) => argumentsList[1] === "rm" ? Promise.resolve({ exitCode: 1, stdout: "" }) : run(argumentsList, mode);
  assert.equal(await unaskedInstall({ adapter, record, directory }, { balancers: ["claude"] }).run(),
    "Docker could not remove container teamclaude-login. The volume with the accounts stays. Remove the container, then try again: docker container rm --force teamclaude-login");
  assert.ok(record.modelGateway?.resources.some(({ name }) => name === "teamclaude-login"));
}));

for (const running of [true, false]) void test(`CAI-6886 an owner's ${running ? "running" : "stopped"} TeamClaude with no account is left as it is`, async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["claude"] };
  assert.equal(await install(adapter, directory, record, []), undefined);
  record.modelGateway = { ...record.modelGateway!, resources: record.modelGateway!.resources.map((entry) => entry.name === "teamclaude" ? { ...entry, created: false } : entry) };
  const server = adapter.containers.get("teamclaude")!;
  Object.assign(server, { running, restart: "unless-stopped" });
  adapter.accountConfig = JSON.stringify({ accounts: [] });
  adapter.calls.length = 0;
  const host = unaskedInstall({ adapter, record, directory }, { balancers: ["claude"] });
  assert.equal(await host.run(), undefined);
  assert.deepEqual([accountRows(adapter), server.running, server.restart, containerChanges(adapter).filter(([, verb]) => verb !== "rm")], [[], running, "unless-stopped", []]);
  assert.equal(adapter.calls.some(({ argumentsList }) => argumentsList.some((word) => word.startsWith("cairn-teamclaude-prepare-"))), false);
  assert.deepEqual([record.modelGateway?.unfinished, host.output.at(-1)], [undefined, `Gateways ${running ? "running" : "installed"}. Add accounts with: cairn model-gateway login`]);
  assert.equal(host.output.includes("teamclaude is stopped. Start it with: docker container start teamclaude"), !running);
}));

void test("CAI-6886 a running gateway that this run did not check is not called running", async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  const record: InstallRecord = { ...emptyRecord(), agentKinds: ["claude", "codex"] };
  assert.equal(await unaskedInstall({ adapter, record, directory }, { balancers: ["claude"] }).run(), undefined);
  const host = unaskedInstall({ adapter, record, directory }, { balancers: ["claude", "codex"] });
  assert.equal(await host.run(), undefined);
  assert.ok(host.output.includes("Left Docker container teamclaude unchanged."));
  assert.equal(host.output.at(-1), "Gateways installed. Add accounts with: cairn model-gateway login");
}));

for (const kind of ["claude", "codex"] as const) void test(`CAI-6886 a ${kind} gateway on an earlier version is left alone when its account is missing`, async (testContext) => withTemporaryDirectory(async (directory) => {
  const { adapter, record } = kind === "claude" ? earlierTeamClaude(testContext, directory) : earlierCodex(testContext, directory, false);
  delete record.member;
  adapter.teamClaudeStatus = TEAMCLAUDE_REJECTED_STATUS;
  adapter.codexPresence = { exitCode: 0, stdout: "0\n" };
  // Working on it would wait for health and end here.
  adapter.healthStatus = "unhealthy";
  adapter.sessionState = new Error("not listening");
  const host = unaskedInstall({ adapter, record, directory }, { balancers: [kind] });
  assert.equal(await host.run(), undefined);
  assert.deepEqual([containerChanges(adapter), host.asked()], [[], []]);
  assert.equal(host.output.at(-1), "Gateways installed. Add accounts with: cairn model-gateway login");
}));

void test("CAI-6886 a stopped gateway on an earlier version stays stopped, and the last lines say how to start it", async (testContext) => withTemporaryDirectory(async (directory) => {
  const { adapter, server, record } = earlierTeamClaude(testContext, directory);
  server.running = false;
  const host = unaskedInstall({ adapter, record, directory }, { balancers: ["claude"] });
  assert.equal(await host.run(), undefined);
  assert.equal(server.running, false);
  assert.deepEqual(host.output.slice(-2), ["teamclaude is stopped. Start it with: docker container start teamclaude", "Gateways installed. Add accounts with: cairn model-gateway login"]);
}));

for (const [status, reason] of [
  ["removing", "Docker is still removing container codex-lb. The volume with the accounts stays. Try again in a moment."],
  ["dead", "Docker could not remove container codex-lb. The volume with the accounts stays. Remove the container, then try again: docker container rm --force codex-lb"],
] as const) void test(`CAI-6731 a container that Docker reports as ${status} is not installed`, async () => withTemporaryDirectory(async (directory) => {
  const adapter = new FakeDockerAdapter();
  const record = emptyRecord();
  assert.equal(await install(adapter, directory, record, []), undefined);
  Object.assign(adapter.containers.get("codex-lb")!, { running: false, status });
  adapter.calls.length = 0;
  const host = unaskedInstall({ adapter, record, directory });
  assert.equal(await host.run(), reason);
  assert.deepEqual(containerChanges(adapter), []);
}));

async function hostInstallAsksNothing(testContext: TestContext): Promise<void> {
  const root = await privateTempDirectory(join(await realpath(tmpdir()), "cairn-gateway-callers-"));
  testContext.after(() => rm(root, { recursive: true, force: true }));
  const adapter = new FakeDockerAdapter();
  adapter.accountFileExists = false;
  const output: string[] = [];
  const fixture = await prepareHostFixture({ platform: fixtureInstallPlatform, repositoryRoot: join(root, "release"), runningNodeVersion: "v22.23.4", docker: adapter,
    environment: { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") },
    host: { deferLauncher: true, modelRelayDigest: () => "a".repeat(64), tunnelStrays: () => Promise.resolve({ outcomes: [], reported: [] }) } });
  await writeFile(join(fixture.context.repositoryRoot, ".nvmrc"), "22.23.4\n");
  const outcome = await runInstall({ role: "host", nodeId: "host", overwrite: true, browserOrigin: ["https://browser", "example", "test"].join("."),
    uplinkHostname: ["uplink", "example", "test"].join("."), reviewResearchHost: "host", modelGateway: true, modelGatewayMachine: "host", modelGatewayKinds: ["claude"],
    relayHostname: ["relay", "example", "test"].join(".") }, { ...fixture.context, print: (line) => { output.push(line); },
    modelGatewayRuntime: { portProblem: () => Promise.resolve(undefined), createPrivateDirectories: recordingPrivateDirectories([]) } });
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.deepEqual([output.at(-1), adapter.containers.get("teamclaude")?.running], ["Gateways running. Add accounts with: cairn model-gateway login", true]);
}

void test("a rerun on a gateway with only a paid key, or only the placeholder, leaves the server running", async (testContext) => {
  const paid = PAID_LOGIN_ROW;
  const company = { ...paid, apiKey: "fixture-company-credential", upstream: "http://127.0.0.1:4141" };
  const subscription = { name: "fixture-subscription", type: "oauth", accessToken: SECRET_SENTINEL };
  for (const { label, accounts, offersSignIn, keepsRunning, owned, stopped } of [
    { label: "none", accounts: [], offersSignIn: true, keepsRunning: true, owned: true },
    { label: "placeholder", accounts: [PLACEHOLDER_ROW], offersSignIn: true, keepsRunning: true, owned: true },
    { label: "paid key", accounts: [paid], offersSignIn: true, keepsRunning: true, owned: true },
    { label: "paid key and placeholder", accounts: [paid, PLACEHOLDER_ROW], offersSignIn: true, keepsRunning: true, owned: true },
    { label: "paid key on a stopped unowned server", accounts: [paid], offersSignIn: false, keepsRunning: true, owned: false, stopped: true },
    { label: "paid key on an unowned server", accounts: [paid], offersSignIn: false, keepsRunning: true, owned: false },
    { label: "switched-off company account", accounts: [company], offersSignIn: false, keepsRunning: true, owned: true },
    { label: "subscription", accounts: [subscription], offersSignIn: false, keepsRunning: true, owned: true },
  ]) await testContext.test(label, async () => withTemporaryDirectory(async directory => {
    const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
    const paths = resolveHostInstallPaths(environment, "");
    const gateway = expectedContainer(MODEL_GATEWAY_CONTAINER_NAMES.claude, TEAMCLAUDE_IMAGE, "teamclaude-data", "/data", [{ hostPort: 3456, containerPort: 3456 }]);
    const adapter = Object.assign(new FakeDockerAdapter(), { accountConfig: JSON.stringify({ accounts }) });
    adapter.containers.set(gateway.name, gateway);
    adapter.volumes.add(gateway.volume);
    const record: InstallRecord = { ...emptyRecord(), modelGateway: { balancers: ["claude"], publicCaPath: teamClaudeCaPath(paths.cairnState),
      resources: [{ kind: "volume", name: gateway.volume, created: owned },
        { kind: "container", name: gateway.name, image: gateway.image, volume: gateway.volume, ports: [3456], containerId: gateway.containerId, created: owned }] } };
    await writeInstallRecord(paths.recordPath, record);
    const output: string[] = [];
    const print = (line: string) => { output.push(line); };
    let offeredWhileRunning: boolean | undefined;
    const login = (confirmTeamClaudeLogin: () => Promise<boolean>) => runModelGatewayLoginCommand(["login"],
      { adapter, environment, platform: "darwin", print, loginPrompt: () => Promise.resolve("no"), confirmTeamClaudeLogin });
    const exit = await login(() => {
      offeredWhileRunning = gateway.running;
      return Promise.resolve(false);
    });
    assert.equal(offeredWhileRunning, offersSignIn ? keepsRunning : undefined);
    assert.equal(exit, offersSignIn ? 1 : 0);
    if (!owned) {
      let companyOffered = false;
      await installModelGatewayProduction({ adapter, record, balancers: ["claude"], stateDirectory: paths.cairnState, platform: "darwin",
        askForSignIn: true, rerunCommand: "unused", persist: () => Promise.resolve(), print,
        confirmTeamClaudeCompany: () => { companyOffered = true; return Promise.resolve(false); } });
      assert.equal(companyOffered, true, "company sign-in is still offered");
      assert.ok(output.includes("Sign in to Claude inside your TeamClaude server."));
      assert.equal((await readInstallRecord(paths.recordPath, [])).modelGateway?.unfinished, undefined);
    }
    if (accounts.some(account => account === paid)) assert.ok(output.includes("TeamClaude is running with paid keys."));
    if (stopped) gateway.running = false;
    assert.equal(await installModelGatewayProduction({ adapter, record, balancers: ["claude"], stateDirectory: paths.cairnState, platform: "darwin",
      askForSignIn: false, rerunCommand: "unused", persist: () => Promise.resolve(), print }), undefined);
    assert.equal(adapter.containers.get(gateway.name), gateway);
    assert.equal(gateway.running, keepsRunning);
    assert.deepEqual(serverChanges(adapter), stopped ? ["start"] : []);
    if (owned && accounts.some(account => account === paid)) {
      adapter.calls.length = 0;
      adapter.appendLoginAccount = true;
      assert.equal(await login(() => Promise.resolve(true)), 0);
      assert.deepEqual(accountRows(adapter).slice(0, accounts.length), accounts);
      assert.ok(adapter.calls.some(({ argumentsList }) => argumentsList.includes("login")));
      assert.equal(adapter.containers.get(gateway.name), gateway);
      assert.equal(gateway.running, keepsRunning);
    }
    assert.equal(output.some(line => accounts.some(account =>
      [account.name, "accessToken" in account ? account.accessToken : account.apiKey].some(value => value !== undefined && line.includes(value)))), false);
  }));
});

/** All three gateways running and recorded, as the stop and start commands find them. */
async function stoppable(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "cairn-gateway-stop-"));
  const releases: (() => void)[] = [];
  t.after(() => { for (const release of releases) release(); return rm(directory, { recursive: true, force: true }); });
  const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state") };
  const paths = resolveHostInstallPaths(environment, "");
  const adapter = new FakeDockerAdapter();
  adapter.syncWsl = () => Promise.resolve({ exitCode: 0, stdout: "" });
  const claude = expectedContainer("teamclaude", TEAMCLAUDE_IMAGE, "teamclaude-data", "/data", [{ hostPort: 3456, containerPort: 3456 }]);
  const codex = codexContainer();
  const gemini = expectedContainer("cliproxyapi", GEMINI_IMAGE, "cliproxyapi-data", "/data", [{ hostPort: 8317, containerPort: 8317 }]);
  for (const container of [claude, codex, gemini]) adapter.containers.set(container.name, container);
  const entry = ({ name, image, volume, ports, containerId }: FakeContainer) => ({ kind: "container", name, image, volume, containerId, created: true,
    ports: Object.values(ports).map(([binding]) => Number(binding!.HostPort)) }) as const;
  const gateway = { balancers: ["claude", "codex", "gemini"], publicCaPath: teamClaudeCaPath(paths.cairnState), resources: [claude, codex, gemini].map(entry) } as NonNullable<InstallRecord["modelGateway"]>;
  const save = (changes: Partial<typeof gateway>) => writeInstallRecord(paths.recordPath, { ...emptyRecord(), modelGateway: { ...gateway, ...changes } });
  await save({});
  const output: string[] = [];
  const clock = new SteppedAdmissionClock();
  const context: GatewayStopContext = { environment, adapter, clock, print: (line) => output.push(line), stdinIsTerminal: false, progress: { write: () => undefined, isTerminal: false },
    probe: (_kind, port) => Promise.resolve([...adapter.containers.values()].some((container) => container.running && Object.values(container.ports).some(([binding]) => binding!.HostPort === String(port)))) };
  /** The stop of the servers takes this long, and its Docker client ends early at the limit or at Ctrl+C. */
  const stopTakes = (milliseconds: number, interrupt = false) => {
    const run = adapter.run.bind(adapter);
    let ends = false;
    adapter.run = async (argumentsList, mode, signal?: AbortSignal) => {
      // Ctrl+C is pressed once, so a repeated stop goes through and is counted.
      if (ends || argumentsList[1] !== "stop" || !argumentsList.includes("-1")) return run(argumentsList, mode);
      const before = [...adapter.containers.values()].map((container) => [container, container.running] as const);
      const result = await run(argumentsList, mode);
      ends = true;
      if (interrupt) process.emit("SIGINT");
      else clock.step(milliseconds);
      if (signal?.aborted !== true && !interrupt) return result;
      for (const [container, running] of before) if (container === codex && !interrupt) container.running = running;
      return { exitCode: 1, stdout: "" };
    };
  };
  return { adapter, claude, codex, gemini, entry, gateway, save, paths, output, clock, context, stopTakes, releases };
}

type Stoppable = Awaited<ReturnType<typeof stoppable>>;
const ALL_GATEWAYS = ["teamclaude", "codex-lb", "cliproxyapi"];
const INTERRUPT_HINT = "If this is interrupted, run: cairn model-gateway start";
const NOTHING_STOPPED = "Nothing was stopped. Do not stop WSL.";
const REQUESTS_FAIL = "Requests through the gateways fail until they run again.";
/** The record as an install writes it when connector.codexGatewayImage names codex-lb's image. */
const namedImage = (resources: readonly ModelGatewayResourceRecord[]) => resources.map((entry) => entry.name === "codex-lb" ? { ...entry, image: `sha256:${"d".repeat(64)}` } : entry);
const CLEAN = [INTERRUPT_HINT, "You can stop WSL now."];
const ALL_AGAIN = ["Running again: teamclaude, codex-lb, cliproxyapi.", "Run again: cairn model-gateway stop"];
const upNow = ({ adapter }: Stoppable) => [...adapter.containers.values()].filter((container) => container.running || container.restarting).map((container) => container.name);
/** The gateways each stop call named; a sign-in helper is stopped at once, and is no gateway. */
const gatewayStops = ({ adapter }: Stoppable) => adapter.calls.map((call) => call.argumentsList).filter((args) => args[1] === "stop" && args.includes("-1"))
  .map((args) => [...adapter.containers.values()].filter((container) => args.includes(container.containerId)).map((container) => container.name));

type StopCase = Readonly<{
  label: string;
  arrange?: (gateway: Stoppable) => Partial<GatewayStopContext> | void | Promise<Partial<GatewayStopContext> | void>;
  args?: readonly string[];
  code: number;
  says: readonly string[];
  /** What runs afterwards. */
  up: readonly string[];
  /** What the one stop call named; none means there was no stop call. */
  stopped?: readonly string[];
}>;

const stopCases: readonly StopCase[] = [
  { label: "closes all gateways, a slow codex-lb too", arrange: ({ stopTakes }) => stopTakes(56_000), code: 0, says: CLEAN, up: [], stopped: ALL_GATEWAYS },
  { label: "starts again after a server ended by the signal", arrange: ({ adapter }) => { adapter.endings.set("codex-lb", { exitCode: 143 }); }, code: 1,
    says: [INTERRUPT_HINT, "codex-lb did not close cleanly (exit code 143).", ...ALL_AGAIN, "Data may be damaged: codex-lb."], up: ALL_GATEWAYS, stopped: ALL_GATEWAYS },
  { label: "names a killed server that does not come back", code: 1, up: ALL_GATEWAYS, stopped: ALL_GATEWAYS,
    arrange: ({ adapter, context }) => { adapter.endings.set("codex-lb", { exitCode: 137 }); return { probe: (kind, port, limit) => kind === "codex" ? Promise.resolve(false) : context.probe!(kind, port, limit) }; },
    says: [INTERRUPT_HINT, "codex-lb did not close cleanly (exit code 137).", "Running again: teamclaude, cliproxyapi.", "Did not come back: codex-lb.", "Data may be damaged: codex-lb."] },
  { label: "names a server that ran out of memory", arrange: ({ adapter }) => { adapter.endings.set("teamclaude", { outOfMemory: true }); }, code: 1,
    says: [INTERRUPT_HINT, "teamclaude ran out of memory.", ...ALL_AGAIN, "Data may be damaged: teamclaude."], up: ALL_GATEWAYS, stopped: ALL_GATEWAYS },
  { label: "does not call an unreadable server clean", arrange: ({ adapter, codex }) => {
    const readable = failDocker(adapter, (args) => args[1] === "inspect" && args.at(-1) === codex.containerId && !codex.running);
    // A later read that works says nothing about how it closed.
    adapter.syncWsl = () => { readable(); return Promise.resolve({ exitCode: 0, stdout: "" }); };
  }, code: 1, says: [INTERRUPT_HINT, "codex-lb could not be checked.", ...ALL_AGAIN], up: ALL_GATEWAYS, stopped: ALL_GATEWAYS },
  { label: "leaves a server that is still closing at the deadline", arrange: ({ stopTakes }) => stopTakes(MODEL_GATEWAY_STOP_SECONDS.codex * 1000), code: 1,
    says: [INTERRUPT_HINT, "codex-lb: Still closing. Do not stop WSL. Run cairn model-gateway start once it has ended.", "Running again: teamclaude, cliproxyapi."], up: ALL_GATEWAYS, stopped: ALL_GATEWAYS },
  { label: "starts again when WSL cannot save its files", arrange: ({ adapter }) => { adapter.syncWsl = () => Promise.resolve({ exitCode: 1, stdout: "" }); }, code: 1,
    says: [INTERRUPT_HINT, "WSL could not save its files.", ...ALL_AGAIN], up: ALL_GATEWAYS, stopped: ALL_GATEWAYS },
  { label: "gives no go-ahead when a server was started while WSL saved its files", arrange: ({ adapter, codex }) => {
    adapter.syncWsl = () => { codex.running = true; return Promise.resolve({ exitCode: 0, stdout: "" }); };
  }, code: 1, says: [INTERRUPT_HINT, "codex-lb was started during the stop.", ...ALL_AGAIN], up: ALL_GATEWAYS, stopped: ALL_GATEWAYS },
  { label: "gives no go-ahead when a server cannot be read after WSL saved its files", arrange: ({ adapter, codex }) => {
    adapter.syncWsl = () => { failDocker(adapter, (args) => args[1] === "inspect" && args.at(-1) === codex.containerId && !codex.running); return Promise.resolve({ exitCode: 0, stdout: "" }); };
  }, code: 1, says: [INTERRUPT_HINT, "codex-lb could not be checked.", ...ALL_AGAIN], up: ALL_GATEWAYS, stopped: ALL_GATEWAYS },
  { label: "is clean when nothing ran, and names a bad last end", arrange: ({ claude, codex, gemini }) => { for (const server of [claude, codex, gemini]) server.running = false; codex.exitCode = 1; }, code: 0,
    args: ["stop"], says: ["codex-lb was already down (exit code 1).", "You can stop WSL now."], up: [] },
  { label: "does not start a server that was down before", arrange: ({ adapter, gemini }) => { gemini.running = false; adapter.endings.set("codex-lb", { exitCode: 143 }); }, code: 1,
    says: [INTERRUPT_HINT, "codex-lb did not close cleanly (exit code 143).", "Running again: teamclaude, codex-lb.", ALL_AGAIN[1]!, "Data may be damaged: codex-lb."],
    up: ["teamclaude", "codex-lb"], stopped: ["teamclaude", "codex-lb"] },
  { label: "stops a restart loop without judging it", arrange: ({ adapter, gemini }) => { Object.assign(gemini, { running: false, restarting: true }); adapter.endings.set("cliproxyapi", { exitCode: 1 }); }, code: 0,
    says: [INTERRUPT_HINT, "Kept restarting, not checked: cliproxyapi.", "You can stop WSL now."], up: [], stopped: ALL_GATEWAYS },
  { label: "stops an owner's container by its name", arrange: ({ save, gateway }) => save({ resources: gateway.resources.map((entry) => entry.name === "codex-lb" ? { ...entry, containerId: "f".repeat(64), created: false } : entry) }),
    code: 0, says: CLEAN, up: [], stopped: ALL_GATEWAYS },
  { label: "stops a Gemini that is no longer selected", arrange: ({ save }) => save({ balancers: ["claude", "codex"] }), code: 0, says: CLEAN, up: [], stopped: ALL_GATEWAYS },
  { label: "names a recorded server that is gone", arrange: ({ adapter }) => { adapter.containers.delete("cliproxyapi"); }, code: 0,
    says: ["cliproxyapi is gone.", ...CLEAN], up: [], stopped: ["teamclaude", "codex-lb"] },
  { label: "refuses a record without a server", arrange: ({ save }) => save({ resources: [{ kind: "volume", name: "teamclaude-data", created: true }] }), code: 1,
    says: ["No gateway server is here.", NOTHING_STOPPED], up: ALL_GATEWAYS },
  { label: "refuses a foreign container on a gateway volume", arrange: ({ adapter, codex }) => { adapter.containers.set("mine", { ...codex, name: "mine", containerId: "e".repeat(64) }); }, code: 1,
    says: ["mine uses the gateway volume codex-lb-data. Stop it first.", NOTHING_STOPPED], up: [...ALL_GATEWAYS, "mine"] },
  { label: "refuses while a TeamClaude update is open", arrange: ({ save, claude }) => save({ move: { step: "stopping", oldId: claude.containerId, oldImage: "old:1", oldDigest: "old@sha256:1", newImage: "new:1", newDigest: "new@sha256:1", accounts: [], keyRequired: true } }),
    code: 1, says: ["A TeamClaude update is not finished. Run: cairn model-gateway update", NOTHING_STOPPED], up: ALL_GATEWAYS },
  { label: "refuses while another run holds the lock", arrange: async ({ paths, releases }) => {
    const attempt = await tryTakeRunLock(paths.lockPath, "another run");
    assert.equal(attempt.kind, "held");
    if (attempt.kind === "held") releases.push(() => attempt.lock.release());
  }, code: 1, says: ["Model gateway is busy.", NOTHING_STOPPED], up: ALL_GATEWAYS },
  { label: "ends a Docker check that never answers", arrange: ({ clock }) => ({ adapter: createModelGatewayDockerAdapter("win32", (_program, _args, _mode, signal) => new Promise((resolve) => {
      const end = () => resolve({ exitCode: 1, stdout: "" });
      // With no limit on the check it answers, and the stop goes on.
      if (signal === undefined) return resolve({ exitCode: 0, stdout: "1" });
      if (signal.aborted) return end();
      signal.addEventListener("abort", end);
      clock.step(60_000);
    })) }), code: 1, says: ["Docker is missing or unreachable. Native Docker: exit 1 (no server version). WSL Docker: exit 1 (no server version).", NOTHING_STOPPED], up: ALL_GATEWAYS },
  { label: "sends no second stop after Ctrl+C and starts again", arrange: ({ stopTakes }) => stopTakes(0, true), code: 1, says: [INTERRUPT_HINT, "Interrupted.", ...ALL_AGAIN], up: ALL_GATEWAYS, stopped: ALL_GATEWAYS },
  { label: "starts again after Ctrl+C while WSL saves its files", arrange: ({ adapter }) => { adapter.syncWsl = () => { process.emit("SIGINT"); return Promise.resolve({ exitCode: 0, stdout: "" }); }; }, code: 1,
    says: [INTERRUPT_HINT, "Interrupted.", ...ALL_AGAIN], up: ALL_GATEWAYS, stopped: ALL_GATEWAYS },
  { label: "names a server that WSL will not bring back", arrange: ({ codex }) => { codex.restart = "unless-stopped"; }, code: 0,
    says: [...CLEAN, "codex-lb: run cairn model-gateway start when WSL is back."], up: [], stopped: ALL_GATEWAYS },
  { label: "names a server that was down before and that WSL will not bring back", arrange: ({ gemini }) => { Object.assign(gemini, { running: false, restart: "unless-stopped" }); }, code: 0,
    says: [...CLEAN, "cliproxyapi: run cairn model-gateway start when WSL is back."], up: [], stopped: [ALL_GATEWAYS[0]!, ALL_GATEWAYS[1]!] },
  { label: "says nothing of WSL when Docker is not in it", arrange: ({ adapter }) => { adapter.syncWsl = () => Promise.resolve(undefined); }, code: 0,
    says: [INTERRUPT_HINT, "Gateways stopped.", "Start them with: cairn model-gateway start"], up: [], stopped: ALL_GATEWAYS },
  { label: "stops a running sign-in helper first", arrange: async ({ adapter, claude, entry, gateway, save }) => {
    const helper = { ...claude, name: "teamclaude-login", containerId: fakeContainerId("teamclaude-login"), restart: "no", ports: {} };
    adapter.containers.set(helper.name, helper);
    await save({ resources: [...gateway.resources, entry(helper)] });
  }, code: 0, says: CLEAN, up: [], stopped: ALL_GATEWAYS },
  { label: "says that only the sign-in helper was stopped", arrange: async ({ adapter, claude, codex, entry, gateway, save }) => {
    const helper = { ...claude, name: "teamclaude-login", containerId: fakeContainerId("teamclaude-login"), restart: "no", ports: {} };
    adapter.containers.set(helper.name, helper);
    await save({ resources: [...gateway.resources, entry(helper)] });
    const run = adapter.run.bind(adapter);
    adapter.run = (argumentsList, mode) => {
      if (argumentsList[1] === "stop") adapter.containers.set("mine", { ...codex, name: "mine", containerId: "e".repeat(64) });
      return run(argumentsList, mode);
    };
  }, code: 1, says: ["mine uses the gateway volume codex-lb-data. Stop it first.", "No gateway was stopped. Do not stop WSL."], up: [...ALL_GATEWAYS, "mine"] },
  { label: "judges a restart loop that recovered during the question", args: ["stop"], arrange: ({ adapter, gemini }) => {
    Object.assign(gemini, { running: false, restarting: true });
    adapter.endings.set("cliproxyapi", { exitCode: 1 });
    return { stdinIsTerminal: true, loginPrompt: () => { Object.assign(gemini, { running: true, restarting: false }); return Promise.resolve("y"); } };
  }, code: 1, says: [REQUESTS_FAIL, INTERRUPT_HINT, "cliproxyapi did not close cleanly (exit code 1).", ...ALL_AGAIN, "Data may be damaged: cliproxyapi."], up: ALL_GATEWAYS, stopped: ALL_GATEWAYS },
  { label: "stops a gateway that was started during the question", args: ["stop"], arrange: ({ gemini }) => {
    gemini.running = false;
    return { stdinIsTerminal: true, loginPrompt: () => { gemini.running = true; return Promise.resolve("y"); } };
  }, code: 0, says: [REQUESTS_FAIL, ...CLEAN], up: [], stopped: ALL_GATEWAYS },
  { label: "stops a codex-lb whose owner named its image by ID", arrange: ({ save, gateway }) => save({ resources: namedImage(gateway.resources) }), code: 0, says: CLEAN, up: [], stopped: ALL_GATEWAYS },
  { label: "names a stopped restart loop that WSL will not bring back", arrange: ({ gemini }) => { Object.assign(gemini, { running: false, restarting: true, restart: "on-failure" }); }, code: 0,
    says: [INTERRUPT_HINT, "Kept restarting, not checked: cliproxyapi.", "You can stop WSL now.", "cliproxyapi: run cairn model-gateway start when WSL is back."], up: [], stopped: ALL_GATEWAYS },
  { label: "asks before it stops anything", args: ["stop"], arrange: () => ({ stdinIsTerminal: true, loginPrompt: () => Promise.resolve("") }), code: 1,
    says: [REQUESTS_FAIL, "Not confirmed.", NOTHING_STOPPED], up: ALL_GATEWAYS },
  { label: "needs --yes without a terminal", args: ["stop"], code: 1, says: ["Add --yes to run without a terminal.", NOTHING_STOPPED], up: ALL_GATEWAYS },
];

for (const { label, arrange, args = ["stop", "--yes"], code, says, up, stopped } of stopCases) {
  void test(`gateway stop ${label}`, async (t) => {
    const gateway = await stoppable(t);
    const changes = await arrange?.(gateway);
    assert.equal(await runModelGatewayStopCommand(args, { ...gateway.context, ...changes }), code, gateway.output.join("\n"));
    assert.deepEqual(gateway.output, says);
    assert.deepEqual(upNow(gateway), up);
    assert.deepEqual(gatewayStops(gateway), stopped === undefined ? [] : [stopped]);
  });
}

const HELD_MOVE = { role: "gateways", number: 1, machine: "new", previousMachine: "old", by: "operator", how: "button" } as const;
const MOVE_LINE = "Gateways are moving to new. See: cairn role-move status";
/** The record names "new" after a done move, and this machine is `nodeId`. */
async function recordDoneMove(environment: Parameters<typeof recordOpenMove>[1] & object, number = 1): Promise<void> {
  const move = number === 1 ? HELD_MOVE : { ...HELD_MOVE, number, machine: "old", previousMachine: "new" };
  await recordOpenMove(move, environment);
  await recordMoveOutcome(move, "started", environment);
  await recordMoveOutcome(move, "done", environment);
}

/** The config every installed machine has, which names it. */
async function nameMachine(environment: Parameters<typeof recordOpenMove>[1] & object, nodeId: string): Promise<void> {
  const path = resolveConfigFilePath(environment);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ daemon: { nodeId } }));
}

/** As above, with the config that names this machine. */
async function recordMovedGateways(environment: Parameters<typeof recordOpenMove>[1] & object, nodeId: string, number = 1): Promise<void> {
  await recordDoneMove(environment, number);
  await nameMachine(environment, nodeId);
}

const heldRecords: readonly Readonly<{ label: string; line: RegExp; write: (environment: Stoppable["context"]["environment"]) => Promise<void> }>[] = [
  { label: "an open move", line: new RegExp(`^${MOVE_LINE}$`, "u"), write: async (environment) => {
    await nameMachine(environment, "old");
    await recordOpenMove(HELD_MOVE, environment);
  } },
  { label: "a started move", line: new RegExp(`^${MOVE_LINE}$`, "u"), write: async (environment) => {
    await nameMachine(environment, "old");
    await recordOpenMove(HELD_MOVE, environment);
    await recordMoveOutcome(HELD_MOVE, "started", environment);
  } },
  { label: "another machine's gateways", line: /^new runs the gateways\.$/u, write: (environment) => recordMovedGateways(environment, "old") },
  { label: "an unreadable record", line: /^Can't read .*host-record\.json: /u, write: async (environment) => {
    const { recordPath } = resolveHostRecordPaths(environment);
    await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
    await writeFile(recordPath, "{", { mode: 0o600 });
  } },
];

for (const { label, line, write } of heldRecords) {
  void test(`gateway stop with ${label} starts nothing after a bad end`, async (t) => {
    const gateway = await stoppable(t);
    gateway.adapter.endings.set("codex-lb", { exitCode: 143 });
    // Written while the question waits, so only a read after it sees the record.
    const loginPrompt = async () => { await write(gateway.context.environment); return "y"; };
    assert.equal(await runModelGatewayStopCommand(["stop"], { ...gateway.context, stdinIsTerminal: true, loginPrompt }), 1);
    assert.deepEqual(upNow(gateway), []);
    assert.ok(gateway.output.includes("Left stopped: teamclaude, codex-lb, cliproxyapi."), gateway.output.join("\n"));
    assert.equal(gateway.output.filter((output) => line.test(output)).length, 1, gateway.output.join("\n"));
    assert.deepEqual(gateway.output.filter((output) => output.includes("cairn model-gateway start")), []);
  });

  void test(`gateway stop with ${label} stops cleanly and names no start`, async (t) => {
    // In WSL a server can stay down after its restart, outside it none is started by itself: each has its own start hint.
    for (const inWsl of [true, false]) {
      const gateway = await stoppable(t);
      gateway.codex.restart = "unless-stopped";
      if (!inWsl) gateway.adapter.syncWsl = () => Promise.resolve(undefined);
      await write(gateway.context.environment);
      const unread = label === "an unreadable record";
      assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), unread ? 1 : 0, gateway.output.join("\n"));
      assert.deepEqual(upNow(gateway), []);
      assert.equal(gateway.output.filter((output) => line.test(output)).length, 1, gateway.output.join("\n"));
      if (unread) assert.deepEqual([gateway.output.filter((output) => output.includes("stop WSL")), gateway.codex.restart], [["Do not stop WSL."], "unless-stopped"]);
      assert.deepEqual(gateway.output.filter((output) => output.includes("cairn model-gateway start")), []);
    }
  });
}

for (const [nodeId, policy, where] of [["old", "no", "another machine's"], ["new", "always", "its own"]] as const) {
  void test(`gateway stop with ${where} gateways leaves restart ${policy}`, async (t) => {
    const gateway = await stoppable(t);
    const servers = [gateway.claude, gateway.codex, gateway.gemini];
    // One already down still comes back with the computer.
    gateway.gemini.running = false;
    for (const server of servers) server.restart = "always";
    await recordMovedGateways(gateway.context.environment, nodeId);
    assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 0, gateway.output.join("\n"));
    assert.deepEqual(servers.map((server) => server.restart), [policy, policy, policy]);
  });
}

void test("gateway stop on the machine the gateways left reaches the containers a move kept", async (t) => {
  const gateway = await stoppable(t);
  const { claude, codex } = gateway;
  codex.running = false;
  const kept = gateway.gateway.resources.filter((entry) => entry.kind === "container" && [claude.name, codex.name].includes(entry.name));
  for (const server of [claude, codex]) Object.assign(server, { restart: "always", name: `${server.name}-moving` });
  // As a finished move leaves it.
  await writeInstallRecord(gateway.paths.recordPath, { ...emptyRecord(), movedGateways: [{ resources: kept }] });
  await recordMovedGateways(gateway.context.environment, "old");
  const dockerAt = () => gateway.adapter;
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], { ...gateway.context, dockerAt }), 0, gateway.output.join("\n"));
  assert.deepEqual([claude.restart, codex.restart, claude.running, codex.running], ["no", "no", false, false]);
  assert.deepEqual(gateway.adapter.calls.filter((call) => call.argumentsList[1] === "start"), []);
});

for (const broken of ["record", "stop file"] as const) void test(`gateway stop names an unreadable ${broken} that another answer would hide`, async (t) => {
  const gateway = await stoppable(t);
  const { recordPath, gatewayFaultPath } = resolveHostRecordPaths(gateway.context.environment);
  await recordMovedGateways(gateway.context.environment, "old");
  if (broken === "record") await writeFile(gatewayFaultPath, JSON.stringify({ version: 1, machine: "new", number: 1, at: new Date(0).toISOString() }), { mode: 0o600 });
  await writeFile(broken === "record" ? recordPath : gatewayFaultPath, "{", { mode: 0o600 });
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 1, gateway.output.join("\n"));
  const named = `Can't read ${broken === "record" ? recordPath : gatewayFaultPath}: `;
  assert.ok(gateway.output.some((line) => line.startsWith(named)), gateway.output.join("\n"));
  assert.deepEqual(gateway.output.filter((line) => line.includes("stop WSL")), ["Do not stop WSL."]);
});

void test("gateway start puts back the restart policy a closed stop took, on Cairn's containers only", async (t) => {
  const gateway = await stoppable(t);
  const { claude, codex, gemini } = gateway;
  for (const server of [claude, codex, gemini]) server.restart = "always";
  await gateway.save({ resources: gateway.gateway.resources.map((entry) => entry.name === "codex-lb" ? { ...entry, created: false } : entry) });
  await recordMovedGateways(gateway.context.environment, "old");
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 0, gateway.output.join("\n"));
  assert.ok(gateway.output.includes("To restore its restart policy: docker update --restart always codex-lb"), gateway.output.join("\n"));
  await recordMovedGateways(gateway.context.environment, "old", 2);
  assert.equal(await runModelGatewayStopCommand(["start"], gateway.context), 0, gateway.output.join("\n"));
  assert.deepEqual([claude.restart, codex.restart, gemini.restart], ["always", "no", "always"]);
});

void test("gateway stop finds by name the container an owner put in place of the recorded one", async (t) => {
  const gateway = await stoppable(t);
  await writeInstallRecord(gateway.paths.recordPath, { ...emptyRecord(), movedGateways: [{ resources: gateway.gateway.resources.map((entry) => entry.name === "codex-lb" ? { ...entry, created: false } : entry) }] });
  gateway.codex.containerId = fakeContainerId("codex-lb", 2);
  await recordMovedGateways(gateway.context.environment, "old");
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], { ...gateway.context, dockerAt: () => gateway.adapter }), 0, gateway.output.join("\n"));
  assert.equal(gateway.codex.running, false);
});

/** Two recorded Docker addresses on a closed machine, the second answered by `second`. */
async function twoDockers(t: TestContext, second: FakeDockerAdapter) {
  const gateway = await stoppable(t);
  const [claude, codex] = [gateway.claude, gateway.codex].map((server) => gateway.gateway.resources.filter((entry) => entry.name === server.name));
  await writeInstallRecord(gateway.paths.recordPath, { ...emptyRecord(), movedGateways: [{ resources: claude! }, { resources: codex!, dockerHost: "ssh://made@up" }] });
  await recordMovedGateways(gateway.context.environment, "old");
  const dockerAt = (host: string | undefined) => host === undefined ? gateway.adapter : second;
  return { ...gateway, context: { ...gateway.context, dockerAt } };
}

for (const emptied of [false, true]) {
  void test(`gateway stop gives one go-ahead when the second Docker ${emptied ? "lost its containers" : "closes too"}`, async (t) => {
    const second = new FakeDockerAdapter();
    const gateway = await twoDockers(t, second);
    if (!emptied) second.containers.set("codex-lb", gateway.codex);
    gateway.adapter.syncWsl = () => Promise.resolve({ exitCode: 0, stdout: "" });
    second.syncWsl = gateway.adapter.syncWsl;
    assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 0, gateway.output.join("\n"));
    assert.deepEqual(gateway.output.filter((line) => line.includes("stop WSL")), ["You can stop WSL now."]);
  });
}

void test("gateway stop asks no second Docker after a no at the first", async (t) => {
  const second = new FakeDockerAdapter();
  const gateway = await twoDockers(t, second);
  let asked = 0;
  const loginPrompt = () => { asked += 1; return Promise.resolve("n"); };
  assert.equal(await runModelGatewayStopCommand(["stop"], { ...gateway.context, stdinIsTerminal: true, loginPrompt }), 1);
  assert.deepEqual([asked, second.calls], [1, []]);
});

void test("gateway stop on a closed machine stops both containers of an unfinished update and keeps the update", async (t) => {
  const gateway = await stoppable(t);
  const { claude, adapter } = gateway;
  const newId = fakeContainerId("teamclaude", 2);
  const oldId = claude.containerId;
  const old = { ...claude, name: "teamclaude-previous", restart: "always" };
  adapter.containers.set(old.name, old);
  const next = Object.assign(claude, { containerId: newId, restart: "always" });
  const move = { step: "starting", oldId, newId, oldImage: "old:1", oldDigest: "old@sha256:1", newImage: "new:1", newDigest: "new@sha256:1", accounts: [], keyRequired: true } as const;
  await gateway.save({ move });
  await recordMovedGateways(gateway.context.environment, "old");
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 0, gateway.output.join("\n"));
  assert.deepEqual([old.running, next.running, old.restart, next.restart], [false, false, "no", "no"]);
  assert.deepEqual(adapter.calls.filter((call) => call.argumentsList[1] === "start"), []);
  assert.deepEqual((JSON.parse(await readFile(gateway.paths.recordPath, "utf8")) as InstallRecord).modelGateway?.move, move);
});

void test("gateway stop with a second Docker address that doesn't answer stops the first and gives no go-ahead", async (t) => {
  const silent = Object.assign(new FakeDockerAdapter(), { commandPrefix: "docker --host ssh://made@up", run: () => Promise.resolve({ exitCode: 1, stdout: "" }) });
  const gateway = await twoDockers(t, silent);
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 1, gateway.output.join("\n"));
  assert.equal(gateway.claude.running, false);
  assert.ok(gateway.output.some((line) => line.startsWith("Docker at ssh://made@up: ")), gateway.output.join("\n"));
  assert.deepEqual(gateway.output.filter((line) => line.includes("stop WSL")), ["Do not stop WSL."]);
});

void test("a member whose record names another gateway machine refuses the gateway install before Docker", async () => {
  const fixture = await memberFixture();
  try {
    const docker = new FakeDockerAdapter();
    await recordDoneMove(fixture.context.environment);
    fixture.control.admission = { kind: "admitted", nodeId: "member-node", modelGateway: { mode: "gateway", gatewayNodeId: "member-node", relayUrl: "wss://localhost", balancers: ["codex"] } };
    const outcome = await runMemberInstall({ ...memberRequest, modelGateway: true }, { ...fixture.context, docker });
    assert.equal(outcome.status === "refused" ? outcome.reason : outcome.status, "new runs the gateways. Nothing was written.");
    assert.equal(docker.containers.size + docker.volumes.size, 0);
    const paths = resolveHostInstallPaths(fixture.context.environment, "");
    assert.deepEqual([paths.configPath, paths.recordPath, join(fixture.root, "agents")].map((path) => existsSync(path)), [false, false, false]);
  } finally { await fixture.close(); }
});

void test("guided setup refuses a gateway machine its record doesn't name before Docker", async () => {
  const fixture = await memberFixture();
  try {
    const docker = new FakeDockerAdapter();
    await recordDoneMove(fixture.context.environment);
    const gateway = { mode: "gateway", gatewayNodeId: "member-node", relayUrl: "wss://localhost", balancers: ["codex"] } as const;
    // Guided setup reads the gateway plan only over an installed member, so this one is a client first.
    fixture.control.admission = { kind: "admitted", nodeId: "member-node", modelGateway: { ...gateway, gatewayNodeId: "new" } };
    assert.equal((await runMemberInstall(memberRequest, { ...fixture.context, docker })).status, "written");
    fixture.control.admission = { kind: "admitted", nodeId: "member-node", modelGateway: gateway };
    const outcome = await runMemberInstall({ ...memberRequest, modelGateway: true, gatewayClientExpected: true },
      { ...fixture.context, docker, member: { ...fixture.context.member, guidedSetup: true, qualifyGateway: () => Promise.resolve({ nodeId: "member-node", modelGateway: gateway }) } });
    assert.match(outcome.status === "refused" ? outcome.reason : outcome.status, /new runs the gateways\./u);
    assert.equal(docker.containers.size + docker.volumes.size, 0);
  } finally { await fixture.close(); }
});

void test("a member install on the machine the gateways left goes through and calls no Docker", async () => {
  const fixture = await memberFixture();
  try {
    const docker = new FakeDockerAdapter();
    await recordDoneMove(fixture.context.environment);
    fixture.control.admission = { kind: "admitted", nodeId: "member-node", modelGateway: { mode: "gateway", gatewayNodeId: "new", relayUrl: "wss://localhost", balancers: ["codex"] } };
    const outcome = await runMemberInstall(memberRequest, { ...fixture.context, docker });
    assert.equal(outcome.status, "written", JSON.stringify(outcome));
    assert.deepEqual(docker.calls, []);
  } finally { await fixture.close(); }
});

void test("gateway stop during an open move is busy under the install lock and never restarts after a failed stop", async (context) => {
  const gateway = await stoppable(context);
  await recordOpenMove(HELD_MOVE, gateway.context.environment);
  const held = await tryTakeRunLock(gateway.paths.lockPath);
  assert.equal(held.kind, "held");
  try {
    assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 1);
    assert.ok(gateway.output.includes("Model gateway is busy."));
    assert.deepEqual(gatewayStops(gateway), []);
  } finally { held.lock.release(); }
  gateway.adapter.endings.set("codex-lb", { exitCode: 143 });
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 1);
  assert.deepEqual(gatewayStops(gateway), [ALL_GATEWAYS]);
  assert.deepEqual(upNow(gateway), []);
  assert.equal(gateway.adapter.calls.some(({ argumentsList }) => argumentsList[1] === "start"), false);
});

void test("gateway stop during a move leaves a server that is still closing unnamed and says to run stop again", async (t) => {
  const gateway = await stoppable(t);
  gateway.stopTakes(600_000);
  await recordOpenMove(HELD_MOVE, gateway.context.environment);
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 1, gateway.output.join("\n"));
  assert.ok(gateway.output.includes("Run again: cairn model-gateway stop"), gateway.output.join("\n"));
  assert.deepEqual(gateway.output.filter((output) => output.startsWith("Left stopped") && upNow(gateway).some((name) => output.includes(name))), []);
});

void test("gateway stop honors a saved signal even while the closing port answers", async (t) => {
  const gateway = await stoppable(t);
  const { environment } = gateway.context;
  const entry = await recordOpenMove(HELD_MOVE, environment);
  await saveGatewayMoveState({ environment, move: { role: "gateways", number: entry.number, recordAt: entry.at, dockerHost: null },
    operations: nodeConfigWriteOperations }, { held: [{ id: gateway.codex.containerId, name: gateway.codex.name,
    restart: "always", volume: gateway.codex.volume, created: true, stopping: "first" }] });
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 1);
  assert.deepEqual(gatewayStops(gateway), [["teamclaude", "cliproxyapi"]]);
  assert.equal(gateway.codex.running, true);
  const path = resolveGatewayMoveStatePath(environment);
  await writeFile(path, "{");
  gateway.output.length = 0;
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 1);
  assert.ok(gateway.output.some(line => line.includes(path) && line.includes("Can't read")));
});
void test("gateway stop during a move does not name a server as stopped that was started during the stop", async (t) => {
  const gateway = await stoppable(t);
  await recordOpenMove(HELD_MOVE, gateway.context.environment);
  gateway.adapter.syncWsl = () => { gateway.codex.running = true; return Promise.resolve({ exitCode: 0, stdout: "" }); };
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 1, gateway.output.join("\n"));
  assert.deepEqual(gateway.output.filter((output) => output.startsWith("Left stopped") || output.startsWith("Run again")),
    ["Left stopped: teamclaude, cliproxyapi.", "Run again: cairn model-gateway stop"]);
});

void test("gateway stop with an unfinished update during a move names the move before the update", async (t) => {
  const gateway = await stoppable(t);
  await gateway.save({ move: { step: "stopping", oldId: gateway.claude.containerId, oldImage: "old:1", oldDigest: "old@sha256:1", newImage: "new:1", newDigest: "new@sha256:1", accounts: [], keyRequired: true } });
  await recordOpenMove(HELD_MOVE, gateway.context.environment);
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 1);
  assert.deepEqual(gateway.output, [MOVE_LINE, "Then run: cairn model-gateway update", "Nothing was stopped. Do not stop WSL."]);
});

const startCases: readonly Readonly<{ label: string; silent?: string; arrange?: (gateway: Stoppable) => void | Promise<void>; code: number; says: readonly string[]; up?: readonly string[]; step?: string }>[] = [
  { label: "brings every server back and waits for its answer", code: 0, says: ["Running: teamclaude, codex-lb, cliproxyapi."] },
  { label: "names a server that never answers", silent: "gemini", code: 1, says: ["No answer from: cliproxyapi."] },
  { label: "brings back a codex-lb whose owner named its image by ID", arrange: ({ save, gateway }) => save({ resources: namedImage(gateway.resources) }), code: 0, says: ["Running: teamclaude, codex-lb, cliproxyapi."] },
  { label: "names a server that Docker refused, although its port answers", arrange: ({ adapter, codex }) => { failDocker(adapter, (args) => args[1] === "start" && args.includes(codex.containerId)); answerFor(codex, adapter); },
    code: 1, says: ["Docker could not start codex-lb.", "No answer from: codex-lb."], up: ["teamclaude", "cliproxyapi", "other"] },
  { label: "waits for a codex-lb that an interrupted stop still closes, then starts it", arrange: ({ codex, clock }) => {
    const ports = codex.ports;
    Object.assign(codex, { running: true, ports: {} });
    clock.schedule(() => { Object.assign(codex, { running: false, ports }); }, 70_000);
  }, code: 0, says: ["Running: teamclaude, codex-lb, cliproxyapi."], step: "cairn: waiting for codex-lb to close or answer (0s)\n" },
  { label: "names a server that keeps restarting, although its port answers", arrange: ({ adapter, codex }) => { codex.restarting = true; answerFor(codex, adapter); },
    code: 1, says: ["No answer from: codex-lb."], up: [...ALL_GATEWAYS, "other"] },
];
/** Another program holds the server's port and answers there. */
function answerFor(server: FakeContainer, adapter: FakeDockerAdapter): void {
  adapter.containers.set("other", { ...server, name: "other", containerId: "e".repeat(64), volume: "other-data", running: true, restarting: false });
}

for (const { label, silent, arrange, code, says, up = ALL_GATEWAYS, step } of startCases) void test(`gateway start ${label}`, async (t) => {
  const gateway = await stoppable(t);
  for (const container of gateway.adapter.containers.values()) container.running = false;
  await arrange?.(gateway);
  const asked = new Set<string>();
  const probe: GatewayStopContext["probe"] = (kind, port, limit) => {
    const first = !asked.has(kind);
    asked.add(kind);
    return first || kind === silent ? Promise.resolve(false) : gateway.context.probe!(kind, port, limit);
  };
  const shown: string[] = [];
  assert.equal(await runModelGatewayStopCommand(["start"], { ...gateway.context, probe, progress: { write: (text) => { shown.push(text); }, isTerminal: false } }), code);
  if (step !== undefined) assert.ok(shown.includes(step), shown.join(""));
  assert.deepEqual(gateway.output, says);
  assert.deepEqual(upNow(gateway), up);
});

void test("gateway stop run again waits for a codex-lb that is still closing", async (t) => {
  const { context, output, stopTakes, adapter } = await stoppable(t);
  stopTakes(MODEL_GATEWAY_STOP_SECONDS.codex * 1000);
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], context), 1);
  assert.equal(output[1], "codex-lb: Still closing. Do not stop WSL. Run cairn model-gateway start once it has ended.");
  output.length = 0;
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], context), 0);
  assert.deepEqual(output, CLEAN);
  assert.deepEqual([...adapter.containers.values()].map((container) => [container.running, container.exitCode]), [[false, 0], [false, 0], [false, 0]]);
});

void test("gateway stop shows a step for every wait", async (t) => {
  const gateway = await stoppable(t);
  const helper = { ...gateway.claude, name: "teamclaude-login", containerId: fakeContainerId("teamclaude-login"), restart: "no", ports: {} };
  gateway.adapter.containers.set(helper.name, helper);
  await gateway.save({ resources: [...gateway.gateway.resources, gateway.entry(helper)] });
  gateway.adapter.endings.set("codex-lb", { exitCode: 137 });
  const shown: string[] = [];
  const probe: GatewayStopContext["probe"] = (kind, port, limit) => kind === "codex" ? Promise.resolve(false) : gateway.context.probe!(kind, port, limit);
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], { ...gateway.context, probe, progress: { write: (text) => { shown.push(text); }, isTerminal: false } }), 1);
  assert.deepEqual(shown.flatMap((line) => /^cairn: (.*) \(0s\)\n$/u.exec(line)?.[1] ?? []), ["reading the gateways", "checking the gateway volumes", "stopping the sign-in helper", "reading the gateways",
    "checking the gateway volumes", "closing teamclaude, codex-lb, cliproxyapi", "starting teamclaude, codex-lb, cliproxyapi", "reading the gateways"]);
});

void test("the files of WSL are saved through wsl.exe, and only when Docker runs there", async () => {
  for (const native of [false, true]) {
    const calls: string[] = [];
    const adapter = createModelGatewayDockerAdapter("win32", (program, argumentsList) => {
      calls.push([program, ...argumentsList].join(" "));
      return Promise.resolve(program === "docker" && !native ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: "27.0" });
    });
    assert.equal((await adapter.syncWsl!())?.exitCode, native ? undefined : 0);
    assert.equal(calls.includes("wsl.exe --exec sync"), !native);
  }
});

void test("Docker cleanup selects the Windows backend on its first call", async () => {
  const calls: string[] = [];
  const discovery = Promise.withResolvers<DockerCommandResult>(), args = ["container", "inspect", "fixture"];
  let available = false;
  const adapter = createModelGatewayDockerAdapter("win32", program =>
    available ? Promise.resolve({ exitCode: program === "docker" ? 1 : 0, stdout: "27.0" }) : discovery.promise, undefined, undefined,
  (program, args) => {
    calls.push([program, ...args].join(" "));
    return Promise.resolve({ exitCode: 0, stdout: "" });
  });
  const initiating = new AbortController(), stop = new AbortController();
  const first = adapter.runCleanup!(args, "capture", initiating.signal);
  const cancelled = assert.rejects(adapter.runCleanup!(args, "capture", stop.signal), { name: "AbortError" });
  stop.abort(); initiating.abort();
  discovery.resolve({ exitCode: 1, stdout: "" });
  assert.equal((await Promise.all([first, cancelled]))[0].exitCode, 1);
  available = true;
  assert.deepEqual([(await adapter.runCleanup!(args)).exitCode, calls], [0, ["wsl.exe --exec docker container inspect fixture"]]);
});
const PAGE_ON = { "allow-remote": true, "disable-control-panel": false, "disable-auto-update-panel": true };
const PAGE_OFF = { "allow-remote": false, "disable-control-panel": true, "disable-auto-update-panel": false };

/** An installed, running Gemini without the page file. `prove` stands for the running connector. */
async function geminiWithoutPage(home = join(geminiStateDirectory, "home-without-record")) {
  const gateway = fakeGemini("darwin");
  const record = emptyRecord();
  const { adapter, docker, state } = gateway;
  assert.equal(await installModelGatewayProduction({ adapter, record, platform: "darwin", stateDirectory: geminiStateDirectory,
    balancers: ["gemini"], rerunCommand: "unused", persist: async () => {}, print: () => {} }), undefined);
  state.page = "absent";
  state.steps.length = 0;
  docker.calls.length = 0;
  const settings = () => {
    const { "secret-key": key, ...management } = (JSON.parse(state.config) as { management: Record<string, unknown> }).management;
    assert.equal(key === state.secret, true);
    return management;
  };
  const output: string[] = [];
  const prove = () => { state.steps.push("proof"); return Promise.resolve(); };
  // Never this computer's home, whose host record the step would read.
  const environment = { HOME: home };
  const pageStep = (proof: () => Promise<void> = prove) => addGeminiPage({ adapter, record, environment, print: line => output.push(line), progress: undefined, signal: undefined, prove: proof });
  return { ...gateway, record, environment, settings, output, prove, pageStep };
}

void test("the page step leaves Gemini alone on a machine that doesn't run the gateways", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "cairn-gemini-page-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { docker, state, environment, pageStep } = await geminiWithoutPage(home);
  await recordMovedGateways(environment, "old");
  await pageStep();
  assert.deepEqual([docker.calls, state.steps], [[], []]);
});

void test("the page step says why when the record can't be read", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "cairn-gemini-page-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { docker, environment, output, pageStep } = await geminiWithoutPage(home);
  const { recordPath } = resolveHostRecordPaths(environment);
  await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
  await writeFile(recordPath, "{", { mode: 0o600 });
  await pageStep();
  assert.deepEqual(docker.calls, []);
  assert.match(output.join("\n"), /^Can't read .*host-record\.json: /u);
});

for (const role of ["member", "host"] as const) void test(`a ${role} install asks the record before Docker`, async () => {
  const fixture = await memberFixture();
  try {
    await recordDoneMove(fixture.context.environment);
    const docker = Object.assign(new FakeDockerAdapter(), { run: () => assert.fail("Docker was asked") });
    const request = role === "member" ? { ...memberRequest, modelGateway: true }
      : { role, nodeId: "old", overwrite: false, modelGatewayMachine: "old", relayHostname: ["relay", "example", "test"].join(".") };
    const outcome = await runInstall(request, { ...fixture.context, docker });
    assert.equal(outcome.status === "refused" ? outcome.reason : outcome.status, "new runs the gateways. Nothing was written.");
  } finally { await fixture.close(); }
});

void test("the page step puts the file in first, asks for the filter, then changes only the three settings, without a restart", async () => {
  const { adapter, docker, state, record, settings, output, pageStep } = await geminiWithoutPage();
  assert.deepEqual(settings(), PAGE_OFF);
  const before = JSON.parse(state.config) as { management: Record<string, unknown> };
  // As an earlier Cairn wrote it.
  delete before.management["disable-auto-update-panel"];
  state.config = JSON.stringify(before);
  state.conflicts = 1;
  await pageStep();
  assert.deepEqual([state.steps, state.page, output], [["page", "proof", "setting"], GEMINI_PAGE_SHA256, []]);
  assert.deepEqual(JSON.parse(state.config), { ...before, management: { ...before.management, ...PAGE_ON } });
  assert.equal(docker.calls.some(({ argumentsList: [noun, verb] }) => noun === "container" && verb !== "inspect"), false);
  // Cairn's own reads still open, and a second run changes nothing.
  assert.deepEqual(await (await openInstalledGeminiPool(adapter, record.modelGateway)).list(), []);
  await pageStep(() => assert.fail("a page that is on needs no proof"));
  assert.deepEqual(state.steps, ["page", "proof", "setting"]);
});

void test("a page step that fails prints one line, keeps the settings and ends normally", async () => {
  const { state, settings, output, pageStep } = await geminiWithoutPage();
  await pageStep(() => Promise.reject(new Error("The running connector lets other machines reach the Gemini page.")));
  assert.deepEqual([settings(), state.steps], [PAGE_OFF, ["page"]]);
  assert.deepEqual(output, ["Gemini page is not on (Cairn works without it): The running connector lets other machines reach the Gemini page. Retry: cairn model-gateway open gemini"]);
  // The change is in, but its reply and the read after it are lost.
  state.panelLostAfterWrite = true;
  await pageStep();
  assert.deepEqual([settings(), output.at(-1)], [PAGE_ON,
    "Gemini page is not confirmed (Cairn works without it): CLIProxyAPI did not confirm the management page setting. Retry: cairn model-gateway open gemini"]);
});

void test("another changed setting stops Cairn's reads by its name, and the page still opens to put it back", async () => {
  const { adapter, state, record, settings, output, prove, pageStep } = await geminiWithoutPage();
  const config = JSON.parse(state.config) as { management: Record<string, unknown>; observability: { logs: Record<string, unknown> } };
  config.observability.logs["request-log"] = true;
  state.config = JSON.stringify(config);
  await pageStep();
  assert.match(output.join(), /^Gemini page is not on \(Cairn works without it\): .*settings: observability\.logs\.request-log\. No machine key can be added or revoked until it is put back\./u);
  const open = () => turnOnGeminiPage(adapter, record.modelGateway, prove, undefined, undefined, verifyKeyOnly);
  assert.equal(await open() === state.secret, true);
  assert.deepEqual(settings(), PAGE_ON);
  state.config = JSON.stringify({ ...config, management: { ...config.management, "allow-remote": true } });
  await assert.rejects(open(), /managed settings: management page\./u);
  state.config = JSON.stringify({ ...config, management: { ...config.management, "secret-key": "another key" } });
  await assert.rejects(open(), /management secret is missing or mismatched/u);
});

void test("open hands the key to the clipboard program on stdin and reads it back, never printing it, and close turns the page off", { skip: process.platform === "win32" }, async () => {
  await withTemporaryDirectory(async directory => {
    const { adapter, state, record, settings, output, prove } = await geminiWithoutPage();
    const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state"), PATH: join(directory, "bin") };
    const { recordPath, cairnState } = resolveHostInstallPaths(environment, "");
    await mkdir(cairnState, { recursive: true });
    await mkdir(environment.PATH);
    await writeInstallRecord(recordPath, record);
    const run = (action: string) => runGeminiPageCommand([action, "gemini"], { environment, platform: "linux", adapter, prove, print: line => output.push(line) });
    for (const args of [["close", "claude"], ["show", "gemini"]]) assert.equal(await runGeminiPageCommand(args, { environment, platform: "linux", adapter, prove, print: line => output.push(line) }), 2);
    assert.deepEqual(output.splice(0), ["Usage: cairn model-gateway close gemini", "Usage: cairn model-gateway <open|close> gemini"]);
    // wl-copy fails here as it does without Wayland, and this xclip keeps the text but does not give it back.
    await writeFile(join(environment.PATH, "wl-copy"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    await writeFile(join(environment.PATH, "xclip"), '#!/bin/sh\n[ $# = 2 ] || exit 0\nexec /bin/cat > "$0.held"\n', { mode: 0o700 });
    assert.equal(await run("open"), 1);
    assert.deepEqual(output, ["Key not copied: no clipboard here."]);
    assert.equal(await readFile(join(environment.PATH, "xclip.held"), "utf8") === "", true, "a copy that is not confirmed is emptied");
    await writeFile(join(environment.PATH, "xclip"), '#!/bin/sh\n[ $# = 2 ] || exec /bin/cat "$0.held"\necho "$@" > "$0.arguments"\nexec /bin/cat > "$0.held"\n', { mode: 0o700 });
    assert.equal(await run("open"), 0);
    assert.equal(await readFile(join(environment.PATH, "xclip.held"), "utf8") === state.secret, true);
    assert.equal(await readFile(join(environment.PATH, "xclip.arguments"), "utf8"), "-selection clipboard\n");
    assert.equal(output.at(-1), "Key copied. Open http://127.0.0.1:8317/management.html and paste it.");
    assert.deepEqual(settings(), PAGE_ON);
    assert.equal(await run("close"), 0);
    assert.deepEqual([settings(), output.at(-1)], [PAGE_OFF, "Gemini page is off."]);
    assert.equal(output.join("\n").includes(state.secret), false);
  });
});

void test("a copy that hangs after the write says that it is not confirmed, on every platform", { skip: process.platform === "win32", timeout: 60_000 }, async () => {
  await withTemporaryDirectory(async directory => {
    const { adapter, state, record, output, prove } = await geminiWithoutPage();
    const environment = { HOME: directory, XDG_STATE_HOME: join(directory, "state"), PATH: join(directory, "bin") };
    const { recordPath, cairnState } = resolveHostInstallPaths(environment, "");
    await mkdir(cairnState, { recursive: true });
    await mkdir(environment.PATH);
    await writeInstallRecord(recordPath, record);
    const inheritedPath = process.env.PATH;
    try {
      // Without an installed wl-copy, xclip is the one that runs. The Windows program is found on this process's own PATH.
      process.env.PATH = environment.PATH;
      for (const [platform, program] of [["linux", "xclip"], ["win32", "powershell.exe"]] as const) {
        const standIn = join(environment.PATH, program);
        // It takes the text and hangs; asked again, to empty the clipboard, it fails.
        await writeFile(standIn, '#!/bin/sh\n[ ! -e "$0.written" ] || exit 1\n/bin/cat > "$0.held"\n: > "$0.written"\nexec /bin/sleep 1000\n', { mode: 0o700 });
        const limits: AbortController[] = [];
        const clipboardLimit = () => { limits.push(new AbortController()); return limits.at(-1)!.signal; };
        const opened = runGeminiPageCommand(["open", "gemini"], { environment, platform, adapter, prove, clipboardLimit, print: line => output.push(line) });
        while (!existsSync(standIn + ".written")) await new Promise(resolve => setImmediate(resolve));
        for (const limit of limits) limit.abort();
        assert.equal(await opened, 1);
        assert.deepEqual(output.splice(0), ["Copy not confirmed. Clear your clipboard."], platform);
        assert.equal(await readFile(standIn + ".held", "utf8") === state.secret, true);
      }
    } finally { process.env.PATH = inheritedPath; }
  });
});

void test("the Windows clipboard holds a copied key and is told to keep it out of history and cloud sync", { skip: process.platform !== "win32" }, async () => {
  assert.equal(await copyToClipboard("made-up-key-0123456789", "win32", process.env), "copied");
  // The clipboard cuts a text at its first NUL, so this one reads back shorter and is not confirmed.
  assert.equal(await copyToClipboard("made-up-key\0-0123456789", "win32", process.env), "not-copied");
  const held = await withPowerShellScript("Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.Clipboard]::ContainsText()", args => runToolProcess("powershell.exe", ["-STA", ...args]));
  assert.equal(held.stdout.trim(), "False");
});

/** The calls a move makes, with the saved list the caller would keep. */
async function moveGateway(t: TestContext) {
  const gateway = await stoppable(t);
  const run = (signals = { count: 0 }) => stopRun(gateway.context, { gateway: gateway.gateway, clock: gateway.clock, progress: gateway.context.progress! }, signals);
  return { ...gateway, run };
}
const containerStates = ({ adapter }: Stoppable) => [...adapter.containers.values()]
  .map(({ name, restart, running }) => `${name} ${restart} ${running ? "up" : "down"}`).sort();
const BEFORE_MOVE = ["cliproxyapi always up", "codex-lb always up", "teamclaude always up"];
const HELD = ["cliproxyapi-moving no down", "codex-lb-moving no down", "teamclaude-moving no down"];
const isChange = (args: readonly string[]) => ["update", "rename", "stop", "start", "rm"].includes(args[1]!);

void test("a move stop blocks and stops every gateway, releases twice, stops again and removes the containers", async (t) => {
  const gateway = await moveGateway(t);
  const { adapter, run } = gateway;
  let saved: readonly HeldGateway[] = [];
  let changesAtSave = -1;
  const stopsAtSave: (readonly [number, boolean])[] = [];
  const save = (held: readonly HeldGateway[]) => { saved = held; stopsAtSave.push([gatewayStops(gateway).length, held.every((entry) => entry.stopping !== undefined)]); if (changesAtSave < 0) changesAtSave = adapter.calls.filter((call) => isChange(call.argumentsList)).length; return Promise.resolve(); };
  assert.deepEqual((await stopGatewaysForMove(run(), save)).problems, []);
  assert.equal(changesAtSave, 0);
  assert.deepEqual(stopsAtSave, [[0, false], [0, true]]);
  assert.deepEqual(saved.map((entry) => entry.stopping), ["first", "first", "first"]);
  assert.deepEqual(containerStates(gateway), HELD);
  assert.deepEqual(gatewayStops(gateway).map((stop) => stop.length), [3]);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual(await releaseGateways(run(), saved), { gone: [], problems: [] });
    assert.deepEqual(containerStates(gateway), BEFORE_MOVE);
    for (const container of adapter.containers.values()) container.startedAt = "released";
  }
  const again = await stopGatewaysForMove(run(), save);
  assert.deepEqual([again.problems, containerStates(gateway)], [[], HELD]);
  adapter.volumes.add("codex-lb-data");
  assert.deepEqual(await removeHeldGateways(run(), again.held), { left: [] });
  assert.deepEqual(await removeHeldGateways(run(), again.held), { left: [] });
  assert.deepEqual([adapter.containers.size, [...adapter.volumes]], [0, ["codex-lb-data"]]);
  assert.equal(adapter.calls.some(({ argumentsList }) => argumentsList[1] === "rm" && argumentsList.length !== 3), false);
});

void test("an unclean move stop names the gateway and starts nothing", async (t) => {
  const gateway = await moveGateway(t);
  gateway.adapter.endings.set("codex-lb-moving", { exitCode: 137 });
  const { problems } = await stopGatewaysForMove(gateway.run(), () => Promise.resolve());
  assert.deepEqual(problems, ["codex-lb-moving did not close cleanly (exit code 137)."]);
  assert.deepEqual(containerStates(gateway), HELD);
  assert.equal(gateway.adapter.calls.some(({ argumentsList }) => argumentsList[1] === "start"), false);
});

void test("release puts everything back after a break behind any single change of a move stop", async (t) => {
  // Three policies, three names and one stop.
  for (let last = 1; last <= 7; last += 1) {
    const gateway = await moveGateway(t);
    const run = gateway.adapter.run.bind(gateway.adapter);
    let changes = 0;
    let broken = false;
    gateway.adapter.run = async (argumentsList, mode) => {
      if (broken) throw new Error("break");
      const result = await run(argumentsList, mode);
      if (isChange(argumentsList) && ++changes === last) { broken = true; throw new Error("break"); }
      return result;
    };
    let saved: readonly HeldGateway[] = [];
    await stopGatewaysForMove(gateway.run(), (held) => { saved = held; return Promise.resolve(); }).then(
      () => assert.fail(`break ${last} did not stop the move`), () => undefined);
    assert.equal(changes, last);
    gateway.adapter.run = run;
    assert.deepEqual(await releaseGateways(gateway.run(), saved), { gone: [], problems: [] }, `break ${last}`);
    assert.deepEqual(containerStates(gateway), BEFORE_MOVE, `break ${last}`);
  }
});

const moveRefusals: readonly Readonly<{ label: string; arrange: (gateway: Stoppable) => void; save?: () => Promise<void>; says: RegExp }>[] = [
  { label: "the list cannot be saved", arrange: () => undefined, save: () => Promise.reject(new Error("disk full")), says: /disk full/u },
  { label: "a stopped container of someone else holds a volume", arrange: ({ adapter, codex }) => {
    adapter.containers.set("mine", { ...codex, name: "mine", containerId: "e".repeat(64), running: false });
  }, says: /^mine uses the gateway volume codex-lb-data\. Remove it first\.$/u },
  { label: "a name it needs is taken", arrange: ({ adapter, codex }) => {
    adapter.containers.set("codex-lb-moving", { ...codex, name: "codex-lb-moving", containerId: "e".repeat(64), volume: "elsewhere", running: false });
  }, says: /^A container named codex-lb-moving is already there\. Remove it first\.$/u },
  { label: "a recorded server is gone", arrange: ({ adapter }) => { adapter.containers.delete("codex-lb"); }, says: /^codex-lb is gone\. Nothing was stopped\.$/u },
];

for (const { label, arrange, save = () => Promise.resolve(), says } of moveRefusals) {
  void test(`a move stop changes nothing when ${label}`, async (t) => {
    const gateway = await moveGateway(t);
    arrange(gateway);
    await assert.rejects(stopGatewaysForMove(gateway.run(), save), { message: says });
    assert.equal(gateway.adapter.calls.some((call) => isChange(call.argumentsList)), false);
  });
}

void test("a gateway that was down before a move stop is not judged and stays down on release", async (t) => {
  const gateway = await moveGateway(t);
  Object.assign(gateway.codex, { running: false, exitCode: 1 });
  const { held, problems } = await stopGatewaysForMove(gateway.run(), () => Promise.resolve());
  assert.deepEqual(problems, []);
  assert.deepEqual(held.find((entry) => entry.name === "codex-lb")?.wasDown, { exitCode: 1, startedAt: "first" });
  assert.deepEqual(await releaseGateways(gateway.run(), held), { gone: [], problems: [] });
  assert.deepEqual(containerStates(gateway), ["cliproxyapi always up", "codex-lb always down", "teamclaude always up"]);
});

void test("removal refuses a gateway that ran since the move stop and leaves an owner's one unless named", async (t) => {
  const gateway = await moveGateway(t);
  const { adapter, codex, gemini, run } = gateway;
  const owned = gateway.gateway.resources.map((entry) => entry.name === "codex-lb" ? { ...entry, containerId: "f".repeat(64), created: false } : entry);
  Object.assign(gateway.gateway, { resources: owned });
  const { held } = await stopGatewaysForMove(run(), () => Promise.resolve());
  gemini.startedAt = "later";
  await assert.rejects(removeHeldGateways(run(), held), { message: "cliproxyapi-moving has run since the stop. Nothing was removed." });
  assert.equal(adapter.containers.size, 3);
  delete gemini.startedAt;
  assert.deepEqual(await removeHeldGateways(run(), held), { left: ["codex-lb-moving"] });
  assert.deepEqual([...adapter.containers.values()], [codex]);
  assert.deepEqual(await removeHeldGateways(run(), held, ["codex-lb"]), { left: [] });
  assert.equal(adapter.containers.size, 0);
});

const unsaved = () => Promise.resolve();

void test("a run of a gateway gets one move stop signal over all calls", async (t) => {
  const gateway = await moveGateway(t);
  const { adapter, claude, run } = gateway;
  adapter.endings.set("teamclaude-moving", { running: true });
  const sent: (readonly (string | undefined)[])[] = [];
  const save = (held: readonly HeldGateway[]) => { sent.push(held.map((entry) => entry.stopping)); return Promise.resolve(); };
  const first = await stopGatewaysForMove(run(), save);
  const again = await stopGatewaysForMove(run(), save, first.held);
  for (const { problems } of [first, again]) assert.deepEqual(problems, ["teamclaude-moving is still closing."]);
  assert.equal(gatewayStops(gateway).length, 1);
  assert.deepEqual(sent.at(1), ["first", "first", "first"]);
  claude.startedAt = "later";
  adapter.endings.clear();
  assert.deepEqual((await stopGatewaysForMove(run(), save, again.held)).problems, []);
  assert.deepEqual(gatewayStops(gateway).map((stop) => stop.length), [3, 1]);
});

void test("rollback waits for a signalled gateway even while its port answers", async (t) => {
  const gateway = await moveGateway(t);
  const { adapter, claude, run } = gateway;
  adapter.endings.set("teamclaude-moving", { running: true });
  const first = await stopGatewaysForMove(run(), unsaved);
  const release = { ...run(), context: { ...gateway.context, probe: () => Promise.resolve(true) } };
  const before = gateway.clock.now();
  assert.deepEqual((await releaseGateways(release, first.held)).problems, ["teamclaude is still closing."]);
  assert.ok(gateway.clock.now() > before, "rollback waited for Docker to close");
  assert.deepEqual([claude.name, claude.restart, gatewayStops(gateway).length], ["teamclaude", "always", 1]);
  gateway.clock.schedule(() => { adapter.containers.delete(claude.name); }, 1);
  assert.ok((await releaseGateways(release, first.held)).gone.includes("teamclaude"));
});
void test("a move stop sends no signal to a gateway that does not answer on its port", async (t) => {
  const gateway = await moveGateway(t);
  const { context, claude } = gateway;
  const probe = context.probe!;
  const closing = { ...context, probe: (...given: Parameters<typeof probe>) => given[1] === 3456 ? Promise.resolve(false) : probe(...given) };
  const { problems } = await stopGatewaysForMove({ ...gateway.run(), context: closing }, unsaved);
  assert.deepEqual(problems, ["teamclaude-moving is still closing."]);
  assert.equal(gatewayStops(gateway).some((stop) => stop.includes(claude.containerId)), false);
});

void test("rollback leaves a gateway down if it was down before the move and ran again during the stop", async (t) => {
  const gateway = await moveGateway(t);
  const { adapter, codex, run } = gateway;
  Object.assign(codex, { running: false, exitCode: 1 });
  const first = await stopGatewaysForMove(run(), unsaved);
  Object.assign(codex, { running: true, startedAt: "later" });
  adapter.endings.set("codex-lb-moving", { exitCode: 137 });
  const again = await stopGatewaysForMove(run(), unsaved, first.held);
  assert.deepEqual(again.problems, ["codex-lb-moving did not close cleanly (exit code 137)."]);
  assert.deepEqual(await releaseGateways(run(), again.held), { gone: [], problems: [] });
  assert.deepEqual(containerStates(gateway), ["cliproxyapi always up", "codex-lb always down", "teamclaude always up"]);
  gateway.claude.startedAt = "released";
  gateway.gemini.startedAt = "released";
  Object.assign(codex, { running: true, startedAt: "external" });
  assert.deepEqual(await releaseGateways(run(), again.held), { gone: [], problems: ["codex-lb was started outside the move. Stop it before retrying."] });
});

void test("a move stop is not clean when WSL cannot save its files", async (t) => {
  const gateway = await moveGateway(t);
  gateway.adapter.syncWsl = () => Promise.resolve({ exitCode: 1, stdout: "" });
  const { held, problems } = await stopGatewaysForMove(gateway.run(), unsaved);
  assert.deepEqual(problems, ["WSL could not save its files."]);
  assert.equal(held.some((entry) => entry.startedAt !== undefined), false);
});

for (const [when, hit, stops] of [["while the names change", "rename", 0], ["at the last volume check", "ls", 2]] as const) {
  void test(`Ctrl+C ${when} leaves a move stop unfinished`, async (t) => {
    const gateway = await moveGateway(t);
    const signals = { count: 0 };
    const helper = { ...gateway.claude, name: "teamclaude-login", containerId: "d".repeat(64), ports: {} };
    gateway.adapter.containers.set(helper.name, helper);
    Object.assign(gateway.gateway, { resources: [...gateway.gateway.resources, gateway.entry(helper)] });
    const run = gateway.adapter.run.bind(gateway.adapter);
    gateway.adapter.run = (argumentsList, mode) => {
      if (argumentsList[1] === hit && (hit === "rename" || gatewayStops(gateway).length > 0 && argumentsList.some((argument) => argument.startsWith("volume=")))) signals.count = 1;
      return run(argumentsList, mode);
    };
    const { problems } = await stopGatewaysForMove(gateway.run(signals), unsaved);
    const sent = gateway.adapter.calls.filter((call) => call.argumentsList[1] === "stop").length;
    assert.deepEqual([problems, sent], [["Interrupted."], stops]);
  });
}

void test("release brings back the other gateways when one is gone", async (t) => {
  const gateway = await moveGateway(t);
  const { held } = await stopGatewaysForMove(gateway.run(), unsaved);
  gateway.adapter.containers.delete("codex-lb-moving");
  assert.deepEqual(await releaseGateways(gateway.run(), held), { gone: ["codex-lb"], problems: [] });
  assert.deepEqual(containerStates(gateway), ["cliproxyapi always up", "teamclaude always up"]);
});

void test("an owner's gateway that ran since the move stop refuses every removal", async (t) => {
  const gateway = await moveGateway(t);
  const owned = gateway.gateway.resources.map((entry) => entry.name === "codex-lb" ? { ...entry, containerId: "f".repeat(64), created: false } : entry);
  Object.assign(gateway.gateway, { resources: owned });
  const { held } = await stopGatewaysForMove(gateway.run(), unsaved);
  gateway.codex.startedAt = "later";
  await assert.rejects(removeHeldGateways(gateway.run(), held), { message: "codex-lb-moving has run since the stop. Nothing was removed." });
  assert.equal(gateway.adapter.containers.size, 3);
});

void test("removal keeps a released gateway that did not start", async (t) => {
  const gateway = await moveGateway(t);
  const { adapter, codex, run } = gateway;
  const { held } = await stopGatewaysForMove(run(), unsaved);
  await adapter.run(["container", "rename", codex.containerId, "codex-lb"]);
  assert.deepEqual(await removeHeldGateways(run(), held), { left: ["codex-lb"] });
  assert.deepEqual([...adapter.containers.values()], [codex]);
});

void test("removal with a list from an unfinished move stop says the stop was not finished", async (t) => {
  const gateway = await moveGateway(t);
  gateway.adapter.endings.set("codex-lb-moving", { exitCode: 137 });
  const { held } = await stopGatewaysForMove(gateway.run(), unsaved);
  await assert.rejects(removeHeldGateways(gateway.run(), held), { message: "The stop was not finished. Nothing was removed." });
  assert.equal(gateway.adapter.containers.size, 3);
});

void test("a move stop, release and removal are refused while an update is open", async (t) => {
  const gateway = await moveGateway(t);
  Object.assign(gateway.gateway, { move: { step: "copied" } });
  const refused = { message: "A TeamClaude update is not finished. Run: cairn model-gateway update" };
  await assert.rejects(stopGatewaysForMove(gateway.run(), unsaved), refused);
  await assert.rejects(releaseGateways(gateway.run(), []), refused);
  await assert.rejects(removeHeldGateways(gateway.run(), []), refused);
  assert.equal(gateway.adapter.calls.length, 0);
});

void test("a move stop takes a gateway's volume from the install record", async (t) => {
  const gateway = await moveGateway(t);
  Object.assign(gateway.codex, { extraMounts: [{ Type: "volume", Name: "logs", Destination: "/logs", RW: true }] });
  const { held } = await stopGatewaysForMove(gateway.run(), unsaved);
  assert.equal(held.find((entry) => entry.name === "codex-lb")?.volume, "codex-lb-data");
});

void test("a move stop refuses when Docker keeps a restart policy", async (t) => {
  const gateway = await moveGateway(t);
  gateway.adapter.restartUpdateResults.set(gateway.codex.containerId, { exitCode: 0, stdout: "" });
  await assert.rejects(stopGatewaysForMove(gateway.run(), unsaved), { message: "Docker could not block codex-lb." });
  assert.equal(gatewayStops(gateway).length, 0);
});

void test("a gateway that ran again and ended during a move stop is named as started", async (t) => {
  const gateway = await moveGateway(t);
  const run = gateway.adapter.run.bind(gateway.adapter);
  gateway.adapter.run = async (argumentsList, mode) => {
    const result = await run(argumentsList, mode);
    if (argumentsList[1] === "stop") gateway.codex.startedAt = "later";
    return result;
  };
  const { problems } = await stopGatewaysForMove(gateway.run(), unsaved);
  assert.deepEqual(problems, ["codex-lb-moving was started during the stop."]);
});

void test("a gateway that started and died while WSL saved its files leaves a move stop unfinished", async (t) => {
  const gateway = await moveGateway(t);
  gateway.adapter.syncWsl = () => {
    Object.assign(gateway.codex, { startedAt: "later", exitCode: 137 });
    return Promise.resolve({ exitCode: 0, stdout: "" });
  };
  const { held, problems } = await stopGatewaysForMove(gateway.run(), unsaved);
  assert.deepEqual(problems, ["codex-lb-moving was started during the stop."]);
  assert.equal(held.some((entry) => entry.startedAt !== undefined), false);
});

void test("release goes on past a gateway Docker cannot release, and does not start it", async (t) => {
  const gateway = await moveGateway(t);
  const { held } = await stopGatewaysForMove(gateway.run(), unsaved);
  gateway.adapter.restartUpdateResults.set(gateway.claude.containerId, { exitCode: 1, stdout: "" });
  assert.deepEqual(await releaseGateways(gateway.run(), held), { gone: [], problems: ["Docker could not release teamclaude."] });
  assert.deepEqual(containerStates(gateway), ["cliproxyapi always up", "codex-lb always up", "teamclaude no down"]);
});

for (const [when, during, saves] of [["the port check", "probe", 1], ["the save of the marks", "save", 3]] as const) {
  void test(`Ctrl+C during ${when} sends no move stop signal`, async (t) => {
    const gateway = await moveGateway(t);
    const signals = { count: 0 };
    const probe = gateway.context.probe!;
    const context = { ...gateway.context, probe: (...given: Parameters<typeof probe>) => { if (during === "probe") signals.count = 1; return probe(...given); } };
    let saved = 0;
    const save = () => { if (++saved === 2 && during === "save") signals.count = 1; return Promise.resolve(); };
    const { problems, held } = await stopGatewaysForMove({ ...gateway.run(signals), context }, save);
    assert.deepEqual([problems, saved, gatewayStops(gateway).length], [["Interrupted."], saves, 0]);
    assert.ok(held.every(entry => entry.stopping === undefined));
    assert.deepEqual(await releaseGateways(gateway.run(), held), { gone: [], problems: [] });
  });
}

void test("a removal that failed on the second of three gateways finishes on the next call", async (t) => {
  const gateway = await moveGateway(t);
  const { adapter, codex } = gateway;
  const owned = gateway.gateway.resources.map((entry) => entry.name === "codex-lb" ? { ...entry, containerId: "f".repeat(64), created: false } : entry);
  Object.assign(gateway.gateway, { resources: owned });
  const { held } = await stopGatewaysForMove(gateway.run(), unsaved);
  const run = adapter.run.bind(adapter);
  adapter.run = (argumentsList, mode) => argumentsList[1] === "rm" && argumentsList[2] === codex.containerId
    ? Promise.resolve({ exitCode: 1, stdout: "" }) : run(argumentsList, mode);
  await assert.rejects(removeHeldGateways(gateway.run(), held, ["codex-lb"]), { message: "Docker could not remove codex-lb-moving." });
  assert.equal(adapter.containers.size, 2);
  adapter.run = run;
  assert.deepEqual(await removeHeldGateways(gateway.run(), held, ["codex-lb"]), { left: [] });
  assert.equal(adapter.containers.size, 0);
});

void test("update create arguments keep the container name and per-kind flags for TeamClaude and CLIProxyAPI", () => {
  const plan = buildPlan(resolve("/fixture"), undefined, ["claude", "gemini"])!;
  const oldId = fakeContainerId("old");
  const claudeArgs = updateCreateArguments(plan.teamClaude, oldId);
  const geminiArgs = updateCreateArguments(plan.cliproxy, oldId);
  assert.deepEqual(claudeArgs.slice(0, 5), ["create", "--label", `${GATEWAY_MOVE_LABEL}=${oldId}`, "--name", "teamclaude"]);
  assert.deepEqual(geminiArgs.slice(0, 5), ["create", "--label", `${GATEWAY_MOVE_LABEL}=${oldId}`, "--name", "cliproxyapi"]);
  for (const flag of ["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--log-driver", "none", "--tmpfs", MODEL_GATEWAY_IMAGES.gemini.repoDigest]) {
    assert.ok(geminiArgs.includes(flag), geminiArgs.join(" "));
  }
});

void test("limited and survivingSignals wrap runWithInput when present and forward only the finished attempt's output", async () => {
  const clock = new SteppedAdmissionClock();
  const baseOnly: ModelGatewayDockerAdapter = { run: () => Promise.resolve({ exitCode: 0, stdout: "" }), hostPath: (path) => Promise.resolve(path) };
  assert.equal(limited(baseOnly, clock, 500).runWithInput, undefined);
  assert.equal(survivingSignals({ context: { adapter: baseOnly }, signals: { count: 0 } }).runWithInput, undefined);
  let aborted = false;
  const timed = limited({ ...baseOnly, runWithInput: (_args, _input, signal) => new Promise((resolveCall) => {
    signal?.addEventListener("abort", () => { aborted = true; resolveCall({ exitCode: 1, stdout: "" }); });
    clock.step(500);
  }) }, clock, 500);
  assert.equal((await timed.runWithInput!(["exec"], () => Promise.resolve(""))).exitCode, 1);
  assert.equal(aborted, true);
  const signals = { count: 0 };
  let attempt = 0;
  const received: Array<readonly [string, "stdout" | "stderr"]> = [];
  const wrapped = survivingSignals({ context: { adapter: { ...baseOnly, runWithInput: (_args, _input, _signal, output) => {
    attempt += 1;
    if (attempt === 1) {
      output?.("partial-", "stdout");
      signals.count += 1;
      return Promise.resolve({ exitCode: 130, stdout: "" });
    }
    output?.("complete", "stdout");
    return Promise.resolve({ exitCode: 0, stdout: "" });
  } } }, signals });
  assert.equal((await wrapped.runWithInput!(["exec"], () => Promise.resolve(""), undefined, (chunk, stream) => received.push([chunk, stream]))).exitCode, 0);
  assert.deepEqual([attempt, received], [2, [["complete", "stdout"]]]);
});

void test("rollback sends one graceful stop, waits through Ctrl+C until down, then removes the new container before starting the old one", async (context) => {
  const gateway = await movable(context);
  const { adapter, server } = gateway;
  assert.equal(await gateway.update({ stdinIsTerminal: true, loginPrompt: () => Promise.resolve("n") }, ["update"]), 1);
  assert.ok(gateway.output.includes("It can take up to 9 minutes."), gateway.output.join("\n"));
  gateway.output.length = 0;
  adapter.healthOf = (id) => id === newServerId ? "unhealthy" : undefined;
  const run = adapter.run.bind(adapter);
  const steps: string[] = [];
  let newStops = 0, polls = 0;
  adapter.run = (argumentsList, mode) => {
    if (argumentsList[1] === "stop" && argumentsList.includes(newServerId)) {
      newStops += 1;
      assert.equal(argumentsList[argumentsList.indexOf("--time") + 1], String(MODEL_GATEWAY_STOP_SECONDS.claude));
      steps.push("stop");
      if (newStops === 1) {
        process.emit("SIGINT");
        return Promise.resolve({ exitCode: 130, stdout: "" });
      }
      return Promise.resolve({ exitCode: 0, stdout: "" });
    }
    if (argumentsList[1] === "inspect" && argumentsList.at(-1) === newServerId && steps.includes("stop") && adapter.containers.get("teamclaude")?.running) {
      if (++polls === 2) { adapter.containers.get("teamclaude")!.running = false; steps.push("down"); }
    }
    if (argumentsList[1] === "rm" && argumentsList.includes(newServerId)) {
      assert.equal(argumentsList.includes("--force"), false);
      steps.push("rm");
    }
    if (argumentsList[1] === "start" && argumentsList.includes(server.containerId)) steps.push("start-old");
    return run(argumentsList, mode);
  };
  assert.equal(await gateway.update(), 1);
  assert.deepEqual([newStops, steps, serving(gateway), (await gateway.saved()).move], [1, ["stop", "down", "rm", "start-old"], oldBack(gateway), undefined]);
});

void test("rollback leaves the update open without removing or starting when the new container does not stop in time", async (context) => {
  const gateway = await movable(context);
  const { adapter } = gateway;
  adapter.healthOf = (id) => id === newServerId ? "unhealthy" : undefined;
  const run = adapter.run.bind(adapter);
  let stuck = true;
  adapter.run = (argumentsList, mode) => stuck && argumentsList[1] === "stop" && argumentsList.includes(newServerId)
    ? Promise.resolve({ exitCode: 1, stdout: "" }) : run(argumentsList, mode);
  assert.equal(await gateway.update(), 1);
  assert.ok(gateway.output.includes("The new TeamClaude did not stop in time; the update stays open."), gateway.output.join("\n"));
  assert.ok(gateway.output.includes("TeamClaude is not confirmed running. Run: cairn model-gateway update"), gateway.output.join("\n"));
  assert.deepEqual([adapter.containers.get("teamclaude")?.running, adapter.containers.get("teamclaude-previous")?.running, (await gateway.saved()).move?.step], [true, false, "returning"]);
  stuck = false;
  adapter.containers.get("teamclaude")!.running = false;
  assert.equal(await gateway.update({}, ["update"]), 1);
  assert.deepEqual([serving(gateway), (await gateway.saved()).move], [oldBack(gateway), undefined]);
});

const GEMINI_MOVE_BASE = { oldImage: "eceasy/cli-proxy-api:v8.1.0", oldDigest: `eceasy/cli-proxy-api@sha256:${"a".repeat(64)}`,
  newImage: MODEL_GATEWAY_IMAGES.gemini.reference, newDigest: MODEL_GATEWAY_IMAGES.gemini.repoDigest, accounts: [], keyRequired: true } as const;

void test("a saved Gemini update validates strictly and blocks install, setup, stop, and move with its own command", async (context) => {
  const baseMove = { step: "stopping", oldId: fakeContainerId("cliproxyapi", 9), ...GEMINI_MOVE_BASE } as const;
  const recordBase = { publicCaPath: resolve("/fixture/ca.pem"), resources: [{ kind: "volume", name: "cliproxyapi-data", created: true }] };
  assert.equal(validModelGatewayRecord({ ...recordBase, move: baseMove }), true);
  assert.equal(validModelGatewayRecord({ ...recordBase, move: { ...baseMove, kind: "gemini" } }), true);
  for (const invalid of ["claude", "codex", "", null, 1]) assert.equal(validModelGatewayRecord({ ...recordBase, move: { ...baseMove, kind: invalid } }), false);
  const geminiMove = { ...baseMove, kind: "gemini" as const };
  const open = gatewayMoveOpen(geminiMove);
  assert.deepEqual(open, { command: "cairn model-gateway update gemini", message: "A cliproxyapi update is not finished. Run: cairn model-gateway update gemini" });
  const gateway = await stoppable(context);
  await gateway.save({ move: geminiMove });
  const record = await readInstallRecord(gateway.paths.recordPath, []);
  const signal = new AbortController().signal;
  assert.deepEqual(await inspectGatewayContainers({ adapter: gateway.adapter, stateDirectory: gateway.paths.cairnState, record, kinds: ["gemini"], signal }), { state: "unknown", reason: open.message });
  assert.deepEqual(await inspectGatewayContainers({ adapter: gateway.adapter, stateDirectory: gateway.paths.cairnState, record, kinds: ["claude"], signal }), { state: "done-and-ours" });
  assert.deepEqual(await inspectBalancer({ adapter: gateway.adapter, codexGatewayImage: undefined, stateDirectory: gateway.paths.cairnState, record, balancer: "gemini", signal }), { state: "conflicting", reason: open.message });
  assert.equal(await checkResources({ adapter: gateway.adapter, codexGatewayImage: undefined, record, balancers: ["claude", "gemini"], stateDirectory: gateway.paths.cairnState, askForSignIn: false }), open.message);
  assert.deepEqual(await earlierGatewayPinLines(gateway.adapter, record, gateway.clock), [open.message]);
  await assert.rejects(stopGatewaysForMove(stopRun(gateway.context, { gateway: record.modelGateway!, clock: gateway.clock, progress: gateway.context.progress! }, { count: 0 }), unsaved), { message: open.message });
  await recordOpenMove(HELD_MOVE, gateway.context.environment);
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 1);
  assert.deepEqual(gateway.output, [MOVE_LINE, `Then run: ${open.command}`, NOTHING_STOPPED]);
  const failList: ModelGatewayDockerAdapter = { hostPath: (path) => gateway.adapter.hostPath(path), run: (args, mode) => args[1] === "ls" ? Promise.resolve({ exitCode: 1, stdout: "" }) : gateway.adapter.run(args, mode) };
  const preview = await previewGateway(record.modelGateway, failList);
  assert.ok(preview.includes("Docker could not list the cliproxyapi update's containers"), preview.join("\n"));
  assert.equal(preview.some((line) => line.includes(geminiMove.newImage)), false, preview.join("\n"));
});

void test("gateway stop on a closed machine stops both containers of a saved Gemini update beside TeamClaude", async (context) => {
  const gateway = await stoppable(context);
  const { claude, codex, gemini, adapter } = gateway;
  const oldId = gemini.containerId, newId = fakeContainerId("cliproxyapi", 2);
  const oldGemini = { ...gemini, name: "cliproxyapi-previous", restart: "always" };
  adapter.containers.set(oldGemini.name, oldGemini);
  Object.assign(gemini, { containerId: newId, restart: "always" });
  const move = { kind: "gemini", step: "starting", oldId, newId, ...GEMINI_MOVE_BASE } as const;
  await gateway.save({ move });
  await recordMovedGateways(gateway.context.environment, "old");
  assert.equal(await runModelGatewayStopCommand(["stop", "--yes"], gateway.context), 0, gateway.output.join("\n"));
  assert.deepEqual([claude.running, codex.running, oldGemini.running, gemini.running, claude.restart, oldGemini.restart, gemini.restart], [false, false, false, false, "no", "no", "no"]);
  assert.deepEqual((JSON.parse(await readFile(gateway.paths.recordPath, "utf8")) as InstallRecord).modelGateway?.move, move);
});

void test("update refuses a saved update of the other kind in both open and accepted steps", async (context) => {
  for (const step of ["starting", "accepted"] as const) {
    const gateway = await movable(context);
    const move = { kind: "gemini", step, oldId: fakeContainerId("cliproxyapi", 9), newId: fakeContainerId("cliproxyapi"), ...GEMINI_MOVE_BASE } as const;
    gateway.record.modelGateway = { ...gateway.record.modelGateway!, move };
    await writeInstallRecord(gateway.paths.recordPath, gateway.record);
    gateway.adapter.calls.length = 0;
    assert.equal(await gateway.update(), 1);
    assert.deepEqual([gateway.output, gateway.adapter.calls, (await gateway.saved()).move], [[gatewayMoveOpen("gemini").message], [], move]);
  }
});
