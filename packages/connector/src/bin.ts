#!/usr/bin/env node
import { createAppAgentRelay } from "./app-agent/relay.ts";
import { corpusToolsReader } from "./mcp-registration.ts";
import { execFile } from "node:child_process";
import { runGatewayPrepareChild, runGatewayTransferChild } from "./gateway-prepare-child.ts";
import { randomUUID } from "node:crypto";
import { GATEWAY_STEP_LIMIT_MILLISECONDS, isGatewayPrepare, isGatewayTransfer, type GatewayRestartState } from "@cairn/contract/host-move";
import type { AccessVerifierOptions } from "@cairn/host-service/access-assertion";
import { isLoopbackBind, SETUP_AGENT_KINDS, type SetupAgentKind } from "@cairn/contract";
import { prepareConnectorLocalListeners, startConnectorGitHubRelay } from "./local-listeners.ts";
import { readGatewaysMovingSync, readGatewayWritesPaused, readRunningMoveSync } from "@cairn/contract/host-record";
import { readHostUpdateHold } from "@cairn/contract/host-state-list";
import { createLaneCopies } from "./lane-copies/setup.ts";
import { GITHUB_CLI_NOT_FOUND, GITHUB_LANE_GIT_NOT_FOUND, installGitHubLaneCommands } from "./github-lane-environment.ts";
import { scheduledGitFetch } from "./github-scheduled-fetch.ts";
import { startLocalReviewHistoryListener } from "./local-review-history.ts";
import { createChoosingJudge, createClaudeJudge, createCodexJudge, createSubscriptionJudge } from "./subscription-judge.ts";
import { readPlaneUsage } from "@cairn/host-service/plane-client";
import { openReviewClaudeRoute, openReviewCodexRoute } from "./model-gateway/launch-route.ts";
import { createPaidJudge } from "./paid-judge.ts";
import { installedReviewAdmissionService, readReviewCredentials, ReviewAdmission, type ReviewAdmissionService } from "@cairn/critic-harness";
import { installedReviewCapacityPublisher } from "./uplink/review-capacity-publisher.ts";
import { createCodexLbAccounts } from "./uplink/codex-lb-accounts.ts";
import { createClaudeAccounts, type BalancerAccounts } from "./uplink/claude-accounts.ts";
import { systemDockerRunner } from "./model-gateway/docker-exec.ts";
import { createCodexLbUsageReader } from "./uplink/codex-lb-usage.ts";
import { createTeamClaudePlanCache, openTeamClaudeUsage, readTeamClaudeStoredPlans } from "./uplink/teamclaude-usage.ts";
import { inspectAgentEnvironment } from "@cairn/agent-environment";
import { manageCodexProfile, reconcileCodexHookRuntime } from "./codex-profile.ts";
import { readVerifiedAgentProfile } from "./agent-profile-store.ts";
import { CorpusReader } from "./corpus/reader.ts";
import { reportHostFaults, roleFaultSender } from "./role-fault-reporter.ts";
import { followMoveEnd, followMoveRecords } from "./move-record-reporter.ts";
import { configureReviewHistoryHost } from "./review-history-host.ts";
import { createWindowsAgentCliResolver, listenForWindowsStop, readWindowsCliVersion, resolveServiceAgentCli, type AgentCliResolution,
  securePrivateDirectory, withSharedPowerShell, withWindowsScriptSignal, type WindowsStopListener } from "@cairn/host-service";
import { museSkillsReader, SlashCommandReader } from "./slash-commands.ts";
import { describeStartupError } from "./startup-error.ts";
import { ShutdownBudget, type ShutdownStep } from "./shutdown.ts";
import { ModelSettingsStore } from "./model-settings.ts";
import { AgentParentLinks, resolveAgentParentLinksPath } from "./agent-parent-links.ts";
import { startSettingsResetServer } from "./settings-reset.ts";
import {
  ownReleasePath, resolveModelSettingsPaths, runningRelease } from "@cairn/contract/config";
import { resolveSetupAnswersPath } from "@cairn/contract/install-config";
import { configuredReviewRoundCheckpoint } from "./review-round-checkpoint.ts";
import { configuredReviewRoundWriter } from "./review-round-writer.ts";
import { homedir, hostname } from "node:os";
import { defaultMachineName, harnessVersionIn } from "@cairn/contract/fleet";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  describeHerdrSession,
  getLocalProviderUsage,
  loadConfig,
  readMachineName,
  readReleaseBuild,
  resolveFleetStatePath,
  withSystemHome,
  resolveConfigFilePath,
  resolveCorpusSyncPaths,
  resolveDispatchRosterPath,
  HERDR_DEFAULT_SESSION_LABEL,
  type CairnConfig,
} from "@cairn/contract/config";
import { CONNECTOR_REVOKED_EXIT_CODE, CORPUS_RELAY_READINESS_WAIT_MS, CORPUS_RELAY_REPLY_MARGIN_MS, sameAgentProfileIdentity, type DaemonFeedSource, type LaneCredential } from "@cairn/contract/fleet";
import { resolveAgentIdentitiesPath } from "./agent-identities.ts";
import { codexSessionRoute } from "./codex-paid-session.ts";
import { paidConversationsPath, paidStartAccount } from "./paid-conversations.ts";
import { createAgentIdentities } from "./agent-identity-runtime.ts";
import { defaultModelReader } from "./model-switch.ts";
import { createCommandProofReader } from "./claude-command-proof.ts";
import { createSessionSettingsReader } from "./session-settings.ts";
import {
  AppliedPaneGeometry,
  HerdrDaemonClient,
  HerdrDaemonResponseError,
  HerdrSocketFeedSource,
  decodeUnixSocketPath,
  monotonicNowMs,
} from "@cairn/herdr-client";
import { FleetConnector, dialTimeoutWithin, type ConnectorTerminalError, type FleetConnectorOptions } from "./connector.ts";
import { daemonHerdrConfigLocator } from "./herdr-server-config.ts";
import { HerdrRestoreGate, type HerdrConfigBinding } from "./model-gateway/herdr-restore-gate.ts";
import { acquireNodeLock, type NodeLock } from "./actions/node-lock.ts";
import { PromptAttachmentStore, startPromptAttachmentSweeps } from "./actions/prompt-attachment-store.ts";
import { ConnectorDirectoryListing } from "./directory/index.ts";
import { claudeNeverOpened, seedClaudeTrust, type ClaudeTrustSeedOptions, type TrustSeedOutcome } from "./trust/claude-trust.ts";
import type { ActionExecutorOptions } from "./actions/executor.ts";
import { seedCodexTrust } from "./trust/codex-trust.ts";
import { checkRunTrust } from "./trust/muse-trust.ts";
import { assertCodexLaunchConfig, codexResumeIsLegacy, prepareCodexProfileLaunch, prepareCodexProfileResume } from "./codex-profile-launch.ts";
import { trustReceiptRun } from "./trust/shared.ts";
import { codexMcpRegistrationReader, resolveCorpusMcpFlags } from "./actions/launch-flags.ts";
import { DaemonProtocolError, getDaemonProtocolLayout } from "./daemon/client-protocol.ts";
import { readMachineCredential } from "./uplink/credential.ts";
import { withoutMuseKeys } from "./child-environment.ts";
import { McpStdioCorpusPublisher } from "./corpus/publisher.ts";
import { DispatchRosterReader } from "./dispatch-roster.ts";
import { codexCatalogRunner, geminiGatewayOffersHelium, museSkillsRunner, LaunchModelProbe, AgentCliPresenceProbe, agentSignedOut, claudePaneKeyAbsent, claudeStopsAtFirstStart, readAgentSignIn, readAgentVersion, type RunCodexCatalog, type CodexCatalogRunnerOptions } from "./launch-models.ts";
import { laneAuthMode, laneLoginContextMatches, LaneCredentialReadings } from "./lane-credentials.ts";
import { HarnessProbe, harnessHomes, routeSourcesFrom, startHarnessReport } from "./harness-versions.ts";
import { paneHarnessAlternatesWritten, paneHarnessCommand, readPaneHarness } from "./pane-harness.ts";
import { createWindowsHarnessObserver, type WindowsHarnessPort } from "./windows-pane-harness.ts";
import { resolveCodexHome, type CodexAppServer } from "./transcript/codex/app-server.ts";
import { createCodexAppServer, createGeminiAcpClient, createMuseServeClient } from "./agent-session-clients.ts";
import { museTranscriptReaderFromConfig } from "./transcript/muse/mapping.ts";
import { claudeTranscriptReaderFromConfig, resolveClaudeHome } from "./transcript/claude/mapping.ts";
import { transcriptMask } from "./transcript/mask.ts";
import { geminiTranscriptReaderFromConfig } from "./transcript/gemini/mapping.ts";
import { createSessionLister } from "./sessions/index.ts";
import { createSessionTokensReader } from "./sessions/tokens.ts";
import { CodexTranscriptReader, threadListedThroughDaemon } from "./transcript/codex/mapping.ts";
import type { UplinkTimer } from "./uplink/socket.ts";
import { agyHome, createPaneReaders } from "./agent-readings.ts";
import { readGeminiNewestAnswer } from "./gemini-session-launch.ts";
import { LaunchRouteTable } from "./launch-routes.ts";
import { prepareMemberClaudeResume, verifyMemberClaudeResume } from "./claude-profile-launch.ts";
import { seedClaudePolicyTrust } from "./claude-profile-policy.ts";
import { resumeClaudeInPane } from "./claude-resume-pane.ts";
import { readClaudeResumeApproval } from "./claude-resume-approval.ts";
import { claudeSettingsDirectory, ClaudeSettingsFiles } from "./model-gateway/claude-settings-files.ts";
import { powershellPrivacy } from "./model-gateway/windows-privacy.ts";
import { launchArgsWith, launchRoutesWith, ModelGateway, dropClaudePortWithoutClaude, dropCodexDefaultWithoutGateway, type ModelGatewayOptions } from "./model-gateway/index.ts";
import { createReviewGateway } from "./model-gateway/review-gateway.ts";
import { GatewayRecordGate, heldUsageReaders } from "./model-gateway/record-gate.ts";
import { gatewayCaReport } from "./gateway-ca-report.ts";
import { FleetGatewayFollower } from "./fleet-gateway-follower.ts";
import { GatewayLeftoverLook } from "./model-gateway/leftover-look.ts";
import { finishFleetGatewayChange } from "./fleet-gateway-change.ts";
import { fleetModeRecordPath } from "./fleet-mode-record.ts";
import { AGY_PATH_KEY, GATEWAY_RESTART_BUSY_EXIT, GATEWAY_RESTART_CANCEL, GATEWAY_RESTART_INSPECT, GATEWAY_RESTART_QUEUED_EXIT, GATEWAY_RESTART_STALE_EXIT, GATEWAY_RESTART_REGISTER } from "@cairn/host-service";
import type { WindowsAgyResolver } from "./gemini-windows-agy.ts";
import { agyProblem } from "./gemini-launch-env.ts";
import { EnvironmentProbe, type EnvironmentProbeOptions } from "./environment-probe.ts";
import { canonicalCorpusInbox } from "./corpus/canonical-inbox.ts";
import { collectPublication, systemCollectorDependencies } from "./corpus/publication-collector.ts";
import { CorpusPublicationReporter } from "./corpus/publication-reporter.ts";
import { PublicationJobReader } from "./corpus/publication-job.ts";
import { processTablePlatformFor, readPosixProcessStartedAtMs } from "./process-table.ts";
import { readWindowsProcessStartedAtMs, readWindowsProcessTable } from "./windows-process-end.ts";
import { ActiveRunReader, activeRunDirectory } from "./active-runs.ts";
import { claudeSessionStatusReaderFor, type ClaudeSessionStatusReader } from "./claude-session-status.ts";
import { AgentProcessReader } from "./agent-process-reader.ts";
import { identityPlatformFor } from "./process-capture.ts";
import { hasMuseProofReader, MuseDaemonClient, MuseSessions } from "./muse-sessions.ts";
import { MUSE_LIST_LAUNCH } from "./muse-launch-env.ts";
import { machineDiskReader } from "./machine-disks.ts";
import { updateNeedsPassword } from "./system-service.ts";
import {
  clearDispatchRosterParent,
  forgetDispatchRosterAgent,
  restoreDispatchRosterParent,
  setDispatchRosterParent,
} from "./roster-mutation.ts";
import {
  recordConnectorProcess,
  restartConnector,
  stopUnsupervisedConnector,
} from "./restart.ts";

export class ConnectorStartupError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ConnectorStartupError";
  }
}

export type ConnectorConfig = NonNullable<CairnConfig["connector"]>;
export type ConnectorNodeLockProvider = (
  onCompromised: (error: Error) => void,
) => Promise<NodeLock>;

/**
 * The connector runs on the machine that runs Claude Code, so its own home and spawn root are the
 * ones the trust key has to be measured against.
 */
export function createTrustSeeder(
  config: CairnConfig,
): NonNullable<ActionExecutorOptions["seedTrust"]> {
  const connector = requireConnectorConfig(config);
  return async (request) => {
    const { pinnedClaudeEnvironment } = request;
    if (pinnedClaudeEnvironment === undefined && (request.kind === "muse" || request.kind === "gemini")) {
      return await checkRunTrust({
        readTrusted: request.readTrusted,
        ...(request.kind === "muse" && request.checkOnly === true && request.readTrusted === true
          ? { museTrustFile: join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "muse", "trust.json") } : {}),
        kind: request.kind,
        workingDirectory: request.workingDirectory,
        spawnRoot: connector.paths.spawnRoot,
        homeDirectory: homedir(),
      });
    }
    const receipt = trustReceiptRun(pinnedClaudeEnvironment ?? process.env, process.platform);
    const seedOptions = {
      workingDirectory: request.workingDirectory,
      spawnRoot: connector.paths.spawnRoot,
      completeOnboarding: connector.modelGateway?.claude !== undefined,
      acceptBypass: request.permissionMode === "bypass",
      record: receipt.record,
    };
    const freshOptions = { ...seedOptions, kind: request.kind, homeDirectory: homedir(), readTrusted: request.readTrusted, checkOnly: request.checkOnly };
    const outcome = pinnedClaudeEnvironment !== undefined
      ? await seedClaudePolicyTrust(pinnedClaudeEnvironment, seedOptions)
      : request.kind === "claude" ? await seedInheritedClaudeTrust(freshOptions)
      : await seedCodexTrust({ ...freshOptions, ...(request.codexHome === undefined ? {} : { configDirectory: request.codexHome }) });
    // A missing end marker only shows this write's run as unfinished, so it is reported rather than failing the seed.
    if (outcome === "seeded" && request.checkOnly !== true) {
      await receipt.end()
        .catch((error: unknown) => { writeDiagnostic("could not end the connector's install receipt run", error); });
    }
    return outcome;
  };
}

/** Returns a stored-plan fallback cache only on the machine that runs the TeamClaude gateway container. */
function claudeStoredPlanCache(config: CairnConfig, onDiagnostic: (message: string) => void) {
  const gateway = config.connector?.modelGateway;
  if (gateway?.mode !== "gateway" || gateway.claude === undefined) return undefined;
  return createTeamClaudePlanCache((signal) => readTeamClaudeStoredPlans(systemDockerRunner(process.platform, gateway.dockerHost), signal), onDiagnostic);
}

/** Only a gateway machine serves its balancers' accounts, codex-lb's always on the port it installed. */
export function providerAccountOptions(
  config: CairnConfig, onDiagnostic: (message: string) => void, open: typeof createCodexLbAccounts = createCodexLbAccounts,
): { providerAccounts?: BalancerAccounts } {
  const gateway = config.connector?.modelGateway;
  if (gateway?.mode !== "gateway" || (gateway.claude === undefined && gateway.codex === undefined)) return {};
  const usage = config.connector?.providerUsage?.codex;
  return { providerAccounts: {
    ...(gateway.claude === undefined ? {} : {
      claude: createClaudeAccounts({ docker: systemDockerRunner(process.platform, gateway.dockerHost), onDiagnostic }),
    }),
    ...(gateway.codex === undefined ? {} : {
      codex: open({ installedPort: gateway.codex.port, usagePort: usage?.port, adminLoginPath: usage?.adminLoginPath, onDiagnostic }),
    }),
  } };
}

/** A machine that a move's last steps left out would refuse installs for good, so it asks the host how its running move ended. */
export function followHostOnMoves(environment: NodeJS.ProcessEnv, onDiagnostic: (message: string, error?: unknown) => void,
  localNodeId: string): NonNullable<FleetConnectorOptions["recordedMove"]> {
  const pending = new Set<Promise<void>>();
  let stopped = false;
  return {
    open: () => {
      const move = readRunningMoveSync(environment);
      return move === undefined || move === "unread" ? undefined : { role: move.role, number: move.number };
    },
    ended: (move) => {
      if (stopped) return;
      const work = followMoveEnd(move, environment, localNodeId)
        .then(() => undefined, (error: unknown) => onDiagnostic("The end of a move wasn't saved.", error))
        .finally(() => pending.delete(work));
      pending.add(work);
    },
    stop: () => { stopped = true; return Promise.all(pending).then(() => undefined); },
  };
}

/**
 * Endpoint work is offered only by a gateway machine with the Gemini balancer. Key work takes the Gemini store from the
 * gateway and the Claude one from the accounts it was built with, so both share one lock on TeamClaude's file.
 */
export function gatewayOptions(modelGateway: ModelGateway | undefined, { providerAccounts }: { providerAccounts?: BalancerAccounts },
  environment: NodeJS.ProcessEnv, onDiagnostic: (message: string, error?: unknown) => void) {
  const providerKeys = { ...modelGateway?.providerKeys, ...(providerAccounts?.claude?.keys === undefined ? {} : { claude: providerAccounts.claude.keys }) };
  const google = modelGateway?.googleAccounts;
  const grok = modelGateway?.grokAccounts;
  const accounts = google === undefined ? providerAccounts : { ...providerAccounts, gemini: google, ...(grok === undefined ? {} : { grok }) };
  return {
    // This machine's own record refuses a change that arrives after the host stopped sending them.
    gatewaysMoving: () => readGatewayWritesPaused(environment, (error) => onDiagnostic("The host record can't be read.", error)),
    ...(modelGateway === undefined ? {} : { gatewaysClosed: () => modelGateway.held() !== undefined }),
    ...(accounts === undefined ? {} : { providerAccounts: accounts }),
    ...(Object.keys(providerKeys).length === 0 ? {} : { providerKeys }),
    ...(modelGateway === undefined ? {} : { gatewayKeys: modelGateway.keys, readPaidModel: modelGateway.readPaidModel.bind(modelGateway) }),
    ...(modelGateway?.endpoints === undefined ? {} : { providerEndpoints: modelGateway.endpoints }),
  };
}

/** A lane pane inherits the connector's environment, so its CLAUDE_CONFIG_DIR picks the trust file. */
async function seedInheritedClaudeTrust(options: ClaudeTrustSeedOptions): Promise<TrustSeedOutcome> {
  const configDirectory = process.env.CLAUDE_CONFIG_DIR || undefined;
  return await seedClaudeTrust(configDirectory === undefined ? options : { ...options, configDirectory });
}

export function createConnectorDirectoryListing(
  config: CairnConfig,
  nodeId: string,
): ConnectorDirectoryListing {
  const connectorConfig = requireConnectorConfig(config);
  return new ConnectorDirectoryListing(nodeId, connectorConfig.paths.spawnRoot);
}

export async function connectorHostUpdateHeld(nodeId: string, releaseBuild: string | undefined, environment: NodeJS.ProcessEnv,
  diagnostics: (error: unknown) => void): Promise<boolean> {
  const hold = await readHostUpdateHold(dirname(resolveFleetStatePath(undefined, withSystemHome(environment))), releaseBuild, nodeId, diagnostics, false);
  if (hold.kind === "none") return false;
  if (!("decisionPath" in hold)) { diagnostics(hold.unreadableReason); return true; }
  try {
    const decision: unknown = JSON.parse(await readFile(hold.decisionPath, "utf8"));
    return typeof decision !== "object" || decision === null || !("word" in decision) || decision.word !== "open";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") diagnostics(error);
    return true;
  }
}

/**
 * The connector section is optional so a sidecar serving only its own daemon needs none. Absence
 * is refused here by name rather than defaulted, which is what makes the option honest.
 */
export function requireConnectorConfig(config: CairnConfig): ConnectorConfig {
  const connector = config.connector;
  if (connector === undefined) {
    throw new ConnectorStartupError(
      "config key \"connector\" is absent: the fleet connector needs connector.uplink, connector.daemon and connector.session before it can run",
    );
  }
  try {
    getDaemonProtocolLayout(connector.daemon.protocolVersion);
  } catch (error: unknown) {
    if (error instanceof DaemonProtocolError) {
      throw new ConnectorStartupError(
        `config key "connector.daemon.protocolVersion" is invalid: ${error.message}`,
      );
    }
    throw error;
  }
  const release = runningRelease(import.meta.url, 3);
  const own = <Command extends Readonly<{ serverPath: string }>>(command: Command | undefined) =>
    command === undefined ? undefined : { ...command, serverPath: ownReleasePath(command.serverPath, release) };
  const corpusMcpHost = own(connector.corpusMcpHost), corpusPublisher = own(connector.corpusPublisher);
  return { ...connector, ...(corpusMcpHost === undefined ? {} : { corpusMcpHost }), ...(corpusPublisher === undefined ? {} : { corpusPublisher }) };
}


function writeDiagnostic(message: string, error?: unknown): void {
  writeLine(process.stderr, error === undefined ? message : `${message}: ${describeError(error)}`);
}

export function installedAgentKinds(environment: NodeJS.ProcessEnv): readonly SetupAgentKind[] | undefined {
  const value = environment.CAIRN_INSTALLED_AGENT_KINDS;
  if (value === undefined) return undefined;
  return value.split(",").map((name) => {
    const kind = SETUP_AGENT_KINDS.find((candidate) => candidate === name);
    if (kind === undefined) throw new ConnectorStartupError(`CAIRN_INSTALLED_AGENT_KINDS can only list ${SETUP_AGENT_KINDS.join(", ")}`);
    return kind;
  });
}

function installedAgentLookup(installed: readonly string[] | undefined, environment: NodeJS.ProcessEnv) {
  return installed === undefined || process.platform === "win32" ? {}
    : { resolveCli: (command: string) => Promise.resolve(resolveServiceAgentCli(command, environment)) };
}

export async function canonicalApprovalOptions(config: CairnConfig, enabled: boolean, nodeId: string, environment: NodeJS.ProcessEnv,
  keySet: AccessVerifierOptions["keySet"], onDiagnostic: typeof writeDiagnostic) {
  if (!enabled || config.connector === undefined) return {};
  const access = config.connector.corpusApprovalAccess ?? config.sidecar.access;
  if (access === undefined) return {};
  const uplink = new URL(config.connector.uplink.url);
  if (uplink.protocol !== "ws:" || !isLoopbackBind(uplink.hostname.replace(/^\[|\]$/gu, ""))) {
    onDiagnostic("Corpus approval requires a direct loopback connector URL");
    return {};
  }
  const [{ createCorpusApprovalWriter }, { createAccessTokenVerifier }] = await Promise.all([
    import("./corpus/approval-writer.ts"),
    import("@cairn/host-service/access-assertion"),
  ]);
  return {
    corpusApprovalVerifier: createAccessTokenVerifier({ ...access, ...(keySet === undefined ? {} : { keySet }) }),
    corpusApproval: createCorpusApprovalWriter({
      environment,
      logPrefix: "[cairn-connector]",
      stillAllowed(current) {
        const currentAccess = current.connector?.corpusApprovalAccess ?? current.sidecar.access;
        if (current.corpus.canonicalNodeId !== nodeId || current.connector?.corpusPublisher === undefined
          || currentAccess?.teamDomain !== access.teamDomain || currentAccess.audienceTag !== access.audienceTag) {
          throw new Error("Connector is no longer the canonical publisher");
        }
      },
    }),
  };
}

export function windowsGitHubSetupFailure(windowsGitHubReady: (() => boolean) | undefined, onDiagnostic: typeof writeDiagnostic) {
  return (error: unknown) => {
    if (windowsGitHubReady === undefined) throw error;
    onDiagnostic("Windows GitHub lane commands unavailable", error);
    return undefined;
  };
}

export function windowsGitHubLaneReadiness(directory: string | undefined, ready: (() => boolean) | undefined) {
  return ready === undefined ? undefined : () => directory !== undefined && ready();
}

async function releaseLockOnProbeFailure(results: readonly PromiseSettledResult<void>[], nodeLock: NodeLock): Promise<void> {
  const failedProbe = results.find((result) => result.status === "rejected");
  if (failedProbe !== undefined) {
    const error: unknown = failedProbe.reason;
    try {
      await nodeLock.release();
    } catch (releaseError: unknown) {
      throw new AggregateError([error, releaseError], "connector startup probe failed and could not release its node lock", { cause: releaseError });
    }
    throw error;
  }
}

function paneHarnessCollector(harnessProbe: HarnessProbe): NonNullable<EnvironmentProbeOptions["paneHarness"]> {
  return { command: paneHarnessCommand, done: paneHarnessAlternatesWritten, collect: directory => {
    const reading = readPaneHarness(directory);
    if (reading !== undefined) harnessProbe.acceptPaneReading(reading);
  } };
}

function windowsHarnessCollector(port: WindowsHarnessPort | undefined, probe: HarnessProbe): Pick<EnvironmentProbeOptions, "windowsHarness"> {
  return port === undefined ? {} : { windowsHarness: createWindowsHarnessObserver(port, reading => probe.acceptWindowsPaneReading(reading)) };
}

export function providedWindowsHarnessPaths(environment: NodeJS.ProcessEnv) {
  const names = Object.keys(environment);
  const servicePath = environment[names.find(name => name.toUpperCase() === "PATH") ?? "PATH"] ?? "";
  return (found: AgentCliResolution) => {
    const pathext = environment[names.find(name => name.toUpperCase() === "PATHEXT") ?? "PATHEXT"];
    return { searchPath: servicePath.split(";"), ...(found.found ? { winner: found.executable } : {}), ...(pathext ? { pathext } : {}) };
  };
}

/** Windows: one lookup of agy, shared by pane launches and `agy acp`. */
function windowsAgyResolver(environment: NodeJS.ProcessEnv): WindowsAgyResolver | undefined {
  if (process.platform !== "win32") return undefined;
  const resolveCli = createWindowsAgentCliResolver(undefined, environment, "provided-path", environment);
  return async () => {
    const found = await resolveCli("agy");
    return found.found ? found.executable : undefined;
  };
}

function serviceWindowsHarness(environment: NodeJS.ProcessEnv): WindowsHarnessPort | undefined {
  if (process.platform !== "win32") return undefined;
  const resolveCli = createWindowsAgentCliResolver(undefined, environment, "provided-path", environment);
  const providedPaths = providedWindowsHarnessPaths(environment);
  return {
    createPrivateDirectory: (directory, signal) => withWindowsScriptSignal(signal, () => securePrivateDirectory(directory)),
    readVersion: (path, options) => readWindowsCliVersion(path, options, withoutMuseKeys(environment), harnessVersionIn),
    providedPathCopies: (cli, signal) => withWindowsScriptSignal(signal, async () => {
      const found = await resolveCli(cli);
      return providedPaths(found);
    }),
  };
}

// One scorer slot serves every setting; with both gateway judges set, it chooses between them per round.
export function reviewJudge(openCodexRoute: Parameters<typeof createCodexJudge>[2], openClaudeRoute: Parameters<typeof createClaudeJudge>[2],
  judges: Parameters<typeof buildConnector>[0]["reviewHistory"], admissionService: Parameters<typeof createCodexJudge>[1],
  diagnostic: (message: string) => void, readUsage: Parameters<typeof createChoosingJudge>[2]) {
  if (judges?.subscriptionJudge) {
    return { subscriptionJudge: createSubscriptionJudge(judges.subscriptionJudge, admissionService, { diagnostic }) };
  }
  if (judges?.claudeJudge && judges.codexJudge) {
    return { subscriptionJudge: createChoosingJudge(
      createClaudeJudge(judges.claudeJudge, admissionService, openClaudeRoute, { diagnostic }),
      createCodexJudge(judges.codexJudge, admissionService, openCodexRoute, { diagnostic }), readUsage, { diagnostic }) };
  }
  if (judges?.claudeJudge) {
    return { subscriptionJudge: createClaudeJudge(judges.claudeJudge, admissionService, openClaudeRoute, { diagnostic }) };
  }
  if (!judges?.codexJudge) return {};
  return { subscriptionJudge: createCodexJudge(judges.codexJudge, admissionService,
    openCodexRoute, { diagnostic }) };
}

function createAgentProcessReader(
  platform: ReturnType<typeof processTablePlatformFor>,
  readProcessInfo: (paneId: string) => Promise<unknown>,
  readers: Readonly<Record<"windows" | "posix", ConstructorParameters<typeof AgentProcessReader>[0]["readStartedAtMs"]>>
    & Pick<ConstructorParameters<typeof AgentProcessReader>[0], "readWindowsMuseTable">,
  onDiagnostic: (message: string, error?: unknown) => void,
): AgentProcessReader | undefined {
  return platform === undefined ? undefined : new AgentProcessReader({
    readProcessInfo, readStartedAtMs: platform === "windows" ? readers.windows : readers.posix, onDiagnostic,
    ...(platform === "windows" && readers.readWindowsMuseTable !== undefined ? { readWindowsMuseTable: readers.readWindowsMuseTable } : {}),
  });
}

/**
 * The lock comes before the dial: only the holder may send an acknowledgement, which speaks for the
 * whole machine. The kernel lock excludes every live competitor and is never taken over by age.
 */
export async function buildConnector(
  config: CairnConfig,
  onRevoked: (error: ConnectorTerminalError) => void,
  runCodex?: RunCodexCatalog,
  nodeLockProvider?: ConnectorNodeLockProvider,
  codexAppServer?: CodexAppServer,
  environment: NodeJS.ProcessEnv = process.env,
  modelGateway?: ModelGateway,
  shutdown = new ShutdownBudget(undefined, (error) => writeDiagnostic("connector shutdown failed", error)),
  runtime: Readonly<{
    agentCli?: CodexCatalogRunnerOptions;
    readHarnessVersion?: ConstructorParameters<typeof HarnessProbe>[0]["readVersion"];
    corpusApprovalAccessKeySet?: AccessVerifierOptions["keySet"];
    keepaliveTimer?: UplinkTimer;
    stopReviewGateway?: () => void | Promise<void>;
    windowsGitHubReady?: () => boolean;
    onMoveQuestion?: () => void;
    onMoveDisconnect?: () => void;
    /** The running GitHub relay and lane access, which only exist once the listeners are up. */
    githubRelayRoute?: () => Readonly<{ port: number; access: string }> | undefined;
    reviewAdmissionService?: (nodeId: string) => ReviewAdmissionService;
    verifyClaudeResume?: typeof verifyMemberClaudeResume;
    prepareClaudeResume?: typeof prepareMemberClaudeResume;
    onDiagnostic?: (message: string, error?: unknown) => void;
  }> = {},
): Promise<FleetConnector> {
  const { agentCli, readHarnessVersion, corpusApprovalAccessKeySet, stopReviewGateway, windowsGitHubReady, githubRelayRoute, onMoveQuestion, onMoveDisconnect,
    reviewAdmissionService = installedReviewAdmissionService,
    verifyClaudeResume = verifyMemberClaudeResume,
    prepareClaudeResume = prepareMemberClaudeResume,
    onDiagnostic = writeDiagnostic, ...uplinkRuntime } = runtime;
  const connectorConfig = requireConnectorConfig(config);
  const geminiHome = connectorConfig.transcript.geminiHome ?? agyHome();
  const settingsPaths = resolveModelSettingsPaths(connectorConfig.paths.stateRoot);
  const dispatchRosterPath = resolveDispatchRosterPath(config.fleet.dispatchRosterPath);
  const credential = await readMachineCredential(connectorConfig.uplink.credentialPath);
  const corpusReader = config.corpus.canonicalNodeId === credential.nodeId && connectorConfig.corpusPublisher !== undefined
    ? new CorpusReader({ canonicalNodeId: config.corpus.canonicalNodeId, nodeId: credential.nodeId,
      command: connectorConfig.corpusPublisher, environment, onDiagnostic })
    : undefined;
  const windowsPrivacy = process.platform === "win32" ? powershellPrivacy() : undefined;
  const gatewayPlaces = { route: connectorConfig.modelGateway, recordPath: fleetModeRecordPath(connectorConfig.paths.stateRoot), answersPath: resolveSetupAnswersPath(environment), windowsPrivacy, onDiagnostic: writeDiagnostic };
  await finishFleetGatewayChange(gatewayPlaces);
  const leftovers = new GatewayLeftoverLook({ environment, nodeId: credential.nodeId, route: connectorConfig.modelGateway, onDiagnostic: writeDiagnostic,
    serves: () => connectorConfig.modelGateway?.mode === "gateway" && modelGateway?.held() === undefined });
  await leftovers.readRecord();
  leftovers.watchRecord();
  const fleetGateway = new FleetGatewayFollower({ nodeId: credential.nodeId, ...gatewayPlaces, runs: () => leftovers.runs(),
    recordedMove: () => readGatewaysMovingSync(environment, (error) => onDiagnostic("The host record can't be read.", error)) });
  const corpusInbox = connectorConfig.corpusPublisher === undefined
    ? undefined
    : await canonicalCorpusInbox(config.corpus.canonicalNodeId, credential.nodeId, undefined, {config, environment});
  const museSessions = readMuseSessions();
  const daemonOptions: ConstructorParameters<typeof HerdrDaemonClient>[0] = {
    nodeId: credential.nodeId,
    stateFeedUrl: config.daemon.stateFeedUrl,
    callDeadlineMs: connectorConfig.uplink.maxBudgetMilliseconds,
    maxReplyFrameBytes: connectorConfig.daemon.maxFrameBytes,
    onDescriptorMissing: () => writeDiagnostic("Plain terminal typing may stutter: Node gave no socket descriptor"),
  };
  const daemonClient = museDaemonClient(museSessions, daemonOptions);
  const herdrSession = config.daemon.session ?? HERDR_DEFAULT_SESSION_LABEL;
  const connectorHolder: { connector: FleetConnector | undefined } = { connector: undefined };
  let reportLockFailure: (() => void) | undefined;
  const sharedCodexAppServer = codexAppServer ?? createCodexAppServer(connectorConfig.transcript, onDiagnostic, undefined, [], undefined, environment);
  const openMask = transcriptMask([credential.secret], { path: connectorConfig.modelGateway?.clientKeyPath, onDiagnostic });
  const claudeSessionStatus = claudeSessionStatusReaderFor({
    claudeHome: resolveClaudeHome(connectorConfig.transcript.claudeHome, process.env, homedir()).path,
    platform: process.platform,
    processTableTimeoutMs: config.input.daemonCallDeadlineMilliseconds,
    processTableMaxBufferBytes: connectorConfig.uplink.processTableMaxBufferBytes,
    heartbeatIntervalMs: config.feed.heartbeatIntervalMilliseconds,
    onDiagnostic,
  });
  const claudeReader = claudeTranscriptReaderFromConfig(connectorConfig.transcript, homedir(), onDiagnostic, openMask, process.env,
    async (sessionId) => await claudeSessionStatus?.processStartedAt(sessionId));
  // The connector that sees agy's processes is built below.
  const geminiStarts: { at?: (sessionId: string) => number | undefined } = {};
  const geminiReader = geminiTranscriptReaderFromConfig(connectorConfig.transcript, homedir(), onDiagnostic, openMask,
    (sessionId) => geminiStarts.at?.(sessionId));
  const museReader = museTranscriptReaderFromConfig(connectorConfig.transcript, onDiagnostic, openMask);
  const sessionSettings = createSessionSettingsReader({
    claudeHome: resolveClaudeHome(connectorConfig.transcript.claudeHome, process.env, homedir()).path,
    codexHome: resolveCodexHome(connectorConfig.transcript.codexHome, process.env, homedir()).path,
    codexServer: sharedCodexAppServer,
  });
  const commandProof = createCommandProofReader(resolveClaudeHome(connectorConfig.transcript.claudeHome, process.env, homedir()).path);
  const installed = installedAgentKinds(environment);
  const serviceProbeOptions = { ...installedAgentLookup(installed, environment), onDiagnostic };
  const probeOptions = { ...serviceProbeOptions, ...agentCli, onDiagnostic };
  const launchModelProbe = new LaunchModelProbe({ runCodex: runCodex ?? codexCatalogRunner(serviceProbeOptions), agy: probeOptions, onDiagnostic,
    geminiOffersHelium: () => geminiGatewayOffersHelium(fleetGateway.newGeminiStart(), modelGateway?.route.report("gemini")),
    readMuse: async (waitMs) => {
      const reach = await modelGateway?.probe("muse", waitMs);
      return reach?.reachable === true ? reach.models : undefined;
    },
    readGeminiGateway: async (waitMs) => {
      const reach = await modelGateway?.probe("gemini", waitMs);
      return reach?.reachable === true ? reach.models : undefined;
    } });
  const agentCliPresence = new AgentCliPresenceProbe({ ...probeOptions,
    ...(installed === undefined ? {} : { installedAgentKinds: installed }) });
  const startupProbes = Promise.allSettled([launchModelProbe.refresh(), agentCliPresence.refresh()]);
  const onLockCompromised = (error: Error): void => {
    const reason = `this process lost the node lock at ${connectorConfig.paths.stateRoot}: ${describeError(error)}`;
    reportLockFailure = () => connectorHolder.connector?.lockCompromised(reason);
    reportLockFailure();
  };
  const acquiredNodeLock: NodeLock = nodeLockProvider === undefined
    ? await acquireNodeLock({
        stateRoot: connectorConfig.paths.stateRoot,
        nodeId: credential.nodeId,
        onCompromised: onLockCompromised,
      })
    : await nodeLockProvider(onLockCompromised);
  const nodeLock = await recordConnectorProcess(
    acquiredNodeLock,
    process.argv[1] ?? fileURLToPath(import.meta.url),
  );
  await releaseLockOnProbeFailure(await startupProbes, nodeLock);
  let githubCommandMissing: string | undefined;
  const githubLaneCommands = await installGitHubLaneCommands(connectorConfig.paths.stateRoot, connectorConfig.uplink.credentialPath, environment,
    windowsGitHubReady !== undefined, message => {
      // Every report means a command the lanes need wasn't found, or could not be looked up.
      githubCommandMissing = message === GITHUB_LANE_GIT_NOT_FOUND ? message : GITHUB_CLI_NOT_FOUND;
      onDiagnostic(message);
    }).catch(windowsGitHubSetupFailure(windowsGitHubReady, onDiagnostic));
  const settingsStore = new ModelSettingsStore(settingsPaths, { diagnostic: onDiagnostic });
  let resetServer: Awaited<ReturnType<typeof startSettingsResetServer>> | undefined;
  let resetStarting: Promise<void> | undefined;
  const appliedPaneGeometry = new AppliedPaneGeometry({ onDiagnostic });
  const claudeSettingsFiles = new ClaudeSettingsFiles({
    routeDirectory: claudeSettingsDirectory(connectorConfig.paths.stateRoot),
    onDiagnostic,
    ...(windowsPrivacy === undefined ? {} : { windowsPrivacy }),
  });
  claudeSettingsFiles.recover();
  const launchRouteTable = new LaunchRouteTable(connectorConfig.agentRoutes);
  const gatewayConfig = connectorConfig.modelGateway;
  const gatewayPorts = {
    ...(gatewayConfig?.claude === undefined ? {} : { claude: gatewayConfig.claude.port }),
    ...(gatewayConfig?.codex === undefined ? {} : { codex: gatewayConfig.codex.port }),
  };
  // The member launch receipt stays a separate service-PATH read; the harness report reads the pane first.
  const readServiceVersion = (kind: Parameters<typeof readAgentVersion>[0]) => readAgentVersion(kind, serviceProbeOptions);
  const windowsHarnessPort = serviceWindowsHarness(environment);
  const harnessProbe = new HarnessProbe({
    moduleDirectory: dirname(fileURLToPath(import.meta.url)),
    releaseBuild: readReleaseBuild(dirname(fileURLToPath(import.meta.url)), onDiagnostic),
    ...harnessHomes(connectorConfig.transcript, process.env, homedir()),
    routeSources: () => routeSourcesFrom(launchRouteTable, gatewayPorts),
    readVersion: readHarnessVersion ?? ((kind, signal) => readAgentVersion(kind, { ...serviceProbeOptions, signal, shareLookup: true })),
    serviceEnvironment: environment,
    windowsHarnessPort,
    requestPaneProbe: () => { environmentProbe.refreshSoon(); },
    onDiagnostic,
  });
  const harnessReport = startHarnessReport(harnessProbe);
  // Runs only while the connector runs, and the connector runs only while it holds the node lock.
  const environmentProbe = new EnvironmentProbe({
    daemon: {
      request: async (method, params, expectedResultType, options) =>
        await daemonClient.request(credential.nodeId, method, params, expectedResultType, options),
    },
    statePath: resolve(connectorConfig.paths.stateRoot, "env-probe.json"),
    nodePath: process.execPath,
    helperPath: resolve(dirname(fileURLToPath(import.meta.url)), "env-probe.js"),
    homeDirectory: homedir(),
    codexProbeDirectory: connectorConfig.paths.spawnRoot ?? homedir(),
    platform: process.platform,
    onDiagnostic,
    paneHarness: paneHarnessCollector(harnessProbe),
    ...windowsHarnessCollector(windowsHarnessPort, harnessProbe),
  });
  const paneKey = (kind: "claude" | "codex") => kind === "claude" ? environmentProbe.current().anthropicApiKey.status : "absent";
  const routeFor = (kind: "claude" | "codex") => launchRoutesWith(launchRouteTable, modelGateway)[kind];
  const laneEnvironment = agentCli?.env ?? process.env;
  const serviceAgents = inspectAgentEnvironment({ environment: laneEnvironment });
  const laneCredentials = new LaneCredentialReadings(kind => {
    const route = routeFor(kind);
    const installedForLane = installed?.includes(kind);
    if (installedForLane === false
      && connectorConfig.agentRoutes?.[kind] === undefined && connectorConfig.modelGateway?.[kind] === undefined) return undefined;
    const harness = harnessReport.current();
    const version = kind === "claude" ? harness?.claudeCode : harness?.codex;
    const setup: LaneCredential["setup"] = agentCliPresence.reading()?.[kind] ?? (installedForLane === false ? "missing" : "unknown");
    const qualification = route?.route === "unusable" ? "unavailable" : fleetGateway.laneQualification(kind);
    const pane = environmentProbe.codexContext();
    const serviceHome = kind === "claude" ? resolveClaudeHome(undefined, laneEnvironment, homedir()).path
      : resolveCodexHome(undefined, laneEnvironment, homedir()).path;
    const installedCli = serviceAgents[kind];
    const matchingLoginContext = laneLoginContextMatches(kind, pane, laneEnvironment, serviceHome, installedCli.status === "found" ? installedCli.path : undefined);
    const mode = laneAuthMode(route, modelGateway !== undefined,
      matchingLoginContext && fleetGateway.usesOwnSignIn(), paneKey(kind));
    const reading = { setup, qualification, authMode: mode,
      ...(matchingLoginContext && version?.status === "read" ? { cliVersion: version.value.version } : {}) };
    const binding = setup === "present" && qualification === "allowed" && mode === "own-login"
      ? JSON.stringify([kind, reading, pane, serviceHome]) : undefined;
    return { reading, ...(binding === undefined ? {} : { binding }) };
  }, async kind => (await readAgentSignIn(kind, probeOptions)).reading);
  const promptAttachments = new PromptAttachmentStore({
    root: resolve(connectorConfig.paths.stateRoot, "attachments"),
    onDiagnostic,
  });
  // Unreferenced: the sweep lives as long as the process and never holds it open.
  startPromptAttachmentSweeps(promptAttachments, {
    setInterval: (callback, delayMs) => setInterval(callback, delayMs).unref(),
    clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
  }, onDiagnostic);
  const readPaneProcessInfo = async (paneId: string): Promise<unknown> => {
    const result = await daemonClient.request(
      credential.nodeId,
      "pane.process_info",
      // Pass `pane_id`, not `target`: the daemon ignores `target` here and answers for the focused pane.
      { pane_id: paneId },
      "pane_process_info",
    );
    return result.process_info;
  };
  const processTablePlatform = processTablePlatformFor(process.platform);
  const processReader = createAgentProcessReader(processTablePlatform, readPaneProcessInfo, {
    readWindowsMuseTable: async () => {
      const table = await readWindowsProcessTable(config.input.daemonCallDeadlineMilliseconds,
        connectorConfig.uplink.processTableMaxBufferBytes, new AbortController().signal, { museCommandLines: true });
      if (table.kind === "failed") throw new Error(table.detail);
      return table.rows;
    },
    windows: async (pid, bounds) => await readWindowsProcessStartedAtMs(pid,
      Math.min(config.input.daemonCallDeadlineMilliseconds, bounds?.timeoutMs ?? Infinity), bounds?.signal),
    posix: async (pid, bounds) => await readPosixProcessStartedAtMs({
      pid, signal: bounds?.signal,
      timeoutMs: Math.min(config.input.daemonCallDeadlineMilliseconds, bounds?.timeoutMs ?? Infinity),
      maxBufferBytes: connectorConfig.uplink.processTableMaxBufferBytes,
    }),
  }, onDiagnostic);
  const slashCommands = new SlashCommandReader({
    claudeHome: resolveClaudeHome(connectorConfig.transcript.claudeHome, process.env, homedir()).path,
    codexHome: resolveCodexHome(connectorConfig.transcript.codexHome, process.env, homedir()).path,
    readMuseSkills: museSkillsReader(museSkillsRunner({ ...probeOptions, cwd: homedir() })),
    onDiagnostic,
  });
  await slashCommands.refresh();
  slashCommands.start();
  const publicationJob = config.corpus.canonicalNodeId === credential.nodeId
    ? new PublicationJobReader({ paths: resolveCorpusSyncPaths(environment), environment, nodeId: credential.nodeId })
    : undefined;
  const publication = await corpusPublication(connectorConfig);
  const claudeExecutable = () => {
    const { claude } = inspectAgentEnvironment({ environment, workingDirectory: homedir() });
    return claude.status === "found" ? claude.path : undefined;
  };
  const readResumeApproval = (identity: Parameters<typeof readClaudeResumeApproval>[2], signal: AbortSignal) =>
    readClaudeResumeApproval(connectorConfig.uplink.url, credential.secret, identity, signal);
  const admissionService = reviewAdmissionService(credential.nodeId);
  const reviewCapacity = installedReviewCapacityPublisher(admissionService,
    connectorConfig.uplink.keepaliveIntervalMilliseconds, onDiagnostic);
  const reviewHistoryHost = await configureReviewHistoryHost({
    corpusPublisherConfigured: Boolean(publication.options.corpusPublisher),
    config, nodeId: credential.nodeId, environment, localReader: corpusReader,
    relayRead: (request, signal) => connector.relayCorpusRead(request, signal),
    riskAccess: {
      requestToken: (owner, signal) => connector.requestGitHubToken(owner, signal),
      report: (message, cause) => onDiagnostic(message, cause),
    },
  });
  const resolveWindowsAgy = windowsAgyResolver(environment);
  const laneCopies = await createLaneCopies({
    stateRoot: connectorConfig.paths.stateRoot, spawnRoot: connectorConfig.paths.spawnRoot, nodeId: credential.nodeId,
    environment, tokenFor: (owner, signal) => connector.requestGitHubToken(owner, signal), relayRoute: githubRelayRoute,
    mergedPulls: (repository, branches, signal) => connector.requestMergedPullRequests(repository, branches, signal),
    report: onDiagnostic,
  });
  const appAgent = createAppAgentRelay(credential.nodeId, { config: connectorConfig, fleetGateway, held: () => modelGateway?.held(), diagnostic: onDiagnostic });
  const claudePlans = claudeStoredPlanCache(config, onDiagnostic);
  const connector: FleetConnector = new FleetConnector({
    appAgent,
    corpusTools: corpusToolsReader(environment, homedir(), connectorConfig.corpusMcpHost !== undefined, onDiagnostic),
    laneCopies,
    ...(windowsPrivacy === undefined ? {} : { windowsPrivacy, resolveWindowsAgy }),
    githubLaneCommands,
    githubLaneReady: windowsGitHubLaneReadiness(githubLaneCommands, windowsGitHubReady),
    githubCommandMissing,
    readGithubWithoutRepository: async () => (await loadConfig({ environment })).connector?.githubForAgentsWithoutRepository,
    machineName: () => {
      try {
        const savedName = readMachineName(environment);
        return savedName === undefined
          ? { machineName: defaultMachineName(hostname(), credential.nodeId), machineNameIsDefault: true }
          : { machineName: savedName };
      }
      catch (error) { onDiagnostic("Cannot read machine name.", error); return undefined; }
    },
    reviewCapacity,
    reviewCredentials: () => reviewCapacity === undefined
      ? readReviewCredentials(admissionService.directory) : reviewCapacity.credentials?.(),
    reviewHistory: reviewHistoryHost ?? config.reviewHistory,
    paidJudge: createPaidJudge(connectorConfig.paths.stateRoot, admissionService),
    judgeReservationSettled: id => ReviewAdmission.paidReservationSettled(admissionService, id),
    ...reviewJudge(async (options) => await fleetGateway.countedRoute(async () => await openReviewCodexRoute(connectorConfig, { ...options, held: () => modelGateway?.held() })),
      async (options) => await fleetGateway.countedRoute(async () => await openReviewClaudeRoute(connectorConfig, { ...options, held: () => modelGateway?.held() })), config.reviewHistory, admissionService,
      onDiagnostic, (signal) => readPlaneUsage(environment, signal)),
    updateNeedsPassword: await updateNeedsPassword(onDiagnostic),
    readDisks: machineDiskReader({ state: connectorConfig.paths.stateRoot, lanes: connectorConfig.paths.spawnRoot ?? homedir() }, onDiagnostic),
    shutdown,
    slashCommands,
    stopReviewGateway,
    onStop: () => { leftovers.stop(); },
    nodeLock,
    readMemberVersion: readServiceVersion,
    agentProfileStateRoot: connectorConfig.paths.stateRoot,
    reconcileCodexHook: async (desired, owns, confirm, lifetime) => {
      if (process.platform !== "darwin") return;
      const cwd = homedir();
      const environment = process.env;
      const { codex } = inspectAgentEnvironment({ environment, workingDirectory: cwd });
      const executable = connectorConfig.transcript.codexExecutablePath ?? (codex.status === "found" ? codex.path : undefined);
      const codexHome = resolveCodexHome(connectorConfig.transcript.codexHome, environment, cwd).path;
      const route = launchRouteTable.launchArgs("codex");
      if (executable === undefined || !route.accepted) return;
      const deadline = AbortSignal.timeout(45_000);
      const signal = lifetime === undefined ? deadline : AbortSignal.any([deadline, lifetime]);
      await reconcileCodexHookRuntime({ stateRoot: connectorConfig.paths.stateRoot, nodeId: credential.nodeId, codexHome,
        executable, cwd, environment, configArgs: route.flags, signal }, { desired, owns, confirm });
    },
    startAttemptStateRoot: connectorConfig.paths.stateRoot,
    claudeResume: {
      verify: (sessionId, cwd, signal) => verifyClaudeResume(connectorConfig, credential.nodeId, sessionId, cwd,
        { executable: claudeExecutable(), environment, signal, readApproval: readResumeApproval }),
      launchInPane: resumeClaudeInPane,
      launch: async ({ sessionId, cwd, paneId, permissionMode, identity, flags, skillOverrides, signal, invoke, seedTrust }) => {
        const executable = claudeExecutable();
        if (executable === undefined) throw new Error("Qualified Claude executable is unavailable.");
        const launch = await prepareClaudeResume(connectorConfig, credential, {
          sessionId, cwd, paneId, permissionMode, executable, environment, signal, invoke, seedTrust, additionalFlags: flags,
          skillOverrides,
          ownedGateway: modelGateway !== undefined,
          route: (pane, settings) => fleetGateway.launchRoute((account, kind, boundPane, waitMs, directory) => launchArgsWith(
            account, launchRouteTable, modelGateway, kind, boundPane, waitMs, claudeSettingsFiles,
            resolveClaudeHome(connectorConfig.transcript.claudeHome, environment, homedir()).path, directory, undefined, settings,
          // A pinned resume names no key, so a paid conversation is refused.
          ))(paidStartAccount(paidConversationsPath(connectorConfig.paths.stateRoot), sessionId, undefined), "claude", pane, 3_000, cwd),
          readApproval: (current, lifetime) => {
            if (!sameAgentProfileIdentity(current, identity)) throw new Error("Claude session pin changed.");
            return readResumeApproval(current, lifetime);
          },
        });
        if (launch.profile !== "pinned" || await launch.start() !== 0) throw new Error("Claude resume was not verified.");
      },
    },
    verifySpawnProfile: async (targetProfile, cwd, signal) => {
      const context = environmentProbe.codexContext();
      if (context === undefined || connectorConfig.modelGateway !== undefined || modelGateway !== undefined) return undefined;
      const route = launchRouteTable.launchArgs("codex");
      if (!route.accepted) return undefined;
      const { codex } = inspectAgentEnvironment({ environment: process.env, workingDirectory: homedir() });
      const configuredExecutable = connectorConfig.transcript.codexExecutablePath ?? (codex.status === "found" ? codex.path : undefined);
      const configuredHome = resolveCodexHome(connectorConfig.transcript.codexHome, process.env, homedir()).path;
      if (configuredExecutable === undefined || realpathSync(configuredExecutable) !== realpathSync(context.executable)
        || realpathSync(configuredHome) !== realpathSync(context.codexHome)) return undefined;
      const paneEnvironment = { HOME: context.home, PATH: context.path, SHELL: context.shell, CODEX_HOME: context.codexHome };
      const target = {
        stateRoot: connectorConfig.paths.stateRoot, nodeId: credential.nodeId, cwd, signal,
        codexHome: context.codexHome, executable: context.executable, configArgs: route.flags,
        environment: { ...process.env, ...paneEnvironment }, publicationBusyTimeoutMilliseconds: 25,
      };
      if ("sessionId" in targetProfile) {
        const launch = prepareCodexProfileResume(target, targetProfile.sessionId, targetProfile.digest);
        return { ...launch, verify() {
          launch.verify();
          const current = readVerifiedAgentProfile(target.stateRoot, target.nodeId);
          if (current.status !== "verified" || current.profile.identity.hostId !== launch.identity.hostId
            || current.profile.identity.epoch !== launch.identity.epoch) throw new Error("Codex profile epoch is unavailable locally.");
        } };
      }
      assertCodexLaunchConfig(target);
      const observed = await manageCodexProfile(target, "check");
      if (!sameAgentProfileIdentity(observed.identity, targetProfile) || environmentProbe.codexContext() !== context) return undefined;
      return prepareCodexProfileLaunch(target, observed);
    },
    codexResumeIsLegacy: (sessionId, signal, remainingMs) => codexResumeIsLegacy({
      stateRoot: connectorConfig.paths.stateRoot, nodeId: credential.nodeId,
      home: resolveCodexHome(connectorConfig.transcript.codexHome, process.env, homedir()).path,
      server: sharedCodexAppServer, sessionId, signal, remainingMs,
    }),
    promptAttachments,
    // The host waits writeTimeoutMilliseconds for the canonical machine, so this waits a little longer.
    corpusRelay: {
      replyTimeoutMs: config.corpus.writeTimeoutMilliseconds + CORPUS_RELAY_REPLY_MARGIN_MS,
      readinessWaitMs: CORPUS_RELAY_READINESS_WAIT_MS,
    },
    allowBypass: connectorConfig.allowBypass,
    laneHiddenSkills: connectorConfig.laneHiddenSkills,
    restartResume: connectorConfig.restartResume,
    herdrUpgradeStateRoot: connectorConfig.paths.stateRoot,
    reviewRoundCheckpoint: configuredReviewRoundCheckpoint(connectorConfig.paths.reviewRoundTokenDirectory, environment),
    reviewRoundWrite: configuredReviewRoundWriter(connectorConfig.paths.reviewRoundTokenDirectory, environment),
    fleetSettings: {
      receive: (defaults, owns) => settingsStore.receive(defaults, owns),
      sample: () => settingsStore.sample(),
      stop: () => settingsStore.stop(),
      startReset: () => {
        resetStarting ??= startSettingsResetServer({ socketPath: settingsPaths.resetSocketPath, reset: (key) => settingsStore.reset(key) })
          .then((server) => { resetServer = server; });
        return resetStarting;
      },
      stopReset: async () => { await resetStarting?.catch(() => undefined); await resetServer?.close(); },
    },
    uplinkUrl: connectorConfig.uplink.url,
    credential,
    daemon: {
      clientSocketPath: decodeUnixSocketPath(connectorConfig.daemon.clientSocketUrl),
      protocolVersion: connectorConfig.daemon.protocolVersion,
      forkCommit: connectorConfig.daemon.forkCommit,
      helloTimeoutMs: connectorConfig.daemon.helloTimeoutMilliseconds,
      maxFrameBytes: connectorConfig.daemon.maxFrameBytes,
    },
    session: {
      defaultGeometry: {
        width: connectorConfig.session.defaultGeometryWidth,
        height: connectorConfig.session.defaultGeometryHeight,
      },
      maxPendingFrames: connectorConfig.session.maxPendingFrames,
      maxPendingBytes: connectorConfig.session.maxPendingBytes,
      reobserveBudget: connectorConfig.session.reobserveBudget,
      reobserveWindowMs: connectorConfig.session.reobserveWindowMilliseconds,
      baselineTimeoutMs: connectorConfig.session.baselineTimeoutMilliseconds,
      dialTimeoutMs: dialTimeoutWithin(config.attach.rebaselineTimeoutMilliseconds),
    },
    appliedPaneGeometry,
    ...museOption(museSessions),
    feedSource: tapMuseFeed(museSessions, claudeSettingsFiles.tapFeed(tapGatewayFeed(modelGateway, new HerdrSocketFeedSource({
      appliedPaneGeometry,
      nodeId: credential.nodeId,
      stateFeedUrl: config.daemon.stateFeedUrl,
      heartbeatIntervalMs: config.feed.heartbeatIntervalMilliseconds,
      agentListTimeoutMs:
        config.feed.heartbeatSilenceMilliseconds - config.feed.heartbeatIntervalMilliseconds,
      retryForProcessLifetime: true,
      onDiagnostic,
      onPaneList: (panes) => connectorHolder.connector?.panesListed(panes),
      onConnectionGenerationChange: (generation) => {
        // Both readers take the same value from the same event: the generation the fence
        // acknowledges upstream is the one the client will stamp on the next daemon write.
        daemonClient.setFeedGeneration(generation);
        modelGateway?.daemonGenerationChanged(generation);
        connectorHolder.connector?.daemonGenerationChanged(generation);
      },
    })))),
    reconnectInitialDelayMs: connectorConfig.uplink.reconnectInitialDelayMilliseconds,
    reconnectMaxDelayMs: connectorConfig.uplink.reconnectMaxDelayMilliseconds,
    ...uplinkRuntime,
    keepaliveIntervalMs: connectorConfig.uplink.keepaliveIntervalMilliseconds,
    keepaliveTimeoutMs: connectorConfig.uplink.keepaliveTimeoutMilliseconds,
    // A healthy feed reaches its first frame within two agent-list timeouts (agent.list then
    // pane.list, each silence minus interval): open on success, feed-unavailable on failure.
    feedFirstFrameDeadlineMs: 2 * config.feed.heartbeatSilenceMilliseconds,
    onDiagnostic,
    onRevoked,
    directoryListing: createConnectorDirectoryListing(config, credential.nodeId),
    ...publication.options,
    providerUsage: { sources: getLocalProviderUsage(config), readers: heldUsageReaders(
      { claude: (source, signal) => openTeamClaudeUsage(source, signal, undefined, undefined, claudePlans),
        codex: createCodexLbUsageReader({ resetAccountKeyPath: join(connectorConfig.paths.stateRoot, "codex-limits.account-key"), onDiagnostic }) }, () => modelGateway?.held() !== undefined) },
    ...(corpusReader === undefined ? {} : { corpusReader }),
    ...(config.corpus.canonicalNodeId === credential.nodeId ? { readCorpusSection: (frame) => CorpusReader.callSection({
      nodeId: credential.nodeId, canonicalNodeId: config.corpus.canonicalNodeId,
      corpusRoot: config.corpus.authoringRoot, protectedPrefixes: config.corpus.protectedPrefixes, onDiagnostic,
    }, frame) } : {}),
    ...(corpusInbox === undefined ? {} : { corpusInbox }),
    ...await canonicalApprovalOptions(config, corpusInbox !== undefined, credential.nodeId, environment, corpusApprovalAccessKeySet, onDiagnostic),
    ...(publicationJob === undefined ? {} : {
      corpusPublication: canonicalPublicationReporter(credential.nodeId, connectorConfig.paths.stateRoot, environment, publicationJob, onDiagnostic),
    }),
    seedTrust: createTrustSeeder(config),
    corpusMcpFlags: async (kind) => await resolveCorpusMcpFlags({
      kind,
      host: connectorConfig.corpusMcpHost,
      readRegistrations: codexMcpRegistrationReader(probeOptions),
    }),
    launchModels: () => launchModelProbe.current(),
    codexModelEfforts: () => launchModelProbe.codexEfforts(),
    readLaunchModels: () => launchModelProbe.reading(),
    readGeminiRouteModels: () => launchModelProbe.geminiRouteModels(),
    museCatalogRead: () => launchModelProbe.museCatalogRead(),
    stopLaunchModels: () => launchModelProbe.stop(),
    agentCliPresence: () => agentCliPresence.current(),
    probeAgentCliPresence: (kind) => agentCliPresence.probe(kind),
    laneCredentials,
    probeAgentSignedOut: (kind, waitMs) => agentSignedOut(kind, waitMs, { ...probeOptions,
      observeSignIn: () => laneCredentials.observeLaunch(kind),
      ownSignIn: () => fleetGateway.usesOwnSignIn(), route: routed => routeFor(routed)?.route,
      // The service may lack the shell's ANTHROPIC_API_KEY, so Claude is read only when the panes are known to lack it.
      paneKeyAbsent: keyed => keyed === "claude" ? claudePaneKeyAbsent(process.platform, process.env, paneKey(keyed)) : true }),
    probeClaudeNeverOpened: () => claudeStopsAtFirstStart(fleetGateway.usesOwnSignIn(),
      () => claudeNeverOpened(process.env.CLAUDE_CONFIG_DIR, homedir(), onDiagnostic)),
    launchRoutes: () => fleetGateway.launchRoutes(launchRoutesWith(launchRouteTable, modelGateway),
      () => modelGateway?.route.report("gemini")),
    managedRoutes: () => launchRoutesWith(launchRouteTable, modelGateway, true),
    harness: harnessReport,
    laneCalibrationStateRoot: connectorConfig.paths.stateRoot,
    ownSignIn: () => fleetGateway.usesOwnSignIn(),
    switchGatewayReady: async (waitMs) => waitMs > 0 && fleetGateway.laneQualification("claude") === "allowed"
      && (await modelGateway?.probe("claude", waitMs))?.reachable === true,
    paidConversationsPath: paidConversationsPath(connectorConfig.paths.stateRoot),
    geminiModels: async () => await launchModelProbe.freshGeminiModels(),
    geminiAnswer: async (sessionId) => await readGeminiNewestAnswer({ sessionId }, { geminiHome }),
    codexSessionRoute: (sessionId, signal, codexHome, note) => codexSessionRoute(
      codexHome ?? resolveCodexHome(connectorConfig.transcript.codexHome, process.env, homedir()).path, sessionId, signal, note ?? onDiagnostic),
    newGeminiStart: () => fleetGateway.newGeminiStart(),
    launchRoute: fleetGateway.launchRoute((account, kind, paneId, waitMs, workingDirectory, managed, requireGateway, extraSettings) => launchArgsWith(
      account, launchRouteTable, modelGateway, kind, paneId, waitMs, claudeSettingsFiles,
      resolveClaudeHome(connectorConfig.transcript.claudeHome, process.env, homedir()).path,
      workingDirectory,
      async () => {
        const result = await daemonClient.request(credential.nodeId, "pane.get", { pane_id: paneId }, "pane_info");
        const pane = result.pane as { cwd?: unknown } | undefined;
        if (typeof pane?.cwd !== "string" || pane.cwd.length === 0) throw new Error("Pane directory unavailable");
        return pane.cwd;
      },
      undefined, managed, requireGateway, extraSettings, onDiagnostic,
    )),
    onFleetModelGateway: (fleet) => {
      modelGateway?.heard(fleet?.mode === "gateway" ? fleet : undefined);
      if (modelGateway?.held() !== undefined) void appAgent.stop()?.catch(error => onDiagnostic(String(error)));
      fleetGateway.acknowledged(fleet);
      // Each new contact with the host, the first one included.
      void leftovers.look();
    },
    gatewayMove: fleetGateway,
    recordedMove: { ...followHostOnMoves(environment, onDiagnostic, credential.nodeId), ...(onMoveQuestion === undefined ? {} : { asked: onMoveQuestion }),
      ...(onMoveDisconnect === undefined ? {} : { disconnected: onMoveDisconnect }) },
    roles: (answer) => fleetGateway.roles(answer),
    geminiGatewayCoverage: () => ({ served: fleetGateway.servesGemini(), baseUrl: modelGateway?.route.geminiBaseUrl }),
    sampleGatewayHealth: modelGateway?.sampleHealth.bind(modelGateway),
    gatewayHealthRoutes: () => fleetGateway.healthRoutes(),
    ...gatewayOptions(modelGateway, providerAccountOptions(config, onDiagnostic), environment, onDiagnostic),
    ...withGatewayCa(gatewayCaReport(connectorConfig)),
    environmentProbe,
    defaultModel: defaultModelReader(connectorConfig.transcript, environment),
    transcript: {
      readers: {
        codex: new CodexTranscriptReader({
          server: sharedCodexAppServer,
          codexSkills: slashCommands.codexSkillNamesForThread.bind(slashCommands),
          threadListed: threadListedThroughDaemon(
            (deadline) => daemonClient.request(credential.nodeId, "agent.list", {}, "agent_list", { deadline }),
            monotonicNowMs,
          ),
          onDiagnostic,
          openMask,
          inlineClipBytes: connectorConfig.transcript.inlineClipBytes,
          replyFrameBytes: connectorConfig.transcript.replyFrameBytes,
        }),
        claude: claudeReader,
        gemini: geminiReader,
        muse: museReader,
      },
      inlineClipBytes: connectorConfig.transcript.inlineClipBytes,
      replyFrameBytes: connectorConfig.transcript.replyFrameBytes,
      geminiHome,
    },
    sessionTokens: createSessionTokensReader({
      claudeHome: resolveClaudeHome(connectorConfig.transcript.claudeHome, process.env, homedir()).path,
      codexHome: resolveCodexHome(connectorConfig.transcript.codexHome, process.env, homedir()).path,
    }),
    sessionLister: createSessionLister({
      claudeHome: resolveClaudeHome(connectorConfig.transcript.claudeHome, process.env, homedir()).path,
      codexServer: sharedCodexAppServer,
      codexSkills: slashCommands.readCodexSkillNames.bind(slashCommands),
      startMuseServer: (muse) => createMuseServeClient(homedir(), onDiagnostic, muse),
      startMuseListServer: () => createMuseServeClient(homedir(), onDiagnostic, MUSE_LIST_LAUNCH),
      startGeminiServer: (request) => createGeminiAcpClient(request.gatewayRoute === undefined ? homedir() : request.resolvedDirectory,
        onDiagnostic, environment, request.gatewayRoute, { resolveAgy: resolveWindowsAgy }),
      startGeminiListServer: (directory, signal) => createGeminiAcpClient(directory, onDiagnostic, environment, undefined,
        { resolveAgy: resolveWindowsAgy, listing: true, signal }),
    }),
    releaseBuild: readReleaseBuild(dirname(fileURLToPath(import.meta.url)), onDiagnostic),
    daemonClient,
    maxActionBudgetMilliseconds: connectorConfig.uplink.maxBudgetMilliseconds,
    maxOutstandingActions: connectorConfig.uplink.maxOutstandingActions,
    maxObservationActions: connectorConfig.uplink.maxObservationActions,
    ...processTableFor(connectorConfig.uplink.processTableMaxBufferBytes),
    ...createPaneReaders({
      transcript: { ...connectorConfig.transcript, geminiHome },
      ...(processReader === undefined ? {} : { readProcessStartedAt: async (pid: number) => (await processReader.readBirth(pid))?.startedAtMs }),
      stateRoot: connectorConfig.paths.stateRoot,
      nodeId: credential.nodeId,
      spawnRoot: connectorConfig.paths.spawnRoot,
      agentRoutes: connectorConfig.agentRoutes,
      claudeReader,
      openMask,
      claudeProcesses: claudeSessionStatus,
      codexServer: sharedCodexAppServer,
      codexOffersFast: (model) => fleetGateway.usesOwnSignIn() && routeFor("codex")?.route !== "configured"
        && launchModelProbe.codexOffersFast(model),
      readProcessInfo: readPaneProcessInfo,
      onDiagnostic,
      readMuse: museSessions !== undefined,
    }),
    ...claudeSessionStatusOption(claudeSessionStatus),
    activeRuns: new ActiveRunReader({ directory: activeRunDirectory(process.env, homedir()), session: herdrSession, onDiagnostic }),
    sessionSettings,
    commandProof,
    agentIdentities: createAgentIdentities({
      sessionSettings,
      path: resolveAgentIdentitiesPath(dispatchRosterPath),
      herdrSession,
      startCodexThreadServer: (configArgs, invocation, diagnostic = onDiagnostic) =>
        createCodexAppServer(connectorConfig.transcript, diagnostic, undefined, configArgs, invocation, environment),
      startMuseSessionServer: (cwd, muse) => createMuseServeClient(cwd, onDiagnostic, muse),
      startGeminiSessionServer: (cwd, route) => createGeminiAcpClient(cwd, onDiagnostic, environment, route, { resolveAgy: resolveWindowsAgy }),
      timer: {
        setTimeout: (callback, delayMilliseconds) => setTimeout(callback, delayMilliseconds),
        clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      },
      processReader,
      onDiagnostic,
    }),
    dispatchRoster: new DispatchRosterReader({
      path: dispatchRosterPath,
      nodeId: credential.nodeId,
      onDiagnostic,
    }),
    parentLinks: new AgentParentLinks({ path: resolveAgentParentLinksPath(dispatchRosterPath), nodeId: credential.nodeId, onDiagnostic }),
    rosterMutation: {
      setParent: async (entry) => setDispatchRosterParent({
        rosterPath: dispatchRosterPath,
        onDiagnostic: (message) => writeLine(process.stderr, message),
        isAgentLive: async (agentName, pane) => await daemonAgentMatches(
          daemonClient,
          credential.nodeId,
          agentName,
          pane,
        ),
      }, entry),
      clearParent: async (entry) => clearDispatchRosterParent({
        rosterPath: dispatchRosterPath,
        onDiagnostic: (message) => writeLine(process.stderr, message),
      }, entry),
      restoreParent: async (entry) => restoreDispatchRosterParent({ rosterPath: dispatchRosterPath, onDiagnostic }, entry),
      forgetAgent: async (entry) => await forgetDispatchRosterAgent({
        rosterPath: dispatchRosterPath,
        onDiagnostic: (message) => writeLine(process.stderr, message),
      }, entry),
    },
  } satisfies FleetConnectorOptions & { newGeminiStart: FleetConnectorOptions["newGeminiStart"] });
  geminiStarts.at = (sessionId) => connector.geminiStartedAt(sessionId);
  connectorHolder.connector = connector;
  if (publication.store !== undefined) operationStores.set(connector, publication.store);
  reportLockFailure?.();
  return connector;
}

const operationStores = new WeakMap<FleetConnector, Readonly<{ close(): void }>>();

async function corpusPublication(connectorConfig: ReturnType<typeof requireConnectorConfig>) {
  if (connectorConfig.corpusPublisher === undefined) return { options: {} };
  const store = new (await import("./corpus/sqlite-operation-records.ts")).SqliteRoutedWriteResults(connectorConfig.paths.stateRoot);
  return { options: { corpusPublisher: new McpStdioCorpusPublisher(connectorConfig.corpusPublisher), corpusWriteResults: store }, store };
}

/** The shutdown sequence calls this after the connector has stopped; the connector never closes a store it was handed. */
export function closeOperationStore(connector: FleetConnector): void {
  operationStores.get(connector)?.close();
}

function withGatewayCa(report: (() => string | undefined) | undefined): Readonly<{ gatewayCa?: () => string | undefined }> {
  return report === undefined ? {} : { gatewayCa: report };
}

function readMuseSessions(): MuseSessions | undefined {
  return process.platform === "win32" || hasMuseProofReader(process.platform)
    ? new MuseSessions(undefined, undefined, process.platform) : undefined;
}

function museDaemonClient(muse: MuseSessions | undefined, options: ConstructorParameters<typeof HerdrDaemonClient>[0]): HerdrDaemonClient {
  return muse === undefined ? new HerdrDaemonClient(options) : new MuseDaemonClient(options, muse);
}

function museOption(muse: MuseSessions | undefined): Readonly<{ museSessions?: MuseSessions }> {
  return muse === undefined ? {} : { museSessions: muse };
}

function tapMuseFeed(muse: MuseSessions | undefined, source: DaemonFeedSource): DaemonFeedSource {
  return muse === undefined ? source : muse.tapFeed(source);
}

function tapGatewayFeed(modelGateway: ModelGateway | undefined, source: HerdrSocketFeedSource): DaemonFeedSource {
  return modelGateway === undefined ? source : modelGateway.tapFeed(source);
}

/** The gateway runs in this process only; its route reaches spawned agents through their launch lines. */
export function createModelGateway(config: CairnConfig, secret: string, nodeId: string,
  overrides: Pick<ModelGatewayOptions, "keyAdmin" | "clock" | "windowsPrivacy" | "agyProblem">
    & Readonly<{ environment?: NodeJS.ProcessEnv }> = {}): ModelGateway | undefined {
  const connectorConfig = requireConnectorConfig(config);
  if (connectorConfig.modelGateway === undefined) return undefined;
  const restart = connectorConfig.restartResume;
  const { environment = process.env, ...gatewayOverrides } = overrides;
  return new ModelGateway({
    // Windows registers no agy path: the launch resolves it and refuses by name when it can't.
    agyProblem: () => agyProblem(process.env[AGY_PATH_KEY] ?? (process.platform === "win32" ? "agy" : undefined), homedir(), writeDiagnostic),
    ...gatewayOverrides,
    ...(restart === undefined ? {} : { geminiRestoreGate: geminiRestoreGate(config, nodeId, restart) }),
    config: connectorConfig.modelGateway,
    ...(connectorConfig.modelGateway.mode !== "gateway" ? {} : { recordGate: new GatewayRecordGate({
      environment, nodeId, onDiagnostic: (message) => writeDiagnostic(message),
      ...(overrides.clock === undefined ? {} : { clock: overrides.clock }),
    }) }),
    ...(connectorConfig.codexGatewayImage === undefined ? {} : { codexImage: connectorConfig.codexGatewayImage }),
    claudeHome: resolveClaudeHome(connectorConfig.transcript.claudeHome, process.env, homedir()).path,
    secret,
    nodeId,
    stateRoot: connectorConfig.paths.stateRoot,
    onDiagnostic: (message) => writeDiagnostic(message),
  });
}

/** The Gemini launch checks the running Herdr's config the same way the restart sweep does. */
function geminiRestoreGate(config: CairnConfig, nodeId: string, binding: HerdrConfigBinding): HerdrRestoreGate {
  const client = new HerdrDaemonClient({ nodeId, stateFeedUrl: config.daemon.stateFeedUrl, callDeadlineMs: 2_000,
    maxReplyFrameBytes: requireConnectorConfig(config).daemon.maxFrameBytes });
  client.setFeedGeneration(1);
  return new HerdrRestoreGate(() => binding, daemonHerdrConfigLocator(client, nodeId));
}

function canonicalPublicationReporter(
  nodeId: string,
  stateRoot: string,
  environment: NodeJS.ProcessEnv,
  publicationJob: PublicationJobReader,
  onDiagnostic: (message: string, error?: unknown) => void,
): CorpusPublicationReporter {
  const dependencies = systemCollectorDependencies(environment, async () => await publicationJob.readPublicationJob(), {
    onDiagnostic: (detail) => onDiagnostic(`corpus publication: ${detail}`),
  });
  return new CorpusPublicationReporter({
    nodeId,
    stateRoot,
    collect: async () => await collectPublication(dependencies),
    timers: dependencies.timers,
    monotonicNowMilliseconds: dependencies.monotonicNowMilliseconds,
    wallNowMilliseconds: dependencies.wallNowMilliseconds,
    onDiagnostic,
  });
}

async function daemonAgentMatches(
  daemonClient: HerdrDaemonClient,
  nodeId: string,
  agentName: string,
  pane: string,
): Promise<boolean> {
  try {
    const result = await daemonClient.request(
      nodeId,
      "agent.get",
      { target: pane },
      "agent_info",
    );
    const agent = result.agent;
    if (typeof agent !== "object" || agent === null || Array.isArray(agent)) {
      throw new Error(`agent.get ${pane} returned no agent record`);
    }
    const agentRecord = agent as Record<string, unknown>;
    return agentRecord.name === agentName && agentRecord.pane_id === pane;
  } catch (error: unknown) {
    if (error instanceof HerdrDaemonResponseError
      && error.daemonError.code === "agent_not_found") {
      return false;
    }
    throw error;
  }
}

/** Timestamped because the outage these lines diagnose is only legible against the sidecar's log. */
function writeLine(stream: NodeJS.WriteStream, line: string): void {
  stream.write(`cairn-connector: ${new Date().toISOString()} ${line}\n`);
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : JSON.stringify(error);
}

export function shutdownConnector(options: Readonly<{
  budget?: ShutdownBudget;
  connectorStop: () => Promise<void>;
  operationStoreClose?: () => void | Promise<void>;
  relayClose: () => void | Promise<void>;
  gatewayStop: () => void | Promise<void>;
  codexStop: () => void | Promise<void>;
  exit?: (code: number) => void;
  stderr?: (line: string) => unknown;
  setExitCode?: (code: number) => void;
  unref?: (timer: unknown) => void;
}>) {
  const budget = options.budget ?? new ShutdownBudget();
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const stderr = options.stderr ?? ((line: string) => { process.stderr.write(line); });
  const setExitCode = options.setExitCode ?? ((code: number) => { process.exitCode = code; });
  const unref = options.unref ?? ((timer: unknown) => { (timer as NodeJS.Timeout).unref(); });
  let armed = false;
  let revoked = false;
  let complete = false;
  let forced = false;
  let running: Promise<readonly ShutdownStep[]> | undefined;
  const status = () => revoked ? CONNECTOR_REVOKED_EXIT_CODE : forced || !complete || budget.failures.length > 0 ? 1 : 0;
  const arm = (revocation = false) => {
    revoked ||= revocation;
    setExitCode(status());
    if (armed) return;
    armed = true;
    const remaining = Math.max(0, budget.start() - budget.clock.now());
    // Start the write before the deadline; a missing write callback cannot delay exit.
    unref(budget.clock.setTimeout(() => {
      try { stderr(`cairn-connector: shutdown deadline; pending: ${[...budget.pending].join(", ") || "none"}\n`); } catch { /* Exit still owns the deadline. */ }
    }, Math.max(0, remaining - 100)));
    unref(budget.clock.setTimeout(() => { forced = true; setExitCode(status()); exit(status()); }, remaining));
  };
  return { arm, run: (): Promise<readonly ShutdownStep[]> => {
    arm();
    if (running !== undefined) return running;
    let finish!: (pending: readonly ShutdownStep[]) => void;
    running = new Promise((resolve) => { finish = resolve; });
    let connectorStop: Promise<void> = Promise.resolve();
    budget.attempt(() => { connectorStop = options.connectorStop(); });
    void connectorStop.catch(() => undefined);
    void (async () => {
      await budget.run("relay close", options.relayClose, 500, 1_000);
      await budget.run("connector stop", () => connectorStop, 9_000, 1_000);
      await budget.run("operation store close", options.operationStoreClose ?? (() => undefined), 250);
      await budget.run("gateway stop", options.gatewayStop, 500, 500);
      await budget.run("codex stop", options.codexStop, 250);
      complete = true;
      setExitCode(status());
      finish([...budget.pending]);
    })();
    return running;
  } };
}

function laneRelayRoute(port: number | undefined, access: string | undefined): Readonly<{ port: number; access: string }> | undefined {
  return port === undefined || access === undefined ? undefined : { port, access };
}

async function runConnector(
  config: CairnConfig,
  nodeLockProvider?: ConnectorNodeLockProvider,
): Promise<void> {
  if (Object.hasOwn(config.feed, "reconnectAttempts")) {
    writeLine(
      process.stderr,
      'warning: config key "feed.reconnectAttempts" has no effect; remove it because the herdr feed retries for the process lifetime with capped exponential backoff',
    );
  }
  let stopAnnounced = false;
  let reviewStarting = false;
  const localStarting = new AbortController();
  let announceStopped: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    announceStopped = () => { stopAnnounced = true; localStarting.abort(); resolve(); };
  });
  const budget = new ShutdownBudget(undefined, () => {
    if (process.exitCode !== CONNECTOR_REVOKED_EXIT_CODE) process.exitCode = 1;
  });
  const listenerConfig = requireConnectorConfig(config);
  const codexAppServer = createCodexAppServer(listenerConfig.transcript, writeDiagnostic);
  const credential = await readMachineCredential(listenerConfig.uplink.credentialPath);
  const reviewGateway = listenerConfig.yoAdapter === undefined ? undefined
    : createReviewGateway(listenerConfig.yoAdapter, credential.secret, writeDiagnostic);
  const modelGateway = createModelGateway(config, credential.secret, credential.nodeId);
  let closeLocalListeners: () => Promise<void> = () => Promise.resolve();
  const windows = process.platform === "win32";
  let windowsGitHubReady = false;
  let closeGitHubRelay: (() => Promise<void>) | undefined;
  const shutdown = shutdownConnector({ budget, connectorStop: () => {
    windowsGitHubReady = false;
    return closeGitHubRelay?.().then(() => connector.stop(), async (error: unknown) => {
      await connector.stop();
      throw error;
    }) ?? connector.stop();
  },
    operationStoreClose: () => closeOperationStore(connector),
    relayClose: () => closeLocalListeners(), gatewayStop: () => modelGateway?.stop(), codexStop: () => codexAppServer.stop() });
  let githubRelayRoute: Readonly<{ port: number; access: string }> | undefined;
  const restartConnector = randomUUID();
  function restartCommand(action: string, attempt: GatewayRestartState["attempt"], signal: AbortSignal) {
    const cli = fileURLToPath(new URL("../../cli/dist/bin.js", import.meta.url));
    const payload = Buffer.from(JSON.stringify(attempt)).toString("base64url");
    return new Promise<number>((resolve, reject) => {
      execFile(process.execPath, [cli, "role-move", action, payload], { signal, windowsHide: true }, (error, _stdout, stderr) => {
        if (error === null) resolve(0);
        else if (action !== GATEWAY_RESTART_REGISTER && (error.code === GATEWAY_RESTART_BUSY_EXIT || error.code === GATEWAY_RESTART_QUEUED_EXIT || error.code === GATEWAY_RESTART_STALE_EXIT)) resolve(error.code);
        else reject(new Error(stderr.trim() || error.message, { cause: error }));
      });
    });
  }
  const moveRecords = followMoveRecords({ environment: process.env, uplinkUrl: listenerConfig.uplink.url, credential,
    signal: localStarting.signal, log: writeDiagnostic, controlConnected: () => connector.controlConnected(), restartConnector,
    async reconcileRestart(attempt, action) {
      const signal = AbortSignal.any([localStarting.signal, AbortSignal.timeout(GATEWAY_STEP_LIMIT_MILLISECONDS)]);
      const exit = await restartCommand(action === "cancel" ? GATEWAY_RESTART_CANCEL : GATEWAY_RESTART_INSPECT, attempt, signal);
      if (exit === GATEWAY_RESTART_STALE_EXIT) {
        void restartCommand(GATEWAY_RESTART_CANCEL, attempt, signal).catch((error: unknown) => writeDiagnostic(String(error)));
        return "busy";
      }
      return exit === GATEWAY_RESTART_BUSY_EXIT ? "busy" : exit === GATEWAY_RESTART_QUEUED_EXIT ? "queued" : "settled";
    },
    async runGatewayStep(request, signal, receiverKey, cleanup) {
      const cli = fileURLToPath(new URL("../../cli/dist/bin.js", import.meta.url));
      if (isGatewayPrepare(request.step)) {
        return runGatewayPrepareChild(cli, request, signal);
      }
      if (isGatewayTransfer(request.step)) {
        const started = performance.now();
        const progress = () => writeDiagnostic(`Gateway ${request.step} (${Math.floor((performance.now() - started) / 1_000)}s).`);
        const heartbeat = setInterval(progress, 5_000);
        try {
          return await runGatewayTransferChild({ cli, request, signal, environment: process.env,
            privateRoot: listenerConfig.paths.stateRoot, nodeId: credential.nodeId, receiverKey, ...(cleanup === undefined ? {} : { cleanup }) });
        } finally { clearInterval(heartbeat); }
      }
      if (request.step !== "restart") throw new Error("This gateway move step is unavailable.");
      const attempt = { request, connector: restartConnector, expiresAt: Date.now() + GATEWAY_STEP_LIMIT_MILLISECONDS };
      await restartCommand(GATEWAY_RESTART_REGISTER, attempt, signal);
      return "detached";
    },
  });
  const connector = await buildConnector(config, (error) => {
    shutdown.arm(true);
    budget.attempt(() => writeLine(process.stderr, `${error.name}: ${error.message}`));
    announceStopped();
  }, undefined, nodeLockProvider, codexAppServer, process.env, modelGateway, budget,
    { githubRelayRoute: () => githubRelayRoute, onMoveQuestion: () => { void moveRecords.asked(); }, onMoveDisconnect: () => { void moveRecords.resume(); },
      ...(reviewGateway === undefined ? {} : { stopReviewGateway: reviewGateway.stop }),
      ...(windows ? { windowsGitHubReady: () => windowsGitHubReady } : {}) });
  let stopPipe: WindowsStopListener | undefined;
  const shutDown = (signal: string): void => {
    stopPipe?.close();
    shutdown.arm();
    budget.attempt(() => writeLine(process.stdout, `${signal} received, closing every leg`));
    announceStopped();
    if (reviewStarting) void shutdown.run();
  };
  const interrupt = () => shutDown("SIGINT");
  const terminate = () => shutDown("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  // A scheduled task cannot signal its program, so a Windows stop asks through this pipe instead.
  if (windows) stopPipe = listenForWindowsStop(terminate);
  try {
    const startLocalListeners = await prepareConnectorLocalListeners({
      stateRoot: listenerConfig.paths.stateRoot, credentialPath: listenerConfig.uplink.credentialPath,
      reviewRuntimeRepository: listenerConfig.scheduledReviewRepository,
      secret: credential.secret, connector, onDiagnostic: writeDiagnostic,
      checkSpawnReadiness: () => connector.checkSpawnReadiness(),
      onWindowsGitHubFailure: () => { windowsGitHubReady = false; },
    });
    if (!stopAnnounced) {
      try {
        dropClaudePortWithoutClaude(listenerConfig.modelGateway, listenerConfig.paths.stateRoot, writeDiagnostic);
        await dropCodexDefaultWithoutGateway({ codex: listenerConfig.modelGateway?.codex, stateRoot: listenerConfig.paths.stateRoot,
          nodeId: credential.nodeId, onDiagnostic: writeDiagnostic });
        await modelGateway?.startRecorded(localStarting.signal);
      } catch (error) {
        if (!localStarting.signal.aborted || error !== localStarting.signal.reason) throw error;
      }
    }
    if (stopAnnounced) return;
    const { corpusRelayListener, selfRevokeListener, spawnRelayListener, githubGit } = await startLocalListeners();
    closeLocalListeners = async () => {
      await Promise.all([corpusRelayListener?.close(), selfRevokeListener?.close(), spawnRelayListener?.close()]);
    };
    if (windows || process.platform === "darwin" || process.platform === "linux") {
      const closeOthers = closeLocalListeners;
      const relay = await startConnectorGitHubRelay(listenerConfig.paths.stateRoot, githubGit, writeDiagnostic);
      closeGitHubRelay = relay?.close;
      githubRelayRoute = laneRelayRoute(relay?.port, githubGit?.access.lane);
      windowsGitHubReady = windows && relay?.ready === true && githubGit?.failureSignal.aborted === false;
      closeLocalListeners = async () => { await Promise.all([closeGitHubRelay?.(), closeOthers()]); };
    }
    if (stopAnnounced) return;
    reviewStarting = true;
    try {
      await reviewGateway?.start(localStarting.signal);
      if (stopAnnounced) return;
      connector.start();
      void moveRecords.resume();
      const { uplinkHostname } = config.tunnel;
      // Only a host's config names its own public address.
      if (uplinkHostname !== undefined) {
        void reportHostFaults({ environment: process.env, nodeId: credential.nodeId, send: roleFaultSender(`wss://${uplinkHostname}`, credential),
          signal: localStarting.signal, log: writeDiagnostic });
      }
      if (config.reviewHistory?.dataHostNodeId !== undefined) {
        const releaseBuild = readReleaseBuild(dirname(fileURLToPath(import.meta.url)), writeDiagnostic);
        await connector.startLocalReviewHistory((expected, signal) => startLocalReviewHistoryListener({
          stateRoot: listenerConfig.paths.stateRoot, credentialPath: listenerConfig.uplink.credentialPath,
        }, expected, operation => connector.callReviewHistory(operation), {
          signal, historyBusy: () => connector.reviewHistoryBusy,
          updateHeld: () => connectorHostUpdateHeld(credential.nodeId, releaseBuild,
            process.env, error => writeDiagnostic("Host update hold", error)),
          judge: (request, waiter) => connector.callLocalReviewJudge(request, waiter),
        }), localStarting.signal);
      }
    } finally {
      reviewStarting = false;
    }
    if (stopAnnounced) return;
    writeLine(process.stdout, `serving the agents of ${describeHerdrSession(config.daemon.session)}`);
    writeLine(process.stdout, "dialling the sidecar");
    await stopped;
  } finally {
    localStarting.abort();
    await shutdown.run();
    stopPipe?.close();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    for (const error of [...budget.failures]) budget.attempt(() => writeDiagnostic("connector shutdown failed", error));
  }
}

function emitScheduledFetch(started: bigint, exitCode: number): Promise<void> {
  const home = resolveCodexHome(undefined, process.env, homedir()).path;
  const emitter = join(home, "bin", "cairn-emit.mts");
  if (!existsSync(emitter)) return Promise.resolve();
  const duration = String((process.hrtime.bigint() - started) / 1_000_000n);
  return new Promise<void>(finish => {
    execFile(process.execPath, [emitter, "component-run", "--component-kind", "command",
      "--component-name", "scheduled-fetch", "--duration-ms", duration, "--exit-code", String(exitCode)],
    { timeout: 2_000, windowsHide: true }, () => finish());
  });
}

async function runCli(): Promise<void> {
  const command = process.argv[2];
  if (command === undefined) {
    await runConnector(await loadConfig());
    return;
  }
  if (command === "scheduled-fetch" && process.argv.length <= 4) {
    const started = process.hrtime.bigint();
    const progress = setInterval(() => {
      writeLine(process.stderr, `Scheduled fetch (${(process.hrtime.bigint() - started) / 1_000_000_000n}s)`);
    }, 2_000).unref();
    let exitCode = 1;
    try {
      await scheduledGitFetch(process.argv[3]);
      exitCode = 0;
    } finally {
      clearInterval(progress);
      await emitScheduledFetch(started, exitCode).catch(() => undefined);
    }
    return;
  }
  if (command !== "restart" || process.argv.length > 3) {
    throw new Error("Usage: cairn-connector [restart | scheduled-fetch <agent-config|review-runtime>]");
  }

  const config = await loadConfig();
  const connectorConfig = requireConnectorConfig(config);
  const credential = await readMachineCredential(connectorConfig.uplink.credentialPath);
  const restartOutcome = await restartConnector(config, {
    platform: process.platform,
    nodeId: credential.nodeId,
    ownLaunch: { program: process.execPath, entrypoint: process.argv[1] ?? fileURLToPath(import.meta.url), configPath: resolveConfigFilePath(process.env) },
    ...(typeof process.getuid === "function" ? { userId: process.getuid() } : {}),
    startConnector: async () => {
      const nodeLockProvider: ConnectorNodeLockProvider = async (onCompromised) => {
        return await stopUnsupervisedConnector({
          stateRoot: connectorConfig.paths.stateRoot,
          nodeId: credential.nodeId,
          entrypoint: process.argv[1] ?? fileURLToPath(import.meta.url),
          platform: process.platform,
          onCompromised,
        });
      };
      await runConnector(config, nodeLockProvider);
    },
  });
  if (restartOutcome === "supervisor") {
    writeLine(process.stdout, "restart requested through the configured machine supervisor");
  }
}

// Resolve links on both sides so installed launchers still start this connector.
const isEntryPoint =
  process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
if (isEntryPoint) {
  try {
    await withSharedPowerShell(runCli);
  } catch (error: unknown) {
    writeLine(process.stderr, describeStartupError(error));
    if (process.exitCode !== CONNECTOR_REVOKED_EXIT_CODE) process.exitCode = 1;
  }
}

/** A platform with no table reader offers neither kill-report read, rather than one that always fails. */
function claudeSessionStatusOption(
  reader: ClaudeSessionStatusReader | undefined,
): Readonly<{ claudeSessionStatus?: ClaudeSessionStatusReader }> {
  return reader === undefined ? {} : { claudeSessionStatus: reader };
}

function processTableFor(
  maxBufferBytes: number,
): Readonly<{ processTable?: NonNullable<ConstructorParameters<typeof FleetConnector>[0]["processTable"]> }> {
  const platform = processTablePlatformFor(process.platform);
  return platform === undefined
    ? {}
    : { processTable: { platform, identityPlatform: identityPlatformFor(process.platform), maxBufferBytes } };
}
