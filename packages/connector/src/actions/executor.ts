import { gatewayMoveOpen, APP_AGENT_ACTIONS, type AppAgentRequest, type AppAgentResult } from "@cairn/contract/fleet";
import type { createAppAgentRelay } from "../app-agent/relay.ts";
import { inspectAgentEnvironment } from "@cairn/agent-environment";
import { GATEWAYS_MOVING } from "@cairn/contract/fleet";
import type { LivePermissionModeReader } from "../live-permission-mode.ts";
import { constants as fsConstants } from "node:fs";
import { transportDebugEnabled } from "@cairn/host-service";
import { accountWriteGuard } from "../uplink/google-accounts.ts";
import { grokModelLimits, isGrokAccount, paidAccountLabel, paidModel, modelSwitchTarget, CLAUDE_MCP_START_TIMEOUT_MILLISECONDS, GEMINI_HELIUM_MODEL, MAX_WAITING_SENDS, type CancelOutcome, type CodexSpeed, type GrokModelLimits, type InputLineRows } from "@cairn/contract";
import { LEFT_TERMINAL_RESET_LINE, shellPrompt, TERMINAL_NOT_RESET } from "../shell-prompt.ts";
import type { WaitingQueue } from "../transcript/waiting.ts";
import {
  LANE_COPY_REFUSALS, MUSE_UNCHECKED_REFUSALS, paidModelCause, type AgentPaidModelReadActionPayload } from "@cairn/contract/fleet";
import { isProcessAlive } from "../claude-session-status.ts";
import type { RestoredWorkspaces } from "../restored-workspaces.ts";
import type { ReviewRoundWrite, ReviewRoundWriteResult } from "@cairn/contract";
import type { CommandProofReader } from "../claude-command-proof.ts";
import type { defaultModelReader } from "../model-switch.ts";
import { switchModel } from "./model-switch-action.ts";
import { type AgentEffortLevel, type AgentRole, type ReviewRoundCheckpointResult } from "@cairn/contract";
import { normalizeRepositoryKey } from "@cairn/contract";
import { geminiModelMismatch, hasGeminiStartupFooter, parseGeminiModelAndEffort, readGeminiSubstitutedModel } from "../gemini-session-launch.ts";
import type { NewGeminiStart } from "../fleet-gateway-follower.ts";
import { ConfigPublicationError } from "@cairn/contract/config-writer";
import type { ReviewRoundCheckpointQuery } from "../review-round-checkpoint.ts";
import { gatewayGeminiModelListed } from "../launch-models.ts";
import { EXPECTED_REPOSITORY_REFUSALS, GEMINI_GATEWAY_MODELS, GEMINI_GATEWAY_REFUSALS, MUSE_GATEWAY_REFUSALS, geminiModelUnlistedCause, isGeminiModelUnlistedCause, isStartRefusalCause, mayBeOpenCause, type StartRefusalCause } from "@cairn/contract/fleet";
import type { TerminalCloseActionPayload, TerminalCloseActionResult, TerminalListActionPayload, TerminalListActionResult, TerminalOpenActionPayload, TerminalOpenActionResult, TerminalPaneRef } from "@cairn/contract/fleet";
import type { TerminalRunActionPayload, TerminalRunActionResult, TerminalRunReadActionPayload, TerminalRunReadActionResult } from "@cairn/contract/fleet";
import { commandShell, readTerminalRun, shellNameOf, terminalRunLine, terminalRunShellOf, type TerminalRunShell } from "./terminal-run.ts";
import { listTerminals, terminalEnvironment, terminalLabel, terminalToClose } from "../terminals.ts";
import { AGY_PATH_KEY } from "@cairn/host-service";
import { GeminiGatewayAcpRefusal, hasGeminiChildEnvironment, readProcessEnvironment } from "../gemini-launch-env.ts";
import { isMarkedGeminiAgent, windowsHerdrIdentity, type StarterRecordPrivacy } from "../gemini-agent-proof.ts";
import { windowsAgyExecutable, type WindowsAgyResolver } from "../gemini-windows-agy.ts";
import { WINDOWS_GEMINI_PROOF_MS } from "../gemini-agent-proof.ts";
import { expireGeminiLaunches, geminiLaunchOwner, geminiLaunchQuotable, isRunning, prepareGeminiWindowsLauncher } from "../gemini-windows-launcher.ts";
import { noAgyUnderShell, type UnroutedGemini, WINDOWS_GEMINI_LIST_PROOF_MS } from "./unrouted-gemini.ts";
import { AGENT_SWITCH_REFUSALS as SWITCH_WORDS, HARNESS_END_REFUSALS as END_WORDS, harnessChildSchema, GATEWAY_ROUTE_LABEL, GEMINI_GATEWAY_ROUTE_LABEL, managedStartForeground, sameManagedRoute, type ManagedStartForeground, type StartLaunchProof,
  type MarkedAgentKind, type ManagedRoute, type ModelPair, type ManagedRoutes, type ManagedStartSettlement } from "@cairn/contract/fleet";
import type { AgentProcessReader, ProcessReadBounds } from "../agent-process-reader.ts";
import { PROFILE_BINDING_LIMIT, type AttemptReceipt, type FallbackStartWrite, type LaunchProofTarget, type ProfileLaunchSource, type ReadyProof, type StartAttempts } from "./start-attempts.ts";
import { prepareWindowsLaneEnvironment } from "../windows-lane-environment.ts";
import { GITHUB_GIT_RELAY_UNAVAILABLE, GitHubWorktreeRefusal, agentStartEnvironment, githubLaneGitOverride, githubLaneLaunchSetup, githubLaneProof, githubWithoutRepository, readGitRelayRoute, posixAgentStartEnvironment, prepareWindowsGitHubShell, probeGitHubWorktree, requireExpectedRepository, skipGitHubLaneSetup, type AgentStartEnvironment, type FinishGitHubWorktree, type GitHubWorktree } from "../github-lane-environment.ts";
import { endWindowsProcesses, readWindowsProcessStatuses, readWindowsProcessTable, type WindowsEndOptions, type WindowsProcessEnding, type WindowsProcessIdentity, type WindowsStatusRead } from "../windows-process-end.ts";
import { ParentLinksWriteError } from "../agent-parent-links.ts";
import { readClaudeProfileSession, refuseClaudeProfileResume, type ClaudeInvocation } from "../claude-profile-launch.ts";
import { PaidStartRefusal, paidStartAccount, recordedPaidKey, recordPaidSession, type LaunchAccount } from "../paid-conversations.ts";
import type { CodexSessionRoute } from "../codex-paid-session.ts";
import { claudePaidKey, codexPaidKey } from "../model-gateway/paid-panes.ts";
import { codexGrokRouteFlags } from "../model-gateway/codex-default.ts";
import { GROK_ROUTE_REFUSAL, PAID_ROUTE_REFUSAL } from "../model-gateway/index.ts";
import { LOCAL_RESUME_BUDGET_MS, LocalResumeRefusal, UnwrittenResumeFenceError, type LocalResume, type LocalResumeNotice, withoutClosingSeparator } from "../local-resume.ts";
import type { resumeClaudeInPane } from "../claude-resume-pane.ts";
import { CodexProfileFileTooLargeError, codexPaneProbe, type CodexProfileLaunch } from "../codex-profile-launch.ts";
import { foregroundShellVerdict } from "../environment-probe.ts";
import { readSessionSettingsWithin, SESSION_READ_LIMIT_MS, type SessionSettingsReader } from "../session-settings.ts";
import type { SettingsBypass } from "../claude-settings-launch.ts";
import { claudeModeArgument, type KeptClaudeMode } from "../claude-mode.ts";
import { agentProcessId, flagValues, foregroundProcessSummary, geminiProcessPermissionMode, harnessArgv, harnessCwd, programName, settingsFilePath } from "../launch-readback.ts";
import { endHarnessAgent, modelRefusalWords, runAgentSwitch, settleAgentSwitches, type MissingCancel, type SwitchEndWrites } from "../agent-switch-action.ts";
import type { CancelSwitchOutcome, SavedHarnessEnd, SavedSwitch, SaveSwitchChecks, SaveSwitchOutcome, SwitchedLaunch } from "../agent-identities.ts";
import type { AgentSwitchActionPayload, AgentSwitchActionResult, HarnessEndPayload, HarnessEndResult } from "@cairn/contract/fleet";
import { markedProcess, nativeLaunchTarget, prepareManagedLauncher, READY_SETTLE_MS, readyRow, retireLauncherAfterExit, shellArguments,
  type LaunchMarker, type PreparedManagedLauncher,
  CLAUDE_SHIM_REMOVES, isForeignWindowsScript, readingPastLaunchShim, unsetStep } from "../managed-pane-launch.ts";
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { LANE_CANARY_NAME } from "../spawn-relay-client.ts";
import { buildPaneCliProbe, classifyPaneCliShell, paneCliCopyIdentity, readPaneCliProbe, type PaneCliReading, type PaneShellFamily } from "../pane-cli-probe.ts";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, posix, win32 } from "node:path";
import { resolveCodexHome, sameCodexHome, sameReadableCodexDirectory, type codexAppServerFromConfig } from "../transcript/codex/app-server.ts";
import { matchAgyDraft, parseAgyScreen, type AgyDraft, type AgyDraftMismatchReason, type AgyUnclearReason } from "./agy-screen.ts";
import { runLaneCopyAction } from "../lane-copies/action.ts";
import type { LaneCopies } from "../lane-copies/lane-copies.ts";
import { codexConfigurationPath } from "../trust/codex-trust.ts";
import { noHookTrustBypass, type checkCodexHookTrust, type CodexHookLaunchContext } from "./codex-hook-trust.ts";
import {
  CODEX_QUEUE_HEADING_PATTERN,
  Deadline,
  HerdrDaemonClientError,
  HerdrDaemonGenerationError,
  HerdrDaemonResponseError,
  monotonicNowMs,
  readCodexStopScreen,
  type DaemonRequestOptions,
  type HerdrDaemonClientErrorKind,
  type MonotonicClock, isInsideRoot,
} from "@cairn/herdr-client";
import {
  attachmentPromptText,
  ATTACHMENT_LINE_PREFIX,
  checkAgentLaunchArgs,
  checkEncodedPromptAttachments,
  herdrAgentKindFor,
  herdrSessionSourceFor,
  isCorpusOperationId,
  isResumeSessionId,
  isValidAgentName,
  inputLineRows,
  promptImageTypeOf,
  supportedAgentKindFor,
  SWITCH_ASKS_ABOUT_BACKGROUND_WORK,
} from "@cairn/contract";
import type {
  AgentCliPresence,
  AgentPermissionMode,
  LaunchRoutes,
  SupportedAgentKind,
  DirectoryListMessage,
  DirectoryResolveMessage,
  ServerMessage,
} from "@cairn/contract";
import {
  DEFAULT_GEMINI_HOME_RELATIVE_PATH,
  DEFAULT_KILL_CAPTURE_CAP_MILLISECONDS,
  DEFAULT_KILL_MAX_CAPTURED_PROCESSES,
  MAX_WINDOW_SAMPLES,
  READINESS_SAMPLE_INTERVAL_MS,
  READINESS_STABLE_WINDOW_MS,
} from "@cairn/contract/config";
import {
  PROCESS_OBSERVATION_ACTIONS,
  maxPaneReadLines,
  newestPaneReadRows,
  paneReadRowCount,
  UPLINK_ACTION_NAMES,
  parseRawFeedEvent,
  hasOnlyIdleComposerPromptFields,
  type AgentParentLink,
  type RawFeedEvent,
  UPLINK_REFUSAL_CODES,
  serializeFrame,
  CODEX_VERSION_NONE,
  CODEX_VERSION_UNREADABLE,
  MANAGED_CODEX_VERSION,
  codexVersionRefusalLine,
  geminiModelMismatchLine,
  isHarnessVersion,
  isRefusalLastFolder,
  isSupportedManagedCodexVersion,
  sameAgentProfileIdentity,
  spawnProfileRefusal,
  type AgentProfileIdentity,
  type ClaudeResumeProfileStatus,
  type ClaudeResumeSelection,
  type AcceptedActionResult,
  type AgentForgetActionResult,
  type AgentRenameActionResult,
  type AgentRestartsResult,
  type AgentSettingsReadResult,
  type AgentPaidModelReadResult,
  type AgentSessionsTokensActionResult,
  type AgentCommandProof,
  type AgentCompactProof,
  type AgentSessionsListActionResult,
  type ConversationCheck,
  type AgentStartActionPayload,
  type AgentStartActionResult,
  type PaneOccupant,
  type CorpusDiscardActionResult,
  type CorpusInboxActionResult,
  type CorpusPromoteActionResult,
  type CorpusWriteActionResult,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
  type DirectoryListActionResult,
  type DirectoryResolveActionResult,
  type PaneOccupancyActionResult,
  type PaneProcessesActionResult,
  type ProcessStatusActionResult,
  type ReReadProcessRow,
  type PaneReadActionResult,
  type PaneResizeActionResult,
  type PaneReadinessActionResult,
  isSessionCommandText,
  PROMPT_DELIVERY_PASTE_WAIT_MS,
  promptDeliveryDefault,
  resolvePromptDelivery,
  stripControlsForPaste,
  wrapBracketedPaste,
  type PromptActionResult,
  type PromptDeliveryAgentKind,
  type PromptDeliverySpec,
  type PromptDeliveryWay,
  type PromptSubmission,
  type PromptInputActionPayload,
  type UplinkActionName,
  type TrustSeedOutcome,
  type UplinkRefusalCode,
  type UplinkRefusalReason,
  type WorkspaceCreateActionResult,
  type StartAttemptActionResult,
  type LaneCopyActionPayload,
  type LaneCopyActionResult,
  type LaneCopiesResult,
  type BulkMoveHoldResult,
  type RawAgentSnapshot,
} from "@cairn/contract/fleet";
import type { DirectoryListingPort, DirectoryResolverPort } from "@cairn/herdr-client";
import { OwnedSocket, neverThrows } from "../uplink/socket.ts";
import type { SessionTokensReader } from "../sessions/tokens.ts";
import { samePath } from "../sessions/aliases.ts";
import { CodexSessionElsewhere, directoryAliases, SessionListRefusal, SessionSavedTwice, type SessionLister } from "../sessions/index.ts";
import type { SessionFindRequest } from "../sessions/types.ts";
import type {
  AgentIdentityRecord,
  AgentIdentityStoreRead,
  ProcessIdentity,
  ProviderTuple,
  RecordIdentityOutcome,
  RelaunchIdentityOutcome,
  RelaunchIdentityRequest,
  SavedLaunchSettings,
  SessionSettings,
} from "../agent-identities.ts";
import { processSubtree } from "../gemini-lock.ts";
import { holdsHarnessRestart, providerTupleValue, switchOpen } from "../agent-identities.ts";
import { CodexThreadError, type OpenCodexThread } from "../codex-thread.ts";
import type { MuseLaunch } from "../muse-launch-env.ts";
import { isMuseSentence } from "../muse-restart.ts";
import { museInFront } from "../muse-sessions.ts";
import { museSessionLaunchReader, resolveMuseHome } from "../muse-session-launch.ts";
import { MuseSessionError, type OpenMuseSession } from "../muse-session.ts";
import {
  listedTupleOfAgentRecord,
  prepareLaunchIdentity,
  prepareResumeIdentity,
  type LaunchIdentity,
  type LaunchProgress,
  type ListedLaunch,
} from "../launch-identity.ts";
import { buildLaunchFlags, bypassLaunchFlags, claudeSkillOverrideSettings, codexHiddenSkillFlags, codexOwnPaneFlags, CODEX_HOOK_TRUST_BYPASS_FLAG, geminiCheckFlags, geminiSettingsFlags, geminiTrustFlags, geminiNamesEffort, CODEX_PLUGINS_OFF_FLAGS, resolveLaneHiddenSkills, setupCheckToolFlags, type CorpusMcpFlagOutcome, type GeminiGatewayLaunchRoute, type LaneHiddenSkillsConfig, type LaunchRouteOutcome, type StandardLaunchRoute } from "./launch-flags.ts";
import type { FenceOutstandingSet, FenceRefusalKind } from "./fence.ts";
import { codexSkillPrompt } from "../slash-commands.ts";
import { paneOccupantFromAgentList } from "../daemon/resize.ts";
import { PaneResizeNotAdmittedError, sameOccupant } from "./pane-resize.ts";
import {
  classifyPaneAgent,
  imageDraftNumbers,
  promptBaseline,
  promptStandsInLine,
  readComposer,
  codexComposerRows,
  readDeliveryScreen,
  readMuseScreen,
  readClaudeStopScreen,
  modelSwitchRefusal, type ModelSwitchRefusal, readGeminiSwitchScreen, readIdleEmptyComposer,
  readAgentInputLine,
  readStrictInputLine,
  readInputLine,
  type InputLineReading,
  type PromptLineState,
  holdsFirstBrief,
  latestTextTurn,
  readPromptScreen,
  readTextPromptScreen,
  type ClaudeImagePrompt,
  type PromptBaseline,
  type PromptScreenReading,
  QUEUED_MESSAGES_TEXT,
  readBackgroundWorkQuestion,
} from "./claude-prompt-input.ts";
import type { PromptAttachmentPort, PromptImage } from "./prompt-attachment-store.ts";
import type { AccessTokenVerifier } from "@cairn/host-service/access-assertion";
import type { CorpusApprovalPort } from "../corpus/publish-approval.ts";
import type { CorpusApprovalResult } from "@cairn/contract/fleet";
import type { CorpusInboxPort } from "../corpus/inbox-port.ts";
import type { GatewayKeyActionName, GatewayKeyActions } from "../model-gateway/key-actions.ts";
import type { BalancerAccounts } from "../uplink/claude-accounts.ts";
import type { ProviderAccountsRequest } from "@cairn/contract";
import type { ProviderAccountsResult } from "@cairn/contract";
import type { ProviderEndpointsRequest, ProviderEndpointsResult, ProviderKeysRequest, ProviderKeysResult } from "@cairn/contract";
import { GROK_ACCOUNT_NAME, otherProvidersKey } from "@cairn/contract";
import type { GatewayEndpointsPort } from "../uplink/gateway-endpoints.ts";
import type { BalancerKeys } from "../uplink/gateway-provider-keys.ts";
import type { GatewayKeyIssueActionResult, GatewayKeyStoreActionResult, GatewayKeysReconcileActionResult } from "@cairn/contract/fleet";
import type { CorpusPublisherPort } from "../corpus/publisher.ts";
import { isDefinitePublisherReply, isUnconfirmedPublisherCode } from "../corpus/publisher-reply.ts";
import {
  InMemoryRoutedWriteResults, ambiguousCorpusWrite, corpusCallerScope, corpusWriteFingerprint, publisherPayload,
  type RoutedWriteResults, type RoutedWriteSettlement,
} from "../corpus/operation-records.ts";
import {
  fitTranscriptChunk,
  fitTranscriptPage,
  TranscriptReadRefusal,
  type TranscriptItemReadResult,
  type TranscriptReaderRegistry,
  type TranscriptReadResult,
} from "../transcript/registry.ts";
import {
  readProcessTable,
  START_TIME_RESOLUTION_MS,
  type ProcessTablePlatform,
  type ProcessTableRead,
  type ProcessTableRow,
} from "../process-table.ts";
import {
  isGeminiMarkerLink,
  captureProcessTree,
  switchWindowsBranch,
  membersStillRunning,
  paneProcessInfoFrom,
  windowsShellState,
  type IdentityPlatform,
  type ProcessCapture,
} from "../process-capture.ts";
import { geminiElsewhereOnWindows } from "../gemini-restart.ts";
import type { ProcessLine } from "../windows-command-lines.ts";
import { geminiSessionOf } from "./unrouted-gemini.ts";

const SWITCH_END_MAX_SCREEN_AGE_MS = 5_000;
/** Claude takes the second Ctrl+C only shortly after the first, so its hint is not waited for longer. */
const SWITCH_EXIT_HINT_MS = 500;
// A clean exit runs SessionEnd hooks and closes MCP servers: 2.4 s measured with one server and a 2 s hook.
const SWITCH_EXIT_WAIT_MS = 10_000;

const MANAGED_LAUNCH_READS = new Set(["agent.get", "agent.list", "pane.get", "pane.list", "pane.process_info", "pane.read"]);

const TERMINAL_RUN_ACTIONS: ReadonlySet<string> = new Set(["terminal.run", "terminal.run.read"]);

const ADMISSION_REFUSAL_CODES = new Set<string>(UPLINK_REFUSAL_CODES);

/** An admission verdict already speaks the refusal vocabulary; anything else is a bug here. */
function refusalCodeForAdmission(kind: string): UplinkRefusalCode {
  return ADMISSION_REFUSAL_CODES.has(kind) ? (kind as UplinkRefusalCode) : "internal";
}

function herdrNameMatchesForgetTarget(
  listedName: unknown,
  expectedName: string | undefined,
): boolean {
  if (listedName === undefined || listedName === null) {
    return expectedName === undefined;
  }
  if (typeof listedName !== "string") {
    return false;
  }
  return expectedName === undefined ? listedName.trim().length === 0 : listedName === expectedName;
}

export type ActionControlLink = Readonly<{
  send(text: string): void;
}>;

/** The bytes a control link has taken but not yet written to the network. */
export type ActionControlBufferedBytes = (link: ActionControlLink) => number;

export type ActionTimer = (callback: () => void, delayMs: number) => () => void;

/** Where a ticket change finds the agent ID its lane is bound to, and asks for the list that shows the change. */
export type LaneIdentityPort = Readonly<{
  boundAgentId(event: RawFeedEvent, terminalId: string): string | undefined;
  refresh(): void;
}>;

export interface ActionRosterMutation {
  setParent(entry: Readonly<{
    agentName: string;
    parentName: string;
    parentNode?: string;
    pane: string;
    parentLabel: string;
    cairnAgentId?: string;
  }>): Promise<void>;
  clearParent(entry: Readonly<{ agentName: string; pane: string }>): Promise<void>;
  restoreParent?(entry: Readonly<{ agentName: string; pane: string; cairnAgentId?: string }>): Promise<boolean>;
  /** Resolves true when an entry was removed, which is what record_dropped reports. */
  forgetAgent(entry: Readonly<{ agentName?: string; pane: string }>): Promise<boolean>;
}

export interface ActionDaemonRequestClient {
  request(
    nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    expectedResultType: string,
    options?: DaemonRequestOptions,
  ): Promise<Readonly<Record<string, unknown>>>;
  setFeedGeneration?(generation: number | undefined): void;
  readSocketIdentity?(): string | undefined;
}

type ConfiguredDirectoryListingPort = DirectoryListingPort & Readonly<{
  hasConfiguredRoot?(): boolean;
}>;
type ConfiguredDirectoryResolverPort = DirectoryResolverPort & Readonly<{
  hasConfiguredRoot?(): boolean;
}>;

export type ActionExecutorOptions = Readonly<{
  codexSkills?: ((cwd: string | undefined) => readonly string[]) | undefined;
  workspaceEnvironment?: typeof prepareWindowsLaneEnvironment;
  githubLaneCommands?: string | undefined;
  githubLaneReady?: (() => boolean) | undefined;
  /** Present where a start may reset a terminal an ended agent left; the reader is replaced in tests. */
  terminalReset?: Readonly<{ readMode?: Parameters<typeof shellPrompt>[4] }> | undefined;
  /** Every agent start runs inside this, from its request until it is settled, whatever its route. */
  countStart?: ((start: () => Promise<void>) => Promise<void>) | undefined;
  /** connector.githubForAgentsWithoutRepository, read at each start. */
  readGithubWithoutRepository?: (() => Promise<string | undefined>) | undefined;
  /** The refusal for a gh or git that the lane command install did not find. */
  githubCommandMissing?: string | undefined;
  verifySpawnProfile?: (source: ProfileLaunchSource, cwd: string, signal: AbortSignal) => Promise<CodexProfileLaunch | undefined>;
  observesProfileEpoch?: (link: ActionControlLink, identity: AgentProfileIdentity) => boolean;
  refreshProfileEpoch?: (link: ActionControlLink, signal: AbortSignal) => Promise<boolean>;
  authorizeSpawnProfile?: (link: ActionControlLink, requestId: string, identity: AgentProfileIdentity, signal: AbortSignal) => Promise<boolean>;
  codexThreadHome?: string;
  codexResumeIsLegacy?: (sessionId: string, signal: AbortSignal, remainingMs: () => number) => Promise<boolean>;
  nodeId: string;
  readLaunchProcessClockMs?: () => Promise<number | undefined>;
  resolveWindowsAgy?: WindowsAgyResolver | undefined;
  agentProfileStateRoot?: string | undefined;
  agentCliPresence?: () => AgentCliPresence | undefined;
  probeAgentCliPresence?: (kind: SupportedAgentKind) => Promise<"present" | "missing" | undefined>;
  /** Resolves true only on a clear signed-out answer; anything unreadable lets the start go on. */
  probeAgentSignedOut?: (kind: "claude" | "codex", waitMs: number) => Promise<boolean>;
  /** Resolves true only when Claude would stop at its first-start screens. */
  probeClaudeNeverOpened?: () => Promise<boolean>;
  client: ActionDaemonRequestClient;
  directoryListing?: ConfiguredDirectoryListingPort;
  directoryResolver?: ConfiguredDirectoryResolverPort;
  maxBudgetMilliseconds: number;
  maxOutstandingActions: number;
  isCurrentLink: (link: ActionControlLink) => boolean;
  currentLaunchConnection?: () => { link: ActionControlLink; generation: number } | undefined;
  supportsStartLaunchProof?: (link: ActionControlLink) => boolean;
  isAdmittedLink?: ((link: ActionControlLink) => boolean) | undefined;
  /**
   * The machine's fence, consulted immediately before every daemon write. An absent fence leaves
   * the write governed by the budget and the link alone.
   */
  fence?: Readonly<{
    admit(
      request: Readonly<{ fence: number; daemonGeneration: number }>,
      capturedLink: ActionControlLink,
    ): Readonly<{ kind: string; sidecarIncarnation?: string }>;
    outstandingChanged(): void;
  }>;
  /**
   * Applies a viewer's fitted geometry to the pty. Absent leaves pane.resize unsupported rather
   * than silently accepted, because a resize nobody applied still reads as ok on the wire.
   */
  resizePane?: (
    request: Readonly<{ paneId: string; columns: number; rows: number; occupant?: PaneOccupant }>,
    admission?: Readonly<{ admit: () => Readonly<{ kind: string }>; onAdmitted?: () => void }>,
  ) => Promise<Readonly<{
    kind: "applied" | "reverted" | "busy" | "daemon-refused";
    geometry?: Readonly<{ columns: number; rows: number }>;
    requested?: Readonly<{ columns: number; rows: number }>;
    confirmed?: "rows";
    reason?: string;
  }>>;
  /**
   * The per-kind MCP overrides a started agent carries (the cairn-corpus server for codex). The
   * connector binary always supplies it from config; if absent, agents start with no overrides.
   */
  corpusMcpFlags?: (kind: string) => CorpusMcpFlagOutcome | Promise<CorpusMcpFlagOutcome>;
  /**
   * The machine's launch route for a kind, placed first on the launch line. A refusal names a
   * reason code only. If absent, agents start without route arguments.
   */
  /** `waitMs` is how long the route may take before the action's own reply would be late. */
  launchRoute?: (account: LaunchAccount, kind: string, paneId: string, waitMs: number, workingDirectory?: string, managed?: boolean, requireGateway?: boolean, extraSettings?: Readonly<Record<string, unknown>>) => LaunchRouteOutcome | Promise<LaunchRouteOutcome>;
  paidConversationsPath?: string;
  /** Read for a Codex resume with no paid record, in the resumed agent's Codex home; undefined is the connector's own. */
  codexSessionRoute?: (sessionId: string, signal: AbortSignal, codexHome: string | undefined,
    onDiagnostic?: (message: string) => void) => Promise<CodexSessionRoute>;
  /** The canonical machine's publisher. Absent, corpus.write is neither offered nor run. */
  corpusPublisher?: CorpusPublisherPort;
  reviewRoundCheckpoint?: ReviewRoundCheckpointQuery | undefined;
  reviewRoundWrite?: (((payload: ReviewRoundWrite, now: () => number) => ReviewRoundWriteResult) & { available?: () => boolean }) | undefined;
  corpusWriteResults?: RoutedWriteResults;
  corpusOperationCapacity?: number;
  /** The canonical machine's inbox. When it is absent, the three inbox actions are neither offered nor run. */
  corpusInbox?: CorpusInboxPort;
  corpusApproval?: CorpusApprovalPort;
  corpusApprovalVerifier?: AccessTokenVerifier;
  appAgent?: ReturnType<typeof createAppAgentRelay> | undefined;
  supportedActions?: readonly UplinkActionName[];
  startAttempts?: StartAttempts;
  laneCopies?: LaneCopies;
  startProcessReader?: AgentProcessReader | undefined;
  unroutedGemini?: UnroutedGemini | undefined;
  hasGeminiChildEnvironment?: typeof hasGeminiChildEnvironment;
  windowsPrivacy?: StarterRecordPrivacy | undefined;
  platform?: NodeJS.Platform;
  /** The program and arguments that open a terminal for one command; without it, looked up on this machine. */
  commandShell?: readonly string[] | undefined;
  /** What terminal.open reads to decide a Windows pane's gh login; tests supply their own. */
  environment?: NodeJS.ProcessEnv;
  /** Panes whose terminal was read for typing, valued by daemon generation and terminal; the owner drops ended panes. */
  checkedTerminals?: Map<string, string>;
  panesWithImageDrafts?: Map<string, PromptDeliveryAgentKind>;
  clock?: MonotonicClock;
  /** Stamps the resize log lines; the monotonic clock above has no calendar meaning. */
  wallClock?: () => Date;
  timer?: ActionTimer;
  onDiagnostic?: (message: string, error?: unknown) => void;
  supportsStartRefusalCause?: (link: ActionControlLink) => boolean;
  rosterMutation?: ActionRosterMutation;
  /** Present on macOS: what Muse processes show, since Herdr lists no Muse conversation. */
  museProof?: Readonly<{
    held(conversation: string): Promise<boolean | undefined>;
    back?(processInfo: unknown, endpoint: string | undefined, timeoutMs: number, signal: AbortSignal): Promise<string | false | undefined>;
    paneRuns(processInfo: unknown): Promise<boolean | undefined>;
  }>;
  parentAssignment?: (event: Extract<RawFeedEvent, { event: "agent.list" }>, terminalId: string, parent: AgentParentLink | null, check: (committing?: boolean) => Promise<void>) => Promise<void>;
  laneIdentity?: LaneIdentityPort | undefined;
  /**
   * Pre-accepts Claude Code's workspace trust for the spawn's directory on this machine. Absent
   * leaves every agent.start unseeded and its reply without the outcome field.
   */
  seedTrust?: (
    request: Readonly<{ kind: string; workingDirectory: string; permissionMode?: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"]["permissionMode"]; pinnedClaudeEnvironment?: NodeJS.ProcessEnv; codexHome?: string; readTrusted?: true; checkOnly?: true }>,
  ) => Promise<TrustSeedOutcome>;
  switchClaudeSessions?: (() => Promise<ReadonlyMap<number, string> | undefined>) | undefined;
  /** The conversation this agy holds the lock of; undefined where it cannot be read. */
  switchGeminiConversation?: ((pid: number) => Promise<string | undefined>) | undefined;
  /** Windows only: every agy but the connector's own, to see whether one may hold a switched conversation. */
  agyProcesses?: () => Promise<readonly ProcessLine[] | undefined>;
  switchGeminiRoute?: (() => ManagedRoute | undefined) | undefined;
  switchRoute?: ((kind: "claude" | "codex") => Readonly<{ managed: ManagedRoutes["claude" | "codex"]; current: LaunchRoutes["claude" | "codex"] }>) | undefined;
  readSwitchProcessEnvironment?: typeof readProcessEnvironment;
  switchGatewayReady?: ((waitMs: number) => Promise<boolean>) | undefined;
  /** agy's own model list, read in the last ten minutes; a connector without it switches no model on agy's login. */
  geminiModels?: (() => Promise<readonly string[] | undefined>) | undefined;
  /** The newest answer's model in an agy conversation. */
  geminiAnswer?: ((sessionId: string) => Promise<Readonly<{ pair: ModelPair; atMs: number }> | undefined>) | undefined;
  /**
   * The machine's process table, for the kill report's pane.processes and process.status. Absent,
   * neither action is offered, because a report built on a table nobody read would claim coverage.
   */
  processTable?: ProcessTablePort;
  restoredWorkspaces?: Pick<RestoredWorkspaces, "isClosing" | "hold">;
  /** The kill report's reads count here, never against maxOutstandingActions. */
  maxObservationActions?: number;
  /** Ends pane processes on Windows after a close, by pid and start time; replaced in tests. */
  endProcesses?: (targets: readonly WindowsProcessIdentity[], options?: WindowsEndOptions) => Promise<WindowsProcessEnding>;
  /** Replaces the real check, for tests. */
  processAlive?: (pid: number) => boolean;
  /**
   * The Cairn agent ID records (CAI-2034). Absent, an agent.start that carries an ID launches as
   * before and reports it unrecorded with reason no-store.
   */
  identities?: AgentIdentityPort;
  /** Reads what the person changed inside a session being resumed; absent, the saved values apply. */
  sessionSettings?: SessionSettingsReader | undefined;
  /** Whether a paid key serves a model, asked through this machine's paid port. */
  readPaidModel?: ((name: string, model: string, waitMs: number, signal: AbortSignal) => Promise<AgentPaidModelReadResult>) | undefined;
  /**
   * The vendor readers for transcript.read and transcript.item.read. Each is offered only while a
   * reader that serves it is registered and controlBufferedBytes is present, since a reply paced by
   * nothing could fill the control link.
   */
  transcripts?: Readonly<{
    registry: TranscriptReaderRegistry;
    inlineClipBytes: number;
    replyFrameBytes: number;
  }>;
  geminiHome?: string | undefined;
  controlBufferedBytes?: ActionControlBufferedBytes;
  /** The gateway key actions; each is offered only where this machine serves it. */
  gatewayKeys?: GatewayKeyActions;
  /** This machine's own record: true while the gateways move, when it refuses to change them however late the request. */
  gatewaysMoving?: () => Promise<boolean | "unread">;
  /** Another machine carries the gateways, so no store of this one is read or changed. */
  gatewaysClosed?: () => boolean;
  geminiUpdateRefusal?: NonNullable<import("../model-gateway/index.ts").ModelGateway["geminiUpdateRefusal"]>;
  /** The gateway machine's codex-lb accounts; offered only where this machine runs that gateway. */
  providerAccounts?: BalancerAccounts;
  providerEndpoints?: GatewayEndpointsPort;
  /** Given only where the uplink may carry a key. */
  providerKeys?: BalancerKeys;
  /**
   * Where agent.prompt writes attached images. Absent, the hello does not offer them and a prompt
   * that carries any is refused before anything is typed.
   */
  promptAttachments?: PromptAttachmentPort;
  /**
   * Reads one directory's past Claude Code and Codex conversations. Absent, agent.sessions.list is
   * neither offered nor run; it also needs a configured root, since the directory is resolved first.
   */
  sessionLister?: SessionLister;
  /** Counts the tokens of sessions from their files; absent, agent.sessions.tokens is not run. */
  sessionTokens?: SessionTokensReader | undefined;
  /** The agents a Herdr restart left out, and the dismissal of one; absent, agent.restarts is not run. */
  agentRestarts?: (dismiss: string | undefined, assertWanted: () => void) => Promise<AgentRestartsResult>;
  cancelMissingSwitch?: (cairnAgentId: string, assertWanted: () => void, keepClosed: boolean) => Promise<MissingCancel>;
  /** The agent's default model, compared before and after a model switch; absent, a switch says it was not checked. */
  defaultModel?: ReturnType<typeof defaultModelReader> | undefined;
  /** Told when a pane's agent took another model. */
  onModelSwitch?: (paneId: string, sessionId: string, at: number) => void;
  /** Told when an effort key reached a pane. */
  onEffortKey?: (paneId: string) => void;
  /** The mode a Claude session runs in now, from its own file. */
  claudePermissionMode?: (sessionId: string, processStartedAt?: number) => Promise<NonNullable<RawAgentSnapshot["live_permission_mode"]> | undefined>;
  codexPermissionMode?: (sessionId: string) => Promise<NonNullable<RawAgentSnapshot["live_permission_mode"]> | undefined>;
  codexSpeed?: LivePermissionModeReader["codexSpeed"];
  claudeSettingsBypass?: (argv: readonly string[], cwd: string) => Promise<SettingsBypass>;
  commandProof?: CommandProofReader | undefined;
  /** Reads a session's last ended turn for a retry's check; without it a `requireFailedTurn` prompt is refused. */
  failedTurns?: Pick<LivePermissionModeReader, "readTurn"> | undefined;
  claudeResume?: Readonly<{
    verify(sessionId: string, cwd: string, signal: AbortSignal): Promise<AgentProfileIdentity | undefined>;
    launchInPane: typeof resumeClaudeInPane;
    launch(input: Readonly<{
      sessionId: string; cwd: string; paneId: string; permissionMode: AgentPermissionMode; identity: AgentProfileIdentity;
      flags: readonly string[]; skillOverrides?: Readonly<Record<string, "off">>; signal: AbortSignal;
      invoke: (invocation: ClaudeInvocation) => Promise<number>;
      seedTrust: (cwd: string, environment: NodeJS.ProcessEnv) => Promise<void>;
    }>): Promise<void>;
  }> | undefined;
  /** True only on a machine known to run agents on its own logins. */
  ownSignIn?: (() => boolean) | undefined;
  /** What a new Gemini start does on this machine now, as its gateway serves. */
  newGeminiStart?: (() => NewGeminiStart) | undefined;
  /** Skills hidden from "lane" sessions outside listed repositories; absent keeps all skills. */
  laneHiddenSkills?: LaneHiddenSkillsConfig | undefined;
  /** The machine config's `connector.allowBypass`; absent is false, so a bypass start is refused. */
  allowBypass?: boolean;
  /** Whether this connector reads Muse conversations; absent is false, so a Muse bypass start is refused. */
  museRead?: boolean;
}>;

export type AgentIdentityPort = Readonly<{
  herdrSession: string;
  read(): Promise<AgentIdentityStoreRead>;
  record(record: AgentIdentityRecord, listedTuples: readonly ProviderTuple[]): Promise<RecordIdentityOutcome>;
  /** Moves a resumed conversation's record to its new launch; see relaunchAgentIdentity. */
  relaunch(request: RelaunchIdentityRequest): Promise<RelaunchIdentityOutcome>;
  /** Only for a launch refused before its request was written. */
  forget(cairnAgentId: string, expectedLaunchId?: string): Promise<boolean>;
  /** Absent, agent.switch is not served. */
  saveSwitch?: (candidate: AgentIdentityRecord & Readonly<{ switch: SavedSwitch }>, checks?: SaveSwitchChecks) => Promise<SaveSwitchOutcome>;
  updateHarnessEnd?: (id: string, change: (record: AgentIdentityRecord) => SavedHarnessEnd | null | undefined) => Promise<boolean>;
  cancelSwitch?: (switchId: string, assertWanted?: () => void, unmark?: boolean, keepClosed?: boolean) => Promise<CancelSwitchOutcome>;
  peek?: () => AgentIdentityStoreRead;
  updateSwitch?: (switchId: string, change: (saved: SavedSwitch) => SavedSwitch | undefined) => Promise<void>;
  completeSwitch?: (switchId: string, launched: SwitchedLaunch) => Promise<void>;
  newClaudeSessionId(): string;
  codexHookTrust?: (
    context: CodexHookLaunchContext, args: readonly string[], signal: AbortSignal, budgetMs: number, clock: MonotonicClock,
  ) => ReturnType<typeof checkCodexHookTrust>;
  openCodexThread(request: Readonly<{
    cwd: string;
    /** The launch route's `-c` flags, so the thread records the model provider used on resume. */
    configArgs: readonly string[];
    invocation?: Parameters<typeof codexAppServerFromConfig>[0]["invocation"];
    remainingMs: () => number;
    signal: AbortSignal;
  }>): Promise<OpenCodexThread>;
  openMuseSession(request: Readonly<{
    cwd: string;
    remainingMs: () => number;
    signal: AbortSignal;
    muse?: MuseLaunch | undefined;
  }>): Promise<OpenMuseSession>;
  openGeminiSession?(request: Readonly<{
    cwd: string;
    remainingMs: () => number;
    signal: AbortSignal;
    gatewayRoute: GeminiGatewayLaunchRoute | undefined;
  }>): Promise<OpenMuseSession>;
  /** Bounded by its own cap rather than an action's deadline; logs and never throws. */
  archiveCodexThread(request: Readonly<{ threadId: string; signal: AbortSignal }>): Promise<void>;
}>;


export type ProcessTablePort = Readonly<{
  platform: ProcessTablePlatform;
  identityPlatform: IdentityPlatform;
  maxBufferBytes: number;
  /** Replaces the real command, for tests. */
  read?: (timeoutMs: number) => Promise<ProcessTableRead>;
  readStatuses?: (pids: readonly number[], signal: AbortSignal) => Promise<WindowsStatusRead>;
}>;

type PendingAction = {
  /** The single input-line check for a marked prompt, shared by both runs of a write hook. */
  inputLineCheck?: Promise<string | undefined>;
  /** A Codex resume with no paid record, until its file has been looked at. */
  codexSession?: { sessionId: string; named?: string };
  /** A resume replaces it once, to add the saved model and effort. */
  request: ConnectorActionRequestFrame;
  readonly link: ActionControlLink;
  readonly deadline: Deadline;
  sidecarIncarnation: string | undefined;
  settled: boolean;
  sent: boolean;
  fallbackBusy?: FallbackStartWrite | undefined;
  /** Cairn typed into the pane, and its shell has not been seen alone in front since. */
  shellTyped?: boolean;
  /** This start has no repository and uses the machine's own login, so a broken relay doesn't stop it. */
  githubLaneNotNeeded?: boolean;
  finishAfterFallbackCleanup?: (() => void) | undefined;
  madeStart?: { id: string; bound: boolean; release(): void };
  cancelled: boolean;
  deadlineTimer: (() => void) | undefined;
  readinessWaitCancel: (() => void) | undefined;
  activeExecutionStartedAtMs: number | undefined;
  executionDurationMs: number;
  expiredAfterSend: boolean;
  readonly receivedAtMs: number;
  recentReads: number;
  failureCause: string | undefined;
  /** An agent.start's role: the wire's, or a resume's saved one; undefined uses the role its name implies. */
  startRole?: AgentRole | null | undefined;
  /** The paid key of this start, saved with its launch for a later resume that nobody watches. */
  paidKey?: string;
  /** A resume whose session chose `/effort auto`, saved with the launch. */
  effortAuto?: boolean | undefined;
  codexSpeed?: CodexSpeed;
  startFailureDetail?: string;
  startInternalFailure?: string;
  /** What a guarded agent.prompt saw before typing; undefined until the guard reads. */
  composerReading: string | undefined;
  composerReads: number;
  /** The composer guard read agy in the pane. */
  guardedGemini?: true;
  /** Aborted when the entry settles, so work outside the daemon client stops with it. */
  readonly abort: AbortController;
  /** A publisher reply that settles the corpus write either way, so a deadline that passes after it cannot make it unknown. */
  definiteCorpusReply?: CorpusWriteActionResult;
};

type ActionResult =
  | AppAgentResult
  | AgentSettingsReadResult
  | AgentSwitchActionResult
  | HarnessEndResult
  | AgentPaidModelReadResult
  | AgentSessionsTokensActionResult
  | BulkMoveHoldResult
  | StartAttemptActionResult
  | LaneCopyActionResult
  | LaneCopiesResult
  | GatewayKeyIssueActionResult
  | ProviderAccountsResult
  | ProviderEndpointsResult
  | ProviderKeysResult
  | GatewayKeyStoreActionResult
  | GatewayKeysReconcileActionResult
  | TranscriptReadResult
  | TranscriptItemReadResult
  | AgentForgetActionResult
  | AgentRenameActionResult
  | ReviewRoundWriteResult
  | ReviewRoundCheckpointResult
  | CorpusWriteActionResult
  | CorpusInboxActionResult
  | CorpusApprovalResult
  | CorpusPromoteActionResult
  | CorpusDiscardActionResult
  | WorkspaceCreateActionResult
  | AgentStartActionResult
  | PaneOccupancyActionResult
  | PaneProcessesActionResult
  | ProcessStatusActionResult
  | PaneReadActionResult
  | PaneReadinessActionResult
  | PaneResizeActionResult
  | AcceptedActionResult
  | PromptActionResult
  | DirectoryListActionResult
  | DirectoryResolveActionResult
  | AgentSessionsListActionResult
  | AgentRestartsResult
  | AgentCommandProof
  | AgentCompactProof
  | TerminalOpenActionResult
  | TerminalListActionResult
  | TerminalCloseActionResult
  | TerminalRunActionResult
  | TerminalRunReadActionResult;

type FailureDisposition =
  | Readonly<{ kind: "expiry" }>
  | Readonly<{ kind: "refused"; code: UplinkRefusalCode; allowStaleLink: boolean }>
  | Readonly<{ kind: "sent-dependent"; unsentCode: UplinkRefusalCode }>;

/** Retains 1,024 IDs per leg to cover reconnect bursts while bounding heap growth. */
const MAX_SEEN_REQUEST_IDS_PER_LEG = 1_024;
const SESSION_COMMAND_SCREEN_REFUSALS = new Map<string, UplinkRefusalCode>([
  ["draft", "prompt-draft-present"], ["queued", "prompt-messages-queued"], ["busy", "busy"],
]);
/** A send that is typed only under the session command's guard, checked again at the write. */
const isStrictSend = (required: PromptInputActionPayload["requireIdleEmpty"]): boolean =>
  required?.sessionCommand === true || required?.handoffAsk === true || required?.compact !== undefined;
/** Why a `/compact` is refused for each reading of the conversation that does not confirm its press. */
const COMPACT_PROOF_REFUSALS: Readonly<Record<Exclude<AgentCompactProof["state"], "confirmed">, readonly [UplinkRefusalCode, string]>> = {
  "no-line": ["handoff-unconfirmed", "the agent did not confirm its handoff"],
  pending: ["handoff-pending", "the agent has not confirmed its handoff yet"],
  outdated: ["handoff-outdated", "something came after the confirmation"],
  queued: ["prompt-messages-queued", "messages are queued"],
  compacted: ["handoff-compacted", "the conversation was compacted since the press"],
  unreadable: ["handoff-unreadable", "the conversation cannot be read to its end"],
};
const RETRY_SCREEN_REFUSALS = new Map<string, UplinkRefusalCode>([...SESSION_COMMAND_SCREEN_REFUSALS, ["menu", "prompt-menu-open"]]);

/** What a retry finds on the screen; "ready" only over an empty input line with no turn and nothing open. */
function retryScreenReading(kind: "claude" | "codex", screen: string): string {
  if (readAgentInputLine(kind, screen).state === "text") return "draft";
  if (kind === "claude") return readIdleEmptyComposer(screen);
  // The delivery reader has no busy state for Codex; its stop reader sees a running turn.
  const stop = readCodexStopScreen(stripVTControlCharacters(screen).split(/\r?\n/u));
  if (stop !== "unclear") return stop === "working" ? "busy" : "menu";
  const { state } = readDeliveryScreen(kind, screen);
  if (state === "blocked") return "menu";
  return state === "empty" && codexComposerRows(screen) === 1 ? "ready" : "unconfirmed";
}

export function idleComposerReading(kind: SupportedAgentKind, screen: string): string {
  switch (kind) {
    case "claude":
      return readIdleEmptyComposer(screen);
    case "codex":
      return idleCodexComposerReading(screen);
    case "gemini":
      return idleGeminiComposerReading(screen);
    case "muse": {
      const state = readMuseScreen(screen);
      return state === "empty" ? "ready" : state === "working" ? "busy" : "unconfirmed";
    }
  }
}

function idleCodexComposerReading(screen: string): string {
  const reading = retryScreenReading("codex", screen);
  if (reading !== "ready") return reading;
  const rows = stripVTControlCharacters(screen).split(/\r?\n/u).map(row => row.trimEnd());
  const queue = rows.findLastIndex(row => CODEX_QUEUE_HEADING_PATTERN.test(row));
  const prompt = rows.findLastIndex(row => /^ ?›/u.test(row));
  return queue >= 0 && rows.slice(queue + 1, prompt > queue ? prompt : rows.length)
    .every(row => row === "" || /^\s|^─{10,}$/u.test(row)) ? "queued" : "ready";
}

function idleGeminiComposerReading(screen: string): string {
  const agy = parseAgyScreen(screen);
  if (agy.kind === "blocked") return "menu";
  if (agy.kind === "unclear") return "unconfirmed";
  if (agy.footer.kind === "slash-menu") return "menu";
  if (agy.kind === "draft" || agy.composerRows !== 1) return "draft";
  if (agy.activity.status === "unclear" || !agy.bordersEqual) return "unconfirmed";
  if (agy.activity.hasQueuedRow || agy.footer.kind === "turn-queued") return "queued";
  if (agy.activity.hasSpinner || agy.footer.kind === "turn-cancel" || agy.taskStrip.status === "running") return "busy";
  const quietTasks = agy.taskStrip.status === "none" || agy.taskStrip.status === "passive";
  return agy.footer.kind === "idle" && !agy.activity.hasTaskRow && quietTasks ? "ready" : "unconfirmed";
}

const RETRY_PROMPT_FIELDS: ReadonlySet<string> = new Set(["paneId", "text", "requireFailedTurn"]);
const REPLAY_EVICTION_LOG_INTERVAL_MS = 60_000;
// At the measured collapse rate of about one in two, three screen-high replies in a row is about one in 8.
const MAX_RECENT_READS = 3;
// A re-read starts only when the time left covers the slowest read so far with this much to spare.
const RECENT_REREAD_TIME_FACTOR = 1.25;
// Held back from the action budget so a recent read settles with its own reply, never the budget's.
const RECENT_READ_REPLY_RESERVE_MS = 250;

const CLOSE_REPLY_RESERVE_MS = 250;
// Held back from the action budget so the sessions counted so far still reach the host.
const SESSION_TOKENS_REPLY_RESERVE_MS = 250;
const TERMINAL_RUN_REPLY_RESERVE_MS = 250;
const shellNotAtPrompt = () => new ActionRefusalError("busy", "The terminal's shell is not at its prompt");
// Herdr's one send refusal known to have typed nothing: the shell was not at its prompt yet.
const TERMINAL_RUN_NOTHING_TYPED = "canonical mode with a 1024-byte limit";
const GATEWAY_REPLY_RESERVE_MS = 1_000;
const CLOSE_STATUS_RESERVE_MS = 250;
const CLOSE_DAEMON_RESERVE_MS = 1_250;
// Held back from the action budget so a launch route's refusal settles before the budget does.
const LAUNCH_ROUTE_REPLY_RESERVE_MS = 250;
// Bounds finding the lane shell, sending its setup and waiting for the ready marker. On Windows a new start's wait
// for the marker has its own; a resume has one later end for all three.
// Setup measured 0.7 to 1.4 s and once over 2 s on Windows (CAI-5669), 1.7 to 2.4 s in Mac login shells.
export const GITHUB_LANE_SHELL_CEILING_MS = 10_000;
// What a resume keeps of its budget for the launch, its proof and the answer once the shell has confirmed.
const RESUME_AFTER_SHELL_RESERVE_MS = 20_000;
const POSIX_CLEAR_PROBE_WINDOW_MS = 500;
const TYPED_SHELL_SETTLE_CEILING_MS = 5_000;
// Prompt hooks run one after another with gaps of milliseconds, so two readings this far apart see past a gap.
const TYPED_SHELL_QUIET_WINDOW_MS = 250;
const LANE_SHELL_UNIDENTIFIED = "Could not identify a supported lane shell.";
const LANE_SHELL_UNPREPARED = "Could not prepare GitHub lane shell setup.";
const LANE_SHELL_UNSENT = "Could not send GitHub lane shell setup.";
const LANE_SHELL_UNCONFIRMED = "GitHub lane shell did not confirm setup.";
const LANE_SHELL_PROCESSES_UNREAD = "Lane shell processes unavailable.";
const TERMINAL_RESET_CEILING_MS = 10_000;
// How often a transcript reply waiting on the previous one rechecks the control link's buffer.
const TRANSCRIPT_DRAIN_POLL_MS = 10;
// Waits before each look at Claude Code's composer after an image prompt, about 7 s in all. In
// the repro every held prompt went through on the first extra Enter.
const PROMPT_SUBMIT_CHECK_DELAYS_MS = [500, 1_000, 1_500, 2_000, 2_000] as const;
// Held back from the action budget so a submission check settles with its own reply.
const PROMPT_SUBMIT_REPLY_RESERVE_MS = 250;
const GEMINI_PRE_KEY_WAIT_MS = 5_000;
const CLAUDE_IMAGE_STAGE_MS = 2_000;
const CLAUDE_IMAGE_SUBMIT_RESERVE_MS = PROMPT_SUBMIT_CHECK_DELAYS_MS.reduce((total: number, delay) => total + delay, 0)
  + PROMPT_SUBMIT_REPLY_RESERVE_MS;
// The Claude occupant lookup and pane snapshot share this budget.
const TEXT_PROMPT_BASELINE_LIMIT_MS = 750;
const TEXT_PROMPT_WRITE_RESERVE_MS = 750;
const TEXT_PROMPT_VERIFY_LIMIT_MS = 850;
// Claude redraws its composer within a few hundred ms of a resize, so a guarded prompt re-reads at this pace.
const COMPOSER_REREAD_INTERVAL_MS = 100;
/** A record still silent after this is not going to answer, and the agent's whole order waits meanwhile. */
const CANCEL_RECORD_WAIT_MS = 2_000;
/** Maximum time the input-line check may delay an operator's message. */
const INPUT_LINE_CHECK_MS = 750;
const CLEAR_LINE_MAX_REREADS = 10;
const COMMAND_PROOF_POLL_MILLISECONDS = 250;
/** Past Claude's own start limit, for it to write the two entries. */
const COMMAND_PROOF_GRACE_MILLISECONDS = 5_000;
// Measures a reply before its duration is known, at the widest value the field can hold.
const WIDEST_EXECUTION_DURATION_MS = Number.MAX_SAFE_INTEGER;

type PaneScreen = Readonly<{ rows: number | undefined; agent: boolean }>;
type ResizeMark = Readonly<{ running: number; latestStart: number }>;
// Running holds the start number of each resize still in flight; each settle calls every listener.
type PaneResizes = { running: Set<number>; latestStart: number; listeners: Set<() => void> };

/** agy's footer under its box; an answer that quotes it stands above. */
function showsQueuedFooter(screen: string): boolean {
  const rows = stripVTControlCharacters(screen).split("\n");
  const under = rows.slice(rows.findLastIndex((row) => row.startsWith("─".repeat(20))) + 1);
  return under.some((row) => row.trim().startsWith(QUEUED_MESSAGES_TEXT));
}
type CancelTarget = Readonly<{ paneId: string; sessionId: string; terminalId: string; kind: "claude" | "gemini" }>;
type CancelLineReading = InputLineReading & { agyDraftKind?: AgyDraft["kind"] };
/** Row wrapping moves spacing, so it is left out of a comparison. */
const compactText = (parts: readonly string[]): string => parts.join("").replace(/\s+/gu, "");

class CancelHeld extends Error {
  public readonly outcome: CancelOutcome;
  public readonly line: InputLineRows;
  public constructor(outcome: CancelOutcome, line: InputLineRows) {
    super("Cancel held");
    this.outcome = outcome;
    this.line = line;
  }
}

class NothingToLeave extends Error {
  public readonly line: InputLineRows;
  public constructor(line: InputLineRows) {
    super("No typed history on screen");
    this.line = line;
  }
}

/** Another take-back reached the record before the line could be cleared. */
class MoreCameBack extends Error {
  public readonly rows: readonly string[];
  public constructor(rows: readonly string[]) {
    super("More came back");
    this.rows = rows;
  }
}

/** Ends a clear before its next key: what stands in the line is not what the key was for. */
class InputLineStands extends Error {
  public readonly rows: readonly string[];
  public constructor(rows: readonly string[]) {
    super("Input line stands");
    this.rows = rows;
  }
}

function sameRows(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((row, index) => row === right[index]);
}

/** The same text with a part gone, or with a row fewer. Wrapping may move, so spacing is ignored. */
function gotShorter(before: readonly string[], after: readonly string[]): boolean {
  const compact = (rows: readonly string[]): string => rows.join("").replace(/\s+/gu, "");
  const [previous, next] = [compact(before), compact(after)];
  return after.length > 0 && previous.includes(next) && (next.length < previous.length || after.length < before.length);
}

/** What the page is told waits: nothing when it cannot be offered back, which differs from an empty list. */
function waitingSends(waiting: readonly (string | undefined)[] | undefined): string[] | undefined {
  if (waiting === undefined || waiting.length > MAX_WAITING_SENDS) return undefined;
  return waiting.every((id) => id !== undefined) ? [...waiting] : undefined;
}

function cancelAnswer(cancel: CancelOutcome, inputLine: InputLineRows): AcceptedActionResult {
  return { accepted: true, cancel, inputLine };
}

/** What a reading says stands in the line; a screen without one is said to be unread, never empty. */
function lineOf(reading: InputLineReading | undefined): InputLineRows {
  if (reading?.state === "text") return inputLineRows(reading.rows);
  return reading?.state === "empty" ? { rows: [] } : { unread: true };
}

/**
 * Why no key may be pressed. "already-received" only when the record shows the agent took one, and
 * "canceled" again for sends an earlier press already took back.
 */
function heldFromCancel(queue: WaitingQueue | undefined, sendIds: readonly string[]): CancelOutcome | undefined {
  if (queue === undefined) return "unknown";
  if (queue.waiting.some(({ sendId }) => sendId === undefined || !sendIds.includes(sendId))) return "refused";
  if (sendIds.every((id) => queue.waiting.some(({ sendId }) => sendId === id))) return undefined;
  if (sendIds.every((id) => queue.popped.some(({ sendId }) => sendId === id))) return "canceled";
  return sendIds.some((id) => queue.taken.includes(id)) ? "already-received" : "unknown";
}

/** The kind of a dropped failure, never its message: that can carry what was typed. */
function failureTag(failure: unknown): string {
  if (failure instanceof HerdrDaemonClientError) return ` (${failure.kind})`;
  return failure instanceof Error ? ` (${safeErrorName(failure)})` : "";
}

const markField = (transcriptMark: number | undefined) => transcriptMark === undefined ? {} : { transcriptMark };

class ActionRefusalError extends Error {
  public readonly code: UplinkRefusalCode;
  public readonly startCause: string | undefined;

  public constructor(code: UplinkRefusalCode, message: string, startCause?: string) {
    super(message);
    this.name = "ActionRefusalError";
    this.code = code;
    this.startCause = startCause;
  }
}

type MarkedProcessObservation = Readonly<{
  first: ReturnType<typeof foregroundProcessSummary>;
  pidBirthMs: number | null;
  reread: "not-attempted" | "matched" | "changed" | "failed";
  second?: ReturnType<typeof foregroundProcessSummary>;
  reason?: "marker-not-found" | "record-pending" | "birth-unavailable" | "birth-before-write";
}>;

class ManagedLaunchObservationError extends Error {
  public constructor(message: "Managed launch foreground is unverified" | "Managed launch could not be confirmed") {
    super(message);
  }
}

/** Kept back from a model switch's time, for reading the screen and closing the menu. */
const MODEL_MENU_CLOSE_RESERVE_MS = 5_000;
const GITHUB_LANE_UNAVAILABLE = "GitHub lane commands unavailable.";
const WINDOWS_GEMINI_SAMPLE_MS = 3 * WINDOWS_GEMINI_PROOF_MS;
/** A launch with no running process and unchanged this long is swept, before the next launch here. */
const STALE_GEMINI_LAUNCH_MS = 10 * 60_000;
const GATEWAY_CONFIGURATION_CAUSE = GEMINI_GATEWAY_REFUSALS["route-missing"];
const GATEWAY_UNAVAILABLE_CAUSE = "Model gateway unreachable.";

class InputLineRefusalError extends ActionRefusalError {
  public readonly reason: Extract<UplinkRefusalReason, { code: "prompt-draft-present" }>;

  public constructor(rows: readonly string[], clearable = true) {
    super("prompt-draft-present", "Input line has text");
    this.reason = { code: "prompt-draft-present", inputLine: inputLineRows(rows, clearable) };
  }
}

class NodeVersionRefusalError extends ActionRefusalError {
  public readonly reason: Extract<UplinkRefusalReason, { code: "node-version-unavailable" }>;

  public constructor(requiredNodeVersion: string) {
    super("node-version-unavailable", `Node ${requiredNodeVersion} is not installed`);
    this.reason = { code: "node-version-unavailable", requiredNodeVersion };
  }
}

class CodexVersionRefusalError extends ActionRefusalError {
  public readonly reason: Extract<UplinkRefusalReason, { code: "codex-version-mismatch" }>;

  public constructor(found: string) {
    const reportedVersion = found === CODEX_VERSION_NONE || isHarnessVersion(found) ? found : CODEX_VERSION_UNREADABLE;
    super("codex-version-mismatch", codexVersionRefusalLine(MANAGED_CODEX_VERSION, reportedVersion));
    this.reason = { code: "codex-version-mismatch", requiredVersion: MANAGED_CODEX_VERSION, found: reportedVersion };
  }
}

class GeminiModelMismatchError extends ActionRefusalError {
  public readonly reason: Extract<UplinkRefusalReason, { code: "gemini-model-mismatch" }>;

  public constructor(requestedModel: string, actualModel: string, agentEnded: boolean) {
    super("gemini-model-mismatch", geminiModelMismatchLine(requestedModel, actualModel, agentEnded));
    this.reason = { code: "gemini-model-mismatch", requestedModel, actualModel, agentEnded };
  }
}

class RecordedFolderRefusalError extends ActionRefusalError {
  public readonly lastFolder: string;

  public constructor(lastFolder: string) {
    super("session-not-found", "The Codex conversation is recorded in another folder");
    this.lastFolder = lastFolder;
  }
}

/** A folder the wire cannot carry falls back to the plain refusal. */
function sessionFindFailure(error: unknown): unknown {
  if (error instanceof GeminiGatewayAcpRefusal) return geminiLaunchRefused(error.refusal);
  if (error instanceof SessionListRefusal) return new ActionRefusalError(error.code, error.message);
  if (!(error instanceof CodexSessionElsewhere)) return error;
  return isRefusalLastFolder(error.recordedFolder) ? new RecordedFolderRefusalError(error.recordedFolder)
    : new ActionRefusalError("session-not-found", error.message);
}

/** The longest a lane pane's `codex --version` may run before it is interrupted and treated as unreadable. */
const CODEX_VERSION_PROBE_MS = 5_000;

function codeOnlyRefusalReason(code: UplinkRefusalCode) {
  return { code: code === "node-version-unavailable" || code === "codex-version-mismatch" || code === "gemini-model-mismatch" ? "internal" as const : code };
}

const RECOGNIZED_SHELL_NAMES = new Set([
  "zsh",
  "bash",
  "fish",
  "sh",
  "powershell",
  "pwsh",
  "cmd",
]);

/** The list of copies reads its panes within this, and keeps this much of its time to answer. */
const COPY_PANES_MILLISECONDS = 2_000;
const COPY_ANSWER_MILLISECONDS = 1_500;

const DAEMON_NO_EFFECT_REFUSALS: Readonly<
  Record<UplinkActionName, ReadonlyMap<string, UplinkRefusalCode>>
> = {
  "agent.start.attempt": new Map(),
  "lane.copy": new Map(),
  "lane.copies": new Map(),
  "bulk-move.hold": new Map(),
  "workspace.create": new Map(),
  "agent.start": new Map([
    ["agent_pane_busy", "busy"],
    ["agent_name_taken", "name-taken"],
    ["invalid_agent_name", "invalid-name"],
    ["unsupported_agent_kind", "daemon-refused"],
    ["invalid_agent_argument", "daemon-refused"],
    ["invalid_agent_timeout", "daemon-refused"],
  ]),
  "pane.occupancy": new Map([["pane_not_found", "not-found"]]),
  "pane.readiness": new Map(),
  "pane.read": new Map([["pane_not_found", "not-found"]]),
  "pane.input": new Map([["pane_not_found", "not-found"]]),
  "agent.prompt": new Map([["pane_not_found", "not-found"], ["agent_blocked", "daemon-refused"]]),
  "pane.keys": new Map([
    ["pane_not_found", "not-found"],
    ["invalid_key", "invalid-payload"],
  ]),
  "pane.close": new Map([
    ["pane_not_found", "not-found"],
    ["confirmation_required", "daemon-refused"],
  ]),
  // A resize is a control connection rather than a daemon request, so it has no request-api codes.
  "pane.resize": new Map(),
  // Forget reads pane_not_found on close as a pane already gone rather than a refusal.
  "agent.forget": new Map(),
  "agent.parent.set": new Map([["pane_not_found", "not-found"]]),
  "agent.ticket.set": new Map(),
  "agent.rename": new Map([
    ["agent_name_taken", "name-taken"],
    ["invalid_agent_name", "invalid-name"],
    ["agent_launch_pending", "busy"],
    ["agent_not_found", "not-found"],
    ["pane_not_found", "not-found"],
  ]),
  // A corpus write goes to the publisher, never the daemon, so it has no request-api codes.
  "corpus.write": new Map(),
  "review-round.write": new Map(),
  "review-round.checkpoint": new Map(),
  "corpus.inbox": new Map(),
  "corpus.approval.read": new Map(),
  "corpus.approval.save": new Map(),
  "corpus.promote": new Map(),
  "corpus.discard": new Map(),
  "directory.list": new Map(),
  "directory.resolve": new Map(),
  cancel: new Map(),
  "pane.processes": new Map([["pane_not_found", "not-found"]]),
  // A re-read asks the operating system, never the daemon.
  "process.status": new Map(),
  "transcript.read": new Map(),
  "transcript.item.read": new Map(),
  // A list reads session stores, never the daemon.
  "agent.sessions.list": new Map(),
  // Reads session files, never the daemon.
  "agent.sessions.tokens": new Map(),
  // The restart list reads the connector's marks and its last agent list.
  "agent.restarts": new Map(),
  "agent.switch": new Map(),
  "agent.harness.end": new Map(),
  // It reads a session's transcript and the saved launch.
  "agent.settings.read": new Map(),
  // It reads the balancer's model list through the paid port.
  "agent.paid-model.read": new Map(),
  // Reads the session's own transcript file.
  "agent.command.proof": new Map(),
  "agent.compact.proof": new Map(),
  // The gateway key actions run Docker and write a file; none reaches the daemon.
  "gateway.key.issue": new Map(),
  "gateway.key.store": new Map(),
  "gateway.keys.reconcile": new Map(),
  "app-agent.turn.start": new Map(), "app-agent.tool.result": new Map(), "app-agent.question.answer": new Map(),
  "app-agent.stop": new Map(), "app-agent.purge": new Map(),
  // It reads codex-lb over loopback; nothing reaches the daemon.
  "balancer.accounts": new Map(),
  "balancer.gatewayEndpoints": new Map(),
  "balancer.providerKeys": new Map(),
  "terminal.open": new Map(),
  "terminal.list": new Map(),
  "terminal.close": new Map(),
  "terminal.run": new Map([["pane_not_found", "not-found"]]),
  "terminal.run.read": new Map([["pane_not_found", "not-found"]]),
};
const isAppAgentAction = (request: ConnectorActionRequestFrame): request is ConnectorActionRequestFrame & AppAgentRequest =>
  APP_AGENT_ACTIONS.some(action => action === request.action);
const PANE_FOLDER_MILLISECONDS = 2_000;
const INBOX_ACTIONS: ReadonlySet<UplinkActionName> = new Set(["corpus.inbox", "corpus.promote", "corpus.discard"]);
const TRANSCRIPT_ACTIONS: ReadonlySet<UplinkActionName> = new Set(["transcript.read", "transcript.item.read"]);
const GATEWAY_KEY_ACTIONS: ReadonlySet<UplinkActionName> = new Set(["gateway.key.issue", "gateway.key.store", "gateway.keys.reconcile"]);
// A fence guards daemon writes. These actions write nothing to a pane (a screen read included), so a
// raise neither refuses nor waits for them.
const FENCE_EXEMPT_ACTIONS: ReadonlySet<UplinkActionName> = new Set([
  ...TRANSCRIPT_ACTIONS,
  ...GATEWAY_KEY_ACTIONS,
  "balancer.accounts",
  "balancer.gatewayEndpoints",
  "balancer.providerKeys",
  "pane.read",
  "agent.settings.read",
  "agent.paid-model.read",
  "agent.sessions.tokens",
  "corpus.approval.read",
  "review-round.checkpoint",
  "terminal.list",
  "terminal.run.read",
  "agent.command.proof",
  "agent.compact.proof",
]);

/** Some relayed `internal` messages report that nothing was published, which would contradict the unconfirmed record. */
function unconfirmedPublisherCause(code: string, message: string): string {
  return code === "internal" ? "The relay reported an internal error" : `${code}: ${message}`;
}

type SwitchedKind = "claude" | "codex" | "gemini" | "muse";

/** A resume whose folder is settled. */
type PlacedResume = LocalResume & Readonly<{ cwd: string }>;
type LocalResumeAttempt = {
  target: PlacedResume;
  priorLaunch?: AgentIdentityRecord;
  /** A finished switch set this conversation to default. */
  choseDefault?: boolean;
  settings?: SavedLaunchSettings;
  permissionNotice?: "permission-defaulted" | "bypass-denied";
  museEndpoint?: string;
  reply: (result: ConnectorActionReplyFrame) => void;
  asks?: true;
  paidRefused?: boolean;
  /** The record is of the agent that ran in this pane until now, from its own last launch. */
  ranHere?: boolean;
  settledUnwritten?: Promise<boolean>;
  /** Herdr refused the typed start without effect, so nothing of it is in the pane. */
  startRefused?: true;
  /** The write of this launch into the saved record failed. */
  identityWriteFailed?: true;
  /** Undoing that write failed, so the saved record may still name this launch. */
  identityRestoreFailed?: true;
};

const LANE_SHELL_REFUSALS: ReadonlySet<string> = new Set([
  LANE_SHELL_UNIDENTIFIED, LANE_SHELL_UNPREPARED, LANE_SHELL_UNSENT, LANE_SHELL_UNCONFIRMED,
  LANE_SHELL_PROCESSES_UNREAD, GITHUB_LANE_UNAVAILABLE, TERMINAL_NOT_RESET,
]);

const PAID_RECORD_UNREADABLE = "The paid record for this conversation cannot be read.";
const GROK_RECORD_UNREADABLE = "The Grok account record for this conversation cannot be read.";
const PAID_NOT_THIS_AGENT = "Paid conversation: resume it in Cairn Web";
const GROK_NOT_THIS_AGENT = "Grok conversation: resume it in Cairn Web";
const PAID_START_UNROUTED = "A paid Codex agent needs its launch route.";
const GROK_START_UNROUTED = "A Grok agent needs its launch route.";
const GROK_MODEL_UNSUPPORTED = "The Grok account does not support that model.";
const GROK_EFFORT_UNSUPPORTED = "That Grok model does not accept that reasoning effort.";
const GROK_CODEX_ONLY = "The Grok account runs Codex only.";

function grokCodexLaunch(model: string | undefined, effort: AgentEffortLevel | undefined, resumed: boolean):
  Readonly<{ ok: true; limits: GrokModelLimits; effort: AgentEffortLevel }> | Readonly<{ ok: false; cause: StartRefusalCause }> {
  const limits = grokModelLimits(model);
  if (limits === undefined) return { ok: false, cause: GROK_MODEL_UNSUPPORTED };
  if (effort === undefined) return { ok: true, limits, effort: limits.defaultLevel };
  if ((limits.levels as readonly string[]).includes(effort)) return { ok: true, limits, effort };
  return resumed ? { ok: true, limits, effort: limits.defaultLevel } : { ok: false, cause: GROK_EFFORT_UNSUPPORTED };
}

function resumeRefusalLine(kind: LocalResume["kind"], reason: Extract<ConnectorActionReplyFrame, { reason: unknown }>["reason"]): string {
  if (reason.code === "codex-version-mismatch") return codexVersionRefusalLine(reason.requiredVersion, reason.found);
  if (reason.code === "gemini-model-mismatch") return geminiModelMismatchLine(reason.requestedModel, reason.actualModel, reason.agentEnded);
  if ("cause" in reason && (reason.cause === SWITCH_WORDS.open || reason.cause === GATEWAYS_MOVING)) return reason.cause;
  if ("cause" in reason && (reason.cause === PAID_RECORD_UNREADABLE || reason.cause === GROK_RECORD_UNREADABLE
    || reason.cause === PAID_NOT_THIS_AGENT || reason.cause === GROK_NOT_THIS_AGENT
    || reason.cause?.startsWith("Paid key ") || reason.cause?.startsWith("The Grok account "))) return reason.cause;
  if (kind === "muse" && "cause" in reason && isMuseSentence(reason.cause)) return reason.cause;
  if (kind === "gemini" && "cause" in reason && reason.cause !== undefined
    && (Object.values<string>(GEMINI_GATEWAY_REFUSALS).includes(reason.cause) || isGeminiModelUnlistedCause(reason.cause))) return reason.cause;
  if (reason.code === "gateway-unreachable") {
    const name = kind.slice(0, 1).toUpperCase() + kind.slice(1);
    return reason.cause === GATEWAY_CONFIGURATION_CAUSE ? `${name} gateway route missing or invalid` : `${name} gateway unavailable`;
  }
  // Other causes can be bare Herdr codes, so only the shell setup's own sentences are shown.
  if (reason.code === "daemon-refused" && reason.cause !== undefined && LANE_SHELL_REFUSALS.has(reason.cause)) return reason.cause;
  return `Session resume refused (${reason.code}).`;
}

// No answer may hide that the saved record might not be as it was.
function withRecordWarning(answer: string, local: LocalResumeAttempt): string {
  if (local.identityRestoreFailed !== true) return answer;
  return `${/[.!?]$/u.test(answer) ? answer : `${answer}.`} Its saved record could not be restored.`;
}

function startRefusal(cause: StartRefusalCause): ActionRefusalError {
  return new ActionRefusalError("launch-precondition-failed", cause, cause);
}

/** A saved switch names its own key, null for none; any other resume of Cairn's names its last launch's. */
function resumedPaidKey({ target, ranHere, settings }: LocalResumeAttempt): string | undefined {
  if (target.paidKey !== undefined) return target.paidKey ?? undefined;
  return ranHere === true ? settings?.paidKey : undefined;
}

export class ActionExecutor {
  private readonly startAttempts: StartAttempts | undefined;
  private readonly laneCopies: LaneCopies | undefined;
  private readonly localResumes = new Map<string, LocalResumeAttempt>();
  private readonly claimedStartAttempts = new Set<string>();
  private readonly managedLaunchLegs = new WeakMap<ActionControlLink, string>();
  private readonly currentLaunchConnection: ActionExecutorOptions["currentLaunchConnection"];
  private readonly unroutedGemini: UnroutedGemini | undefined;
  private readonly supportsStartLaunchProof: ActionExecutorOptions["supportsStartLaunchProof"];
  private readonly managedLaunchPanes = new Map<string, PendingAction>();
  private readonly managedLaunchNames = new Map<string, PendingAction>();
  /** Each workspace or agent start runner until it has ended, its undo included: a refusal replies before that. */
  private readonly runningStarts = new Map<PendingAction, Promise<void>>();
  private readonly isAdmittedLink: ActionExecutorOptions["isAdmittedLink"];
  private readonly nodeId: string;
  private readonly agentProfileStateRoot: string | undefined;
  private readonly client: ActionDaemonRequestClient;
  private readonly directoryListing: ConfiguredDirectoryListingPort | undefined;
  private readonly directoryResolver: ConfiguredDirectoryResolverPort | undefined;
  private readonly resizePane: ActionExecutorOptions["resizePane"];
  // Per pane: resizes still running and the sequence number of the latest one started. Kept after
  // the count returns to zero, so a resize that began and ended during a read is still seen.
  private readonly resizesByPane = new Map<string, PaneResizes>();
  private readonly checkedTerminals: Map<string, string>;
  private resizeStarts = 0;
  private readonly reviewRoundCheckpoint: ActionExecutorOptions["reviewRoundCheckpoint"];
  private readonly reviewRoundWrite: ActionExecutorOptions["reviewRoundWrite"];
  private readonly corpusPublisher: CorpusPublisherPort | undefined;
  private readonly corpusWriteResults: RoutedWriteResults;
  private readonly corpusOperations = new WeakMap<PendingAction, Readonly<{operationId: string; scope: string; reservation: ReturnType<RoutedWriteResults["begin"]>}>>();
  private readonly corpusMcpFlags: ActionExecutorOptions["corpusMcpFlags"];
  private readonly agentCliPresence: ActionExecutorOptions["agentCliPresence"];
  private readonly probeAgentCliPresence: ActionExecutorOptions["probeAgentCliPresence"];
  private readonly probeAgentSignedOut: ActionExecutorOptions["probeAgentSignedOut"];
  private readonly probeClaudeNeverOpened: ActionExecutorOptions["probeClaudeNeverOpened"];
  private readonly workspaceEnvironment: typeof prepareWindowsLaneEnvironment;
  private readonly githubLaneCommands: ActionExecutorOptions["githubLaneCommands"];
  private readonly githubLaneReady: ActionExecutorOptions["githubLaneReady"];
  private readonly countStart: ActionExecutorOptions["countStart"];
  private readonly readGithubWithoutRepository: ActionExecutorOptions["readGithubWithoutRepository"];
  private readonly githubCommandMissing: string | undefined;
  private readonly verifySpawnProfile: ActionExecutorOptions["verifySpawnProfile"];
  private readonly observesProfileEpoch: ActionExecutorOptions["observesProfileEpoch"];
  private readonly refreshProfileEpoch: ActionExecutorOptions["refreshProfileEpoch"];
  private readonly authorizeSpawnProfile: ActionExecutorOptions["authorizeSpawnProfile"];
  private readonly codexResumeIsLegacy: ActionExecutorOptions["codexResumeIsLegacy"];
  private readonly codexLaunches = new Map<string, { link: ActionControlLink; generation: number; terminalId: string; cwd: string; launch: CodexProfileLaunch; used: boolean }>();
  private pendingManagedCreates = 0;
  private readonly launchRoute: ActionExecutorOptions["launchRoute"];
  private readonly paidConversationsPath: string | undefined;
  private readonly codexSessionRoute: ActionExecutorOptions["codexSessionRoute"];
  private readonly ownSignIn: ActionExecutorOptions["ownSignIn"];
  private readonly newGeminiStart: ActionExecutorOptions["newGeminiStart"];
  private readonly identities: ActionExecutorOptions["identities"];
  private settlingSwitches = false;
  private readonly switchReads = new Map<string, number>();
  private readonly switchSeenDead = new Map<string, number>();
  private readonly sessionSettings: ActionExecutorOptions["sessionSettings"];
  private readonly readPaidModel: ActionExecutorOptions["readPaidModel"];
  private readonly switchClaudeSessions: ActionExecutorOptions["switchClaudeSessions"];
  private readonly switchGeminiConversation: ActionExecutorOptions["switchGeminiConversation"];
  private readonly switchGeminiRoute: ActionExecutorOptions["switchGeminiRoute"];
  private readonly agyProcesses: ActionExecutorOptions["agyProcesses"];
  private readonly switchRoute: ActionExecutorOptions["switchRoute"];
  private readonly readSwitchProcessEnvironment: ActionExecutorOptions["readSwitchProcessEnvironment"];
  private readonly switchGatewayReady: ActionExecutorOptions["switchGatewayReady"];
  private readonly geminiModels: ActionExecutorOptions["geminiModels"];
  private readonly geminiAnswer: ActionExecutorOptions["geminiAnswer"];
  private readonly switchEndWrites: SwitchEndWrites = new Map();
  private readonly startProcessReader: ActionExecutorOptions["startProcessReader"];
  private readonly hasGeminiChildEnvironment: typeof hasGeminiChildEnvironment;
  private readonly windowsPrivacy: StarterRecordPrivacy | undefined;
  private herdrIdentity: Readonly<{ generation: number; identity: string }> | undefined;
  private readonly corpusInbox: CorpusInboxPort | undefined;
  private readonly corpusApproval: CorpusApprovalPort | undefined;
  private readonly corpusApprovalVerifier: AccessTokenVerifier | undefined;
  private readonly maxBudgetMilliseconds: number;
  private readonly maxOutstandingActions: number;
  private readonly isCurrentLink: (link: ActionControlLink) => boolean;
  private fence: ActionExecutorOptions["fence"];
  private readonly appAgent: ActionExecutorOptions["appAgent"];
  private readonly supportedActions: ReadonlySet<UplinkActionName>;
  private readonly commandShell: readonly string[] | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly codexThreadHome: string | undefined;
  private readonly clock: MonotonicClock;
  private readonly wallClock: () => Date;
  private readonly readLaunchProcessClockMs: () => Promise<number | undefined>;
  private readonly resolveWindowsAgy: WindowsAgyResolver | undefined;
  private readonly timer: ActionTimer;
  private readonly onDiagnostic: (message: string, error?: unknown) => void;
  private readonly supportsStartRefusalCause: ActionExecutorOptions["supportsStartRefusalCause"];
  private readonly rosterMutation: ActionRosterMutation | undefined;
  private readonly museProof: ActionExecutorOptions["museProof"];
  private readonly readMuseMode: ReturnType<typeof museSessionLaunchReader>;
  private readonly parentAssignment: ActionExecutorOptions["parentAssignment"];
  private readonly laneIdentity: LaneIdentityPort | undefined;
  private readonly seedTrust: ActionExecutorOptions["seedTrust"];
  private readonly pending = new Map<string, PendingAction>();
  /** Aborted by stop(): work that outlives its action, such as archiving an unlaunched thread. */
  private readonly backgroundWork = new AbortController();
  /** Freed when the read's command ends, not when its reply goes, so a late command holds its slot. */
  private readonly observations = new Map<string, PendingAction>();
  private readonly processTable: ProcessTablePort | undefined;
  private readonly terminalReset: ActionExecutorOptions["terminalReset"];
  private readonly restoredWorkspaces: ActionExecutorOptions["restoredWorkspaces"];
  private readonly endProcesses: NonNullable<ActionExecutorOptions["endProcesses"]>;
  private readonly processAlive: (pid: number) => boolean;
  private readonly maxObservationActions: number;
  private readonly fenceOutstanding: FenceOutstandingSet;
  private readonly seenRequestIds = new Map<ActionControlLink, Set<string>>();
  private readonly replayEvictions = new WeakMap<Set<string>, { startedAtMs: number; count: number }>();
  private readonly transcripts: ActionExecutorOptions["transcripts"];
  private readonly geminiHome: string | undefined;
  private readonly gatewayKeys: GatewayKeyActions | undefined;
  private readonly gatewaysMoving: ActionExecutorOptions["gatewaysMoving"];
  private readonly gatewaysClosed: ActionExecutorOptions["gatewaysClosed"];
  private readonly geminiUpdateRefusal: ActionExecutorOptions["geminiUpdateRefusal"];
  private readonly providerAccounts: BalancerAccounts | undefined;
  private readonly grokWrite = accountWriteGuard();
  private readonly providerEndpoints: GatewayEndpointsPort | undefined;
  private readonly providerKeys: BalancerKeys | undefined;
  private readonly controlBufferedBytes: ActionControlBufferedBytes | undefined;
  /** The latest transcript.read per session, whose reply the next one on that session waits behind. */
  private readonly transcriptTails = new Map<string, PendingAction>();
  private readonly promptAttachments: PromptAttachmentPort | undefined;
  private readonly sessionLister: SessionLister | undefined;
  private readonly sessionTokens: SessionTokensReader | undefined;
  private readonly agentRestarts: ActionExecutorOptions["agentRestarts"];
  private readonly cancelMissingSwitch: ActionExecutorOptions["cancelMissingSwitch"];
  private readonly onEffortKey: ActionExecutorOptions["onEffortKey"];
  private readonly onModelSwitch: ActionExecutorOptions["onModelSwitch"];
  private readonly defaultModel: NonNullable<ActionExecutorOptions["defaultModel"]>;
  private readonly claudePermissionMode: ActionExecutorOptions["claudePermissionMode"];
  private readonly codexPermissionMode: ActionExecutorOptions["codexPermissionMode"];
  private readonly codexSpeed: ActionExecutorOptions["codexSpeed"];
  private readonly claudeSettingsBypass: ActionExecutorOptions["claudeSettingsBypass"];
  private readonly commandProof: ActionExecutorOptions["commandProof"];
  private readonly codexSkills: ActionExecutorOptions["codexSkills"];
  private readonly failedTurns: ActionExecutorOptions["failedTurns"];
  private readonly claudeResume: ActionExecutorOptions["claudeResume"];
  private readonly laneHiddenSkills: LaneHiddenSkillsConfig | undefined;
  private readonly claudeResumePanes = new Map<string, ClaudeResumeSelection & {
    link: ActionControlLink; generation: number; terminalId: string; cwd: string; expiresAt: number;
    identity: AgentProfileIdentity | undefined;
  }>();
  private readonly startingClaudeSessions = new Set<string>();
  /** Panes made for a resume and not yet started in; lost on restart, when such a start is not refused. */
  private readonly resumePanes = new Set<string>();
  /** Panes this connector made and has started nothing in: a start there is a new one, not an agent coming back. */
  private readonly unstartedPanes = new Set<string>();
  private readonly allowBypass: boolean;
  private readonly museRead: boolean;
  private accepting = true;

  public constructor(options: ActionExecutorOptions) {
    if (options.nodeId.trim().length === 0) {
      throw new Error("action executor requires a non-empty nodeId");
    }
    if (!Number.isInteger(options.maxBudgetMilliseconds) || options.maxBudgetMilliseconds <= 0) {
      throw new RangeError("maxBudgetMilliseconds must be a positive integer");
    }
    if (!Number.isInteger(options.maxOutstandingActions) || options.maxOutstandingActions <= 0) {
      throw new RangeError("maxOutstandingActions must be a positive integer");
    }
    this.workspaceEnvironment = options.workspaceEnvironment ?? prepareWindowsLaneEnvironment;
    this.githubLaneCommands = options.githubLaneCommands;
    this.githubLaneReady = options.githubLaneReady;
    this.countStart = options.countStart;
    this.readGithubWithoutRepository = options.readGithubWithoutRepository;
    this.githubCommandMissing = options.githubCommandMissing;
    this.verifySpawnProfile = options.verifySpawnProfile;
    this.observesProfileEpoch = options.observesProfileEpoch;
    this.refreshProfileEpoch = options.refreshProfileEpoch;
    this.authorizeSpawnProfile = options.authorizeSpawnProfile;
    this.codexResumeIsLegacy = options.codexResumeIsLegacy;
    this.nodeId = options.nodeId;
    this.agentProfileStateRoot = options.agentProfileStateRoot;
    this.isAdmittedLink = options.isAdmittedLink;
    this.client = options.client;
    this.directoryListing = options.directoryListing;
    this.directoryResolver = options.directoryResolver;
    this.resizePane = options.resizePane;
    this.corpusPublisher = options.corpusPublisher;
    this.reviewRoundCheckpoint = options.reviewRoundCheckpoint;
    this.reviewRoundWrite = options.reviewRoundWrite;
    this.corpusWriteResults = options.corpusWriteResults ?? new InMemoryRoutedWriteResults(options.corpusOperationCapacity);
    this.corpusMcpFlags = options.corpusMcpFlags;
    this.launchRoute = options.launchRoute;
    this.paidConversationsPath = options.paidConversationsPath;
    this.codexSessionRoute = options.codexSessionRoute;
    this.ownSignIn = options.ownSignIn;
    this.newGeminiStart = options.newGeminiStart;
    this.agentCliPresence = options.agentCliPresence;
    this.probeAgentCliPresence = options.probeAgentCliPresence;
    this.probeAgentSignedOut = options.probeAgentSignedOut;
    this.probeClaudeNeverOpened = options.probeClaudeNeverOpened;
    this.identities = options.identities;
    this.sessionSettings = options.sessionSettings;
    this.readPaidModel = options.readPaidModel;
    this.startProcessReader = options.startProcessReader;
    this.switchClaudeSessions = options.switchClaudeSessions;
    this.switchGeminiConversation = options.switchGeminiConversation;
    this.switchGeminiRoute = options.switchGeminiRoute;
    this.agyProcesses = options.agyProcesses;
    this.switchRoute = options.switchRoute;
    this.readSwitchProcessEnvironment = options.readSwitchProcessEnvironment;
    this.switchGatewayReady = options.switchGatewayReady;
    this.geminiModels = options.geminiModels;
    this.geminiAnswer = options.geminiAnswer;
    this.hasGeminiChildEnvironment = options.hasGeminiChildEnvironment ?? hasGeminiChildEnvironment;
    this.windowsPrivacy = options.windowsPrivacy;
    this.transcripts = options.transcripts;
    this.geminiHome = options.geminiHome;
    this.gatewayKeys = options.gatewayKeys;
    this.gatewaysMoving = options.gatewaysMoving;
    this.gatewaysClosed = options.gatewaysClosed;
    this.geminiUpdateRefusal = options.geminiUpdateRefusal;
    this.providerAccounts = options.providerAccounts;
    this.providerEndpoints = options.providerEndpoints;
    this.providerKeys = options.providerKeys;
    this.controlBufferedBytes = options.controlBufferedBytes;
    this.corpusInbox = options.corpusInbox;
    this.corpusApproval = options.corpusApproval;
    this.corpusApprovalVerifier = options.corpusApprovalVerifier;
    this.maxBudgetMilliseconds = options.maxBudgetMilliseconds;
    this.maxOutstandingActions = options.maxOutstandingActions;
    this.isCurrentLink = options.isCurrentLink;
    this.currentLaunchConnection = options.currentLaunchConnection;
    this.supportsStartLaunchProof = options.supportsStartLaunchProof;
    this.fence = options.fence;
    this.startAttempts = options.startAttempts;
    this.laneCopies = options.laneCopies;
    this.commandShell = "commandShell" in options ? options.commandShell : commandShell(options.platform ?? process.platform);
    this.appAgent = options.appAgent;
    this.supportedActions = new Set(
      (options.supportedActions ?? UPLINK_ACTION_NAMES).filter((actionName) =>
        (this.appAgent !== undefined || !APP_AGENT_ACTIONS.some(action => action === actionName)) && (actionName !== "review-round.checkpoint" || this.reviewRoundCheckpoint !== undefined)
        && (actionName !== "review-round.write" || (this.reviewRoundWrite !== undefined && (options.platform ?? process.platform) !== "win32"))
        && (!["agent.start.attempt", "bulk-move.hold"].includes(actionName) || this.startAttempts !== undefined)
        && (!["lane.copy", "lane.copies"].includes(actionName) || this.laneCopies !== undefined)
        && (actionName !== "agent.harness.end" || (options.identities?.updateHarnessEnd !== undefined && options.startProcessReader !== undefined))
        && (actionName !== "agent.switch" || (options.identities?.saveSwitch !== undefined && options.startProcessReader !== undefined))
        && (!TRANSCRIPT_ACTIONS.has(actionName) || options.transcripts !== undefined)
        && (!GATEWAY_KEY_ACTIONS.has(actionName) || options.gatewayKeys?.serves(actionName as GatewayKeyActionName) === true)
        && (!TERMINAL_RUN_ACTIONS.has(actionName) || this.commandShell !== undefined)
        && (actionName !== "balancer.accounts" || options.providerAccounts !== undefined)
        && (actionName !== "balancer.gatewayEndpoints" || options.providerEndpoints !== undefined)
        && (actionName !== "balancer.providerKeys" || options.providerKeys !== undefined)
        && (actionName !== "agent.paid-model.read" || options.readPaidModel !== undefined)),
    );
    this.platform = options.platform ?? process.platform;
    this.environment = options.environment ?? process.env;
    this.codexThreadHome = options.codexThreadHome;
    this.checkedTerminals = options.checkedTerminals ?? new Map<string, string>();
    this.panesWithImageDrafts = options.panesWithImageDrafts ?? new Map<string, PromptDeliveryAgentKind>();
    this.clock = options.clock ?? monotonicNowMs;
    this.wallClock = options.wallClock ?? (() => new Date());
    const resolution = START_TIME_RESOLUTION_MS.posix;
    this.readLaunchProcessClockMs = options.readLaunchProcessClockMs
      ?? (() => Promise.resolve(Math.floor(this.wallClock().getTime() / resolution) * resolution));
    this.resolveWindowsAgy = options.resolveWindowsAgy;
    this.timer = options.timer ?? realActionTimer;
    this.onDiagnostic = neverThrows(options.onDiagnostic ?? (() => undefined));
    this.unroutedGemini = options.unroutedGemini;
    this.supportsStartRefusalCause = options.supportsStartRefusalCause;
    this.rosterMutation = options.rosterMutation;
    this.museProof = this.platform === "darwin" ? options.museProof : undefined;
    this.readMuseMode = museSessionLaunchReader({ museHome: resolveMuseHome(options.environment), seeks: "mode",
      limit: () => AbortSignal.timeout(SESSION_READ_LIMIT_MS) });
    this.parentAssignment = options.parentAssignment;
    this.laneIdentity = options.laneIdentity;
    this.seedTrust = options.seedTrust;
    this.promptAttachments = options.promptAttachments;
    this.sessionLister = options.sessionLister;
    this.sessionTokens = options.sessionTokens;
    this.agentRestarts = options.agentRestarts;
    this.cancelMissingSwitch = options.cancelMissingSwitch;
    this.onEffortKey = options.onEffortKey;
    this.onModelSwitch = options.onModelSwitch;
    this.defaultModel = options.defaultModel ?? (() => Promise.resolve(undefined));
    this.claudePermissionMode = options.claudePermissionMode;
    this.codexPermissionMode = options.codexPermissionMode;
    this.codexSpeed = options.codexSpeed;
    this.claudeSettingsBypass = options.claudeSettingsBypass;
    this.commandProof = options.commandProof;
    this.codexSkills = options.codexSkills;
    this.failedTurns = options.failedTurns;
    this.claudeResume = options.claudeResume;
    this.laneHiddenSkills = options.laneHiddenSkills;
    this.allowBypass = options.allowBypass === true;
    this.museRead = options.museRead === true;
    this.processTable = options.processTable;
    this.terminalReset = options.terminalReset;
    this.restoredWorkspaces = options.restoredWorkspaces;
    this.endProcesses = options.endProcesses ?? endWindowsProcesses;
    this.processAlive = options.processAlive ?? isProcessAlive;
    this.maxObservationActions = options.maxObservationActions ?? 2;
    if (!Number.isInteger(this.maxObservationActions) || this.maxObservationActions <= 0) {
      throw new RangeError("maxObservationActions must be a positive integer");
    }
    this.fenceOutstanding = {
      hasEntryBelow: (fence) => this.hasEntryBelow(fence),
      hasEntryFromPreviousIncarnation: (incarnation) =>
        this.hasEntryFromPreviousIncarnation(incarnation),
      isEmpty: () => this.pending.size === 0,
      refuseUnissued: (fence, kind) => this.refuseUnissued(fence, kind),
    };
  }

  public get outstandingCount(): number {
    return this.pending.size;
  }

  public get fenceOutstandingSet(): FenceOutstandingSet {
    return this.fenceOutstanding;
  }

  public advertisedActions(): readonly UplinkActionName[] {
    const hasConfiguredRoot = this.directoryListing?.hasConfiguredRoot?.() === true;
    if (!hasConfiguredRoot && this.supportedActions.has("directory.list")) {
      this.onDiagnostic("directory.list not advertised: connector.paths.spawnRoot is unset");
    }
    return [...this.supportedActions].filter(
      (actionName) => !APP_AGENT_ACTIONS.some(action => action === actionName) && actionName !== "terminal.open" && actionName !== "terminal.list" && actionName !== "terminal.close"
        && actionName !== "terminal.run" && actionName !== "terminal.run.read"
        && actionName !== "agent.rename" && actionName !== "agent.parent.set" && actionName !== "agent.ticket.set" && actionName !== "agent.start.attempt"
        && actionName !== "bulk-move.hold" && actionName !== "review-round.write" && actionName !== "review-round.checkpoint"
        && actionName !== "corpus.approval.read" && actionName !== "corpus.approval.save" && actionName !== "agent.restarts" && actionName !== "agent.command.proof" && actionName !== "agent.compact.proof" && actionName !== "agent.settings.read"
        && actionName !== "agent.sessions.tokens"
        && (!["directory.list", "directory.resolve"].includes(actionName) || hasConfiguredRoot)
        && (actionName !== "agent.sessions.list" || this.servesSessionLists())
        && (actionName !== "corpus.write" || this.corpusPublisher !== undefined)
        && (!INBOX_ACTIONS.has(actionName) || this.corpusInbox !== undefined)
        && (!PROCESS_OBSERVATION_ACTIONS.has(actionName) || this.processTable !== undefined)
        && (actionName !== "transcript.read" || this.servesTranscripts())
        && (actionName !== "transcript.item.read" || (this.servesTranscripts() && this.transcripts?.registry.hasItemReader === true)),
    );
  }

  private bulkMoveHold(): string | null | undefined {
    if (!this.supportedActions.has("bulk-move.hold")) return undefined;
    try { return this.startAttempts?.sourceHold(); }
    catch (error) {
      this.onDiagnostic("Could not read the source admission hold", error);
      return undefined;
    }
  }

  public bypassSetting(): "allowed" | "not-allowed" {
    return this.allowBypass ? "allowed" : "not-allowed";
  }

  private servesMuseSwitch(): boolean {
    return this.platform === "darwin" && this.museProof?.back !== undefined
      && this.sessionLister !== undefined && this.supportedActions.has("agent.switch");
  }

  /** A resume first checks that the conversation can be resumed, which needs the session reader. */
  public servesResume(): boolean {
    return this.sessionLister !== undefined;
  }

  /** Whether agent.prompt has somewhere to write images; the sidecar also needs agent.prompt offered. */
  public acceptsPromptAttachments(): boolean {
    return this.promptAttachments !== undefined;
  }

  /** Rename is advertised by its own hello flag, never in capabilities; see ConnectorHelloFrame. */
  public servesAgentRename(): boolean {
    return this.supportedActions.has("agent.rename");
  }

  public advertisedHelloActions(control: boolean) {
    const bulkMoveHold = control ? this.bulkMoveHold() : undefined;
    return {
      // With transport debug on, Node would print a received key. Only the control hello offers to take one.
      capabilities: this.advertisedActions().filter((action) => action !== "balancer.providerKeys" || (control && !transportDebugEnabled())),
      terminals: {
        ...(this.supportedActions.has("terminal.open") ? { terminals: true as const } : {}),
        ...(this.supportedActions.has("terminal.close") ? { terminalClose: true as const } : {}),
        ...(this.supportedActions.has("terminal.run") && this.supportedActions.has("terminal.run.read") ? { terminalRun: true as const } : {}),
      },
      reviewRoundCheckpoint: control && this.supportedActions.has("review-round.checkpoint"),
      reviewRoundWrite: control && this.supportedActions.has("review-round.write") && (this.reviewRoundWrite?.available?.() ?? true),
      supportsManagedStarts: this.supportedActions.has("agent.start.attempt"),
      museSwitch: this.servesMuseSwitch() ? { museSwitch: true as const } : {},
      sourceHold: bulkMoveHold === undefined ? {} : { bulkMoveHold },
      observeManagedStarts: (generation: number | undefined, agents: readonly RawAgentSnapshot[]) => this.observeManagedStarts(generation, agents),
    };
  }

  /** `reuse` rests on the proof the agent list already made: a full Windows one outlasts a prompt's or a readiness read's time. */
  private async requireRoutedGemini(entry: PendingAction, paneId: string, foreground?: unknown, reuse = false): Promise<void> {
    const refusal = await this.unroutedGemini?.refusal(paneId, entry.request.daemonGeneration, entry.deadline, entry.abort.signal, foreground,
      undefined, reuse);
    if (refusal !== undefined) throw new ActionRefusalError(refusal, refusal);
  }

  public setFence(fence: NonNullable<ActionExecutorOptions["fence"]>): void {
    if (this.fence !== undefined) {
      throw new Error("action executor fence was already assigned");
    }
    this.fence = fence;
  }

  public async resumeInPane(request: LocalResume, fence: number): Promise<void | LocalResumeNotice> {
    const { paneId } = request;
    if (this.restoredWorkspaces?.isClosing(paneId) === true) {
      throw new LocalResumeRefusal("Session resume refused (busy).", "busy", true);
    }
    const release = this.restoredWorkspaces?.hold(paneId);
    try { return await this.resumeRequestedPane(request, fence); }
    finally { release?.(); }
  }

  private async resumeRequestedPane(request: LocalResume, fence: number): Promise<void | LocalResumeNotice> {
    if (request.kind === "muse" && this.museProof?.back === undefined) {
      throw new LocalResumeRefusal("Muse pane resume is unavailable on this machine.", "reader-unavailable", true);
    }
    const cutoff = Deadline.after(Math.min(this.maxBudgetMilliseconds, LOCAL_RESUME_BUDGET_MS), this.clock);
    const target = { ...request, sessionId: request.kind === "gemini" || request.kind === "muse" ? request.sessionId.toLowerCase() : request.sessionId,
      cwd: request.cwd ?? await this.paneFolder(request.paneId) };
    const connection = this.currentLaunchConnection?.();
    if (!this.accepting || connection === undefined) {
      throw new LocalResumeRefusal("Connector resume is unavailable.", "not-connected", true);
    }
    if ([...this.localResumes.values()].some(local => local.target.paneId === target.paneId
      || (target.kind === "muse" && local.target.kind === "muse" && local.target.sessionId === target.sessionId))) {
      throw new LocalResumeRefusal("Session resume refused (busy).", "busy", true);
    }
    const { link, generation } = connection;
    if (this.fence?.admit({ fence, daemonGeneration: generation }, link).kind === "stale-fence") {
      throw new UnwrittenResumeFenceError();
    }
    const requestId = randomUUID();
    const response = Promise.withResolvers<ConnectorActionReplyFrame>();
    const local: LocalResumeAttempt = { target, reply: response.resolve };
    this.localResumes.set(requestId, local);
    try {
      const budgetMs = await this.prepareLocalResume(local, cutoff);
      this.receive({
        type: "connector.action.request", requestId, nodeId: this.nodeId, fence, daemonGeneration: generation,
        budgetMs, action: "agent.start",
        payload: { kind: target.kind, name: target.name, paneId: target.paneId, args: [],
          workingDirectory: target.startFolder ?? target.cwd, resumeSessionId: target.sessionId, cairnAgentId: randomUUID(),
          ...(target.launch === undefined
            ? { ...replayedSettings(local.settings), ...(target.kind === "gemini" ? {} : { settingsAreFallback: true }) }
            : switchedStart(target.launch)),
          ...(target.permissionMode === undefined ? {} : { permissionMode: target.permissionMode }),
          ...(target.agentRole === undefined ? {} : { agentRole: target.agentRole }),
          ...(target.expectedRoute === undefined ? {} : { expectedRoute: target.expectedRoute }) },
      }, link);
      // A fence raise can settle the action while its runner is still undoing the launch.
      // Unset means receive() refused before admitting the action, so nothing was sent.
      const [reply, unwritten] = await Promise.all([response.promise, local.settledUnwritten ?? true]);
      return await this.checkLocalResumeReply(local, reply, unwritten, generation, cutoff);
    } finally {
      this.localResumes.delete(requestId);
    }
  }

  private async prepareLocalResume(local: LocalResumeAttempt, cutoff: Deadline): Promise<number> {
    const { target } = local;
    if (target.kind === "muse") {
      await this.readRecordedLaunch(local);
      try {
        local.settings = { ...local.settings, permissionMode: await this.readMuseResumeMode(target) };
      } catch (error: unknown) {
        if (!(error instanceof ActionRefusalError)) throw error;
        throw new LocalResumeRefusal(error.message, error.code, true, false, false, false, false, error.startCause);
      }
      const remaining = Math.floor(cutoff.remainingMs());
      if (remaining < 1) throw new LocalResumeRefusal("Session resume timed out before launch.", "budget-expired", true);
      return remaining;
    }
    if (target.duringUpgrade === true) await this.readUpgradeLaunch(local);
    else await this.readRecordedLaunch(local);
    return Math.min(this.maxBudgetMilliseconds, LOCAL_RESUME_BUDGET_MS);
  }

  private async checkLocalResumeReply(local: LocalResumeAttempt, reply: ConnectorActionReplyFrame, unwritten: boolean,
    generation: number, cutoff: Deadline): Promise<void | LocalResumeNotice> {
    const { target } = local;
    if (target.kind === "muse" && (reply.outcome === "ok" || reply.outcome === "unknown" || !unwritten)) {
      if (await this.confirmMuseResume(local, generation, cutoff)) return resumeNotice(local);
      throw new Error(withRecordWarning("Session resume is unconfirmed.", local));
    }
    if (reply.outcome === "ok" && "sessionId" in reply.result && reply.result.sessionId === target.sessionId) return resumeNotice(local);
    if (reply.outcome === "unknown" || reply.outcome === "ok") throw new Error(withRecordWarning("Session resume is unconfirmed.", local));
    const { reason } = reply;
    if (reason.code === "stale-fence" && unwritten) throw new UnwrittenResumeFenceError();
    const refusal = resumeRefusalLine(target.kind, reason);
    const routeMissing = reason.code === "gateway-unreachable" && reason.cause === GATEWAY_CONFIGURATION_CAUSE;
    const argumentsRefused = reason.code === "daemon-refused"
      && DAEMON_NO_EFFECT_REFUSALS["agent.start"].get(reason.cause ?? "") === "daemon-refused";
    throw new LocalResumeRefusal(withRecordWarning(refusal, local), reason.code, unwritten, routeMissing, argumentsRefused, local.asks === true, local.paidRefused === true,
      "cause" in reason ? reason.cause : undefined);
  }

  private async confirmMuseResume(local: LocalResumeAttempt, generation: number, cutoff: Deadline): Promise<boolean> {
    const { target, museEndpoint } = local;
    const back = this.museProof?.back;
    if (back === undefined || museEndpoint === undefined || cutoff.expired() || this.backgroundWork.signal.aborted) return false;
    const budget = new AbortController();
    const signal = AbortSignal.any([budget.signal, this.backgroundWork.signal]);
    const cancelTimer = this.timer(() => budget.abort(), cutoff.remainingMs());
    try {
      return await Promise.race([
        this.pollMuseResume(target, museEndpoint, back, generation, cutoff, signal),
        abortedOrSettled(budget.signal, this.backgroundWork.signal).then(() => false),
      ]);
    } finally {
      cancelTimer();
      budget.abort();
    }
  }

  private async pollMuseResume(target: PlacedResume, museEndpoint: string, back: NonNullable<NonNullable<ActionExecutorOptions["museProof"]>["back"]>,
    generation: number, cutoff: Deadline, signal: AbortSignal): Promise<boolean> {
    const params = { pane_id: target.paneId };
    const bounds = () => ({ expectedGeneration: generation, deadline: cutoff, signal });
    while (!cutoff.expired() && !signal.aborted) {
      try {
        const reply = await this.client.request(this.nodeId, "pane.get", params, "pane_info", bounds());
        if (asOptionalRecord(reply.pane)?.terminal_id !== target.terminalId) return false;
        const info = await this.client.request(this.nodeId, "pane.process_info", params, "pane_process_info", bounds());
        const timeoutMs = Math.floor(cutoff.remainingMs());
        if (timeoutMs < 1 || signal.aborted) return false;
        if (await back(info.process_info, museEndpoint, timeoutMs, signal) === target.sessionId && !signal.aborted && !cutoff.expired()) {
          const confirmed = await this.client.request(this.nodeId, "pane.get", params, "pane_info", bounds());
          return !cutoff.expired() && asOptionalRecord(confirmed.pane)?.terminal_id === target.terminalId;
        }
      } catch (error: unknown) {
        this.onDiagnostic("Muse resume proof unreadable.", error);
      }
      if (!cutoff.expired() && !signal.aborted) await this.waitForLaunchPoll(cutoff);
    }
    return false;
  }

  private async runCounted(entry: PendingAction): Promise<void> {
    if (entry.request.action !== "agent.start" || this.countStart === undefined) return await this.run(entry);
    return await this.countStart(async () => { await this.run(entry); });
  }

  // parseSidecarFrame validates pane.read before receive; agent.prompt limits are still checked here.
  public receive(request: ConnectorActionRequestFrame, link: ActionControlLink): void {
    if (!this.accepting) {
      return;
    }
    this.pruneReplacedLegs();
    const seenRequestIds = this.seenRequestIds.get(link);
    if (seenRequestIds?.has(request.requestId)) {
      this.onDiagnostic(`dropping duplicate action request ${request.requestId}`);
      return;
    }
    if (this.pending.has(request.requestId) || this.observations.has(request.requestId)) {
      this.onDiagnostic(`dropping duplicate action request ${request.requestId}: request is still pending`);
      return;
    }
    const deadline = Deadline.after(request.budgetMs, this.clock);
    if (request.nodeId !== this.nodeId) {
      this.sendRefused(request, link, "not-authorized");
      return;
    }
    if (request.budgetMs > this.maxBudgetMilliseconds) {
      this.sendRefused(request, link, "budget-too-large");
      return;
    }
    if (!this.supportedActions.has(request.action)) {
      this.sendUnsupported(request, link);
      return;
    }
    const payloadRefusal = invalidPayloadCode(request)
      ?? this.unsupportedAttachmentsCode(request);
    if (payloadRefusal !== undefined) {
      this.sendRefused(request, link, payloadRefusal);
      return;
    }
    if (deadline.expired()) {
      this.sendRefused(request, link, "budget-expired");
      return;
    }
    if (!this.isCurrentLink(link)) {
      this.sendRefused(request, link, "stale-leg", true);
      return;
    }
    if (request.action === "cancel") {
      this.rememberRequestId(link, request.requestId);
      this.handleCancel(request, link);
      return;
    }
    if (request.action === "agent.start" && this.restoredWorkspaces?.isClosing(request.payload.paneId) === true) {
      this.sendRefused(request, link, "busy");
      return;
    }
    const observation = PROCESS_OBSERVATION_ACTIONS.has(request.action);
    if (observation && this.observations.size >= this.maxObservationActions) {
      this.sendRefused(request, link, "busy");
      return;
    }
    if (!observation && this.pending.size >= this.maxOutstandingActions) {
      this.sendRefused(request, link, "busy");
      return;
    }
    this.rememberRequestId(link, request.requestId);
    const entry: PendingAction = {
      request,
      link,
      deadline,
      sidecarIncarnation: undefined,
      settled: false,
      sent: false,
      cancelled: false,
      deadlineTimer: undefined,
      readinessWaitCancel: undefined,
      activeExecutionStartedAtMs: undefined,
      executionDurationMs: 0,
      expiredAfterSend: false,
      receivedAtMs: this.clock(),
      recentReads: 0,
      failureCause: undefined,
      composerReading: undefined,
      composerReads: 0,
      abort: new AbortController(),
    };
    if (observation) {
      // Outside the fence's outstanding set: a read writes nothing a raise has to wait for.
      this.observations.set(request.requestId, entry);
      this.armDeadline(entry);
      void this.run(entry).finally(() => {
        this.observations.delete(request.requestId);
      });
      return;
    }
    this.pending.set(request.requestId, entry);
    this.armDeadline(entry);
    const release = request.action === "agent.start" ? this.restoredWorkspaces?.hold(request.payload.paneId) : undefined;
    const running = this.runCounted(entry);
    if (request.action === "agent.start" || request.action === "workspace.create") this.runningStarts.set(entry, running.finally(() => {
      this.runningStarts.delete(entry);
      release?.();
    }));
    const local = this.localResumes.get(request.requestId);
    if (local !== undefined) local.settledUnwritten = running.then(() => (!entry.sent || local.startRefused === true)
      && local.identityWriteFailed !== true && local.identityRestoreFailed !== true);
  }

  public get observationCount(): number {
    return this.observations.size;
  }

  public stop(): void {
    if (!this.accepting) {
      this.seenRequestIds.clear();
      return;
    }
    this.accepting = false;
    for (const requestId of this.localResumes.keys()) {
      this.finishLocalResume({ type: "connector.action.reply", requestId, action: "agent.start", outcome: "unknown" });
    }
    this.backgroundWork.abort();
    if (this.claimedStartAttempts.size === 0) this.startAttempts?.close();
    const hadOutstanding = this.pending.size > 0;
    for (const entry of this.observations.values()) {
      entry.cancelled = true;
      entry.settled = true;
      this.clearDeadline(entry);
      entry.abort.abort();
    }
    this.observations.clear();
    for (const entry of this.pending.values()) {
      entry.cancelled = true;
      entry.settled = true;
      this.clearDeadline(entry);
      this.clearReadinessTimer(entry);
      entry.abort.abort();
    }
    this.pending.clear();
    this.transcriptTails.clear();
    this.seenRequestIds.clear();
    if (hadOutstanding) {
      this.fence?.outstandingChanged();
    }
  }

  private handleCancel(
    request: Extract<ConnectorActionRequestFrame, { action: "cancel" }>,
    link: ActionControlLink,
  ): void {
    const target = this.pending.get(request.payload.targetRequestId);
    const cancelled = target !== undefined && !target.sent && !target.settled;
    if (cancelled && target !== undefined) {
      target.cancelled = true;
      this.settleRefused(target, "cancelled");
    }
    this.sendReply(link, {
      type: "connector.action.reply",
      requestId: request.requestId,
      action: request.action,
      outcome: "ok",
      result: {
        targetRequestId: request.payload.targetRequestId,
        cancelled,
      },
    });
  }

  private async run(entry: PendingAction): Promise<void> {
    const { request } = entry;
    const paneId = request.action === "agent.prompt" && request.payload.attachments !== undefined ? request.payload.paneId : undefined;
    if (paneId !== undefined) {
      if (this.imagePromptPanes.has(paneId)) return this.settleRefused(entry, "busy");
      this.imagePromptPanes.set(paneId, entry);
    }
    try {
      const result = await this.execute(entry);
      if (entry.settled) {
        if (entry.expiredAfterSend && entry.request.action === "agent.prompt") {
          this.sendLatePromptOk(entry, result);
        }
        return;
      }
      if (entry.deadline.expired()) {
        this.settleForExpiry(entry);
        if (entry.expiredAfterSend && entry.request.action === "agent.prompt") {
          this.sendLatePromptOk(entry, result);
        }
        return;
      }
      this.settleOk(entry, result);
    } catch (error: unknown) {
      if (entry.settled) {
        return;
      }
      this.settleFailure(entry, error);
    } finally {
      if (paneId !== undefined) this.imagePromptPanes.delete(paneId);
    }
  }

  private readonly imagePromptPanes = new Map<string, PendingAction>();
  private readonly panesWithImageDrafts: Map<string, PromptDeliveryAgentKind>;
  private readonly windowsCodexDrafts = new Map<string, { readonly agent: unknown }>();

  private async executeKeys(entry: PendingAction, payload: Extract<ConnectorActionRequestFrame, { action: "pane.keys" }>["payload"]): Promise<ActionResult> {
    if (payload.stopSessionId !== undefined) {
      return await this.executeGuardedStop(entry, payload);
    }
    if (payload.clearLine !== undefined) {
      return await this.executeClearLine(entry, payload);
    }
    if (payload.cancelWaiting !== undefined) {
      return await this.executeCancelWaiting(entry, payload);
    }
    await this.requestDaemon(
      entry,
      "pane.send_keys",
      { pane_id: payload.paneId, keys: [...payload.keys] },
      "ok",
      undefined,
      this.typingCheck(entry, payload.paneId, payload.expectedTerminalId),
    );
    if (payload.keys.some(key => key === "shift+up" || key === "shift+down")) this.onEffortKey?.(payload.paneId);
    return { accepted: true };
  }

  private async execute(entry: PendingAction): Promise<ActionResult> {
    if (isAppAgentAction(entry.request)) return this.executeAppAgent(entry.request, entry);
    switch (entry.request.action) {
      case "bulk-move.hold":
        return await this.executeBulkMoveHold(entry, entry.request.payload.operationId);
      case "agent.start.attempt":
        return await this.readStartAttempt(entry, entry.request);
      case "lane.copy":
        return await this.executeLaneCopy(entry, entry.request.payload);
      case "lane.copies":
        return await this.listLaneCopies(entry);
      case "workspace.create":
      case "agent.start": {
        const earlier = this.earlierStarts(entry);
        if (earlier.length > 0) await this.waitForEarlierStarts(entry, earlier);
        return await this.executeStartAttempt(entry, entry.request);
      }
      case "pane.occupancy":
        return await this.readPaneOccupancy(entry, entry.request.payload.paneId);
      case "pane.readiness":
        return await this.executePaneReadiness(entry);
      case "pane.read":
        return await this.executePaneRead(entry);
      case "terminal.open":
        return await this.executeTerminalOpen(entry, entry.request.payload);
      case "terminal.list":
        return await this.executeTerminalList(entry, entry.request.payload);
      case "terminal.close":
        return await this.executeTerminalClose(entry, entry.request.payload);
      case "terminal.run":
        return await this.executeTerminalRun(entry, entry.request.payload);
      case "terminal.run.read":
        return await this.executeTerminalRunRead(entry, entry.request.payload);
      case "pane.input": {
        const { paneId, text, expectedTerminalId } = entry.request.payload;
        // Only a plain terminal's page names a terminal here, and its typing stutters without this.
        const writeWithConnect = expectedTerminalId !== undefined;
        await this.requestDaemon(entry, "pane.send_text", { pane_id: paneId, text }, "ok", undefined,
          { ...this.typingCheck(entry, paneId, expectedTerminalId, writeWithConnect), writeWithConnect });
        return { accepted: true };
      }
      case "agent.prompt":
        return await this.executePrompt(entry, entry.request.payload);
      case "pane.keys":
        return await this.executeKeys(entry, entry.request.payload);
      case "pane.close":
        return await this.closePane(entry, entry.request.payload);
      case "pane.resize":
        return await this.executePaneResize(entry);
      case "agent.forget":
        return await this.executeAgentForget(entry);
      case "agent.rename":
        return await this.executeAgentRename(entry);
      case "agent.parent.set":
        return await this.executeAgentParent(entry);
      case "agent.ticket.set":
        return await this.executeAgentTicket(entry, entry.request.payload);
      case "review-round.checkpoint": {
        const result = await this.reviewRoundCheckpoint!(entry.request.payload, entry.deadline.remainingMs(), entry.abort.signal);
        return "refused" in result ? result : { ...result, nodeId: this.nodeId };
      }
      case "review-round.write": {
        if (!this.isAdmittedLink?.(entry.link)) {
          throw new ActionRefusalError("unsupported-action", "Peer cannot request a review round write");
        }
        const admission = this.admit(entry);
        if (admission.kind !== "ok") throw new ActionRefusalError(refusalCodeForAdmission(admission.kind), "Review round write refused");
        entry.sent = true;
        return this.reviewRoundWrite!(entry.request.payload, () => this.wallClock().getTime());
      }
      case "corpus.write":
        return await this.executeCorpusWrite(entry);
      case "corpus.approval.read":
      case "corpus.approval.save":
        return await this.executeCorpusApproval(entry);
      case "corpus.inbox":
      case "corpus.promote":
      case "corpus.discard":
        return await this.executeCorpusInbox(entry);
      case "directory.list":
        return await this.executeDirectoryList(entry);
      case "directory.resolve":
        return await this.executeDirectoryResolve(entry);
      case "cancel":
        throw new ActionRefusalError("internal", "cancel was handled before execution");
      case "pane.processes":
        return await this.executePaneProcesses(entry);
      case "process.status":
        return await this.executeProcessStatus(entry);
      case "transcript.read":
        return await this.executeTranscriptRead(entry);
      case "transcript.item.read":
        return await this.executeTranscriptItemRead(entry);
      case "agent.sessions.list":
        return await this.executeAgentSessionsList(entry);
      case "agent.sessions.tokens":
        return await this.executeSessionTokens(entry, entry.request.payload);
      case "agent.settings.read":
        return await this.readResumedSettings(entry, entry.request.payload);
      case "agent.paid-model.read":
        return await this.requestedPaidModel(entry, entry.request.payload);
      case "agent.harness.end":
        return await this.executeHarnessEnd(entry, entry.request.payload);
      case "agent.switch":
        return await this.executeAgentSwitch(entry, entry.request.payload);
      case "agent.restarts":
        if (this.agentRestarts === undefined) throw new ActionRefusalError("unsupported-action", "This connector lists no restarts");
        this.assertRunnable(entry);
        return await this.agentRestarts(entry.request.payload.dismiss, () => this.assertRunnable(entry));
      case "agent.command.proof":
        return await this.executeCommandProof(entry, entry.request.payload);
      case "agent.compact.proof": {
        if (this.commandProof === undefined) throw new ActionRefusalError("unsupported-action", "This connector reads no compaction proof");
        const { claudeSessionId, from, pressId } = entry.request.payload;
        return await this.compactState(entry, claudeSessionId, from, pressId);
      }
      case "gateway.key.issue":
      case "gateway.key.store":
      case "gateway.keys.reconcile":
        return await this.executeGatewayKeyAction(entry.request, entry);
      case "balancer.accounts":
        if (this.providerAccounts === undefined) throw new ActionRefusalError("unsupported-action", "This connector serves no balancer accounts");
        return await this.executeBalancerAccounts(this.providerAccounts, entry.request.payload, entry);
      case "balancer.gatewayEndpoints":
        if (this.providerEndpoints === undefined) throw new ActionRefusalError("unsupported-action", "This connector serves no gateway endpoints");
        return await this.executeBalancerEndpoints(this.providerEndpoints, entry.request.payload, entry);
      case "balancer.providerKeys": {
        if (this.providerKeys === undefined) throw new ActionRefusalError("unsupported-action", "This connector serves no gateway keys list");
        return await this.executeProviderKeys(this.providerKeys, entry.request.payload, entry);
      }
    }
    throw new ActionRefusalError("unsupported-action", "Action is not supported");
  }

  private executeAppAgent(request: AppAgentRequest, entry: PendingAction) {
    if (this.appAgent === undefined) throw new ActionRefusalError("unsupported-action", "App agents unavailable");
    return this.appAgent.execute(request, entry.link, entry.abort.signal, () => {
      const admission = this.admit(entry);
      if (admission.kind !== "ok") throw new ActionRefusalError(refusalCodeForAdmission(admission.kind), "App agent action refused");
      entry.sent = true;
    });
  }

  private async executeProviderKeys(stores: BalancerKeys, request: ProviderKeysRequest, entry: PendingAction): Promise<ActionResult> {
    const signal = AbortSignal.any([entry.abort.signal, AbortSignal.timeout(Math.max(1, Math.floor(entry.deadline.remainingMs())))]);
    const store = stores[request.balancer];
    if (store === undefined) return { status: "unavailable", reason: "not-configured" };
    if (this.gatewaysClosed?.() === true) return { status: "unavailable", reason: "container-stopped" };
    if (request.op === "list") return await store.list(signal);
    if (await this.gatewaysMoving?.()) return { status: "unavailable", reason: "moving" };
    if (request.balancer !== "claude") {
      const reason = await this.geminiUpdateRefusal?.(signal);
      if (reason !== undefined) return { status: "unavailable", reason };
    }
    if (request.op === "remove") return await stores[request.balancer]!.remove!(request.name, signal);
    if ("name" in request && request.name === GROK_ACCOUNT_NAME) return { status: "unavailable", reason: "name-taken" };
    const wrong = otherProvidersKey(request.balancer, request.key);
    if (wrong !== undefined) return { status: "unavailable", reason: wrong };
    return await store.add(request.key, signal, "name" in request ? request.name : undefined);
  }

  private async executeBalancerAccounts(
    accounts: BalancerAccounts, request: ProviderAccountsRequest, entry: PendingAction,
  ): Promise<ActionResult> {
    const signal = AbortSignal.any([entry.abort.signal, AbortSignal.timeout(Math.max(1, Math.floor(entry.deadline.remainingMs())))]);
    if (request.op === "claim-grok" || "account" in request) {
      const run = () => this.executeGrokAccounts(accounts.grok, request, signal);
      return request.op === "list" ? await run() : await this.grokWrite(run);
    }
    const port = accounts[request.balancer];
    if (port === undefined) return { status: "unavailable", reason: "not-in-gateway" };
    if (this.gatewaysClosed?.() === true) return { status: "unavailable", reason: "container-stopped" };
    if (request.op === "list") return await port.list(signal);
    if (request.op === "usage") return await accounts.gemini!.usage(signal, request.limits, request.resetAccountIds);
    const refusal = await this.accountChangeRefusal(request, signal);
    if (refusal !== undefined) return refusal;
    if (request.op === "muse-usage") {
      const reading = await accounts.gemini?.museUsage?.(signal, () => entry.deadline.remainingMs() - GATEWAY_REPLY_RESERVE_MS);
      if (reading === undefined || reading === "not-installed") return { status: "muse-usage", muse: { status: "not-installed" } };
      const muse = typeof reading === "object" && reading.measuredAt !== null
        ? { status: "available" as const, ...reading, measuredAt: reading.measuredAt }
        : { status: "unavailable" as const, reason: typeof reading === "object" ? "failed" as const : reading };
      return { status: "muse-usage", muse };
    }
    // The contract lets each of these name only the balancer that has it.
    if (request.op === "rename" || request.op === "remove") return await accounts[request.balancer]!.write(request, signal);
    if (request.op === "sign-in-status") return await accounts.codex!.signIn(request, signal);
    if (request.op === "sign-in-code") return await accounts[request.balancer]!.signIn(request, signal);
    return await accounts[request.balancer]!.signIn(request, signal);
  }

  private async accountChangeRefusal(request: Pick<ProviderAccountsRequest, "balancer" | "op">, signal: AbortSignal): Promise<ProviderAccountsResult | undefined> {
    if (request.op === "list") return undefined;
    if (await this.gatewaysMoving?.()) return { status: "unavailable", reason: "moving" };
    if (request.balancer !== "gemini" || request.op === "muse-usage") return undefined;
    const reason = await this.geminiUpdateRefusal?.(signal);
    if (reason === undefined) return undefined;
    return { status: "unavailable", reason: reason === "gateway-update-open" ? "busy" : reason };
  }

  private async executeGrokAccounts(
    grok: BalancerAccounts["grok"],
    request: Extract<ProviderAccountsRequest, { op: "claim-grok" } | { account: string }>,
    signal: AbortSignal,
  ): Promise<ProviderAccountsResult> {
    if (grok === undefined) return { status: "unavailable", reason: "not-in-gateway" };
    if (this.gatewaysClosed?.() === true) return { status: "unavailable", reason: "container-stopped" };
    const refusal = await this.accountChangeRefusal(request, signal);
    if (refusal !== undefined) return refusal;
    try {
      const store = await grok.open(signal);
      if (store === undefined) return { status: "unavailable", reason: "not-in-gateway" };
      if (request.op === "list") return await store.list(signal);
      return request.op === "remove" ? await store.remove(request.handle, signal) : await store.claim(signal);
    } catch (error) {
      const { cliproxyReadFailure } = await import("@cairn/host-service/cliproxy-management");
      const reason = cliproxyReadFailure(error);
      return { status: "unavailable", reason: reason === "container-stopped" ? reason : "read-failed" };
    }
  }

  private async executeBalancerEndpoints(
    endpoints: GatewayEndpointsPort, request: ProviderEndpointsRequest, entry: PendingAction,
  ): Promise<ActionResult> {
    const signal = AbortSignal.any([entry.abort.signal, AbortSignal.timeout(Math.max(1, Math.floor(entry.deadline.remainingMs())))]);
    if (this.gatewaysClosed?.() === true) return { status: "unavailable", reason: "container-stopped" };
    if (request.op === "list") return await endpoints.list(signal);
    if (await this.gatewaysMoving?.()) return { status: "unavailable", reason: "moving" };
    const reason = await this.geminiUpdateRefusal?.(signal);
    return reason === undefined ? await endpoints.write(request, signal) : { status: "unavailable", reason };
  }

  /** A refusal carries only its code: nothing about a key reaches the reply or a diagnostic. */
  private async executeGatewayKeyAction(
    request: Extract<ConnectorActionRequestFrame, { action: GatewayKeyActionName }>,
    entry: PendingAction,
  ): Promise<ActionResult> {
    const keys = this.gatewayKeys;
    const deadline = { remainingMs: () => entry.deadline.remainingMs() - GATEWAY_REPLY_RESERVE_MS, replyExpired: () => entry.settled };
    if (keys === undefined || request.action !== "gateway.key.store" && this.gatewaysClosed?.() === true) {
      throw new ActionRefusalError("unsupported-action", "This connector serves no gateway keys");
    }
    // Storing writes this machine's own key file, not a gateway.
    if (request.action !== "gateway.key.store" && await this.gatewaysMoving?.()) {
      throw new ActionRefusalError("busy", GATEWAYS_MOVING);
    }
    switch (request.action) {
      case "gateway.key.issue": {
        const issued = await keys.issue(request.payload.nodeId, request.payload.inUseFingerprint, deadline, request.payload.only);
        if (issued.kind === "refused") {
          if (issued.publication?.outcome === "unconfirmed") throw issued.publication;
          throw new ActionRefusalError(issued.code, issued.publication?.message ?? "The gateway key was not issued");
        }
        return { key: issued.value };
      }
      case "gateway.key.store": {
        const fingerprint = await keys.store(request.payload.key, deadline);
        if (fingerprint === undefined) throw new ActionRefusalError("gateway-key-unwritable", "The gateway key file was not written");
        return { stored: true, fingerprint };
      }
      case "gateway.keys.reconcile": {
        const reconciled = await keys.reconcile(request.payload.admitted, request.payload.generation, deadline);
        if (reconciled.kind === "refused") {
          if (reconciled.publication?.outcome === "unconfirmed") throw reconciled.publication;
          throw new ActionRefusalError(reconciled.code, reconciled.publication?.message ?? "The gateway keys were not reconciled");
        }
        return reconciled.value;
      }
    }
  }

  private servesSessionLists(): boolean {
    return this.sessionLister !== undefined && this.directoryResolver?.hasConfiguredRoot?.() === true;
  }

  private async executeAgentSessionsList(entry: PendingAction): Promise<AgentSessionsListActionResult> {
    const request = entry.request;
    const sessionLister = this.sessionLister;
    if (request.action !== "agent.sessions.list" || sessionLister === undefined) {
      throw new ActionRefusalError("unsupported-action", "This connector lists no past conversations");
    }
    const { kind, workingDirectory, sessionId } = request.payload;
    if (kind === "claude" && sessionId !== undefined) {
      return await this.answerResume(entry, sessionId, workingDirectory);
    }
    const resolved = await this.resolveDirectory(entry, workingDirectory);
    this.assertRunnable(entry);
    try {
      const result = await sessionLister.list({
        kind,
        aliases: directoryAliases(workingDirectory, resolved.absolutePath, process.platform),
        resolvedDirectory: resolved.absolutePath,
        signal: entry.abort.signal,
        remainingMs: () => entry.deadline.remainingMs(),
      });
      const listed = result.entries.map((session) => {
        try {
          const paidKey = recordedPaidKey(this.paidConversationsPath, session.sessionId);
          return paidKey === null ? session : { ...session, paidKey };
        } catch (error: unknown) {
          this.onDiagnostic(`paid record unreadable for ${session.sessionId}`, error);
          return { ...session, paidRecord: "unreadable" as const };
        }
      });
      // Profiles are Claude's alone.
      if (kind !== "claude" || this.agentProfileStateRoot === undefined) return { ...result, entries: listed };
      const entries = [];
      const verified = new Set<string>();
      const signal = AbortSignal.any([entry.abort.signal, AbortSignal.timeout(Math.floor(entry.deadline.remainingMs() / 2))]);
      for (const session of listed) {
        const profileStatus = await this.claudeListProfile(session.sessionId, resolved.absolutePath, signal, verified);
        entries.push({ ...session, profileStatus });
      }
      return { ...result, entries };
    } catch (error: unknown) {
      if (error instanceof SessionListRefusal) {
        this.onDiagnostic(error.message, error.cause ?? error);
        throw new ActionRefusalError(error.code, error.message);
      }
      throw error;
    }
  }

  private async executeSessionTokens(
    entry: PendingAction, { sessions }: Extract<ConnectorActionRequestFrame, { action: "agent.sessions.tokens" }>["payload"],
  ): Promise<AgentSessionsTokensActionResult> {
    if (this.sessionTokens === undefined) throw new ActionRefusalError("unsupported-action", "This connector counts no session tokens");
    this.assertRunnable(entry);
    return { sessions: await this.sessionTokens(sessions,
      () => entry.abort.signal.aborted || entry.deadline.remainingMs() <= SESSION_TOKENS_REPLY_RESERVE_MS) };
  }

  private async claudeListProfile(
    sessionId: string, cwd: string, signal: AbortSignal, verified: Set<string>,
  ): Promise<ClaudeResumeProfileStatus> {
    try {
      const pin = readClaudeProfileSession(this.agentProfileStateRoot!, this.nodeId, sessionId);
      if (pin === undefined) return "unpinned";
      const key = JSON.stringify([pin.hostId, pin.epoch, pin.revision]);
      if (verified.has(key)) return "pinned";
      if (signal.aborted || await this.claudeResume?.verify(sessionId, cwd, signal) === undefined) return "unavailable";
      verified.add(key);
      return "pinned";
    } catch (error) {
      this.onDiagnostic("Saved Claude profile is unavailable.", error);
      return "unavailable";
    }
  }

  private servesTranscripts(): boolean {
    return this.transcripts?.registry.hasReader === true && this.controlBufferedBytes !== undefined;
  }

  private async executeTranscriptRead(entry: PendingAction): Promise<TranscriptReadResult> {
    const request = entry.request;
    const transcripts = this.transcripts;
    const bufferedBytes = this.controlBufferedBytes;
    if (request.action !== "transcript.read" || transcripts === undefined || bufferedBytes === undefined) {
      throw new ActionRefusalError("unsupported-action", "This connector serves no transcript reads");
    }
    const { sessionId, vendor, cursor, direction, limit, requireExisting, recordedAtOrBefore } = request.payload;
    const reader = this.transcriptReaderFor(transcripts.registry, vendor);
    await this.waitForPreviousTranscriptReply(entry, JSON.stringify([vendor, sessionId]), bufferedBytes);
    this.assertRunnable(entry);
    const frameBytes = (result: TranscriptReadResult): number => Buffer.byteLength(serializeFrame({
      type: "connector.action.reply",
      requestId: request.requestId,
      action: "transcript.read",
      outcome: "ok",
      result,
      executionDurationMs: WIDEST_EXECUTION_DURATION_MS,
    }), "utf8");
    let page;
    try {
      page = await reader.read({
        sessionId,
        ...(cursor === undefined ? {} : { cursor }),
        direction,
        limit,
        signal: entry.abort.signal,
        envelopeBytes: frameBytes({ items: [], cursor: "", reachedEnd: false }),
        ...(requireExisting === true ? { requireExisting: true } : {}),
        ...(recordedAtOrBefore === undefined ? {} : { recordedAtOrBefore }),
      });
    } catch (error: unknown) {
      if (error instanceof TranscriptReadRefusal) {
        throw new ActionRefusalError(error.code, error.message);
      }
      throw error;
    }
    const fitted = fitTranscriptPage(page, {
      inlineClipBytes: transcripts.inlineClipBytes,
      replyFrameBytes: transcripts.replyFrameBytes,
      frameBytes,
    });
    if (fitted.kind === "malformed") {
      this.onDiagnostic(`transcript.read for ${vendor} refused its reader's page: ${fitted.reason}`);
      throw new ActionRefusalError("internal", "the transcript reader returned a malformed page");
    }
    if (fitted.kind === "too-large") {
      this.onDiagnostic(
        `transcript.read for ${vendor} could not fit ${fitted.itemId === undefined ? "its reply" : `item ${fitted.itemId}`} `
          + `within ${transcripts.replyFrameBytes} bytes`,
      );
      throw new ActionRefusalError("internal", "the transcript page does not fit the reply frame");
    }
    const waiting = waitingSends(page.waiting);
    const whole = { ...fitted.result, ...(waiting === undefined ? {} : { waiting }) };
    // The list only drives a button; it is never a reason to refuse the page.
    return frameBytes(whole) <= transcripts.replyFrameBytes ? whole : fitted.result;
  }

  private async executeTranscriptItemRead(entry: PendingAction): Promise<TranscriptItemReadResult> {
    const request = entry.request;
    const transcripts = this.transcripts;
    const bufferedBytes = this.controlBufferedBytes;
    if (request.action !== "transcript.item.read" || transcripts === undefined || bufferedBytes === undefined) {
      throw new ActionRefusalError("unsupported-action", "This connector serves no transcript item reads");
    }
    const { sessionId, vendor, itemId, offset } = request.payload;
    const readItem = this.transcriptItemReaderFor(transcripts.registry, vendor);
    await this.waitForPreviousTranscriptReply(entry, JSON.stringify([vendor, sessionId]), bufferedBytes);
    this.assertRunnable(entry);
    const frameBytes = (result: TranscriptItemReadResult): number => Buffer.byteLength(serializeFrame({
      type: "connector.action.reply",
      requestId: request.requestId,
      action: "transcript.item.read",
      outcome: "ok",
      result,
      executionDurationMs: WIDEST_EXECUTION_DURATION_MS,
    }), "utf8");
    const envelopeBytes = frameBytes({
      text: "",
      nextOffset: Number.MAX_SAFE_INTEGER,
      totalBytes: Number.MAX_SAFE_INTEGER,
      last: false,
    });
    let output;
    try {
      output = await readItem({
        sessionId,
        itemId,
        offset,
        maxBytes: Math.max(0, transcripts.replyFrameBytes - envelopeBytes),
        signal: entry.abort.signal,
      });
    } catch (error: unknown) {
      if (error instanceof TranscriptReadRefusal) {
        throw new ActionRefusalError(error.code, error.message);
      }
      throw error;
    }
    const fitted = fitTranscriptChunk(output, offset, { replyFrameBytes: transcripts.replyFrameBytes, frameBytes });
    switch (fitted.kind) {
      case "fits":
        return fitted.result;
      case "invalid-offset":
        throw new ActionRefusalError("invalid-payload", fitted.reason);
      case "malformed":
        this.onDiagnostic(`transcript.item.read for ${vendor} refused its reader's output: ${fitted.reason}`);
        throw new ActionRefusalError("internal", "the transcript reader returned a malformed output");
      case "too-large":
        this.onDiagnostic(`transcript.item.read for ${vendor} could not fit any output within ${transcripts.replyFrameBytes} bytes`);
        throw new ActionRefusalError("internal", "no part of the output fits the reply frame");
    }
  }

  private transcriptReaderFor(
    registry: TranscriptReaderRegistry,
    vendor: Extract<ConnectorActionRequestFrame, { action: "transcript.read" }>["payload"]["vendor"],
  ) {
    try {
      return registry.readerFor(vendor);
    } catch (error: unknown) {
      if (error instanceof TranscriptReadRefusal) {
        throw new ActionRefusalError(error.code, error.message);
      }
      throw error;
    }
  }

  private transcriptItemReaderFor(
    registry: TranscriptReaderRegistry,
    vendor: Extract<ConnectorActionRequestFrame, { action: "transcript.item.read" }>["payload"]["vendor"],
  ) {
    try {
      return registry.itemReaderFor(vendor);
    } catch (error: unknown) {
      if (error instanceof TranscriptReadRefusal) {
        throw new ActionRefusalError(error.code, error.message);
      }
      throw error;
    }
  }

  /**
   * Holds this read until the session's previous reply has been written and the control link's
   * buffer has emptied. An empty buffer is the only reading that proves the earlier reply left,
   * because other replies and feed frames share the link and refill it in between.
   */
  private async waitForPreviousTranscriptReply(
    entry: PendingAction,
    sessionKey: string,
    bufferedBytes: ActionControlBufferedBytes,
  ): Promise<void> {
    this.pruneDrainedTranscriptTails(bufferedBytes);
    const previous = this.transcriptTails.get(sessionKey);
    this.transcriptTails.set(sessionKey, entry);
    if (previous === undefined) {
      return;
    }
    await abortedOrSettled(previous.abort.signal, entry.abort.signal);
    if (previous.link !== entry.link) {
      return;
    }
    while (!entry.abort.signal.aborted && bufferedBytes(entry.link) > 0) {
      await this.pause(TRANSCRIPT_DRAIN_POLL_MS, entry.abort.signal);
    }
  }

  private pruneDrainedTranscriptTails(bufferedBytes: ActionControlBufferedBytes): void {
    for (const [sessionKey, tail] of this.transcriptTails) {
      if (tail.settled && (!this.isCurrentLink(tail.link) || bufferedBytes(tail.link) === 0)) {
        this.transcriptTails.delete(sessionKey);
      }
    }
  }

  private pause(delayMs: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const cancelTimer = this.timer(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);
      const onAbort = (): void => {
        cancelTimer();
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async executeTerminalOpen(entry: PendingAction, { id, workingDirectory, forCommand }: TerminalOpenActionPayload): Promise<TerminalOpenActionResult> {
    const env = terminalEnvironment(this.platform, this.environment);
    const result = await this.requestDaemon(entry, "workspace.create",
      { cwd: workingDirectory, label: terminalLabel(id), focus: false, ...(env === undefined ? {} : { env }) }, "workspace_created");
    const workspaceId = requireString(requireRecord(result.workspace, "workspace.create workspace"), "workspace_id", "workspace.create workspace");
    if (forCommand === true && this.commandShell !== undefined) {
      const tabId = requireString(requireRecord(result.tab, "workspace.create tab"), "tab_id", "workspace.create tab");
      return { workspaceId, ...await this.startCommandShell(entry, tabId,
        { cwd: workingDirectory, command: this.commandShell, ...(env === undefined ? {} : { env }) }) };
    }
    const rootPane = requireRecord(result.root_pane, "workspace.create root_pane");
    return {
      workspaceId,
      paneId: requireString(rootPane, "pane_id", "workspace.create root_pane"),
      terminalId: requireString(rootPane, "terminal_id", "workspace.create root_pane"),
    };
  }

  /** Herdr starts a new workspace in the person's own shell; only a replaced tab takes a program. */
  private async startCommandShell(entry: PendingAction, tabId: string,
    pane: Readonly<{ cwd: string; command: readonly string[]; env?: Readonly<Record<string, string>> }>): Promise<TerminalPaneRef> {
    try {
      const { layout } = await this.requestDaemon(entry, "layout.apply", { tab_id: tabId, focus: false, root: { type: "pane", ...pane } }, "layout_apply");
      const paneId = requireString(requireRecord(requireRecord(layout, "layout.apply layout").root, "layout.apply root"), "pane_id", "layout.apply root");
      return { paneId, terminalId: await this.readPaneTerminalId(entry, paneId) };
    } catch (error: unknown) {
      if (!(error instanceof HerdrDaemonResponseError)) throw error;
      const refusal = `The command's shell did not start: ${error.daemonError.code}`;
      // The reply carries only the refusal's code.
      this.onDiagnostic(refusal, error);
      throw new ActionRefusalError("daemon-refused", refusal);
    }
  }

  private async executeTerminalList(entry: PendingAction, { panes }: TerminalListActionPayload): Promise<TerminalListActionResult> {
    const { workspaces } = await this.requestDaemon(entry, "workspace.list", {}, "workspace_list", undefined, { readOnly: true });
    const listed = await this.requestDaemon(entry, "pane.list", {}, "pane_list", undefined, { readOnly: true });
    return listTerminals(workspaces, listed.panes, panes);
  }

  private async executeTerminalClose(entry: PendingAction, payload: TerminalCloseActionPayload): Promise<TerminalCloseActionResult> {
    const look = async () => {
      // Panes first, so a terminal that opens between the two reads is never taken for one with no mark.
      const listed = await this.requestDaemon(entry, "pane.list", {}, "pane_list", undefined, { readOnly: true });
      const { workspaces } = await this.requestDaemon(entry, "workspace.list", {}, "workspace_list", undefined, { readOnly: true });
      const found = terminalToClose(workspaces, listed.panes, payload);
      if (found !== "gone" && "refusal" in found) throw new ActionRefusalError("not-found", found.refusal);
      return found;
    };
    const found = await look();
    if (found === "gone") return { alreadyGone: true };
    const { workspaceId, paneIds } = found;
    const processTable = this.processTable;
    // Ending a workspace leaves the same surviving Windows processes as a pane close.
    // One read for every pane: a read per pane would queue behind the others inside its own time limit.
    let table: Promise<ProcessTableRead> | undefined;
    const trees = processTable?.platform === "windows"
      ? await Promise.all(paneIds.map(async (id) => ({ id, tree: (await this.paneTreeBeforeClose(entry, id, processTable, undefined,
        (boundMs) => table ??= this.readTable(entry, processTable, boundMs)))?.tree })))
      : [];
    const gone = new Error("The terminal is already gone");
    try {
      await this.requestDaemon(entry, "workspace.close", { workspace_id: workspaceId }, "ok", undefined, { beforeWrite: async () => {
        const again = await look();
        if (again === "gone") throw gone;
        if (again.workspaceId !== workspaceId || again.paneIds.length !== paneIds.length || !again.paneIds.every((id) => paneIds.includes(id))) {
          throw new ActionRefusalError("not-found", "The terminal's panes changed; ask again");
        }
      } });
    } catch (error: unknown) {
      if (error !== gone && !(error instanceof HerdrDaemonResponseError && error.daemonError.code === "workspace_not_found")) throw error;
      this.forgetClosedPanes(entry, paneIds);
      return { alreadyGone: true };
    }
    this.forgetClosedPanes(entry, paneIds);
    if (processTable !== undefined) {
      await Promise.all(trees.map(async ({ id, tree }) => {
        if (tree !== undefined) await this.endPaneTree(entry, id, processTable, tree);
      }));
    }
    return { alreadyGone: false };
  }

  private async executeTerminalRun(entry: PendingAction, payload: TerminalRunActionPayload): Promise<TerminalRunActionResult> {
    const { paneId, folder, command, nonce } = payload;
    const deadline = Deadline.at(entry.deadline.atMs - TERMINAL_RUN_REPLY_RESERVE_MS, this.clock);
    for (;;) {
      const lookedAt = this.clock();
      const found = await this.readTerminalRunShell(entry, paneId, deadline);
      if (found !== "busy") {
        if (found.shell === undefined) return { sent: false, shell: found.name };
        const text = terminalRunLine(found.shell, folder, command, nonce);
        if (await this.sendTerminalRunLine(entry, payload, { shell: found.shell, text }, deadline)) return { sent: true };
      }
      const tryMs = this.clock() - lookedAt;
      await this.waitForLaunchPoll(deadline);
      // A try with less time than the last one took fails as unreadable, which would hide "busy".
      if (deadline.remainingMs() <= tryMs) throw shellNotAtPrompt();
    }
  }

  /** False when nothing was typed and the shell may take the line on a later look. */
  private async sendTerminalRunLine(entry: PendingAction, { paneId, expectedTerminalId }: TerminalRunActionPayload,
    { shell, text }: Readonly<{ shell: TerminalRunShell; text: string }>, deadline: Deadline): Promise<boolean> {
    // A shell still running its startup files can leave the prompt between the wait's look and this one.
    const leftPrompt = shellNotAtPrompt();
    try {
      await this.requestDaemon(entry, "pane.send_input", { pane_id: paneId, text, keys: ["Enter"] }, "ok", deadline, {
        beforeWrite: async () => {
          const again = await this.readTerminalRunShell(entry, paneId, deadline);
          if (again === "busy" || again.shell !== shell) throw leftPrompt;
          // Last, since the Windows process table read above is slow.
          await this.requireExpectedTerminal(entry, paneId, expectedTerminalId);
        },
      });
      return true;
    } catch (error: unknown) {
      if (error === leftPrompt) return false;
      if (!(error instanceof HerdrDaemonResponseError)) throw error;
      const { code, message } = error.daemonError;
      // Herdr's text may quote the input, so none of it is kept.
      if (code !== "pane_send_failed" || !message.includes(TERMINAL_RUN_NOTHING_TYPED)) {
        throw new HerdrDaemonResponseError(code, "Herdr did not take the line");
      }
      entry.sent = false;
      return false;
    }
  }

  /** "busy" until the shell is alone in the foreground; on Windows Herdr always lists only the shell. */
  private async readTerminalRunShell(entry: PendingAction, paneId: string, deadline: Deadline):
    Promise<"busy" | Readonly<{ name: string; shell: TerminalRunShell | undefined }>> {
    const { process_info } = await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId }, "pane_process_info", deadline, { readOnly: true });
    const info = asOptionalRecord(process_info);
    const foreground = info?.foreground_processes;
    const only = Array.isArray(foreground) && foreground.length === 1 ? asOptionalRecord(foreground[0]) : undefined;
    if (only === undefined || only.pid !== info?.shell_pid || typeof only.name !== "string") return "busy";
    const name = shellNameOf(this.platform, only.name);
    const shell = terminalRunShellOf(this.platform, name);
    const windows = this.platform === "win32" && shell !== undefined ? windowsPaneShell(info) : undefined;
    if (windows !== undefined) {
      try { await this.requireIdleWindowsGitHubPane(entry, windows, deadline); }
      catch (error: unknown) {
        if (error instanceof ActionRefusalError && error.code === "busy") return "busy";
        throw error;
      }
    }
    return { name, shell };
  }

  private async executeTerminalRunRead(entry: PendingAction, { paneId, expectedTerminalId, nonce }: TerminalRunReadActionPayload):
    Promise<TerminalRunReadActionResult> {
    await this.requireExpectedTerminal(entry, paneId, expectedTerminalId);
    for (let lines = maxPaneReadLines("recent"); ;lines = Math.floor(lines / 2)) {
      try {
        const result = await this.requestDaemon(entry, "pane.read",
          { pane_id: paneId, source: "recent_unwrapped", lines, format: "text" }, "pane_read", undefined, { readOnly: true });
        return readTerminalRun(requireText(requireRecord(result.read, "pane.read read"), "text", "pane.read read"), nonce);
      } catch (error: unknown) {
        if (!(error instanceof HerdrDaemonClientError && error.kind === "reply-too-large") || lines <= 1) throw error;
        this.onDiagnostic(`terminal.run.read: ${String(lines)} rows were too large, asking for fewer`);
      }
    }
  }

  private forgetClosedPanes(entry: PendingAction, paneIds: readonly string[]): void {
    for (const paneId of paneIds) {
      this.codexLaunches.delete(paneId);
      this.checkedTerminals.delete(paneId);
      this.panesWithImageDrafts.delete(paneId);
      this.windowsCodexDrafts.delete(paneId);
      this.resumePanes.delete(paneId);
      this.unstartedPanes.delete(paneId);
    }
    try { this.profileBindings(entry)?.forgetProfiles([...paneIds]); }
    catch (error: unknown) { this.onDiagnostic("Could not retire the closed pane's profile receipt.", error); }
  }

  private async requireExpectedTerminal(entry: PendingAction, paneId: string, expected: string, writeWithConnect = false): Promise<void> {
    let current: string;
    try {
      current = await this.readPaneTerminalId(entry, paneId, undefined, writeWithConnect);
    } catch (error: unknown) {
      if (error instanceof HerdrDaemonResponseError && error.daemonError.code === "pane_not_found") {
        throw new ActionRefusalError("not-found", "The terminal's pane is gone");
      }
      throw error;
    }
    if (current !== expected) throw new ActionRefusalError("not-found", "Another terminal holds this pane");
  }

  private async executeGuardedStop(entry: PendingAction, payload: Extract<ConnectorActionRequestFrame, { action: "pane.keys" }>["payload"]): Promise<AcceptedActionResult> {
    const { paneId, expectedTerminalId, stopSessionId } = payload;
    const refuse = (message: string): never => { throw new ActionRefusalError("daemon-refused", message); };
    const notice = (reading: string): string | undefined => ({
      approval: "An approval is open", question: "A question is open", menu: "A menu is open",
    })[reading as "approval" | "question" | "menu"];
    if (payload.keys.length !== 1 || payload.keys[0] !== "escape") refuse("Not sent");
    const read = async (kind: unknown) => {
      const reply = await this.requestDaemon(entry, "pane.read",
        { pane_id: paneId, source: "visible", lines: maxPaneReadLines("visible"), format: "text" },
        "pane_read", undefined, { readOnly: true });
      const screen = requireText(requireRecord(reply.read, "pane.read read"), "text", "pane.read read");
      return kind === "claude" ? readClaudeStopScreen(screen) : readCodexStopScreen(screen.split(/\r?\n/u));
    };
    let kind: unknown;
    await this.requestDaemon(entry, "pane.send_keys", { pane_id: paneId, keys: ["escape"] }, "ok", undefined, {
      writeWithConnect: true,
      beforeWrite: async () => {
        await this.typingCheck(entry, paneId, expectedTerminalId)?.beforeWrite();
        const agent = asOptionalRecord(await this.paneAgent(entry, paneId, { readOnly: true }));
        kind = agent?.agent;
        const session = asOptionalRecord(agent?.agent_session);
        if ((kind !== "claude" && kind !== "codex") || session?.agent !== kind || session?.value !== stopSessionId) refuse("Not sent");
        const reading = await read(kind);
        const blocked = notice(reading);
        if (reading === "approval" || reading === "question" || reading === "menu") {
          throw new ActionRefusalError(`stop-${reading}-open`, blocked ?? "Not sent");
        }
        if (reading !== "working" || agent?.agent_status !== "working") refuse("Not sent");
      },
    });
    const stopNotice = notice(await read(kind).catch((error: unknown) => {
      this.onDiagnostic("Could not read the pane after Stop", error);
      return "unclear";
    }));
    return { accepted: true, ...(stopNotice === undefined ? {} : { stopNotice }) };
  }

  /**
   * The operator's Clear line: Ctrl+U once per read, only while the text he was shown gets shorter.
   * Never another key. Once a key is out, anything unexpected settles as unknown.
   */
  private async executeClearLine(entry: PendingAction, payload: Extract<ConnectorActionRequestFrame, { action: "pane.keys" }>["payload"],
    beforeFirstKey?: (rows: readonly string[]) => Promise<void>): Promise<AcceptedActionResult> {
    const { paneId, expectedTerminalId: terminalId, clearLine } = payload;
    if (clearLine === undefined || terminalId === undefined || payload.keys.length !== 1 || payload.keys[0] !== "ctrl+u") {
      throw new ActionRefusalError("invalid-payload", "Not sent");
    }
    const answer = (rows: readonly string[]): AcceptedActionResult => ({ accepted: true, inputLine: inputLineRows(rows) });
    let shown = clearLine.rows;
    let pressed = false;
    // Told by the first check of the pane, before any key.
    let kind: CancelTarget["kind"] | undefined;
    // agy takes two presses for some rows: one that only removes the row's end changes nothing that is read.
    let spare = 1;
    try {
      for (;;) {
        await this.requestDaemon(entry, "pane.send_keys", { pane_id: paneId, keys: ["ctrl+u"] }, "ok", undefined, {
          writeWithConnect: true,
          beforeWrite: async () => {
            kind = await this.requireClearTarget(entry, { paneId, sessionId: clearLine.sessionId, terminalId, kind });
            const line = await this.inputLineOf(entry, paneId, kind);
            if (line.state === "unclear") throw new ActionRefusalError("prompt-composer-unconfirmed", "Input line unreadable");
            const rows = line.state === "text" ? line.rows : [];
            if (rows.length === 0 || !sameRows(rows, shown)
              || (beforeFirstKey !== undefined && kind === "gemini" && line.agyDraftKind !== "plain")) {
              throw new InputLineStands(rows);
            }
            if (!pressed) await beforeFirstKey?.(rows);
          },
        });
        pressed = true;
        const after = await this.inputLineAfterPress(entry, { paneId, kind: kind! }, shown);
        // Another occupant's rows, or its empty box, say nothing about the line that was cleared.
        await this.requireClearTarget(entry, { paneId, sessionId: clearLine.sessionId, terminalId, kind });
        if (kind === "gemini" && sameRows(shown, after) && spare > 0 && this.hasTimeToClear(entry)) { spare -= 1; continue; }
        if (!gotShorter(shown, after) || !this.hasTimeToClear(entry)) return answer(after);
        spare = 1;
        shown = after;
      }
    } catch (error: unknown) {
      if (error instanceof InputLineStands) return answer(error.rows);
      // Anything else would say nothing was typed, which stops being true with the first key.
      if (pressed) throw new Error("Clear line stopped after a key", { cause: error });
      throw error;
    }
  }

  /**
   * The operator's Cancel. No key unless everything waiting is what they asked to take back and the input
   * line is empty. "canceled" only when the record's `popAll` names each send and nothing else, and only
   * then is the line cleared: anything else taken back stays there for them to see.
   */
  private async executeCancelWaiting(entry: PendingAction, payload: Extract<ConnectorActionRequestFrame, { action: "pane.keys" }>["payload"]): Promise<AcceptedActionResult> {
    const { paneId, expectedTerminalId: terminalId, cancelWaiting } = payload;
    if (cancelWaiting === undefined || terminalId === undefined || cancelWaiting.sendIds.length === 0 || payload.keys.length !== 1 || payload.keys[0] !== "up") {
      throw new ActionRefusalError("invalid-payload", "Not sent");
    }
    const { sessionId, sendIds } = cancelWaiting;
    const registry = this.transcripts?.registry;
    if (registry === undefined) throw new ActionRefusalError("unsupported-action", "Cancel unavailable");
    const claudeRecord = await this.transcriptReaderFor(registry, "claude")?.readQueue?.(sessionId);
    let kind: ReturnType<typeof deliveryKindOfAgent> = "claude";
    if (claudeRecord === undefined) {
      try { kind = deliveryKindOfAgent(await this.paneAgent(entry, paneId, { readOnly: true })); } catch (error: unknown) {
        this.onDiagnostic("Cancel could not tell which agent the pane holds", error);
        return cancelAnswer("unknown", { unread: true });
      }
    }
    const reader = kind !== "claude" && kind !== "gemini" ? undefined : this.transcriptReaderFor(registry, kind);
    if (reader?.readQueue === undefined || (kind !== "claude" && kind !== "gemini")) throw new ActionRefusalError("unsupported-action", "Cancel unavailable");
    const target = { paneId, sessionId, terminalId, kind };
    let expected = "";
    const first = kind === "claude" ? claudeRecord : await reader.readQueue(sessionId);
    const held = heldFromCancel(first, sendIds);
    if (held !== undefined) return cancelAnswer(held, await this.currentLine(entry, target));
    let pressedAt = 0;
    try {
      await this.requestDaemon(entry, "pane.send_keys", { pane_id: paneId, keys: ["up"] }, "ok", undefined, {
        writeWithConnect: true,
        beforeWrite: async () => {
          await this.requireClearTarget(entry, target);
          const screen = await this.screenOf(entry, paneId);
          const line = readAgentInputLine(kind, screen);
          if (line.state === "unclear") throw new CancelHeld("refused", lineOf(line));
          if (line.state !== "empty") throw new InputLineStands(line.state === "text" ? line.rows : []);
          // The first reading is old by now; something else may have joined the queue since.
          const since = heldFromCancel(await reader.readQueue!(sessionId), sendIds);
          if (since !== undefined) throw new CancelHeld(since, lineOf(line));
          // With nothing queued, Up in agy brings back typed history instead.
          if (kind === "gemini" && !showsQueuedFooter(screen)) throw new CancelHeld("unknown", lineOf(line));
          expected = compactText((first?.waiting ?? []).map(({ content }) => content));
          pressedAt = Date.now();
        },
      });
    } catch (error: unknown) {
      if (error instanceof InputLineStands) return cancelAnswer("refused", inputLineRows(error.rows));
      if (error instanceof CancelHeld) return cancelAnswer(error.outcome, error.line);
      throw error;
    }
    if (kind === "claude") return await this.settleCancel(entry, { ...target, sendIds, pressedAt }, () => reader.readQueue!(sessionId));
    return await this.settleByLine(entry, { ...target, sendIds, expected }, reader);
  }

  /**
   * For a record that names no take-back: "canceled" needs the line to hold exactly the asked texts and the
   * record to show none of them delivered. Anything less leaves the line alone.
   */
  private async settleByLine(entry: PendingAction, target: CancelTarget & Readonly<{ sendIds: readonly string[]; expected: string }>,
    reader: Readonly<{ readQueue?(sessionId: string): Promise<WaitingQueue | undefined>; tookBack?(sessionId: string, sendIds: readonly string[]): void }>): Promise<AcceptedActionResult> {
    const reading = await this.readingAfterTakeBack(entry, target);
    let queue: WaitingQueue | undefined;
    const askedAtMs = this.clock();
    // agy may have taken a message just before Up, which then brings its text back from the typed history.
    do {
      await this.pause(COMPOSER_REREAD_INTERVAL_MS, entry.abort.signal);
      queue = await reader.readQueue!(target.sessionId);
    } while (!target.sendIds.some((id) => queue?.taken.includes(id) === true) && this.clock() - askedAtMs < CANCEL_RECORD_WAIT_MS && this.hasTimeToClear(entry));
    const watched = this.clock() - askedAtMs >= CANCEL_RECORD_WAIT_MS;
    if (queue !== undefined && target.sendIds.every((id) => queue.taken.includes(id))) {
      return cancelAnswer("already-received", await this.leaveHistory(entry, target));
    }
    if (!watched || queue === undefined || target.sendIds.some((id) => queue.taken.includes(id)) || reading.state !== "text") {
      return cancelAnswer("unknown", await this.currentLine(entry, target));
    }
    const tookBack = () => { reader.tookBack?.(target.sessionId, target.sendIds); };
    // Compared without spaces, since agy wraps the text.
    if (reading.agyDraftKind !== "plain" || compactText(reading.rows) !== target.expected) {
      tookBack();
      return cancelAnswer("partly", inputLineRows(reading.rows));
    }
    return await this.clearCompared(entry, target, reading.rows, tookBack);
  }

  /** "canceled" only if the line still holds exactly these rows right before its first key. */
  private async clearCompared(entry: PendingAction, { paneId, sessionId, terminalId, kind }: CancelTarget,
    rows: readonly string[], tookBack: () => void): Promise<AcceptedActionResult> {
    let compared = false;
    try {
      const cleared = await this.executeClearLine(entry, { paneId, expectedTerminalId: terminalId, keys: ["ctrl+u"], clearLine: { sessionId, rows } },
        () => {
          compared = true;
          tookBack();
          return Promise.resolve();
        });
      if (compared) return cancelAnswer("canceled", cleared.inputLine!);
      const left = await this.currentLine(entry, { paneId, sessionId, terminalId, kind });
      // An emptied line may have been sent with Enter.
      if (!("rows" in left) || !left.rows?.length) return cancelAnswer("unknown", left);
      tookBack();
      return cancelAnswer("partly", left);
    } catch (error: unknown) {
      this.onDiagnostic("Cancel took the messages back but could not finish clearing the line", error);
      return cancelAnswer(compared ? "canceled" : "unknown", await this.currentLine(entry, { paneId, sessionId, terminalId, kind }));
    }
  }

  /** Waits for the record to say what the key took, then clears the line only if it took what was asked. */
  private async settleCancel(
    entry: PendingAction,
    { paneId, sessionId, terminalId, kind, sendIds, pressedAt }: CancelTarget & Readonly<{ sendIds: readonly string[]; pressedAt: number }>,
    readQueue: () => Promise<WaitingQueue | undefined>,
  ): Promise<AcceptedActionResult> {
    let popped: WaitingQueue["popped"] = [];
    let settled = false;
    let taken = false;
    const askedAtMs = this.clock();
    do {
      await this.pause(COMPOSER_REREAD_INTERVAL_MS, entry.abort.signal);
      const queue = await readQueue();
      popped = queue?.popped.filter(({ at }) => at >= pressedAt) ?? [];
      taken = queue !== undefined && sendIds.some((id) => queue.taken.includes(id));
      // Claude writes one popAll line per message, so the first one is not the whole answer.
      settled = sendIds.every((id) => popped.some(({ sendId }) => sendId === id) || queue?.taken.includes(id) === true);
    } while (!settled && this.clock() - askedAtMs < CANCEL_RECORD_WAIT_MS && this.hasTimeToClear(entry));
    if (popped.length === 0) {
      if (!taken) return cancelAnswer("unknown", await this.currentLine(entry, { paneId, sessionId, terminalId, kind }));
      // Up with nothing waiting opens the typed history, which Down leaves again.
      return cancelAnswer("already-received", await this.leaveHistory(entry, { paneId, sessionId, terminalId, kind }));
    }
    const exact = popped.length === sendIds.length && popped.every(({ sendId }) => sendId !== undefined && sendIds.includes(sendId));
    const more = async (rows: readonly string[]): Promise<void> => {
      const queue = await readQueue();
      // A queue that cannot be read may hold the very take-back that would be cleared away.
      if (queue === undefined || queue.popped.filter(({ at }) => at >= pressedAt).length > popped.length) {
        throw new MoreCameBack(rows);
      }
    };
    return await this.clearTakenBack(entry, { paneId, sessionId, terminalId, kind }, exact ? "canceled" : "partly", more);
  }

  /** Down needs what Up needed: the same agent and terminal, and a line read as text. Otherwise nothing is pressed. */
  private async leaveHistory(entry: PendingAction, target: CancelTarget): Promise<InputLineRows> {
    let shown: readonly string[] = [];
    try {
      await this.requestDaemon(entry, "pane.send_keys", { pane_id: target.paneId, keys: ["down"] }, "ok", undefined, {
        writeWithConnect: true,
        beforeWrite: async () => {
          await this.requireClearTarget(entry, target);
          const line = await this.inputLineOf(entry, target.paneId, target.kind);
          if (line.state !== "text") throw new NothingToLeave(lineOf(line));
          shown = line.rows;
        },
      });
      const rows = await this.inputLineAfterPress(entry, target, shown);
      await this.requireClearTarget(entry, target);
      return inputLineRows(rows);
    } catch (error: unknown) {
      if (error instanceof NothingToLeave) return error.line;
      this.onDiagnostic("The typed history could not be left after Cancel", error);
      return { unread: true };
    }
  }

  /** The line is cleared only when exactly what was asked came back; from here every failure still answers for it. */
  private async clearTakenBack(
    entry: PendingAction,
    { paneId, sessionId, terminalId, kind }: CancelTarget,
    outcome: "canceled" | "partly",
    beforeFirstKey: (rows: readonly string[]) => Promise<void>,
  ): Promise<AcceptedActionResult> {
    try {
      const reading = await this.readingAfterTakeBack(entry, { paneId, kind });
      if (reading.state !== "text") return cancelAnswer(outcome, lineOf(reading));
      const { rows } = reading;
      if (outcome === "partly") return cancelAnswer(outcome, inputLineRows(rows));
      const cleared = await this.executeClearLine(entry, { paneId, expectedTerminalId: terminalId, keys: ["ctrl+u"], clearLine: { sessionId, rows } },
        beforeFirstKey);
      return cancelAnswer(outcome, cleared.inputLine!);
    } catch (error: unknown) {
      if (error instanceof MoreCameBack) return cancelAnswer("partly", inputLineRows(error.rows));
      // The agent no longer holds these, so the page must still put them back.
      this.onDiagnostic("Cancel took the messages back but could not finish clearing the line", error);
      return cancelAnswer(outcome, await this.currentLine(entry, { paneId, sessionId, terminalId, kind }));
    }
  }

  /** The line as it stands now on the same agent; unread when that cannot be told. */
  private async currentLine(entry: PendingAction, target: CancelTarget): Promise<InputLineRows> {
    try {
      await this.requireClearTarget(entry, target);
      return lineOf(await this.inputLineOf(entry, target.paneId, target.kind));
    } catch (error: unknown) {
      this.onDiagnostic("The input line could not be read after Cancel", error);
      return { unread: true };
    }
  }

  /** Claude records the take-back before its box shows the text, so a box without it is read again while time lasts. */
  private async readingAfterTakeBack(entry: PendingAction, { paneId, kind }: Pick<CancelTarget, "paneId" | "kind">): Promise<CancelLineReading> {
    for (let reads = 1; ; reads += 1) {
      const line = await this.inputLineOf(entry, paneId, kind);
      if (line.state === "text" || reads >= CLEAR_LINE_MAX_REREADS || !this.hasTimeToClear(entry)) return line;
      await this.pause(COMPOSER_REREAD_INTERVAL_MS, entry.abort.signal);
    }
  }

  /** The pane still holds the agent the key is meant for; answers its kind, which a first check may not know yet. */
  private async requireClearTarget(entry: PendingAction, target: Omit<CancelTarget, "kind"> & { kind?: CancelTarget["kind"] | undefined }): Promise<CancelTarget["kind"]> {
    const agent = await this.paneAgent(entry, target.paneId, { readOnly: true });
    const record = asOptionalRecord(agent);
    const kind = deliveryKindOfAgent(agent) === "gemini" ? "gemini" : "claude";
    const same = kind === "claude" ? classifyPaneAgent(agent) === "claude" && sameClaudeOccupant(agent, target)
      : record?.pane_id === target.paneId && asOptionalRecord(record.agent_session)?.value === target.sessionId && record.terminal_id === target.terminalId;
    if (!same || (target.kind !== undefined && target.kind !== kind)) {
      throw new ActionRefusalError("not-found", "Agent session changed");
    }
    return kind;
  }

  private async inputLineOf(entry: PendingAction, paneId: string, kind: CancelTarget["kind"]): Promise<CancelLineReading> {
    const screen = await this.screenOf(entry, paneId);
    if (kind !== "gemini") return readAgentInputLine(kind, screen);
    const agy = parseAgyScreen(screen);
    return agy.kind === "draft" ? { state: "text", rows: agy.draft.rows, agyDraftKind: agy.draft.kind }
      : { state: agy.kind === "empty" ? "empty" : "unclear" };
  }

  private async screenOf(entry: PendingAction, paneId: string): Promise<string> {
    const reply = await this.requestDaemon(entry, "pane.read",
      { pane_id: paneId, source: "visible", lines: maxPaneReadLines("visible"), format: "ansi" }, "pane_read", undefined, { readOnly: true });
    return requireText(requireRecord(reply.read, "pane.read read"), "text", "pane.read read");
  }

  private hasTimeToClear(entry: PendingAction): boolean {
    return entry.deadline.remainingMs() > COMPOSER_REREAD_INTERVAL_MS + PROMPT_SUBMIT_REPLY_RESERVE_MS;
  }

  /** Reads until the line differs from before the key, for as long as a redraw takes. */
  private async inputLineAfterPress(entry: PendingAction, { paneId, kind }: Pick<CancelTarget, "paneId" | "kind">, before: readonly string[]): Promise<readonly string[]> {
    for (let reads = 1; ; reads += 1) {
      const pauseStarted = this.clock();
      try {
        await this.pause(COMPOSER_REREAD_INTERVAL_MS, entry.abort.signal);
      } finally {
        entry.executionDurationMs += Math.max(0, this.clock() - pauseStarted);
      }
      const line = await this.inputLineOf(entry, paneId, kind);
      const rows = line.state === "text" ? line.rows : [];
      const last = reads >= CLEAR_LINE_MAX_REREADS || !this.hasTimeToClear(entry);
      if (line.state !== "unclear" && (last || !sameRows(rows, before))) return rows;
      if (last) throw new Error("Input line unreadable after a key");
    }
  }

  private typingCheck(entry: PendingAction, paneId: string, expected: string | undefined, writeWithConnect = false): Readonly<{ beforeWrite: () => Promise<void> }> | undefined {
    const checked = `${entry.request.daemonGeneration} ${expected}`;
    if (expected === undefined || this.checkedTerminals.get(paneId) === checked) return undefined;
    return { beforeWrite: async () => {
      // A pane that ends during the read drops this marker, so its result is not kept.
      const reading = `reading ${entry.request.requestId}`;
      this.checkedTerminals.set(paneId, reading);
      await this.requireExpectedTerminal(entry, paneId, expected, writeWithConnect);
      if (this.checkedTerminals.get(paneId) === reading) this.checkedTerminals.set(paneId, checked);
    } };
  }

  /**
   * Herdr's Windows close opens each pane process without terminate rights, so only the console
   * close ends them and a slow one outlives it (CAI-3851). The tree read first is ended by identity.
   */
  private async closePane(entry: PendingAction, payload: Extract<ConnectorActionRequestFrame, { action: "pane.close" }>["payload"],
    guard?: Readonly<{
      process: ProcessIdentity;
      deadline: Deadline;
      reserve(children: SavedHarnessEnd["children"]): Promise<boolean>;
      check(): Promise<void>;
      written(): void;
    }>): Promise<AcceptedActionResult & Readonly<{ processCapture?: PaneProcessesActionResult }>> {
    const processTable = this.processTable;
    const { paneId, expectedTerminalId } = payload;
    // The tree read below picks processes to end, so a replaced pane is refused before it.
    if (guard === undefined && processTable?.platform === "windows" && expectedTerminalId !== undefined) {
      await this.requireExpectedTerminal(entry, paneId, expectedTerminalId);
    }
    const { tree, processCapture } = processTable !== undefined && (processTable.platform === "windows" || guard !== undefined)
      ? await this.paneTreeBeforeClose(entry, paneId, processTable, payload.processCapture) ?? {}
      : {};
    const scoped = guard === undefined || tree === undefined ? tree : harnessEndTree(tree, guard.process);
    const hooks = guard !== undefined || payload.requireEmpty === true || expectedTerminalId !== undefined ? {
      ...(guard === undefined ? {} : { onWritten: guard.written }),
      beforeWrite: async () => {
        await guard?.check();
        if (guard !== undefined && !await guard.reserve(harnessEndChildren(scoped, guard.process.pid))) {
          throw new ActionRefusalError("busy", END_WORDS.reservation, END_WORDS.reservation);
        }
        if (guard === undefined && expectedTerminalId !== undefined) await this.requireExpectedTerminal(entry, paneId, expectedTerminalId);
        if (payload.requireEmpty !== true) return;
        const occupancy = await this.readPaneOccupancy(entry, paneId, { readOnly: true });
        if (occupancy.status !== "empty") {
          throw new ActionRefusalError("busy", "Pane is not confirmed empty.");
        }
      },
    } : undefined;
    try {
      await this.requestDaemon(entry, "pane.close", { pane_id: paneId }, "ok", guard?.deadline, hooks);
    } catch (error: unknown) {
      if (guard === undefined || !entry.sent || !isDaemonNotFound(error, "pane_not_found")) throw error;
      this.forgetClosedPanes(entry, [paneId]);
      return { accepted: true };
    }
    this.forgetClosedPanes(entry, [paneId]);
    if (processTable?.platform === "windows" && scoped !== undefined) {
      await this.endPaneTree(entry, paneId, processTable, scoped, guard?.process.pid);
    }
    return { accepted: true, ...(processCapture === undefined ? {} : { processCapture }) };
  }

  /** Give the census the saved read time while reserving time for the close, PID check and reply. */
  private async paneTreeBeforeClose(
    entry: PendingAction, paneId: string, processTable: ProcessTablePort,
    report: Extract<ConnectorActionRequestFrame, { action: "pane.close" }>["payload"]["processCapture"],
    tableRead = (boundMs: number) => this.readTable(entry, processTable, boundMs),
  ): Promise<Readonly<{ tree?: Extract<ProcessCapture, { status: "observed" }>; processCapture?: PaneProcessesActionResult }> | undefined> {
    const availableMs = entry.deadline.remainingMs() - CLOSE_REPLY_RESERVE_MS;
    const sharedBoundMs = Math.min(
      (availableMs + DEFAULT_KILL_CAPTURE_CAP_MILLISECONDS) / 2,
      availableMs - CLOSE_DAEMON_RESERVE_MS - CLOSE_STATUS_RESERVE_MS,
    );
    // A close that did not ask for the capture keeps the half it read before CAI-4086.
    const boundMs = Math.max(0, Math.floor(report === undefined ? availableMs / 2 : sharedBoundMs));
    const startedAtMs = this.clock();
    const capturedAtMs = this.wallClock().getTime();
    const sampledAt = new Date(capturedAtMs).toISOString();
    const unread = (reason: Extract<PaneProcessesActionResult, { status: "unobserved" }>["reason"]) => report === undefined ? undefined
      : { processCapture: { status: "unobserved", sampledAt, reason, diagnostic: [] } as const };
    let timing: Readonly<Record<string, number | null>> = { queueWaitMs: null, queryMs: null, queryElapsedMs: null };
    const record = (result: Readonly<Record<string, unknown>>): void => {
      this.onDiagnostic(JSON.stringify({
        action: "pane-tree-before-close", requestId: entry.request.requestId, paneId,
        capMs: boundMs, durationMs: Math.max(0, this.clock() - startedAtMs), ...timing, ...result,
      }));
    };
    if (boundMs < 1) {
      record({ status: "unobserved", reason: "table-timeout" });
      return unread("table-timeout");
    }
    try {
      const [info, table] = await Promise.allSettled([
        this.requestDaemon(entry, "pane.process_info", { pane_id: paneId }, "pane_process_info",
          Deadline.after(boundMs, this.clock), { readOnly: true }),
        tableRead(boundMs),
      ]);
      if (table.status === "rejected") throw table.reason;
      const { queueWaitMs, queryMs, queryElapsedMs } = table.value;
      timing = { tableDurationMs: table.value.durationMs, queueWaitMs: queueWaitMs ?? null, queryMs: queryMs ?? null, queryElapsedMs: queryElapsedMs ?? null };
      if (table.value.kind === "failed") {
        record({ status: "unobserved", reason: `table-${table.value.reason}`, detail: table.value.detail });
        return unread(`table-${table.value.reason}`);
      }
      if (info.status === "rejected") throw info.reason;
      const input = {
        processInfo: paneProcessInfoFrom(requireRecord(info.value.process_info, "pane.process_info process_info")),
        rows: table.value.rows,
        platform: processTable.identityPlatform,
        capturedAtMs,
        startResolutionMs: START_TIME_RESOLUTION_MS[processTable.platform],
      };
      const marked = await this.captureMarkedGeminiPid(entry, paneId, report?.agentKind, input.processInfo);
      const capture = captureProcessTree({ ...input, launcherPid: marked?.launcherPid,
        agentKind: report?.agentKind ?? "unknown", maxProcesses: report?.maxProcesses ?? DEFAULT_KILL_MAX_CAPTURED_PROCESSES,
        verifiedGeminiPid: marked?.pid,
      });
      record({
        status: capture.status,
        ...(capture.status === "observed"
          ? { processCount: capture.processes.length }
          : { reason: capture.reason, diagnostic: capture.diagnostic }),
      });
      if (capture.status === "observed") return { tree: capture, processCapture: wireCapture(capture, sampledAt) };
      if (report !== undefined) {
        const tree = capture.reason === "agent-unread" || capture.reason === "too-many-processes"
          ? captureProcessTree({ ...input, agentKind: "unknown", maxProcesses: DEFAULT_KILL_MAX_CAPTURED_PROCESSES })
          : undefined;
        return { processCapture: wireCapture(capture, sampledAt), ...(tree?.status === "observed" ? { tree } : {}) };
      }
    } catch (error: unknown) {
      record({ status: "unobserved", reason: "failed", detail: error instanceof Error ? error.message : String(error) });
    }
    return undefined;
  }

  /**
   * Harness cleanup drains before its restart hold can be cancelled.
   */
  private async endPaneTree(entry: PendingAction, paneId: string, processTable: ProcessTablePort,
    tree: Extract<ProcessCapture, { status: "observed" }>, rootPid?: number): Promise<void> {
    const members = JSON.stringify(tree.processes);
    const startedAtMs = this.clock();
    const status = await this.withinCloseReserve(entry, (signal) =>
      (processTable.readStatuses ?? readWindowsProcessStatuses)(tree.processes.map((member) => member.pid), signal));
    entry.executionDurationMs += Math.max(0, this.clock() - startedAtMs);
    if (status?.status !== "read") {
      this.onDiagnostic(`pane ${paneId} closed; captured=${tree.processes.length} present=unobserved members=${members}`);
      return;
    }
    const laterStart = new Map(status.rows.flatMap((row) => row.kind === "identity" ? [[row.pid, row.startedAtMs] as const] : []));
    const survivors = membersStillRunning(tree, laterStart, rootPid);
    // present counts captured pids still running; ending counts only members proven to be the pane's own.
    const present = status.rows.filter((row) => row.kind !== "absent").length;
    this.onDiagnostic(`pane ${paneId} closed; captured=${tree.processes.length} present=${present} ending=${survivors.length} members=${members}`);
    if (survivors.length === 0) {
      return;
    }
    const end = () => this.endCapturedProcesses(survivors, rootPid === undefined ? undefined : { drain: true })
      .catch((error: unknown): WindowsProcessEnding => ({ ended: [], failures: [String(error)] }));
    const ending = rootPid !== undefined ? await end() : await this.withinCloseReserve(entry, end);
    const left = survivors.filter((survivor) => ending?.ended.includes(survivor.pid) !== true).map((survivor) => survivor.pid);
    this.onDiagnostic(`pane ${paneId} closed; ended ${JSON.stringify(ending?.ended ?? [])} still running after the close`
      + (left.length === 0 ? "" : `, left ${JSON.stringify(left)} (${ending === undefined ? "out of time" : JSON.stringify(ending.failures)})`));
  }

  /** Undefined when the work fails or would run into the close's reply reserve; its signal aborts then. */
  private async withinCloseReserve<T>(entry: PendingAction, work: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    const boundMs = Math.floor(entry.deadline.remainingMs()) - CLOSE_REPLY_RESERVE_MS;
    if (boundMs < 1) return undefined;
    const stop = new AbortController();
    let cancelBound: (() => void) | undefined;
    try {
      return await Promise.race([
        work(AbortSignal.any([entry.abort.signal, stop.signal])).catch(() => undefined),
        new Promise<undefined>((settle) => {
          cancelBound = this.timer(() => settle(undefined), boundMs);
        }),
      ]);
    } finally {
      cancelBound?.();
      stop.abort();
    }
  }

  private requireProcessTable(): ProcessTablePort {
    if (this.processTable === undefined) {
      throw new ActionRefusalError("unsupported-action", "This connector has no process table reader");
    }
    return this.processTable;
  }

  /**
   * The OS command's time counts as execution, so the sidecar's transit diagnostics stay honest.
   * Windows reads through the shared PowerShell session, since a cold start can outlast the budget.
   */
  private async readTable(
    entry: PendingAction,
    processTable: ProcessTablePort,
    timeoutMs = Math.floor(entry.deadline.remainingMs()),
  ): Promise<ProcessTableRead> {
    this.assertRunnable(entry);
    const startedAtMs = this.clock();
    try {
      return await this.readTableRows(processTable, timeoutMs, entry.abort.signal);
    } finally {
      entry.executionDurationMs += Math.max(0, this.clock() - startedAtMs);
    }
  }

  private async readTableRows(processTable: ProcessTablePort, timeoutMs: number, signal: AbortSignal): Promise<ProcessTableRead> {
    if (processTable.read !== undefined) return await processTable.read(timeoutMs);
    if (processTable.platform === "windows") return await readWindowsProcessTable(timeoutMs, processTable.maxBufferBytes, signal);
    return await readProcessTable({ platform: processTable.platform, timeoutMs, maxBufferBytes: processTable.maxBufferBytes });
  }

  /**
   * The daemon read and the table read run side by side, and the entry waits for both, so a
   * failed daemon read never frees the observation slot while its table command is still running.
   */
  private async executePaneProcesses(entry: PendingAction): Promise<PaneProcessesActionResult> {
    const request = entry.request;
    if (request.action !== "pane.processes") {
      throw new ActionRefusalError("internal", "pane.processes received the wrong action");
    }
    const processTable = this.requireProcessTable();
    // Taken before the table read starts, so it is never later than the instant the table saw.
    const capturedAtMs = this.wallClock().getTime();
    const [infoOutcome, tableOutcome] = await Promise.allSettled([
      this.requestDaemon(
        entry,
        "pane.process_info",
        { pane_id: request.payload.paneId },
        "pane_process_info",
      ),
      this.readTable(entry, processTable),
    ]);
    if (infoOutcome.status === "rejected") {
      throw infoOutcome.reason;
    }
    if (tableOutcome.status === "rejected") {
      throw tableOutcome.reason;
    }
    const sampledAt = this.wallClock().toISOString();
    const table = tableOutcome.value;
    if (table.kind !== "ok") {
      return { status: "unobserved", sampledAt, reason: `table-${table.reason}`, diagnostic: [] };
    }
    const processInfo = paneProcessInfoFrom(requireRecord(infoOutcome.value.process_info, "pane.process_info process_info"));
    const { conversationId } = request.payload;
    const conversation = conversationId === undefined ? undefined
      : await this.capturedGeminiConversation(entry, request.payload.paneId, conversationId);
    const geminiConversation = conversation === "unrecorded" ? "unreadable" as const : conversation;
    const marked = await this.captureMarkedGeminiPid(entry, request.payload.paneId, request.payload.agentKind, processInfo);
    const capture = wireCapture(captureProcessTree({
      processInfo,
      verifiedGeminiPid: marked?.pid,
      launcherPid: marked?.launcherPid,
      rows: table.rows,
      agentKind: request.payload.agentKind,
      platform: processTable.identityPlatform,
      maxProcesses: request.payload.maxProcesses,
      capturedAtMs,
      startResolutionMs: START_TIME_RESOLUTION_MS[processTable.platform],
    }), sampledAt);
    if (request.payload.agentKind !== "gemini" || capture.status !== "observed") return capture;
    const answered = geminiConversation === undefined ? capture : { ...capture, geminiConversation };
    const { agent } = capture;
    if (agent.kind !== "identified") return answered;
    const permissionMode = geminiProcessPermissionMode(processInfo, agent.pid);
    return permissionMode === undefined ? answered : { ...answered, agent: { ...agent, permissionMode } };
  }

  private async captureMarkedGeminiPid(entry: PendingAction, paneId: string, kind: string | undefined,
    info: ReturnType<typeof paneProcessInfoFrom>): Promise<Readonly<{ pid: number; launcherPid: number | undefined }> | undefined> {
    if (kind !== "gemini" || !this.mayHoldMarkedGemini(paneId, info)) return undefined;
    const reserveMs = entry.request.action === "pane.close" ? CLOSE_REPLY_RESERVE_MS : 0;
    const deadline = Deadline.at(entry.deadline.atMs - reserveMs, this.clock);
    if (deadline.expired()) return undefined;
    const stop = new AbortController();
    const signal = AbortSignal.any([entry.abort.signal, stop.signal]);
    let cancelBound: (() => void) | undefined;
    const read = async () => {
      try {
        const reply = await this.requestDaemon(entry, "pane.get", { pane_id: paneId }, "pane_info", deadline, { readOnly: true });
        const pane = asOptionalRecord(reply.pane);
        if (typeof pane?.workspace_id !== "string" || typeof pane.terminal_id !== "string") return undefined;
        const proof = await this.readMarkedLaunchProof({ paneId, workspaceId: pane.workspace_id, terminalId: pane.terminal_id },
          { deadline, entry, signal });
        if (proof === undefined) return undefined;
        // The starter only names a label: failing to read it keeps the agent that is already proven.
        const launcherPid = this.platform !== "win32" ? undefined : await geminiLaunchOwner(proof.script)
          .catch((error: unknown) => { this.onDiagnostic("Gemini capture could not read the launch's starter", error); return undefined; });
        return { pid: proof.pid, launcherPid };
      } catch {
        this.onDiagnostic("Gemini capture could not read the pane");
        return undefined;
      }
    };
    const reading = read();
    try {
      return await Promise.race([reading, new Promise<undefined>(resolve => {
        cancelBound = this.timer(() => {
          this.onDiagnostic("Gemini capture proof timed out");
          resolve(undefined);
        }, deadline.remainingMs());
      })]);
    } finally { cancelBound?.(); stop.abort(); await reading; }
  }

  private mayHoldMarkedGemini(paneId: string, info: ReturnType<typeof paneProcessInfoFrom>): boolean {
    if (this.platform !== "win32") return info.foreground.some(process => isGeminiMarkerLink(process.argv[0]));
    // Windows has no marker link, so only a pane with a recorded gateway start is read.
    try { return this.startAttempts?.hasGeminiGatewayLane(paneId) === true; }
    catch (error) {
      this.onDiagnostic("Gemini capture could not read recorded launches", error);
      return false;
    }
  }

  private async executeProcessStatus(entry: PendingAction): Promise<ProcessStatusActionResult> {
    const request = entry.request;
    if (request.action !== "process.status") {
      throw new ActionRefusalError("internal", "process.status received the wrong action");
    }
    const processTable = this.requireProcessTable();
    if (processTable.platform === "windows" && request.payload.identityOnly === true) {
      this.assertRunnable(entry);
      if (entry.deadline.remainingMs() < 1) return { status: "failed", reason: "timeout" };
      const startedAtMs = this.clock();
      try {
        const result = await readWindowsProcessStatuses(request.payload.pids, entry.abort.signal, {
          remainingMs: () => entry.deadline.remainingMs() - CLOSE_REPLY_RESERVE_MS,
          log: (event) => this.onDiagnostic(JSON.stringify({ action: "windows-process-status", requestId: request.requestId, ...event })),
        });
        return result.status === "read" ? { ...result, sampledAt: this.wallClock().toISOString() } : result;
      } finally {
        entry.executionDurationMs += Math.max(0, this.clock() - startedAtMs);
      }
    }
    const table = await this.readTable(entry, processTable);
    if (table.kind !== "ok") {
      return { status: "failed", reason: table.reason };
    }
    return {
      status: "read",
      sampledAt: this.wallClock().toISOString(),
      rows: request.payload.pids.map((pid) => reReadRow(pid, table.rows)),
    };
  }

  private async executePaneResize(entry: PendingAction): Promise<PaneResizeActionResult> {
    const request = entry.request;
    if (request.action !== "pane.resize") {
      throw new ActionRefusalError("internal", "pane.resize received the wrong action");
    }
    const resizePane = this.resizePane;
    if (resizePane === undefined) {
      throw new ActionRefusalError(
        "unsupported-action",
        "This connector has no pane resize port configured",
      );
    }
    this.assertRunnable(entry);
    const { paneId, columns, rows, occupant, expectedTerminalId } = request.payload;
    // The admission runs inside the debounce window's far end, so the entry is re-checked against
    // a cancel or a fence raise that arrived while the window was open.
    let outcome;
    const resizes = this.resizesByPane.get(paneId) ?? { running: new Set<number>(), latestStart: 0, listeners: new Set<() => void>() };
    this.resizesByPane.set(paneId, resizes);
    this.resizeStarts += 1;
    const start = this.resizeStarts;
    resizes.latestStart = start;
    resizes.running.add(start);
    try {
      outcome = await resizePane({ paneId, columns, rows,
        ...(expectedTerminalId === undefined ? { occupant } : { expectedTerminalId }) }, {
        admit: () => this.admit(entry),
        onAdmitted: () => {
          entry.sent = true;
        },
      });
    } catch (error: unknown) {
      if (error instanceof PaneResizeNotAdmittedError) {
        throw new ActionRefusalError(
          refusalCodeForAdmission(error.kind),
          `The resize of pane ${paneId} was turned away: ${error.kind}`,
        );
      }
      throw error;
    } finally {
      resizes.running.delete(start);
      for (const listener of [...resizes.listeners]) listener();
    }
    if (outcome.kind === "applied" || outcome.kind === "reverted") {
      if (outcome.geometry === undefined) {
        throw new ActionRefusalError(
          "internal",
          `The resize of pane ${paneId} reported ${outcome.kind} without the geometry the daemon holds`,
        );
      }
      return {
        columns: outcome.geometry.columns,
        rows: outcome.geometry.rows,
        outcome: outcome.kind,
        requested: outcome.requested ?? { columns, rows },
        ...(outcome.confirmed === undefined ? {} : { confirmed: outcome.confirmed }),
      };
    }
    throw new ActionRefusalError(
      outcome.kind === "busy" ? "busy" : "daemon-refused",
      outcome.reason ?? `The daemon refused the resize of pane ${paneId}`,
    );
  }

  private async executeCorpusApproval(entry: PendingAction): Promise<CorpusApprovalResult> {
    const { request } = entry;
    const approval = this.corpusApproval;
    if (approval === undefined || (request.action === "corpus.approval.save" && this.fence === undefined)) throw new ActionRefusalError("unsupported-action", "No canonical corpus policy");
    const check = () => {
      const admission = this.admit(entry);
      if (admission.kind !== "ok") throw new ActionRefusalError(refusalCodeForAdmission(admission.kind), "Corpus policy request lost authority");
    };
    check();
    if (request.action !== "corpus.approval.read" && request.action !== "corpus.approval.save") {
      throw new ActionRefusalError("internal", "Wrong corpus policy action");
    }
    const claims = request.payload.accessAssertion === undefined
      ? undefined : await this.corpusApprovalVerifier?.(request.payload.accessAssertion);
    const operator = claims === undefined ? undefined
      : (await import("@cairn/host-service/access-assertion")).operatorAccessClaims(claims);
    if (operator === undefined) throw new ActionRefusalError("not-authorized", "An operator Access assertion is required");
    const { email, exp } = operator;
    const checkOperator = () => {
      check();
      if (this.wallClock().getTime() >= exp * 1_000) throw new ActionRefusalError("not-authorized", "The operator Access assertion expired");
    };
    checkOperator();
    if (request.action === "corpus.approval.read") return approval.read({ accessIdentity: email }, checkOperator);
    const { saveId, rootId, approvalRequired } = request.payload;
    return approval.save({ accessIdentity: email, saveId, rootId, approvalRequired }, checkOperator, () => { entry.sent = true; });
  }

  private async executeCorpusInbox(
    entry: PendingAction,
  ): Promise<CorpusInboxActionResult | CorpusPromoteActionResult | CorpusDiscardActionResult> {
    const request = entry.request;
    const inbox = this.corpusInbox;
    if (inbox === undefined) {
      throw new ActionRefusalError("unsupported-action", "This connector has no corpus inbox configured");
    }
    this.assertRunnable(entry);
    const admission = this.admit(entry);
    if (admission.kind !== "ok") {
      throw new ActionRefusalError(
        refusalCodeForAdmission(admission.kind),
        `The ${request.action} was turned away: ${admission.kind}`,
      );
    }
    // Sent from here: a promote or discard may have acted, so a failure past this point is unknown.
    entry.sent = true;
    const startedAtMs = this.clock();
    entry.activeExecutionStartedAtMs = startedAtMs;
    const abandon = new AbortController();
    const cancelAbandonTimer = this.timer(
      () => abandon.abort(),
      Math.max(0, Math.ceil(entry.deadline.remainingMs())),
    );
    try {
      switch (request.action) {
        case "corpus.inbox":
          return await inbox.list(abandon.signal);
        case "corpus.promote":
          return await inbox.promote(request.payload, abandon.signal);
        case "corpus.discard":
          return await inbox.discard(request.payload, abandon.signal);
        default:
          throw new ActionRefusalError("internal", `${request.action} is not an inbox action`);
      }
    } finally {
      cancelAbandonTimer();
      entry.executionDurationMs += Math.max(0, this.clock() - startedAtMs);
      if (entry.activeExecutionStartedAtMs === startedAtMs) {
        entry.activeExecutionStartedAtMs = undefined;
      }
    }
  }

  private async executeCorpusWrite(entry: PendingAction): Promise<CorpusWriteActionResult> {
    const request = entry.request;
    if (request.action !== "corpus.write") {
      throw new ActionRefusalError("internal", "corpus.write received the wrong action");
    }
    const publisher = this.corpusPublisher;
    if (publisher === undefined) {
      throw new ActionRefusalError(
        "unsupported-action",
        "This connector has no corpus publisher configured",
      );
    }
    this.assertRunnable(entry);
    const operationId = request.payload.operationId;
    if (!isCorpusOperationId(operationId)) throw new ActionRefusalError("invalid-payload", "A routed write requires a valid operation ID");
    this.admitCorpusWrite(entry);
    const scope = corpusCallerScope(request.payload);
    const reservation = this.corpusWriteResults.begin(operationId, corpusWriteFingerprint(request.payload), scope);
    this.corpusOperations.set(entry, {operationId, scope, reservation});
    const begun = await reservation;
    if (begun.kind === "conflict") return {outcome: "operation-conflict", operationId, detail: "This operation ID belongs to different write arguments. Nothing was published by this request."};
    if (begun.kind === "capacity") return {outcome: "operation-capacity-exhausted", operationId, detail: "This connector's operation record capacity is full. Nothing was published. Reserved and delivery-unconfirmed records cannot be evicted; existing IDs still replay."};
    if (begun.kind === "replay") {
      entry.sent = true;
      const replay = this.corpusSettlementResult(await begun.record.result);
      if (request.payload.directWriteReceipts !== true && replay.outcome === "written"
        && (replay.written.kind === "write" || replay.written.kind === "topic-proposal") && replay.written.stagedRelativePath === replay.written.promotesTo) {
        return ambiguousCorpusWrite(operationId, "This route cannot confirm a live publication receipt");
      }
      return replay;
    }
    if (entry.settled) return ambiguousCorpusWrite(operationId);
    return await this.publishReservedCorpusWrite(entry, publisher, operationId);
  }

  private admitCorpusWrite(entry: PendingAction): void {
    this.assertRunnable(entry);
    const admission = this.admit(entry);
    if (admission.kind !== "ok") throw new ActionRefusalError(refusalCodeForAdmission(admission.kind), `The corpus write was turned away: ${admission.kind}`);
  }

  private async publishReservedCorpusWrite(entry: PendingAction, publisher: CorpusPublisherPort, operationId: string): Promise<CorpusWriteActionResult> {
    const request = entry.request;
    if (request.action !== "corpus.write") throw new ActionRefusalError("internal", "wrong corpus action");
    const startedAtMs = this.clock();
    entry.activeExecutionStartedAtMs = startedAtMs;
    try {
      // Reservation yields once, so admission must be checked again at the publisher boundary.
      this.admitCorpusWrite(entry);
      entry.sent = true;
      const result = await publisher.publish(publisherPayload(request.payload), entry.abort.signal, entry.deadline.remainingMs());
      const definite = isDefinitePublisherReply(result);
      if (definite) entry.definiteCorpusReply = {...result, operationId};
      const cause = entry.deadline.expired() && !definite ? CORPUS_DEADLINE_CAUSE
        : result.outcome === "unreadable" ? `The publisher's reply was unreadable: ${result.detail}`
        : result.outcome === "publisher-rejected" && isUnconfirmedPublisherCode(result.code)
          ? unconfirmedPublisherCause(result.code, result.message) : undefined;
      const recorded = cause === undefined ? {...result, operationId} : ambiguousCorpusWrite(operationId, cause);
      return this.corpusSettlementResult(await this.corpusWriteResults.settle(operationId, corpusCallerScope(request.payload), {outcome: "ok", result: recorded}));
    } catch (error: unknown) {
      const cause = entry.deadline.expired() ? CORPUS_DEADLINE_CAUSE : `The publisher call failed (${safeErrorName(error)})`;
      const outcome: RoutedWriteSettlement = entry.sent
        ? {outcome: "ok", result: ambiguousCorpusWrite(operationId, cause)}
        : {outcome: "refused", code: error instanceof ActionRefusalError ? error.code : "internal"};
      return this.corpusSettlementResult(await this.corpusWriteResults.settle(operationId, corpusCallerScope(request.payload), outcome));
    } finally {
      entry.executionDurationMs += Math.max(0, this.clock() - startedAtMs);
      if (entry.activeExecutionStartedAtMs === startedAtMs) {
        entry.activeExecutionStartedAtMs = undefined;
      }
    }
  }

  private corpusSettlementResult(outcome: RoutedWriteSettlement): CorpusWriteActionResult {
    if (outcome.outcome === "refused") throw new ActionRefusalError(outcome.code, "The recorded corpus operation was refused before publication");
    return outcome.result;
  }

  private async executeAgentParent(entry: PendingAction): Promise<Readonly<Record<string, never>>> {
    const request = entry.request;
    if (request.action !== "agent.parent.set" || this.parentAssignment === undefined) throw new ActionRefusalError("unsupported-action", "Parent assignment unavailable");
    const { paneId, occupant, parent } = request.payload;
    const check = async () => {
      this.assertRunnable(entry);
      const listing = await this.requestDaemon(entry, "agent.list", {}, "agent_list", undefined, { readOnly: true });
      if (!sameOccupant(occupant, paneOccupantFromAgentList(listing, paneId))) throw new ActionRefusalError("not-found", "Agent has changed");
      this.assertRunnable(entry);
      return listing;
    };
    const listing = await check();
    const event = parseRawFeedEvent({ event: "agent.list", agents: listing.agents });
    if (event.event !== "agent.list") throw new ActionRefusalError("internal", "Agent listing unavailable");
    await this.parentAssignment(event, occupant.terminalId, parent, async (committing) => {
      await check();
      // Only the atomic rename can change the assignment; listing reads leave it unsent.
      if (committing === true) entry.sent = true;
    });
    return {};
  }

  private async executeAgentTicket(entry: PendingAction,
    { paneId, occupant, ticket }: Extract<ConnectorActionRequestFrame, { action: "agent.ticket.set" }>["payload"],
  ): Promise<Readonly<Record<string, never>>> {
    const { laneIdentity, startAttempts } = this;
    if (laneIdentity === undefined || startAttempts === undefined) throw new ActionRefusalError("unsupported-action", "Lane tickets unavailable");
    const listing = await this.requestDaemon(entry, "agent.list", {}, "agent_list", undefined, { readOnly: true });
    if (!sameOccupant(occupant, paneOccupantFromAgentList(listing, paneId))) throw new ActionRefusalError("not-found", "Agent has changed");
    const agentId = laneIdentity.boundAgentId(parseRawFeedEvent({ event: "agent.list", agents: listing.agents }), occupant.terminalId);
    if (agentId === undefined) throw new ActionRefusalError("not-found", "Agent has no Cairn agent ID");
    const admission = this.admit(entry);
    if (admission.kind !== "ok") throw new ActionRefusalError(refusalCodeForAdmission(admission.kind), "Ticket change refused");
    try { startAttempts.setLaneTicket(agentId, ticket); }
    catch (error: unknown) {
      this.onDiagnostic("Lane ticket not changed", error);
      throw new ActionRefusalError("internal", "Ticket write failed");
    }
    // Committed: a reply lost from here on is unconfirmed, never a refusal.
    entry.sent = true;
    laneIdentity.refresh();
    return {};
  }

  private async executeAgentRename(entry: PendingAction): Promise<AgentRenameActionResult> {
    const request = entry.request;
    if (request.action !== "agent.rename") {
      throw new ActionRefusalError("internal", "agent.rename received the wrong action");
    }
    const { paneId, name, occupant } = request.payload;
    if (!isValidAgentName(name)) {
      throw new ActionRefusalError("invalid-name", "agent.rename name is outside herdr's rule");
    }
    if (occupant === undefined) {
      throw new ActionRefusalError("invalid-payload", "agent.rename names no occupant to check");
    }
    // Threat model: a stale rename must never land on a different conversation, so the terminal and
    // session are re-read just before. The same session resumed in the same terminal is the same
    // conversation and is renamed by design; herdr has no compare-and-set, so a race window remains.
    const listing = await this.requestDaemon(entry, "agent.list", {}, "agent_list");
    let current: PaneOccupant | undefined;
    try {
      current = paneOccupantFromAgentList(listing, paneId);
    } catch (error: unknown) {
      throw new HerdrDaemonClientError("malformed-response", error instanceof Error ? error.message : String(error));
    }
    if (!sameOccupant(occupant, current)) {
      throw new ActionRefusalError("not-found", `pane ${paneId} no longer holds the agent to rename`);
    }
    const reply = await this.requestDaemon(entry, "agent.rename", { target: paneId, name }, "agent_info");
    const agent = requireRecord(reply.agent, "agent.rename agent");
    if (typeof agent.name !== "string") {
      throw new HerdrDaemonClientError("malformed-response", "agent.rename agent carried no name");
    }
    return { name: agent.name };
  }

  private unsupportedAttachmentsCode(request: ConnectorActionRequestFrame): UplinkRefusalCode | undefined {
    return request.action === "agent.prompt"
      && request.payload.attachments !== undefined
      && this.promptAttachments === undefined
      ? "unsupported-action"
      : undefined;
  }

  /**
   * With images: write and read back every one before anything is typed, and reply with the paths
   * only after typing returns. A refusal proven before the daemon admitted the prompt removes the
   * files; once admitted they are kept, because the agent may already be reading them.
   */
  private async writePromptImages(
    entry: PendingAction,
    payload: PromptInputActionPayload,
  ): Promise<Readonly<{ paths: readonly string[]; result: PromptActionResult; afterFailure: () => Promise<void> }>> {
    const store = this.promptAttachments;
    if (payload.attachments === undefined || store === undefined) {
      throw new ActionRefusalError("unsupported-action", "this connector has nowhere to write prompt images");
    }
    this.assertRunnable(entry);
    const images = decodedPromptImages(payload.attachments);
    let paths: readonly string[];
    try {
      paths = await store.write(payload.paneId, images);
    } catch (error: unknown) {
      this.onDiagnostic("Prompt images could not be written", safeErrorName(error));
      throw new ActionRefusalError("attachment-write-failed", "a prompt image could not be written");
    }
    return {
      paths,
      result: { accepted: true, attachmentPaths: [...paths] },
      afterFailure: async () => {
        if (!entry.sent) {
          await store.remove(paths);
        }
      },
    };
  }

  /** Undefined when the screen cannot be read: nothing later can then be told apart from it. */
  private async promptBaselineOf(entry: PendingAction, paneId: string): Promise<PromptBaseline | undefined> {
    try {
      return promptBaseline(await this.visibleScreen(entry, paneId, { readOnly: true }, undefined, "ansi"));
    } catch (error: unknown) {
      this.onDiagnostic("Could not read the pane before typing", safeErrorName(error));
      return undefined;
    }
  }

  private async resolvePromptDeliveryTarget(
    entry: PendingAction,
    payload: PromptInputActionPayload,
  ): Promise<Readonly<{ initialAgent: unknown; geminiSettingChecked: boolean }>> {
    const occupant = payload.expectedAgent !== undefined
      ? await this.verifyPromptTarget(entry, payload.paneId, payload.expectedAgent)
      : asOptionalRecord(await this.paneAgent(entry, payload.paneId, { readOnly: true }));
    const { geminiSettingChecked } = await this.verifyDeliveryTargetForAgent(
      entry, payload.paneId, occupant, payload.delivery!, payload.attachments !== undefined, false,
    );
    return { initialAgent: occupant, geminiSettingChecked };
  }

  private async verifyDeliveryTargetForAgent(
    entry: PendingAction,
    paneId: string,
    agent: unknown,
    way: PromptDeliveryWay,
    hasAttachments: boolean,
    geminiSettingChecked: boolean,
    pathImage?: true,
  ): Promise<Readonly<{ target?: PromptDeliveryTarget; geminiSettingChecked: boolean }>> {
    const kind = deliveryKindOfAgent(agent);
    const resolved = resolvePromptDelivery(kind, way, this.platform, hasAttachments);
    if (resolved.kind === "refused") {
      throw new ActionRefusalError("prompt-delivery-not-proven", resolved.reason);
    }
    if (asOptionalRecord(agent)?.agent_status === "blocked") {
      throw new ActionRefusalError("daemon-refused", "the agent is waiting for interactive input");
    }
    const atRest = isAgentAtRest(agent);
    if (atRest && pathImage !== true) {
      return { geminiSettingChecked };
    }
    let checked = geminiSettingChecked;
    if (kind === "gemini" && !atRest && !checked) {
      const setting = await this.readGeminiQueueSetting(entry, paneId);
      if (!setting.ok) throw new ActionRefusalError("prompt-delivery-setting-changed", setting.reason);
      checked = true;
    }
    return { target: { kind: kind!, spec: resolved.spec, initialAgent: agent, ...(pathImage ? { pathImage, geminiSettingChecked: checked } : {}) },
      geminiSettingChecked: checked };
  }

  private async pathImageDeliveryTarget(entry: PendingAction, payload: PromptInputActionPayload, agent: unknown): Promise<PromptDeliveryTarget | undefined> {
    const kind = deliveryKindOfAgent(agent);
    if (kind !== "codex" && kind !== "gemini") return undefined;
    const way = promptDeliveryDefault(kind);
    if (way === undefined) return undefined;
    // These agents receive paths as text, so the native photo delivery modes do not apply.
    return (await this.verifyDeliveryTargetForAgent(entry, payload.paneId, agent, way, false, false, true)).target;
  }

  private async preparedPromptTarget(entry: PendingAction, payload: PromptInputActionPayload, agent: unknown,
    preImageDelivery: Awaited<ReturnType<ActionExecutor["resolvePromptDeliveryTarget"]>> | undefined): Promise<PromptDeliveryTarget | undefined> {
    const hasImages = payload.attachments !== undefined;
    if (this.platform === "win32" && preImageDelivery !== undefined
      && (deliveryKindOfAgent(agent) === "codex" || deliveryKindOfAgent(preImageDelivery.initialAgent) === "codex")
      && !sameDeliveryOccupant(preImageDelivery.initialAgent, agent)) {
      throw new ActionRefusalError("not-found", "Agent session changed");
    }
    if (payload.delivery !== undefined) {
      return (await this.verifyDeliveryTargetForAgent(
        entry, payload.paneId, agent, payload.delivery, hasImages, preImageDelivery?.geminiSettingChecked ?? false,
      )).target;
    }
    return hasImages && payload.verifySubmission === true ? await this.pathImageDeliveryTarget(entry, payload, agent) : undefined;
  }

  private async executePromptOccupant(
    entry: PendingAction,
    payload: PromptInputActionPayload,
    hasImages: boolean,
  ): Promise<Record<string, unknown> | undefined> {
    if (payload.expectedAgent !== undefined || hasImages) {
      return await this.verifyPromptTarget(entry, payload.paneId, payload.expectedAgent);
    }
    return payload.delivery !== undefined
      ? asOptionalRecord(await this.paneAgent(entry, payload.paneId, { readOnly: true }))
      : undefined;
  }

  private async prepareExecutePromptGuard(
    entry: PendingAction,
    payload: PromptInputActionPayload,
    claudeImages: boolean,
  ): Promise<Readonly<{ transcriptMark?: number | undefined; firstBriefTarget?: ClaudeOccupant | undefined }>> {
    if (payload.requireIdleEmpty !== undefined) {
      return { transcriptMark: await this.refuseUnlessIdleAndEmpty(entry, payload.paneId, payload.requireIdleEmpty.claudeSessionId) };
    }
    if (payload.composerGuard === true && !claudeImages) {
      const first = this.platform === "win32" && payload.attachments === undefined ? payload.firstClaudeBrief : undefined;
      return { firstBriefTarget: await this.refuseUnlessComposerReady(entry, payload.paneId, first) };
    }
    return {};
  }

  private async executePrompt(entry: PendingAction, payload: PromptInputActionPayload): Promise<PromptActionResult> {
    if (payload.requireFailedTurn !== undefined) return await this.executeFailedTurnPrompt(entry, payload, payload.requireFailedTurn);
    if (isStrictSend(payload.requireIdleEmpty)) return await this.executeSessionCommand(entry, payload, payload.requireIdleEmpty!);
    const hasImages = payload.attachments !== undefined;
    const verifyImages = hasImages && payload.verifySubmission === true;
    // Check image-delivery eligibility before staging image files on disk.
    const preImageDelivery = hasImages && payload.delivery !== undefined
      ? await this.resolvePromptDeliveryTarget(entry, payload)
      : undefined;
    const images = !hasImages ? undefined : await this.writePromptImages(entry, payload);
    let verifyText = !hasImages && payload.verifySubmission === true && payload.delivery === undefined;
    let textBaseline = verifyText ? await this.textPromptBaseline(entry, payload.paneId) : undefined;
    let deliveryTarget: PromptDeliveryTarget | undefined;
    let prompted: Readonly<Record<string, unknown>>;
    let guard: Readonly<{ transcriptMark?: number | undefined; firstBriefTarget?: ClaudeOccupant | undefined }>;
    try {
      // Only await occupant or guard reads when requested so plain prompts write in the same turn.
      const agent = payload.expectedAgent !== undefined || hasImages || payload.delivery !== undefined
        ? await this.executePromptOccupant(entry, payload, hasImages)
        : undefined;
      if (payload.delivery !== undefined || verifyImages) {
        deliveryTarget = await this.preparedPromptTarget(entry, payload, agent, preImageDelivery);
      }
      const occupant = promptImageOccupant(payload, agent);
      const claudeImages = hasImages && classifyPaneAgent(agent) === "claude";
      guard = payload.requireIdleEmpty !== undefined || (payload.composerGuard === true && !claudeImages)
        ? await this.prepareExecutePromptGuard(entry, payload, claudeImages)
        : {};
      if (claudeImages) {
        const result = await this.executeClaudeImagePrompt(entry, payload, images!.result, occupant, deliveryTarget);
        return { ...result, ...markField(guard.transcriptMark) };
      }
      if (shouldVerifyPlainDeliveryFallback(verifyText, hasImages, payload.verifySubmission, deliveryTarget)) {
        verifyText = true;
        textBaseline = await this.textPromptBaseline(entry, payload.paneId);
      }
      prompted = await this.writeChatPrompt(entry, payload.paneId, payload.text, images?.paths, agent, deliveryTarget);
    } catch (error: unknown) {
      await images?.afterFailure();
      throw error;
    }
    if (guard.firstBriefTarget !== undefined && deliveryTarget === undefined) {
      await this.submitHeldFirstBrief(entry, guard.firstBriefTarget, payload.text, prompted.agent);
    }
    return await this.finalizeExecutePrompt(entry, payload, images?.result, prompted, verifyText, textBaseline, guard.transcriptMark);
  }

  private async writeChatPrompt(entry: PendingAction, paneId: string, text: string, imagePaths: readonly string[] | undefined,
    agent: Record<string, unknown> | undefined, deliveryTarget: PromptDeliveryTarget | undefined) {
    const target = text.startsWith("/") && this.codexSkills !== undefined
      ? agent ?? await this.codexPromptOccupant(entry, paneId) : undefined;
    const cwd = typeof target?.cwd === "string" ? target.cwd : undefined;
    const rewritten = deliveryKindOfAgent(target) === "codex"
      ? codexSkillPrompt(text, this.codexSkills?.(cwd) ?? [], "send") : text;
    const caption = deliveryTarget?.pathImage === true ? rewritten.replaceAll("\t", "    ") : rewritten;
    const delivered = imagePaths === undefined ? caption : attachmentPromptText(caption, imagePaths);
    return this.writePromptDelivery(entry, paneId, delivered, deliveryTarget);
  }

  private async codexPromptOccupant(entry: PendingAction, paneId: string): Promise<Record<string, unknown> | undefined> {
    try { return asOptionalRecord(await this.paneAgent(entry, paneId, { readOnly: true })); }
    catch (error) {
      this.onDiagnostic("Could not check the agent for a Codex skill send", error);
      return undefined;
    }
  }

  private async finalizeExecutePrompt(
    entry: PendingAction,
    payload: PromptInputActionPayload,
    imagesResult: PromptActionResult | undefined,
    prompted: Readonly<Record<string, unknown>>,
    verifyText: boolean,
    textBaseline: Readonly<{ occupant: ClaudeOccupant; turn: string | null }> | undefined,
    transcriptMark: number | undefined,
  ): Promise<PromptActionResult> {
    // A marked prompt carries its mark out on every way, or its proof has nowhere to read from.
    const mark = transcriptMark === undefined ? {} : { transcriptMark };
    const base = imagesResult ?? { accepted: true };
    if (prompted.submission === "confirmed" || prompted.submission === "held" || prompted.submission === "unconfirmed") {
      return { ...base, submission: prompted.submission, ...mark };
    }
    return verifyText
      ? { ...await this.textPromptResult(entry, payload.text, prompted.agent, textBaseline), ...mark }
      : { ...base, ...mark, ...(imagesResult !== undefined && payload.verifySubmission === true ? { submission: "unconfirmed" } : {}) };
  }

  private promptWriteHooks(entry: PendingAction, paneId: string, skipEmptyBoxCheck = false) {
    const checkGemini = this.unroutedGemini?.tracks(paneId) === true;
    const imageDraftKind = this.panesWithImageDrafts.get(paneId);
    const checkImages = imageDraftKind !== undefined && (imageDraftKind !== "claude" || this.imagePromptPanes.get(paneId) !== entry);
    const prompt = entry.request.action === "agent.prompt" ? entry.request.payload : undefined;
    const checkIdle = prompt?.requireIdleComposer === true;
    const hasDelivery = prompt?.delivery !== undefined;
    const checkLine = !skipEmptyBoxCheck
      && (hasDelivery || prompt?.inputLineCheck === true || prompt?.requireEmptyInputLine === true);
    const checkHeldCodex = !hasDelivery && this.windowsCodexDrafts.has(paneId);
    return checkGemini || checkImages || checkLine || checkIdle || checkHeldCodex ? { writeWithConnect: checkIdle, beforeWrite: async () => {
      if (checkHeldCodex) await this.checkHeldWindowsCodexDraft(entry, paneId);
      // Ahead of the held image draft, so text that stands there is shown with its rows.
      if (checkLine) await this.checkInputLine(entry, paneId);
      if (checkGemini) await this.requireRoutedGemini(entry, paneId, undefined, true);
      if (checkImages) await this.checkHeldImageDraft(entry, paneId);
      if (checkIdle) await this.checkIdleComposerBeforeWrite(entry, paneId, prompt.expectedAgent);
    } } : undefined;
  }

  private async checkHeldWindowsCodexDraft(entry: PendingAction, paneId: string): Promise<void> {
    const held = this.windowsCodexDrafts.get(paneId);
    if (held === undefined) return;
    const startedAt = this.clock();
    const deadline = Deadline.at(Math.min(startedAt + INPUT_LINE_CHECK_MS, entry.deadline.atMs - PROMPT_SUBMIT_REPLY_RESERVE_MS), this.clock);
    try {
      await this.readDeliveryScreenBeforeTyping(entry, paneId, startedAt, deadline, { initialAgent: held.agent });
    } catch (error: unknown) {
      if (!(error instanceof ActionRefusalError && error.code === "not-found")) throw error;
    }
    if (this.windowsCodexDrafts.get(paneId) === held) this.windowsCodexDrafts.delete(paneId);
  }

  private async checkIdleComposerBeforeWrite(entry: PendingAction, paneId: string, expected: PromptInputActionPayload["expectedAgent"]): Promise<void> {
    await this.resizesSettled(entry, paneId);
    const readAgent = () => this.readBeforePromptWrite(() => this.verifyPromptTarget(entry, paneId, expected));
    const agent = await readAgent();
    if (agent?.pane_id !== paneId || typeof agent.terminal_id !== "string") {
      throw new ActionRefusalError("not-found", "No agent occupies this pane");
    }
    const kind = supportedAgentKindFor(typeof agent.agent === "string" ? agent.agent : undefined);
    if (kind === undefined) throw new ActionRefusalError("unsupported-action", "Cannot check this agent's composer");
    if (agent.agent_status !== "idle" && agent.agent_status !== "done") throw new ActionRefusalError("busy", "The agent is not idle");
    await this.requireIdleComposerScreen(entry, paneId, kind);
    const current = await readAgent();
    if (current?.pane_id !== paneId || current.terminal_id !== agent.terminal_id || current.agent !== agent.agent
      || asOptionalRecord(current.agent_session)?.value !== asOptionalRecord(agent.agent_session)?.value) {
      throw new ActionRefusalError("not-found", "The agent changed while reading its composer");
    }
    if (current.agent_status !== "idle" && current.agent_status !== "done") throw new ActionRefusalError("busy", "The agent is not idle");
    await this.requireIdleComposerScreen(entry, paneId, kind);
  }

  private async requireIdleComposerScreen(entry: PendingAction, paneId: string, kind: SupportedAgentKind): Promise<void> {
    const screen = await this.readBeforePromptWrite(() => this.visibleScreen(entry, paneId, { readOnly: true }, undefined, "ansi"));
    const reading = idleComposerReading(kind, screen);
    entry.composerReads += 1;
    entry.composerReading = reading;
    if (reading !== "ready") {
      throw new ActionRefusalError(RETRY_SCREEN_REFUSALS.get(reading) ?? "prompt-composer-unconfirmed", `The composer reads ${reading}`);
    }
  }

  private writePromptDelivery(
    entry: PendingAction,
    paneId: string,
    text: string,
    deliveryTarget?: PromptDeliveryTarget,
    imagePrompt?: ClaudeImagePrompt,
  ): Promise<Readonly<Record<string, unknown>>> {
    return deliveryTarget !== undefined
      ? this.writeAgentPromptWithKeys(entry, paneId, text, deliveryTarget, imagePrompt)
      : this.writeAgentPrompt(entry, paneId, text);
  }

  private writeAgentPrompt(entry: PendingAction, paneId: string, text: string) {
    return this.requestDaemon(entry, "agent.prompt", { target: paneId, text }, "agent_prompted", undefined, this.promptWriteHooks(entry, paneId));
  }

  private async verifyDeliveryDraftReady(
    entry: PendingAction,
    paneId: string,
    delivery: PromptDeliveryTarget,
    text: string,
    imagePrompt: ClaudeImagePrompt | undefined,
    deadline: Deadline,
    checkAgent: boolean,
  ): Promise<DeliveryDraftCheck> {
    const stopped = () => deliveryDraftStopReason(entry, deadline);
    const beforeAgent = stopped();
    if (beforeAgent !== undefined) return { kind: "abort", reason: beforeAgent };
    let agent: unknown;
    let screen: string;
    try {
      if (checkAgent) {
        agent = await this.paneAgent(entry, paneId, { readOnly: true }, deadline);
        const hold = await this.checkDeliveryDraftOccupant(entry, paneId, delivery, agent, deadline);
        if (hold !== undefined) return hold;
      }
      screen = await this.visibleScreen(entry, paneId, { readOnly: true }, deadline, "ansi");
    } catch (error: unknown) {
      const herdrKind = error instanceof HerdrDaemonClientError ? error.kind : undefined;
      const reason = herdrKind === "deadline-exceeded" ? herdrKind
        : herdrKind === undefined && entry.abort.signal.aborted ? "aborted" : "herdr-error";
      return { kind: "abort", reason, herdrKind };
    }
    const afterScreen = stopped();
    if (afterScreen !== undefined) return { kind: "abort", reason: afterScreen };
    const hold = deliveryDraftHold(delivery, screen, text, imagePrompt, this.platform === "win32");
    return hold ?? { kind: isAgentAtRest(agent) ? "rest" : "ready" };
  }

  private async checkDeliveryDraftOccupant(entry: PendingAction, paneId: string, delivery: PromptDeliveryTarget,
    agent: unknown, deadline: Deadline): Promise<DeliveryDraftHold | undefined> {
    const stopped = deliveryDraftStopReason(entry, deadline);
    if (stopped !== undefined) return { kind: "abort", reason: stopped };
    if (!sameDeliveryOccupant(delivery.initialAgent, agent)) return { kind: "abort", reason: "occupant-changed" };
    if (asOptionalRecord(agent)?.agent_status === "blocked") return { kind: "abort", reason: "agent-blocked" };
    if (needsGeminiQueueCheck(delivery, agent) && !(await this.readGeminiQueueSetting(entry, paneId, deadline)).ok) {
      return { kind: "abort", reason: "queue-setting-changed" };
    }
    return undefined;
  }

  private logDeliveryDraftHold(stage: "wait" | "before-write", check: DeliveryDraftHold,
    startedAt: number, waitLimitMs: number, polls: number, stop?: DeliveryDraftStopReason): void {
    const { counts, herdrKind, reason } = check;
    this.onDiagnostic(`Pre-key delivery held stage=${stage} reason=${reason}`
      + (stop === undefined ? "" : ` stop=${stop}`)
      + (herdrKind === undefined ? "" : ` herdrKind=${herdrKind}`)
      + (counts === undefined ? "" : ` visibleRowCount=${counts.visibleRowCount} hiddenAbove=${counts.hiddenAbove} hiddenBelow=${counts.hiddenBelow}`)
      + ` polls=${polls} elapsedMs=${Math.round(this.clock() - startedAt)} waitLimitMs=${Math.round(waitLimitMs)}`);
  }

  private async waitForDeliveryDraftBeforeKey(
    entry: PendingAction,
    paneId: string,
    delivery: PromptDeliveryTarget,
    text: string,
    imagePrompt?: ClaudeImagePrompt,
  ): Promise<"ready" | "rest" | "abort"> {
    const ceilingMs = delivery.kind === "codex"
      ? Math.min(PROMPT_DELIVERY_PASTE_WAIT_MS, Math.max(2_000, stripControlsForPaste(text).length * 4))
      : delivery.kind === "gemini" ? GEMINI_PRE_KEY_WAIT_MS : 2_000;
    const startedAt = this.clock();
    const reserveMs = PROMPT_SUBMIT_REPLY_RESERVE_MS + (delivery.kind === "gemini" ? INPUT_LINE_CHECK_MS : 0);
    const waitLimitMs = Math.min(ceilingMs, Math.max(0, entry.deadline.atMs - startedAt - reserveMs));
    const deadline = Deadline.at(startedAt + waitLimitMs, this.clock);
    for (let polls = 1; ; polls += 1) {
      const check = await this.verifyDeliveryDraftReady(entry, paneId, delivery, text, imagePrompt, deadline, polls === 1);
      if (!("reason" in check)) return check.kind;
      const stop = deliveryDraftStopReason(entry, deadline)
        ?? (deadline.remainingMs() <= COMPOSER_REREAD_INTERVAL_MS ? "deadline-exceeded" : undefined);
      if (check.kind === "abort" || stop !== undefined) {
        this.logDeliveryDraftHold("wait", check, startedAt, waitLimitMs, polls, check.kind === "wait" ? stop : undefined);
        return "abort";
      }
      await this.pause(COMPOSER_REREAD_INTERVAL_MS, entry.abort.signal);
    }
  }

  private async confirmDeliveryPostKey(
    entry: PendingAction,
    paneId: string,
    delivery: PromptDeliveryTarget,
    text: string,
    imagePrompt?: ClaudeImagePrompt,
  ): Promise<Readonly<{ agent: unknown; submission: PromptSubmission }>> {
    const checkDelaysMs = [100, 200, 400] as const;
    const nowMs = this.clock();
    const replyCutoffMs = entry.deadline.atMs - PROMPT_SUBMIT_REPLY_RESERVE_MS;
    const readAtOnce = replyCutoffMs - nowMs <= checkDelaysMs[0];
    const deadline = readAtOnce ? entry.deadline
      : Deadline.at(Math.min(nowMs + TEXT_PROMPT_VERIFY_LIMIT_MS, replyCutoffMs), this.clock);
    let lastState: PromptLineState = "unclear";
    let latestAgent: unknown;
    let readsCompleted = 0;
    for (const delayMs of readAtOnce ? [0] : checkDelaysMs) {
      if (deadline.remainingMs() <= delayMs) break;
      if (delayMs > 0) {
        await this.pause(delayMs, entry.abort.signal);
      }
      try {
        latestAgent = await this.paneAgent(entry, paneId, { readOnly: true }, deadline);
        if (!sameDeliveryOccupant(delivery.initialAgent, latestAgent)) {
          return { agent: latestAgent, submission: "unconfirmed" };
        }
        const screen = await this.visibleScreen(entry, paneId, { readOnly: true }, deadline, "ansi");
        lastState = promptStandsInLine(delivery.kind, screen, text, imagePrompt,
          { allowScrolledSuffix: delivery.kind === "gemini", pathImage: delivery.pathImage === true,
            allowCodexPartialPaste: this.platform === "win32" });
        readsCompleted += 1;
        if (lastState === "empty") {
          if (imagePrompt !== undefined || delivery.pathImage === true) this.panesWithImageDrafts.delete(paneId);
          return { agent: latestAgent, submission: "confirmed" };
        }
      } catch (error: unknown) {
        this.onDiagnostic("Could not read input line after delivery key", safeErrorName(error));
        return { agent: latestAgent, submission: "unconfirmed" };
      }
    }
    return {
      agent: latestAgent,
      submission: !readAtOnce && readsCompleted === checkDelaysMs.length && lastState === "held" ? "held" : "unconfirmed",
    };
  }

  private async writeAgentPromptWithKeys(
    entry: PendingAction,
    paneId: string,
    text: string,
    target: PromptDeliveryTarget,
    imagePrompt?: ClaudeImagePrompt,
  ): Promise<Readonly<{ agent: unknown; submission: PromptSubmission }>> {
    const hooks = this.promptWriteHooks(entry, paneId, true);
    const windowsCodex = target.kind === "codex" && this.platform === "win32";
    const trackedDraft = { agent: target.initialAgent };
    const checkBeforePaste = target.kind === "gemini" || target.pathImage === true || (windowsCodex
      && entry.request.action === "agent.prompt" && entry.request.payload.attachments !== undefined);
    const onWritten = () => {
      if (target.pathImage === true) this.panesWithImageDrafts.set(paneId, target.kind);
      if (windowsCodex) this.windowsCodexDrafts.set(paneId, trackedDraft);
    };
    let delivery = target;
    if (!checkBeforePaste && imagePrompt === undefined) await this.checkInputLine(entry, paneId);
    await this.requestDaemon(entry, "pane.send_text", { pane_id: paneId, text: wrapBracketedPaste(text) }, "ok", undefined,
      checkBeforePaste ? {
        onWritten,
        beforeWrite: async () => {
          await hooks?.beforeWrite();
          // A draft can prove this paste only if the same agent had an empty composer before it.
          const startedAt = this.clock();
          const replyCutoffMs = entry.deadline.atMs - PROMPT_SUBMIT_REPLY_RESERVE_MS;
          const deadline = Deadline.at(Math.min(startedAt + INPUT_LINE_CHECK_MS, replyCutoffMs), this.clock);
          const { agent } = await this.readDeliveryScreenBeforeTyping(entry, paneId, startedAt, deadline, target);
          delivery = { ...target, initialAgent: agent };
        },
      } : windowsCodex ? { ...hooks, onWritten } : hooks);
    const draftState = await this.waitForDeliveryDraftBeforeKey(entry, paneId, delivery, text, imagePrompt);
    if (draftState === "abort") {
      return { agent: undefined, submission: "held" };
    }
    const result = await this.sendDeliveryKeys(entry, paneId, delivery, text, imagePrompt, windowsCodex);
    if (result.submission === "confirmed" && this.windowsCodexDrafts.get(paneId) === trackedDraft) {
      this.windowsCodexDrafts.delete(paneId);
    }
    return result;
  }

  private async sendDeliveryKeys(entry: PendingAction, paneId: string, delivery: PromptDeliveryTarget, text: string,
    imagePrompt: ClaudeImagePrompt | undefined, windowsCodex: boolean): Promise<Readonly<{ agent: unknown; submission: PromptSubmission }>> {
    const replyCutoffMs = entry.deadline.atMs - PROMPT_SUBMIT_REPLY_RESERVE_MS;
    const keyParams = { pane_id: paneId, keys: [...delivery.spec.keys] };
    const keyDeadline = delivery.kind === "gemini" ? Deadline.at(replyCutoffMs, this.clock) : undefined;
    try {
      await this.requestDaemon(entry, "pane.send_keys", keyParams, "ok", keyDeadline, {
        beforeWrite: async () => {
          const startedAt = this.clock();
          const waitLimitMs = Math.max(0, Math.min(INPUT_LINE_CHECK_MS, replyCutoffMs - startedAt));
          const deadline = Deadline.at(startedAt + waitLimitMs, this.clock);
          const check = await this.verifyDeliveryDraftReady(entry, paneId, delivery, text, imagePrompt, deadline, true);
          if ("reason" in check) {
            this.logDeliveryDraftHold("before-write", check, startedAt, waitLimitMs, 1);
            throw new DeliveryKeyHoldError();
          }
          const enter = check.kind === "rest" || delivery.spec.submit === "enter";
          // Right flushes Codex's Windows paste burst before Enter can join it.
          keyParams.keys = windowsCodex && enter ? ["right", "enter"]
            : check.kind === "rest" ? ["enter"] : [...delivery.spec.keys];
        },
      });
    } catch (error: unknown) {
      if (error instanceof DeliveryKeyHoldError) {
        return { agent: undefined, submission: "held" };
      }
      // Held only when the key was certainly refused; lost or ambiguous sends may have submitted.
      this.onDiagnostic("Could not send delivery key after typing prompt", safeErrorName(error));
      const unsent = failureDisposition("pane.keys", error).kind === "refused";
      return { agent: undefined, submission: unsent ? "held" : "unconfirmed" };
    }
    return await this.confirmDeliveryPostKey(entry, paneId, delivery, text, imagePrompt);
  }

  private async readSettingsRecord(path: string, required: boolean): Promise<Record<string, unknown> | "error" | undefined> {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error: unknown) {
      if ((error as { code?: string }).code === "ENOENT" && !required) return undefined;
      this.onDiagnostic("Could not read Gemini settings file", safeErrorName(error));
      return "error";
    }
    const parsed = parseJsonObject(raw, (error) => this.onDiagnostic("Could not parse Gemini settings file", safeErrorName(error)));
    return parsed ?? "error";
  }

  private geminiSettingsSources(processInfo: unknown): ReadonlyArray<Readonly<{ object?: Record<string, unknown>; path?: string; required: boolean }>> | "error" {
    const pathOps = this.platform === "win32" ? win32 : posix;
    const argv = harnessArgv(processInfo);
    if (argv === undefined) return "error";
    const settingsArg = flagValues(argv, ["--settings"]).at(-1);
    const inlineRaw = settingsArg !== undefined && settingsArg.trimStart().startsWith("{") ? settingsArg : undefined;
    const inlineObject = inlineRaw === undefined
      ? undefined
      : parseJsonObject(inlineRaw, (error) => this.onDiagnostic("Could not parse inline Gemini settings", safeErrorName(error)));
    if (inlineRaw !== undefined && inlineObject === undefined) return "error";
    const fileArg = settingsFilePath(argv);
    const cwd = harnessCwd(processInfo, this.platform);
    let paneSettingsPath: string | undefined;
    if (fileArg !== undefined) {
      if (pathOps.isAbsolute(fileArg)) paneSettingsPath = fileArg;
      else if (cwd !== undefined) paneSettingsPath = pathOps.resolve(cwd, fileArg);
      else return "error";
    }
    const geminiHome = this.geminiHome
      ?? join(this.environment.USERPROFILE ?? this.environment.HOME ?? homedir(), DEFAULT_GEMINI_HOME_RELATIVE_PATH);
    return [
      ...(inlineObject === undefined ? [] : [{ object: inlineObject, required: false }]),
      ...(paneSettingsPath === undefined ? [] : [{ path: paneSettingsPath, required: true }]),
      { path: join(geminiHome, "settings.json"), required: false },
    ];
  }

  private async readGeminiQueueSetting(
    entry: PendingAction,
    paneId: string,
    deadline?: Deadline,
  ): Promise<Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }>> {
    let processInfo: unknown;
    try {
      processInfo = (await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId }, "pane_process_info", deadline, { readOnly: true })).process_info;
    } catch (error: unknown) {
      this.onDiagnostic("Could not read Gemini pane process info", safeErrorName(error));
      return { ok: false, reason: "Gemini Queued Messages setting could not be read" };
    }
    const sources = this.geminiSettingsSources(processInfo);
    if (sources === "error") return { ok: false, reason: "Gemini Queued Messages setting could not be read" };
    for (const source of sources) {
      const record = source.object ?? await this.readSettingsRecord(source.path!, source.required);
      if (record === "error") return { ok: false, reason: "Gemini Queued Messages setting could not be read" };
      if (record === undefined) continue;
      const verdict = geminiQueuedMessagesVerdict(record);
      if (verdict !== undefined) return verdict;
    }
    return { ok: true };
  }

  /**
   * With `delivery`, reads strictly until ready and empty (refuses blocked, draft, unclear, or unreadable).
   * Without `delivery`, unclear or failed reads let the message go.
   */
  private checkInputLine(entry: PendingAction, paneId: string): Promise<string | undefined> {
    entry.inputLineCheck ??= this.readInputLineBeforeTyping(entry, paneId);
    return entry.inputLineCheck;
  }

  private async readInputLineBeforeTyping(entry: PendingAction, paneId: string): Promise<string | undefined> {
    const startedAt = this.clock();
    const deadline = Deadline.at(Math.min(startedAt + INPUT_LINE_CHECK_MS, entry.deadline.atMs - PROMPT_SUBMIT_REPLY_RESERVE_MS), this.clock);
    if (entry.request.action === "agent.prompt" && entry.request.payload.requireEmptyInputLine === true) {
      return await this.readStrictInputLineBeforeTyping(entry, paneId, deadline);
    }
    if (entry.request.action === "agent.prompt" && entry.request.payload.delivery !== undefined) {
      return (await this.readDeliveryScreenBeforeTyping(entry, paneId, startedAt, deadline)).screen;
    }
    // agy shows a question with Yes selected, so a guarded prompt to it is read as strictly as a delivery.
    const guarded = entry.request.action === "agent.prompt" && entry.request.payload.composerGuard === true;
    // Once the guard has read agy, a later read that fails must not let the text go in unread.
    if (guarded && entry.guardedGemini === true) return (await this.readDeliveryScreenBeforeTyping(entry, paneId, startedAt, deadline)).screen;
    let agy = false;
    let screen: string | undefined;
    let line: InputLineReading = { state: "unclear" };
    let outcome: string = "failed";
    let lineKind: PromptDeliveryAgentKind | undefined;
    try {
      const agent = await this.paneAgent(entry, paneId, { readOnly: true }, deadline);
      agy = guarded && deliveryKindOfAgent(agent) === "gemini";
      if (agy) return (await this.readDeliveryScreenBeforeTyping(entry, paneId, startedAt, deadline)).screen;
      lineKind = classifyPaneAgent(agent) === "unverified" ? undefined : deliveryKindOfAgent(agent);
      if (deadline.expired() || lineKind === undefined) return undefined;
      for (;;) {
        screen = await this.visibleScreen(entry, paneId, { readOnly: true }, deadline, "ansi");
        entry.composerReads += 1;
        line = readAgentInputLine(lineKind, screen);
        if (line.state !== "unclear" || deadline.remainingMs() <= COMPOSER_REREAD_INTERVAL_MS) break;
        await this.pause(COMPOSER_REREAD_INTERVAL_MS, entry.abort.signal);
      }
      outcome = line.state;
    } catch (error: unknown) {
      if (agy) throw error;
      this.onDiagnostic("Could not read the input line before typing", safeErrorName(error));
    }
    this.logInputLineCheck(entry.request.requestId, outcome, this.clock() - startedAt);
    if (line.state !== "text") return screen;
    entry.composerReading = "draft";
    throw new InputLineRefusalError(line.rows, lineKind !== "codex");
  }

  private async readStrictInputLineBeforeTyping(entry: PendingAction, paneId: string, deadline: Deadline): Promise<string> {
    const agent = asOptionalRecord(await this.paneAgent(entry, paneId, { readOnly: true }, deadline));
    const kind = supportedAgentKindFor(typeof agent?.agent === "string" ? agent.agent : undefined);
    const screen = await this.visibleScreen(entry, paneId, { readOnly: true }, deadline, "ansi");
    const line = readStrictInputLine(kind, screen);
    if (line.state === "text") throw new InputLineRefusalError(line.rows, false);
    if (line.state !== "empty" || agent?.agent_status === "blocked" || deadline.expired()) {
      throw new ActionRefusalError("prompt-composer-unconfirmed", "no empty input line was recognised");
    }
    return screen;
  }

  private async readDeliveryScreenBeforeTyping(entry: PendingAction, paneId: string, startedAt: number, deadline: Deadline,
    delivery?: Pick<PromptDeliveryTarget, "initialAgent">): Promise<Readonly<{ screen: string; agent: unknown }>> {
    let agent: unknown;
    let screen: string | undefined;
    let lineKind: PromptDeliveryAgentKind | undefined;
    let reading: { state: "empty" | "blocked" | "unclear" } | { state: "draft"; rows: readonly string[] } = { state: "unclear" };
    let outcome: string = "failed";
    try {
      if (delivery !== undefined && deadline.expired()) {
        throw new ActionRefusalError("prompt-pane-unread", "the pane could not be read before typing");
      }
      agent = await this.paneAgent(entry, paneId, { readOnly: true }, deadline);
      if (deadline.expired()) throw new ActionRefusalError("prompt-pane-unread", "the pane could not be read before typing");
      if (delivery !== undefined && !sameDeliveryOccupant(delivery.initialAgent, agent)) {
        throw new ActionRefusalError("not-found", "Agent session changed");
      }
      lineKind = deliveryKindOfAgent(agent);
      if (lineKind === undefined) throw new ActionRefusalError("prompt-delivery-not-proven", "Delivery is not proven for this agent");
      if (asOptionalRecord(agent)?.agent_status === "blocked") {
        outcome = "blocked";
        throw new ActionRefusalError("daemon-refused", "the agent is waiting for interactive input");
      }
      for (;;) {
        screen = await this.visibleScreen(entry, paneId, { readOnly: true }, deadline, "ansi");
        entry.composerReads += 1;
        reading = readDeliveryScreen(lineKind, screen);
        if (reading.state !== "unclear" || deadline.remainingMs() <= COMPOSER_REREAD_INTERVAL_MS) break;
        await this.pause(COMPOSER_REREAD_INTERVAL_MS, entry.abort.signal);
      }
      outcome = reading.state;
    } catch (error: unknown) {
      this.logInputLineCheck(entry.request.requestId, outcome, this.clock() - startedAt);
      if (error instanceof ActionRefusalError) throw error;
      this.onDiagnostic("Could not read the input line before typing", safeErrorName(error));
      throw new ActionRefusalError("prompt-pane-unread", "the pane could not be read before typing");
    }
    this.logInputLineCheck(entry.request.requestId, outcome, this.clock() - startedAt);
    if (reading.state === "blocked") throw new ActionRefusalError("prompt-menu-open", "a menu or question is open");
    if (reading.state === "draft") {
      entry.composerReading = "draft";
      throw new InputLineRefusalError(reading.rows, lineKind === "claude" || lineKind === "gemini");
    }
    if (reading.state !== "empty" || screen === undefined || (delivery !== undefined && deadline.expired())) {
      throw new ActionRefusalError("prompt-composer-unconfirmed", "no ready input line was recognised");
    }
    return { screen, agent };
  }

  private logInputLineCheck(requestId: string, outcome: string, elapsedMs: number): void {
    this.onDiagnostic(`${this.wallClock().toISOString()} agent.prompt input-line request=${loggableId(requestId)} outcome=${outcome} elapsedMs=${String(Math.max(0, Math.round(elapsedMs)))}`);
  }

  private async checkHeldImageDraft(entry: PendingAction, paneId: string): Promise<void> {
    const heldKind = this.panesWithImageDrafts.get(paneId);
    if (heldKind === undefined) return;
    const agent = await this.paneAgent(entry, paneId, { readOnly: true });
    const currentKind = deliveryKindOfAgent(agent);
    if (currentKind !== heldKind && classifyPaneAgent(agent) !== "unverified") {
      this.panesWithImageDrafts.delete(paneId);
      return;
    }
    if (heldKind === "claude") {
      this.refuseHeldImageDraft(paneId, await this.promptBaselineOf(entry, paneId));
      return;
    }
    const screen = await this.visibleScreen(entry, paneId, { readOnly: true }, undefined, "ansi");
    this.refuseHeldImageDraft(paneId, readDeliveryScreen(heldKind, screen).state === "empty" ? "empty" : undefined);
  }

  private refuseHeldImageDraft(paneId: string, baseline: PromptBaseline | "empty" | undefined): void {
    if (!this.panesWithImageDrafts.has(paneId)) return;
    if (baseline !== "empty" && (baseline?.composerReading !== "ready" || baseline.composerHasImages || baseline.imagePasting)) {
      throw new ActionRefusalError("prompt-image-draft-held", "Images are still in the input line");
    }
    this.panesWithImageDrafts.delete(paneId);
  }

  private async executeClaudeImagePrompt(entry: PendingAction, payload: PromptInputActionPayload, result: PromptActionResult,
    occupant: ClaudeOccupant | undefined,
    deliveryTarget?: PromptDeliveryTarget): Promise<PromptActionResult> {
    const { paneId } = payload;
    await this.resizesSettled(entry, paneId);
    const screen = deliveryTarget !== undefined || payload.inputLineCheck === true
      ? await this.checkInputLine(entry, paneId)
      : undefined;
    const baseline = screen === undefined ? await this.promptBaselineOf(entry, paneId) : promptBaseline(screen);
    this.refuseHeldImageDraft(paneId, baseline);
    if (occupant === undefined || baseline?.composerEmpty !== true) throw new ActionRefusalError(baseline?.composerReading === "menu" ? "prompt-menu-open" : "prompt-composer-unconfirmed", "Claude input line is unavailable");
    const imagePaths = result.attachmentPaths ?? [];
    const imageNumbers = await this.pasteClaudeImages(entry, occupant, imagePaths, baseline);
    if (imageNumbers === undefined) return { ...result, submission: "held" };
    const text = [payload.text, imagePaths.map(() => ATTACHMENT_LINE_PREFIX).join("\n")].filter(Boolean).join("\n\n");
    const imagePrompt: ClaudeImagePrompt = { text: payload.text, imagePaths, imageNumbers };
    let prompted: Readonly<Record<string, unknown>>;
    try {
      prompted = deliveryTarget !== undefined
        ? await this.writePromptDelivery(entry, paneId, text, deliveryTarget, imagePrompt)
        : await this.writeAgentPrompt(entry, paneId, text);
    } catch (error: unknown) {
      if (failureDisposition("agent.prompt", error).kind !== "refused") throw error;
      if (!await this.clearClaudeImageDraft(entry, occupant)) return { ...result, submission: "held" };
      entry.sent = false;
      throw error;
    }
    if (deliveryTarget !== undefined) {
      const submission = prompted.submission;
      return submission === "confirmed" || submission === "held" || submission === "unconfirmed"
        ? { ...result, submission }
        : result;
    }
    const submission = sameClaudeOccupant(prompted.agent, occupant)
      ? await this.confirmClaudeImagePrompt(entry, paneId, occupant, baseline, imagePrompt)
      : "unconfirmed";
    if (submission === "confirmed") this.panesWithImageDrafts.delete(paneId);
    return { ...result, submission };
  }

  private async pasteClaudeImages(entry: PendingAction, occupant: ClaudeOccupant, paths: readonly string[], baseline: PromptBaseline): Promise<readonly number[] | undefined> {
    const { paneId } = occupant;
    if (entry.deadline.remainingMs() < (paths.length + 1) * CLAUDE_IMAGE_STAGE_MS + CLAUDE_IMAGE_SUBMIT_RESERVE_MS) {
      throw new ActionRefusalError("attachment-paste-failed", "Too little time to paste every image");
    }
    let numbers: readonly number[] = [];
    let waitingForMarker = false;
    const stageCutoff = Deadline.at(entry.deadline.atMs - CLAUDE_IMAGE_SUBMIT_RESERVE_MS - CLAUDE_IMAGE_STAGE_MS, this.clock);
    try {
      // Claude reads pasted paths asynchronously, so wait for each image to keep their order.
      for (const path of paths) {
        const deadline = Deadline.after(CLAUDE_IMAGE_STAGE_MS, this.clock).earliest(stageCutoff);
        await this.requestDaemon(entry, "pane.send_text", { pane_id: paneId, text: `\u001b[200~${path}\u001b[201~` }, "ok", deadline,
          { onWritten: () => { waitingForMarker = true; this.panesWithImageDrafts.set(paneId, "claude"); } });
        numbers = await this.waitForClaudeImageDraft(entry, paneId, baseline, numbers, deadline);
        waitingForMarker = false;
      }
      return numbers;
    } catch (error) {
      this.onDiagnostic("Claude image paste stopped", safeErrorName(error));
      if (entry.sent && (!await this.clearClaudeImageDraft(entry, occupant, waitingForMarker) || waitingForMarker)) return undefined;
      entry.sent = false;
      throw new ActionRefusalError("attachment-paste-failed", "Image message was not submitted");
    }
  }

  private async waitForClaudeImageDraft(entry: PendingAction, paneId: string, baseline: PromptBaseline,
    previous: readonly number[], deadline: Deadline): Promise<readonly number[]> {
    for (;;) {
      const screen = await this.visibleScreen(entry, paneId, { readOnly: true }, deadline);
      if (readComposer(screen) === "menu") break;
      const numbers = imageDraftNumbers(screen, baseline, previous);
      if (numbers !== undefined) return numbers;
      if (deadline.remainingMs() <= COMPOSER_REREAD_INTERVAL_MS) break;
      await this.pause(COMPOSER_REREAD_INTERVAL_MS, entry.abort.signal);
    }
    throw new Error("Claude did not show the pasted image");
  }

  private async clearClaudeImageDraft(entry: PendingAction, occupant: ClaudeOccupant, pendingImage = false): Promise<boolean> {
    const { paneId } = occupant;
    try {
      const maxClears = 3;
      for (let clears = 0; clears <= maxClears; clears += 1) {
        if (!sameClaudeOccupant(await this.paneAgent(entry, paneId, { readOnly: true }), occupant)) return false;
        const screen = await this.promptBaselineOf(entry, paneId);
        if (screen?.composerEmpty && (!pendingImage || clears > 0)) {
          if (!pendingImage) this.panesWithImageDrafts.delete(paneId);
          return true;
        }
        if (screen?.composerReading !== "ready" || clears === maxClears
          || entry.deadline.remainingMs() <= COMPOSER_REREAD_INTERVAL_MS + PROMPT_SUBMIT_REPLY_RESERVE_MS) return false;
        await this.requestDaemon(entry, "pane.send_keys", { pane_id: paneId, keys: ["ctrl+u"] }, "ok");
        await this.pause(COMPOSER_REREAD_INTERVAL_MS, entry.abort.signal);
      }
      return false;
    } catch (error) {
      this.onDiagnostic("Claude image draft could not be cleared", safeErrorName(error));
      return false;
    }
  }

  private async executeSessionCommand(
    entry: PendingAction, payload: PromptInputActionPayload, required: NonNullable<PromptInputActionPayload["requireIdleEmpty"]>,
  ): Promise<PromptActionResult> {
    const { paneId, text, expectedAgent } = payload;
    const { claudeSessionId: sessionId, sessionCommand, handoffAsk, compact } = required;
    const fits = handoffAsk === true ? sessionCommand !== true && compact === undefined
      : compact === undefined ? isSessionCommandText(text) : sessionCommand === true && text === "/compact";
    if (expectedAgent?.sessionId !== sessionId || !fits) {
      throw new ActionRefusalError("invalid-payload", "Invalid session command");
    }
    const model = handoffAsk === true ? undefined : modelSwitchTarget(text);
    if (model !== undefined) return await this.executeModelSwitch(entry, paneId, sessionId, expectedAgent.terminalId, model);
    const marked = handoffAsk === true || compact !== undefined;
    let mark: number | undefined;
    await this.requestDaemon(entry, "agent.prompt", { target: paneId, text }, "agent_prompted", undefined, {
      writeWithConnect: true,
      beforeWrite: async () => {
        if (compact?.confirmed !== undefined) await this.refuseUnlessConfirmed(entry, sessionId, compact.confirmed);
        if (marked) mark = await this.sendMark(sessionId, handoffAsk === true || compact?.confirmed !== undefined);
        // The screen is read last, so nothing stands between the empty box and the write.
        await this.refuseUnlessIdleAndEmpty(entry, paneId, sessionId, expectedAgent.terminalId);
      },
    });
    if (handoffAsk === true) return { accepted: true, ...markField(mark) };
    try {
      // Claude lists the command's matches until Enter lands; only a menu that outlasts this wait is one.
      const listDeadline = Deadline.after(Math.min(2_000, entry.deadline.remainingMs()), this.clock);
      for (;;) {
        const screen = await this.visibleScreen(entry, paneId, { readOnly: true }, listDeadline);
        if (readComposer(screen) !== "menu") return { accepted: true, sessionCommand: "delivered", ...markField(mark) };
        if (listDeadline.remainingMs() <= COMPOSER_REREAD_INTERVAL_MS + PROMPT_SUBMIT_REPLY_RESERVE_MS
          || entry.abort.signal.aborted) return { accepted: true, sessionCommand: "menu-open", ...markField(mark) };
        await this.pause(COMPOSER_REREAD_INTERVAL_MS, entry.abort.signal);
      }
    } catch (error: unknown) {
      this.onDiagnostic("Could not read pane after session command", error);
      return { accepted: true, sessionCommand: "unknown", ...markField(mark) };
    }
  }

  /** Only "Compact anyway" goes on without a mark; every other strict send reads from it. */
  private async sendMark(sessionId: string, needed: boolean): Promise<number | undefined> {
    try {
      return await this.commandProof?.mark(sessionId);
    } catch (error: unknown) {
      this.onDiagnostic("Could not mark the conversation before a send", error);
      if (needed) throw new ActionRefusalError("handoff-unreadable", "the conversation cannot be opened");
      return undefined;
    }
  }

  /** A conversation that cannot be opened or read is "unreadable", which a caller asks again. */
  private async compactState(entry: PendingAction, sessionId: string, from: number, pressId?: string): Promise<AgentCompactProof> {
    try {
      return await this.commandProof!.compact(sessionId, from, pressId, entry.abort.signal);
    } catch (error: unknown) {
      if (entry.abort.signal.aborted) throw error;
      this.onDiagnostic("Could not read the conversation for a compaction proof", error);
      return { state: "unreadable" };
    }
  }

  /** Refuses a `/compact` whose press is not confirmed by the conversation as it stands now. */
  private async refuseUnlessConfirmed(
    entry: PendingAction, sessionId: string, { pressId, from }: Readonly<{ pressId: string; from: number }>,
  ): Promise<void> {
    const { state } = await this.compactState(entry, sessionId, from, pressId);
    if (state !== "confirmed") {
      const [code, why] = COMPACT_PROOF_REFUSALS[state];
      throw new ActionRefusalError(code, why);
    }
  }

  private async executeModelSwitch(
    entry: PendingAction, paneId: string, sessionId: string, terminalId: string | undefined, model: string,
  ): Promise<PromptActionResult> {
    // The agent is idle now, so a question asked at once afterwards is already after the switch.
    const calledAt = Date.now();
    const result = await switchModel({ sessionId, terminalId, model }, {
      agent: async () => await this.paneAgent(entry, paneId, { readOnly: true }),
      read: async () => await this.visibleScreen(entry, paneId, { readOnly: true }),
      codexInputLine: async () => readDeliveryScreen("codex", await this.visibleScreen(entry, paneId, { readOnly: true }, undefined, "ansi")),
      resizesSettled: async () => await this.resizesSettled(entry, paneId),
      claudeGuard: async () => { await this.refuseUnlessIdleAndEmpty(entry, paneId, sessionId, terminalId); },
      prompt: async (text, beforeWrite) => {
        await this.requestDaemon(entry, "agent.prompt", { target: paneId, text }, "agent_prompted", undefined, { writeWithConnect: true, beforeWrite });
      },
      claudeInputEmpty: async () => (await this.inputLineOf(entry, paneId, "claude")).state === "empty",
      write: async (method, params) => {
        await this.requestDaemon(entry, method, { pane_id: paneId, ...params }, "ok", undefined, {
          writeWithConnect: true,
          beforeWrite: async () => {
            if (terminalId !== undefined) await this.requireExpectedTerminal(entry, paneId, terminalId, true);
          },
        });
      },
      mayChoose: () => entry.deadline.remainingMs() > MODEL_MENU_CLOSE_RESERVE_MS,
      argv: async () => {
        const reply = await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId }, "pane_process_info", undefined, { readOnly: true });
        return harnessArgv(reply.process_info) ?? [];
      },
      pause: async (closing) => {
        const reserve = closing ? COMPOSER_REREAD_INTERVAL_MS + PROMPT_SUBMIT_REPLY_RESERVE_MS : MODEL_MENU_CLOSE_RESERVE_MS;
        if (entry.deadline.remainingMs() <= reserve) return false;
        await this.pause(COMPOSER_REREAD_INTERVAL_MS, entry.abort.signal);
        return true;
      },
      refuseDraft: (rows) => { throw new InputLineRefusalError(rows); },
      refuse: (code, why) => { throw new ActionRefusalError(code, why); },
      // A profile start of Codex has a home of its own, where its default model is kept.
      defaultModel: async (kind) => {
        const stored = kind === "codex" ? await this.identities?.read() : undefined;
        const profile = stored?.kind === "ok" && [...stored.records.values()]
          .some((record) => record.codexProfileDigest !== undefined && record.tuple.kind === "id" && record.tuple.value === sessionId);
        return profile ? undefined : await this.defaultModel(kind, sessionId);
      },
      onDiagnostic: (message, error) => this.onDiagnostic(message, error),
    });
    if (result.sessionCommand === "delivered" || result.sessionCommand === "default-changed" || result.sessionCommand === "default-unchecked") {
      // By terminal, which a pane moved in the middle of a switch keeps.
      this.onModelSwitch?.(terminalId ?? paneId, sessionId, calledAt);
    }
    return result;
  }

  private async executeFailedTurnPrompt(
    entry: PendingAction, { paneId, text }: PromptInputActionPayload, failed: NonNullable<PromptInputActionPayload["requireFailedTurn"]>,
  ): Promise<PromptActionResult> {
    await this.requestDaemon(entry, "agent.prompt", { target: paneId, text }, "agent_prompted", undefined, {
      writeWithConnect: true,
      beforeWrite: async () => { await this.refuseUnlessFailedTurnStands(entry, paneId, failed); },
    });
    return { accepted: true };
  }

  /**
   * The strict form of the composer guard: the named Claude session, idle, over an empty box, read once
   * right before the send. Returns where its transcript ends.
   */
  private async refuseUnlessIdleAndEmpty(entry: PendingAction, paneId: string, sessionId: string, terminalId?: string): Promise<number | undefined> {
    const refuse = (reading: string, why: string, code: UplinkRefusalCode = "prompt-composer-unconfirmed"): never => {
      entry.composerReading = reading;
      throw new ActionRefusalError(reading === "menu" ? "prompt-menu-open" : code, why);
    };
    if (this.commandProof === undefined) refuse("unsupported", "this connector cannot check an idle empty composer");
    await this.resizesSettled(entry, paneId);
    const agent = await this.paneAgent(entry, paneId, { readOnly: true });
    const kind = classifyPaneAgent(agent);
    if (kind === "other" && terminalId !== undefined) refuse("not-claude", "Not supported", "unsupported-action");
    if (kind !== "claude" || !sameClaudeOccupant(agent, { paneId, sessionId, ...(terminalId === undefined ? {} : { terminalId }) })) {
      refuse("not-claude", "the pane does not hold that Claude session", terminalId === undefined ? undefined : "not-found");
    }
    const status = asOptionalRecord(agent)?.agent_status;
    const idle = status === "idle" || status === "done";
    if (!idle && terminalId === undefined) refuse("busy", "the agent is not idle");
    const mark = terminalId === undefined ? await this.commandProof!.mark(sessionId) : undefined;
    const startedAt = this.clock();
    const screen = await this.requestDaemon(entry, "pane.read",
      { pane_id: paneId, source: "visible", lines: maxPaneReadLines("visible"), format: "ansi" }, "pane_read", undefined, { readOnly: true });
    const shown = requireText(requireRecord(screen.read, "pane.read read"), "text", "pane.read read");
    entry.composerReads += 1;
    if (entry.request.action === "agent.prompt" && entry.request.payload.inputLineCheck === true) {
      // Asked before busy and menu: text in the box is what the operator can clear.
      const line = readInputLine(shown);
      this.logInputLineCheck(entry.request.requestId, line.state, this.clock() - startedAt);
      if (line.state === "text") {
        entry.composerReading = "draft";
        throw new InputLineRefusalError(line.rows);
      }
    }
    const reading = readIdleEmptyComposer(shown);
    if (reading !== "ready") {
      refuse(reading, `the composer reads ${reading}`, terminalId === undefined ? undefined : SESSION_COMMAND_SCREEN_REFUSALS.get(reading));
    }
    if (!idle) refuse("busy", "the agent is not idle", "busy");
    entry.composerReading = reading;
    return mark;
  }

  /** A retry's check, right before the write: the same session and failed turn, idle, over an empty input line. */
  private async refuseUnlessFailedTurnStands(
    entry: PendingAction, paneId: string, { sessionId, turnId }: NonNullable<PromptInputActionPayload["requireFailedTurn"]>,
  ): Promise<void> {
    const refuse = (code: UplinkRefusalCode, why: string): never => { throw new ActionRefusalError(code, why); };
    await this.resizesSettled(entry, paneId);
    const agent = asOptionalRecord(await this.readBeforePromptWrite(() => this.paneAgent(entry, paneId, { readOnly: true })));
    const kind = supportedAgentKindFor(typeof agent?.agent === "string" ? agent.agent : undefined);
    if ((kind !== "claude" && kind !== "codex") || this.failedTurns === undefined) return refuse("unsupported-action", "no failed turn is read for this agent");
    if (asOptionalRecord(agent?.agent_session)?.value !== sessionId) refuse("not-found", "the pane does not hold that session");
    const turn = await this.failedTurns.readTurn(kind, sessionId).catch((error: unknown) => {
      this.onDiagnostic("Failed turn unreadable", error);
      return refuse("prompt-pane-unread", "the session file could not be read");
    });
    if (turn?.id !== turnId || turn.error === undefined) refuse("failed-turn-changed", "that failed turn is not the last one");
    // Read last, so it is the newest thing known at the write.
    const screen = await this.readBeforePromptWrite(() => this.visibleScreen(entry, paneId, { readOnly: true }, undefined, "ansi"));
    const reading = retryScreenReading(kind, screen);
    const idle = agent?.agent_status === "idle" || agent?.agent_status === "done";
    const shown = !idle && (reading === "ready" || reading === "unconfirmed") ? "busy" : reading;
    entry.composerReads += 1;
    entry.composerReading = shown;
    if (shown !== "ready") refuse(RETRY_SCREEN_REFUSALS.get(shown) ?? "prompt-composer-unconfirmed", `the retry's check reads ${shown}`);
  }

  private async readBeforePromptWrite<Result>(read: () => Promise<Result>): Promise<Result> {
    try {
      return await read();
    } catch (error: unknown) {
      if (error instanceof ActionRefusalError) throw error;
      this.onDiagnostic("Could not read the pane before typing", error);
      throw new ActionRefusalError("prompt-pane-unread", "the pane could not be read before typing");
    }
  }

  /** Waits for the command's own output: Claude writes it only once the command ends. */
  private async executeCommandProof(
    entry: PendingAction, { claudeSessionId, command, from }: Extract<ConnectorActionRequestFrame, { action: "agent.command.proof" }>["payload"],
  ): Promise<AgentCommandProof> {
    const reader = this.commandProof;
    if (reader === undefined) throw new ActionRefusalError("unsupported-action", "This connector reads no command proof");
    const until = Deadline.after(Math.min(
      CLAUDE_MCP_START_TIMEOUT_MILLISECONDS + COMMAND_PROOF_GRACE_MILLISECONDS,
      Math.max(0, entry.deadline.remainingMs() - PROMPT_SUBMIT_REPLY_RESERVE_MS),
    ), this.clock);
    for (;;) {
      this.assertRunnable(entry);
      const proof = await reader.read(claudeSessionId, command, from);
      if (proof !== undefined) return proof;
      if (until.remainingMs() < COMMAND_PROOF_POLL_MILLISECONDS) return { state: "not-confirmed" };
      await this.pause(COMMAND_PROOF_POLL_MILLISECONDS, entry.abort.signal);
    }
  }

  private async verifyPromptTarget(entry: PendingAction, paneId: string, expectedAgent: PromptInputActionPayload["expectedAgent"]) {
    const occupant = asOptionalRecord(await this.paneAgent(entry, paneId, { readOnly: true }));
    if (expectedAgent !== undefined && (occupant?.pane_id !== paneId || occupant.terminal_id !== expectedAgent.terminalId
      || asOptionalRecord(occupant.agent_session)?.value !== expectedAgent.sessionId)) {
      throw new ActionRefusalError("not-found", "Posting agent no longer occupies this pane");
    }
    return occupant;
  }

  private async textPromptResult(
    entry: PendingAction, text: string, agent: unknown,
    baseline: Readonly<{ occupant: ClaudeOccupant; turn: string | null }> | undefined,
  ): Promise<PromptActionResult> {
    if (classifyPaneAgent(agent) === "other") return { accepted: true };
    if (baseline === undefined || !sameClaudeOccupant(agent, baseline.occupant)) {
      return { accepted: true, submission: "unconfirmed" };
    }
    if (!entry.settled && entry.deadline.expired()) this.settleForExpiry(entry);
    const submission = entry.expiredAfterSend
      ? await this.confirmLateClaudeTextPrompt(entry, baseline.occupant, text, baseline.turn)
      : await this.confirmClaudeTextPrompt(entry, baseline.occupant, text, baseline.turn);
    return { accepted: true, submission };
  }

  private async confirmLateClaudeTextPrompt(
    entry: PendingAction, occupant: ClaudeOccupant, text: string, previousTurn: string | null,
  ): Promise<PromptSubmission> {
    const deadline = Deadline.at(Math.min(this.clock() + TEXT_PROMPT_VERIFY_LIMIT_MS,
      entry.deadline.atMs + (entry.request.lateReplyGraceMs ?? 0) - PROMPT_SUBMIT_REPLY_RESERVE_MS), this.clock);
    const admit = () => {
      if (deadline.expired()) return { kind: "budget-expired" };
      if (this.backgroundWork.signal.aborted || !this.isCurrentLink(entry.link)) return { kind: "stale-leg" };
      return this.fence?.admit(entry.request, entry.link) ?? { kind: "ok" };
    };
    if (admit().kind !== "ok") return "unconfirmed";
    const options: DaemonRequestOptions = { expectedGeneration: entry.request.daemonGeneration, deadline, admission: { admit } };
    try {
      const agent = await this.client.request(this.nodeId, "agent.get", { target: occupant.paneId }, "agent_info", options);
      if (!sameClaudeOccupant(agent.agent, occupant)) return "unconfirmed";
      const screen = await this.client.request(this.nodeId, "pane.read", {
        pane_id: occupant.paneId, source: "visible", lines: maxPaneReadLines("visible"), format: "text",
      }, "pane_read", options);
      const visible = requireText(requireRecord(screen.read, "pane.read read"), "text", "pane.read read");
      return admit().kind === "ok" && readTextPromptScreen(visible, text, previousTurn) === "submitted"
        ? "confirmed" : "unconfirmed";
    } catch (error: unknown) {
      this.onDiagnostic("Could not verify late text prompt submission", error);
      return "unconfirmed";
    }
  }

  private async textPromptBaseline(entry: PendingAction, paneId: string): Promise<Readonly<{
    occupant: ClaudeOccupant; turn: string | null;
  }> | undefined> {
    const deadline = Deadline.at(Math.min(this.clock() + TEXT_PROMPT_BASELINE_LIMIT_MS,
      entry.deadline.atMs - TEXT_PROMPT_WRITE_RESERVE_MS), this.clock);
    if (deadline.expired()) return undefined;
    try {
      const agent = await this.paneAgent(entry, paneId, { readOnly: true }, deadline);
      const occupant = claudeOccupantOf(agent);
      if (classifyPaneAgent(agent) !== "claude" || occupant?.paneId !== paneId || !occupant.terminalId || !occupant.sessionId) return undefined;
      const screen = await this.visibleScreen(entry, paneId, { readOnly: true }, deadline);
      return { occupant, turn: latestTextTurn(screen) };
    } catch (error: unknown) {
      this.onDiagnostic("Could not read the pane before sending the text prompt", error);
      return undefined;
    }
  }

  private async confirmClaudeTextPrompt(
    entry: PendingAction, occupant: ClaudeOccupant, text: string, previousTurn: string | null,
  ): Promise<PromptSubmission> {
    const nowMs = this.clock();
    const replyCutoffMs = entry.deadline.atMs - PROMPT_SUBMIT_REPLY_RESERVE_MS;
    const checkDelaysMs = [100, 200, 400] as const;
    // When the first wait cannot fit before the reply reserve, one immediate check still can before the action expires.
    const readAtOnce = replyCutoffMs - nowMs <= checkDelaysMs[0];
    const deadline = readAtOnce ? entry.deadline
      : Deadline.at(Math.min(nowMs + TEXT_PROMPT_VERIFY_LIMIT_MS, replyCutoffMs), this.clock);
    let reading: PromptScreenReading = "unclear";
    try {
      for (const delayMs of readAtOnce ? [0] : checkDelaysMs) {
        if (deadline.remainingMs() <= delayMs) break;
        if (delayMs > 0) {
          const pauseStarted = this.clock();
          try {
            await this.pause(delayMs, entry.abort.signal);
          } finally {
            entry.executionDurationMs += Math.max(0, this.clock() - pauseStarted);
          }
        }
        if (!sameClaudeOccupant(await this.paneAgent(entry, occupant.paneId, { readOnly: true }, deadline), occupant)) {
          return "unconfirmed";
        }
        const screen = await this.visibleScreen(entry, occupant.paneId, { readOnly: true }, deadline);
        reading = readTextPromptScreen(screen, text, previousTurn);
        if (reading === "submitted") return "confirmed";
      }
    } catch (error: unknown) {
      this.onDiagnostic("Could not verify text prompt submission", error);
      return "unconfirmed";
    }
    return !readAtOnce && reading === "held" ? "held" : "unconfirmed";
  }

  /**
   * Claude Code drops an Enter that lands while it loads a pasted image path, leaving the prompt in
   * its composer. Enter is pressed again only on a read that shows the composer holding exactly this
   * prompt, with no menu open, and only while the pane still hosts the same Claude session. Every
   * other way out reports what was last seen: held, or unconfirmed.
   */
  private async confirmClaudeImagePrompt(
    entry: PendingAction,
    paneId: string,
    occupant: ClaudeOccupant | undefined,
    baseline: PromptBaseline,
    prompt: ClaudeImagePrompt,
  ): Promise<PromptSubmission> {
    let reading: PromptScreenReading | undefined;
    for (const delayMs of PROMPT_SUBMIT_CHECK_DELAYS_MS) {
      if (entry.deadline.remainingMs() < delayMs + PROMPT_SUBMIT_REPLY_RESERVE_MS) {
        break;
      }
      try {
        if (reading === "held") {
          if (occupant === undefined) {
            return "held";
          }
          const settled = await this.enterIfStillHeld(entry, paneId, occupant, screen => readPromptScreen(screen, prompt, baseline));
          if (settled !== undefined) {
            return settled;
          }
          reading = undefined;
        }
        await this.pause(delayMs, this.backgroundWork.signal);
        reading = readPromptScreen(await this.visibleScreen(entry, paneId), prompt, baseline);
      } catch (error: unknown) {
        this.onDiagnostic("Image submission check stopped", safeErrorName(error));
        return "unconfirmed";
      }
      if (reading === "submitted") {
        return "confirmed";
      }
    }
    return reading === "held" ? "held" : "unconfirmed";
  }

  private async submitHeldFirstBrief(entry: PendingAction, occupant: ClaudeOccupant, brief: string, agent: unknown): Promise<void> {
    if (!sameClaudeOccupant(agent, occupant)) return;
    const deadline = Deadline.at(entry.deadline.atMs - PROMPT_SUBMIT_REPLY_RESERVE_MS, this.clock);
    if (deadline.expired()) return;
    try {
      await this.enterIfStillHeld(entry, occupant.paneId, occupant, screen => holdsFirstBrief(screen, brief), deadline);
    } catch (error: unknown) {
      this.onDiagnostic("Could not confirm the first Claude brief in the composer", error);
    }
  }

  /** Presses Enter once if the same session still holds this send; settles when that is decided. */
  private async enterIfStillHeld(
    entry: PendingAction,
    paneId: string,
    occupant: ClaudeOccupant,
    readScreen: (screen: string) => PromptScreenReading,
    deadline?: Deadline,
  ): Promise<PromptSubmission | undefined> {
    if (!sameClaudeOccupant(await this.paneAgent(entry, paneId, undefined, deadline), occupant)) {
      return "unconfirmed";
    }
    // The operator or a menu can change the screen while agent.get answers, so the Enter
    // goes out straight after a fresh read that still shows this send held.
    const recheck = readScreen(await this.visibleScreen(entry, paneId, undefined, deadline));
    if (recheck === "submitted") {
      return "confirmed";
    }
    if (recheck === "held") {
      await this.requestDaemon(entry, "pane.send_keys", { pane_id: paneId, keys: ["enter"] }, "ok", deadline);
    }
    return undefined;
  }

  private async visibleScreen(entry: PendingAction, paneId: string, hooks?: Readonly<{ readOnly?: boolean }>, deadline?: Deadline, format: "text" | "ansi" = "text"): Promise<string> {
    const screen = await this.requestDaemon(
      entry,
      "pane.read",
      { pane_id: paneId, source: "visible", lines: maxPaneReadLines("visible"), format },
      "pane_read",
      deadline,
      hooks,
    );
    return requireText(requireRecord(screen.read, "pane.read read"), "text", "pane.read read");
  }

  private async paneAgent(entry: PendingAction, paneId: string, hooks?: Readonly<{ readOnly?: boolean }>, deadline?: Deadline): Promise<unknown> {
    const reply = await this.requestDaemon(entry, "agent.get", { target: paneId }, "agent_info", deadline, hooks);
    return reply.agent;
  }

  /**
   * A guarded prompt types into a Claude pane only over a ready composer: text that lands on a menu
   * is taken as its answer. Both reads are read-only, so every refusal here means nothing was typed.
   */
  private async refuseUnlessComposerReady(
    entry: PendingAction, paneId: string, first?: PromptInputActionPayload["firstClaudeBrief"],
  ): Promise<ClaudeOccupant | undefined> {
    const format = first === undefined ? "text" : "ansi";
    const composerReading = (screen: string) => format === "ansi" ? promptBaseline(screen).composerReading : readComposer(screen);
    let screen: string;
    let agent: unknown;
    try {
      agent = await this.paneAgent(entry, paneId, { readOnly: true });
      if (deliveryKindOfAgent(agent) === "gemini") entry.guardedGemini = true;
      const kind = classifyPaneAgent(agent);
      if (kind === "unverified") {
        entry.composerReading = "agent-unverified";
        throw new ActionRefusalError("prompt-pane-unread", "the pane's agent could not be verified before typing");
      }
      if (kind === "other") {
        entry.composerReading = "not-claude";
        return;
      }
      await this.resizesSettled(entry, paneId);
      screen = await this.visibleScreen(entry, paneId, { readOnly: true }, undefined, format);
      entry.composerReads += 1;
      // Mid-redraw after a resize the old rules are still wrapped, so an unconfirmed screen is read again.
      while (composerReading(screen) === "unconfirmed"
        && entry.deadline.remainingMs() >= COMPOSER_REREAD_INTERVAL_MS + PROMPT_SUBMIT_REPLY_RESERVE_MS) {
        await this.pause(COMPOSER_REREAD_INTERVAL_MS, entry.abort.signal);
        screen = await this.visibleScreen(entry, paneId, { readOnly: true }, undefined, format);
        entry.composerReads += 1;
      }
    } catch (error: unknown) {
      if (error instanceof ActionRefusalError) {
        throw error;
      }
      entry.composerReading = "unreadable";
      this.onDiagnostic(`agent.prompt ${entry.request.requestId} could not read the pane before typing`, error);
      throw new ActionRefusalError("prompt-pane-unread", "the pane could not be read before typing");
    }
    const reading = composerReading(screen);
    entry.composerReading = reading;
    if (reading === "menu") {
      throw new ActionRefusalError("prompt-menu-open", "a menu or question is open");
    }
    if (reading === "unconfirmed") {
      throw new ActionRefusalError("prompt-composer-unconfirmed", "no ready composer was recognised");
    }
    if (first === undefined) return undefined;
    const target = { ...first, paneId };
    return sameClaudeOccupant(agent, target) && promptBaseline(screen).composerEmpty ? target : undefined;
  }

  /** Waits for every resize of the pane started before this call, while the prompt keeps its reply reserve. */
  private async resizesSettled(entry: PendingAction, paneId: string): Promise<void> {
    const resizes = this.resizesByPane.get(paneId);
    if (resizes === undefined) return;
    const startedBefore = resizes.latestStart;
    const pending = (): boolean => [...resizes.running].some((start) => start <= startedBefore);
    const waitMs = Math.floor(entry.deadline.remainingMs() - PROMPT_SUBMIT_REPLY_RESERVE_MS);
    if (!pending() || waitMs <= 0) return;
    await new Promise<void>((resolve) => {
      let cancelTimer = (): void => undefined;
      const finish = (): void => {
        resizes.listeners.delete(onSettle);
        entry.abort.signal.removeEventListener("abort", finish);
        cancelTimer();
        resolve();
      };
      const onSettle = (): void => {
        if (!pending()) finish();
      };
      resizes.listeners.add(onSettle);
      entry.abort.signal.addEventListener("abort", finish, { once: true });
      cancelTimer = this.timer(finish, waitMs);
    });
  }

  /** A forget the connector confirmed (pane closed or record gone) also drops that pane's images. */
  private async executeAgentForget(entry: PendingAction): Promise<AgentForgetActionResult> {
    const result = await this.forgetAgentRecord(entry);
    const confirmed = result.kind === "pane_closed" || result.kind === "record_kept" || result.kind === "record_dropped";
    if (confirmed && entry.request.action === "agent.forget") {
      await this.promptAttachments?.forgetPane(entry.request.payload.paneId);
    }
    return result;
  }

  private async forgetAgentRecord(entry: PendingAction): Promise<AgentForgetActionResult> {
    const request = entry.request;
    if (request.action !== "agent.forget") {
      throw new ActionRefusalError("internal", "agent.forget received the wrong action");
    }
    const rosterMutation = this.rosterMutation;
    if (rosterMutation === undefined) {
      throw new ActionRefusalError(
        "unsupported-action",
        "This connector has no dispatch roster to forget an agent from",
      );
    }
    const { agentId, paneId, agentName, expectedStateChangeSeq } = request.payload;
    // agent.get takes a name or a pane but never a terminal id, so the listing is the lookup.
    const listing = await this.requestDaemon(entry, "agent.list", {}, "agent_list");
    if (!Array.isArray(listing.agents)) {
      throw new HerdrDaemonClientError("malformed-response", "agent.list agents was not an array");
    }
    const agents = listing.agents.map((agent: unknown) => requireRecord(agent, "agent.list agent"));
    const listed = agents.find((agent) => agent.terminal_id === agentId);
    if (listed === undefined) {
      if (agents.some((agent) => agent.pane_id === paneId)
        || (agentName !== undefined && agents.some((agent) => agent.name === agentName))) {
        return { kind: "unknown_agent" };
      }
      return await this.forgetUnlistedRecord(entry, rosterMutation, agentName, paneId);
    }
    // Herdr does not know the sidecar occurrence id, so its captured sequence fences pane reuse.
    if (listed.pane_id !== paneId || listed.state_change_seq !== expectedStateChangeSeq) {
      return { kind: "unknown_agent" };
    }
    if (!herdrNameMatchesForgetTarget(listed.name, agentName)) {
      return { kind: "unknown_agent" };
    }
    if (hasUsableSession(listed) || await this.museLives(entry, listed, paneId)) {
      return { kind: "live_agent" };
    }
    try {
      await this.closePane(entry, { paneId });
    } catch (error: unknown) {
      if (!isDaemonNotFound(error, "pane_not_found")) {
        throw error;
      }
      return await this.forgetUnlistedRecord(entry, rosterMutation, agentName, paneId);
    }
    try {
      const removed = await rosterMutation.forgetAgent({
        ...(agentName === undefined ? {} : { agentName }),
        pane: paneId,
      });
      if (!removed) {
        this.onDiagnostic(`agent ${agentId} forgotten, but its dispatch roster entry remains`);
        return { kind: "record_kept" };
      }
    } catch (error: unknown) {
      // The closed pane already removed the fleet row; a retry finds it unlisted and drops the record.
      this.onDiagnostic(`agent ${agentId} forgotten, but its dispatch roster entry remains`, error);
      return { kind: "record_kept" };
    }
    return { kind: "pane_closed" };
  }

  /** Herdr lists no session for a Muse pane, so its processes say whether closing the pane would end one. */
  private async museLives(entry: PendingAction, listed: Readonly<Record<string, unknown>>, paneId: string): Promise<boolean> {
    if (this.museProof === undefined || this.platform !== "darwin" || listed.agent !== herdrAgentKindFor("muse")) return false;
    let runs: boolean | undefined;
    try {
      const reply = await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId }, "pane_process_info", undefined, { readOnly: true });
      runs = await this.museProof.paneRuns(reply.process_info);
    } catch (error: unknown) {
      // A pane that has gone holds nothing, and the close that follows finds it gone too.
      if (isDaemonNotFound(error, "pane_not_found")) return false;
      this.onDiagnostic("Muse pane processes not read", error);
    }
    if (runs === undefined) throw new ActionRefusalError("internal", MUSE_UNCHECKED_REFUSALS.forget, MUSE_UNCHECKED_REFUSALS.forget);
    return runs;
  }

  /** The daemon no longer holds the pane, so only the roster entry is left to drop. */
  private async forgetUnlistedRecord(
    entry: PendingAction,
    rosterMutation: ActionRosterMutation,
    agentName: string | undefined,
    paneId: string,
  ): Promise<AgentForgetActionResult> {
    this.assertRunnable(entry);
    const dropped = await rosterMutation.forgetAgent({
      ...(agentName === undefined ? {} : { agentName }),
      pane: paneId,
    });
    return { kind: dropped ? "record_dropped" : "unknown_agent" };
  }

  /** The saved switches still open here; undefined where the record cannot be read. */
  private async openSwitches(): Promise<readonly Readonly<{ id: string; paneId: string; sessionId: string }>[] | undefined> {
    const { identities } = this;
    if (identities === undefined) return [];
    const stored = await identities.read();
    if (stored.kind !== "ok") return undefined;
    return stored.records.flatMap(({ herdrSession, switch: saved }) => herdrSession !== identities.herdrSession || saved === undefined
      || !switchOpen(saved) ? [] : [{ id: saved.id, paneId: saved.home.paneId, sessionId: saved.sessionId }]);
  }

  private async refuseOverSwitch(paneId: string, sessionId: string | undefined, switchId: string | undefined): Promise<void> {
    // A start goes on over an unreadable record: one bad file would otherwise refuse every start on the machine.
    const saved = await this.openSwitches();
    if (saved === undefined && !this.toldUnreadableSwitches) {
      this.toldUnreadableSwitches = true;
      this.onDiagnostic("Saved agents unreadable: going on without checking for an open switch");
    }
    const held = (saved ?? []).some((open) => open.id !== switchId && (open.paneId === paneId || open.sessionId === sessionId));
    if (held) throw new ActionRefusalError("source-held", SWITCH_WORDS.open, SWITCH_WORDS.open);
  }

  private toldUnreadableSwitches = false;

  private async executeBulkMoveHold(entry: PendingAction, operationId: string): Promise<BulkMoveHoldResult> {
    const attempts = this.requireStartAttempts(entry);
    // Answered, not thrown: the host drops its claim only on a definite answer.
    const open = await this.openSwitches();
    this.assertRunnable(entry);
    if (open === undefined) throw new ActionRefusalError("busy", SWITCH_WORDS.unreadable, SWITCH_WORDS.unreadable);
    if (open.length > 0) return { operationId, inventory: { kind: "unknown", reason: "switch-open" } };
    if (!attempts.holdSource(operationId)) throw new ActionRefusalError("busy", "Source already held");
    return { operationId, inventory: { kind: "unknown", reason: attempts.inventoryReason() } };
  }

  private async executeLaneCopy(entry: PendingAction, payload: LaneCopyActionPayload): Promise<LaneCopyActionResult> {
    if (this.laneCopies === undefined) throw new ActionRefusalError("internal", "lane.copy is not served here");
    this.requireAdmittedCopy(entry);
    return await runLaneCopyAction(this.laneCopies, payload, {
      signal: entry.abort.signal,
      inUse: async root => {
        // A settled or fenced action has been answered as refused, so nothing may go after it.
        const givenUp = () => entry.cancelled || entry.settled || entry.deadline.expired() || !this.isCurrentLink(entry.link)
          || this.admit(entry).kind !== "ok";
        const line = "The host no longer waits for this.";
        if (givenUp()) return line;
        const startId = payload.op === "remove" ? payload.startId ?? payload.attemptId : payload.attemptId;
        if (this.startAttempts?.launchMayBeWritten(startId) === true) return "An agent may have started there.";
        const listed = await this.requestDaemon(entry, "pane.list", {}, "pane_list", undefined, { readOnly: true });
        if (!Array.isArray(listed.panes)) throw new ActionRefusalError("internal", "pane.list named no panes");
        const standing = listed.panes.some(value => {
          const pane = requireRecord(value, "pane.list");
          return [pane.cwd, pane.foreground_cwd].some(folder => typeof folder === "string" && isInsideRoot(root, folder));
        });
        if (standing) return "A terminal is still open there.";
        if (givenUp()) return line;
        entry.sent = true;
        return undefined;
      },
      trustCodex: async folder => {
        const outcome = await this.seedTrust?.({ kind: "codex", workingDirectory: folder });
        return outcome === "seeded" || outcome === "already-trusted";
      },
      onRefusal: (line, cause) => { this.onDiagnostic(line, cause); },
    });
  }

  private async listLaneCopies(entry: PendingAction): Promise<LaneCopiesResult> {
    if (this.laneCopies === undefined) throw new ActionRefusalError("internal", "lane.copies is not served here");
    // Unread panes make each line say it cannot tell, never that the agent ended.
    const paneLimit = entry.deadline.earliest(Deadline.after(COPY_PANES_MILLISECONDS, this.clock));
    const panes = await this.requestDaemon(entry, "pane.list", {}, "pane_list", paneLimit, { readOnly: true }).then(listed => {
      if (!Array.isArray(listed.panes)) throw new ActionRefusalError("internal", "pane.list named no panes");
      return listed.panes.map(value => {
        const pane = requireRecord(value, "pane.list");
        return { folders: [pane.cwd, pane.foreground_cwd].filter(folder => typeof folder === "string"),
          agent: typeof pane.agent === "string" && pane.agent !== "" };
      });
    }).catch((error: unknown) => {
      this.onDiagnostic("The panes could not be read for the list of copies.", error);
      return undefined;
    });
    const until = AbortSignal.timeout(Math.max(0, Math.floor(entry.deadline.remainingMs()) - COPY_ANSWER_MILLISECONDS));
    const report = (line: string, error: unknown) => { this.onDiagnostic(line, error); };
    return { copies: await this.laneCopies.list(panes, entry.abort.signal, { until, report }) };
  }

  private requireAdmittedCopy(entry: PendingAction): void {
    if (this.fence === undefined || !this.isAdmittedLink?.(entry.link)) {
      throw new ActionRefusalError("unsupported-action", "Lane copies require an admitted control leg");
    }
    const verdict = this.admit(entry);
    if (verdict.kind !== "ok") throw new ActionRefusalError(refusalCodeForAdmission(verdict.kind), "Lane copy failed fence admission");
    this.assertRunnable(entry);
  }

  private observeManagedStarts(generation: number | undefined, agents: readonly RawAgentSnapshot[]): void {
    if (generation === undefined || this.startAttempts === undefined) return;
    try { this.startAttempts.observeLaunches(generation, agents); }
    catch (error) { this.onDiagnostic("Could not settle observed starts", error); }
  }

  private requireStartAttempts(entry: PendingAction): StartAttempts {
    if (this.startAttempts === undefined || this.fence === undefined || !this.isAdmittedLink?.(entry.link)) {
      throw new ActionRefusalError("unsupported-action", "Attempt records require an admitted control leg");
    }
    const verdict = this.admit(entry);
    if (verdict.kind !== "ok") {
      throw new ActionRefusalError(refusalCodeForAdmission(verdict.kind), "Attempt failed fence admission");
    }
    return this.startAttempts;
  }

  private refreshedBoundReceipt(
    attempts: StartAttempts,
    attemptId: string,
    generation: number,
    receipt: Extract<StartAttemptActionResult, { kind: "bound" }>,
    settlement: ManagedStartSettlement,
  ): Extract<StartAttemptActionResult, { kind: "bound" }> {
    if (settlement.kind !== "ready") return receipt;
    const refreshed = attempts.read(attemptId, false, generation);
    return refreshed.kind === "bound" ? refreshed : receipt;
  }

  private async readStartAttempt(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start.attempt" }>): Promise<StartAttemptActionResult> {
    const { attemptId, revoke } = request.payload;
    const attempts = this.requireStartAttempts(entry);
    const receipt = attempts.read(attemptId, revoke, request.daemonGeneration);
    if (receipt.kind === "bound" && receipt.refusal === "source-held"
      && attempts.launchSettlement(attemptId)?.kind === "no-write") {
      return { kind: "bound", pane: receipt.pane, start: "consumed" };
    }
    const capture = () => !revoke && receipt.kind === "bound" && receipt.start === "consumed"
      && receipt.receipt !== undefined && this.supportsStartLaunchProof?.(entry.link) === true
      ? this.captureLaunchSnapshot(entry, receipt.pane, attemptId) : undefined;
    const settlement = attempts.launchSettlement(attemptId);
    if (settlement !== undefined && receipt.kind === "bound") {
      return { ...receipt, settlement: await this.recheckMismatchIfUnended(attempts, attemptId, settlement) };
    }
    if (receipt.kind === "bound" && receipt.start === "consumed") {
      const snapshot = capture();
      const limit = AbortSignal.timeout(Math.max(1, Math.floor(entry.deadline.remainingMs() / 2)));
      const settlement = await Promise.race([
        this.reportReadyStart(entry, attempts, attemptId, receipt.pane, request.daemonGeneration, snapshot),
        abortedOrSettled(entry.abort.signal, limit).then(() => undefined),
      ]);
      if (settlement !== undefined) {
        return { ...this.refreshedBoundReceipt(attempts, attemptId, request.daemonGeneration, receipt, settlement), settlement, ...snapshot?.read() };
      }
      const mismatch = await this.resolveSavedGeminiSettlement(entry, attempts, attemptId, receipt.pane, limit);
      if (mismatch !== undefined) return { ...receipt, settlement: mismatch };
    }
    if (receipt.kind === "bound" && receipt.start === "consumed") {
      const leg = this.managedLaunchLegs.get(entry.link);
      const sample = leg === undefined ? undefined : attempts.verifiedSample(attemptId, request.daemonGeneration, leg);
      if (sample !== undefined) {
        const snapshot = capture();
        const limit = AbortSignal.timeout(Math.max(1, Math.floor(entry.deadline.remainingMs() / 2)));
        const foreground = await Promise.race([
          this.proveStartForeground(entry, receipt.pane, sample, snapshot),
          abortedOrSettled(entry.abort.signal, limit).then(() => undefined),
        ]);
        if (foreground !== undefined) return { ...receipt, foreground, ...snapshot?.read() };
      }
    }
    return receipt;
  }

  private captureLaunchSnapshot(entry: PendingAction, target: LaunchProofTarget, attemptId: string) {
    let previous = false;
    let latest = false;
    let observed: { anchor: ManagedStartForeground; sample: { marker: LaunchMarker; process: ProcessIdentity } } | undefined;
    return {
      pane: (pane: Record<string, unknown>) => {
        previous = latest;
        latest = pane.workspace_id === target.workspaceId && pane.terminal_id === target.terminalId
          && (pane.pane_id === undefined || pane.pane_id === target.paneId);
      },
      anchor: (anchor: ManagedStartForeground, sample: { marker: LaunchMarker; process: ProcessIdentity }) => {
        if (previous && latest) observed = { anchor, sample };
      },
      read: (): { launchProof?: StartLaunchProof } => {
        const generation = entry.request.daemonGeneration;
        const leg = this.managedLaunchLegs.get(entry.link);
        const current = this.currentLaunchConnection?.();
        if (observed === undefined || leg === undefined || current?.link !== entry.link || current.generation !== generation
          || (this.platform !== "darwin" && this.platform !== "linux") || entry.abort.signal.aborted
          || entry.deadline.remainingMs() < 50 || this.fence?.admit(entry.request, entry.link).kind !== "ok") return {};
        const { anchor, sample } = observed;
        if (!Number.isSafeInteger(anchor.sequence) || anchor.sequence < 0
          || anchor.name === "") return {};
        const matches = this.startAttempts?.launchCandidates(target, generation, leg)?.filter(candidate =>
          sameLaunchProcess(sample.process, candidate.process) && sample.marker.link === candidate.marker.link
          && sample.marker.argvDigest === candidate.marker.argvDigest);
        return matches?.length === 1 && matches[0]!.id === attemptId && !entry.deadline.expired()
          ? { launchProof: { format: 1, attemptId, workspaceId: target.workspaceId, paneId: target.paneId,
              terminalId: target.terminalId, ...anchor } } : {};
      },
    };
  }

  /** The pure ready rule plus both settle delays, for a sampled marked process. */
  private readyAgent(listed: readonly RawAgentSnapshot[], sample: NonNullable<ReturnType<StartAttempts["verifiedSample"]>>,
    pane: Pick<WorkspaceCreateActionResult, "paneId" | "terminalId" | "workspaceId">, allowUnnamed: boolean) {
    const { ready, runtime, argvDigest } = sample.marker;
    if (ready === undefined || runtime === undefined || sample.sampledAtMs === undefined) return undefined;
    const agent = readyRow(listed, { ...pane, kind: runtime.kind, name: ready.name, allowUnnamed, baseline: ready.baseline });
    const settled = this.clock() - sample.sampledAtMs >= READY_SETTLE_MS
      && this.wallClock().getTime() - sample.process.startedAtMs >= READY_SETTLE_MS;
    if (agent === undefined || !settled) return undefined;
    return { agent, proof: { ...sample.process, sequence: agent.state_change_seq!, argvDigest } };
  }

  private async recheckMismatchIfUnended(
    attempts: StartAttempts,
    attemptId: string,
    settlement: ManagedStartSettlement,
  ): Promise<ManagedStartSettlement> {
    if (settlement.kind !== "model-mismatch" || settlement.agentEnded) return settlement;
    return await this.recheckMismatchProcessGone(attempts, attemptId, settlement);
  }

  private async resolveSavedGeminiSettlement(
    entry: PendingAction,
    attempts: StartAttempts,
    attemptId: string,
    pane: WorkspaceCreateActionResult,
    limit: AbortSignal,
  ): Promise<ManagedStartSettlement | undefined> {
    if (attempts.readyProof(attemptId) !== undefined) return undefined;
    return await Promise.race([
      this.checkSavedGeminiMismatch(entry, attempts, attemptId, pane),
      abortedOrSettled(entry.abort.signal, limit).then(() => undefined),
    ]);
  }

  /** Rechecks only whether an unended mismatch's proven process has exited; never reads screen or ends anything. */
  private async recheckMismatchProcessGone(
    attempts: StartAttempts,
    attemptId: string,
    settlement: Extract<ManagedStartSettlement, { kind: "model-mismatch" }>,
  ): Promise<ManagedStartSettlement> {
    try {
      const saved = attempts.geminiMismatchProcess(attemptId);
      if (saved === undefined) return settlement;
      const state = await this.provenProcessState({ ...saved.process, sequence: 0, argvDigest: saved.argvDigest });
      if (state !== "exited") return settlement;
      attempts.markModelMismatchEnded(attemptId);
      return { ...settlement, agentEnded: true };
    } catch (error: unknown) {
      this.onDiagnostic("Could not recheck mismatched Gemini process state", error);
      return settlement;
    }
  }

  private async checkSavedGeminiMismatch(
    entry: PendingAction,
    attempts: StartAttempts,
    attemptId: string,
    pane: WorkspaceCreateActionResult,
  ): Promise<ManagedStartSettlement | undefined> {
    try {
      const saved = attempts.geminiRequestedLaunch(attemptId, this.wallClock().getTime());
      if (saved === undefined) return undefined;
      const outcome = await this.checkGeminiStartModel(entry, {
        paneId: pane.paneId,
        terminalId: pane.terminalId,
        target: { marker: saved.marker, launched: saved.process },
        attemptId,
        attempts,
        requested: {
          model: saved.requestedModel,
          ...(saved.requestedEffort === undefined ? {} : { effort: saved.requestedEffort }),
        },
      });
      if (outcome.kind === "exited") return { kind: "ready", attemptId, process: "exited" };
      if (outcome.kind === "mismatch") {
        return { kind: "model-mismatch", attemptId, requestedModel: outcome.requestedModel, actualModel: outcome.actualModel, agentEnded: outcome.agentEnded };
      }
      return undefined;
    } catch (error: unknown) {
      this.onDiagnostic("Managed Gemini model check unavailable", error);
      return undefined;
    }
  }

  private async checkSampledGeminiMismatch(
    entry: PendingAction,
    attempts: StartAttempts,
    attemptId: string,
    pane: WorkspaceCreateActionResult,
    sample: NonNullable<ReturnType<StartAttempts["verifiedSample"]>>,
  ): Promise<Readonly<{ kind: "proceed"; modelUnchecked?: true }> | Readonly<{ kind: "stop" }> | Readonly<{ kind: "settlement"; settlement: ManagedStartSettlement }>> {
    if (sample.marker.runtime?.kind !== "gemini" || sample.marker.requestedModel === undefined) return { kind: "proceed" };
    if (typeof sample.marker.deadlineAtMs === "number" && this.wallClock().getTime() > sample.marker.deadlineAtMs) {
      this.onDiagnostic("Gemini's model at launch was not checked: its deadline passed");
      return { kind: "proceed", modelUnchecked: true };
    }
    const outcome = await this.checkGeminiStartModel(entry, {
      paneId: pane.paneId,
      terminalId: pane.terminalId,
      target: { marker: sample.marker, launched: sample.process },
      attemptId,
      attempts,
      requested: {
        model: sample.marker.requestedModel,
        ...(sample.marker.requestedEffort === undefined ? {} : { effort: sample.marker.requestedEffort }),
      },
    });
    if (outcome.kind === "unread") {
      this.onDiagnostic("Gemini's model at launch was not checked: the screen could not be read");
      return { kind: "proceed", modelUnchecked: true };
    }
    if (outcome.kind === "ok") return { kind: "proceed" };
    if (outcome.kind === "exited") return { kind: "settlement", settlement: { kind: "ready", attemptId, process: "exited" } };
    if (outcome.kind === "mismatch") {
      return {
        kind: "settlement",
        settlement: { kind: "model-mismatch", attemptId, requestedModel: outcome.requestedModel, actualModel: outcome.actualModel, agentEnded: outcome.agentEnded },
      };
    }
    return { kind: "stop" };
  }

  private async settleSampledReadyStart(
    entry: PendingAction,
    attempts: StartAttempts,
    attemptId: string,
    pane: WorkspaceCreateActionResult,
    sample: NonNullable<ReturnType<StartAttempts["verifiedSample"]>>,
    matches: () => Promise<boolean>,
  ): Promise<Readonly<{ kind: "proof"; proof: ReadyProof | undefined }> | Readonly<{ kind: "settlement"; settlement: ManagedStartSettlement }>> {
    const ready = this.readyAgent(await this.listStartAgents(entry), sample, pane, true);
    if (ready === undefined || !await matches()) return { kind: "proof", proof: undefined };
    const checked = await this.checkSampledGeminiMismatch(entry, attempts, attemptId, pane, sample);
    if (checked.kind === "settlement") return checked;
    if (checked.kind === "stop") return { kind: "proof", proof: undefined };
    return { kind: "proof", proof: attempts.settleReadyLaunch(attemptId, sample.marker, ready.proof, checked.modelUnchecked === true) };
  }

  private async reportReadyStart(entry: PendingAction, attempts: StartAttempts, attemptId: string,
    pane: WorkspaceCreateActionResult, generation: number, snapshot?: ReturnType<ActionExecutor["captureLaunchSnapshot"]>): Promise<ManagedStartSettlement | undefined> {
    try {
      const sample = attempts.verifiedSample(attemptId, generation, this.managedLaunchLegs.get(entry.link) ?? "");
      const matches = async () => sample !== undefined && await this.readPaneTerminalId(entry, pane.paneId, snapshot?.pane) === pane.terminalId
        && sameLaunchProcess(await this.readMarkedProcess(entry, pane.paneId, sample.marker), sample.process);
      let proof = attempts.readyProof(attemptId);
      if (proof === undefined && sample !== undefined && await matches()) {
        const settled = await this.settleSampledReadyStart(entry, attempts, attemptId, pane, sample, matches);
        if (settled.kind === "settlement") return settled.settlement;
        proof = settled.proof;
      }
      if (proof === undefined) return undefined;
      const state = await this.provenProcessState(proof);
      if (state === "exited") {
        if (sample !== undefined && this.platform !== "win32") retireLauncherAfterExit(sample.marker.link, proof.pid, error => this.onDiagnostic("Managed launch claim retirement failed", error));
        return { kind: "ready", attemptId, process: "exited" };
      }
      if (state !== "running" || sample === undefined || !sameLaunchProcess(sample.process, proof) || !await matches()) return undefined;
      const rows = (await this.listStartAgents(entry)).filter(agent => agent.pane_id === pane.paneId || agent.terminal_id === pane.terminalId);
      const row = rows.length === 1 ? rows[0] : undefined;
      const kind = sample.marker.runtime?.kind;
      if (kind === undefined || row?.pane_id !== pane.paneId || row.terminal_id !== pane.terminalId || row.workspace_id !== pane.workspaceId
        || row.agent !== herdrAgentKindFor(kind) || row.state_change_seq === undefined || row.state_change_seq < proof.sequence
        || !await matches()) return undefined;
      const anchor = { sequence: row.state_change_seq, name: row.name ? row.name : null };
      snapshot?.anchor({ ...anchor, kind }, sample);
      return { kind: "ready", attemptId, process: "running", ...anchor };
    } catch (error) {
      this.onDiagnostic("Managed launch readiness unavailable", error);
      return undefined;
    }
  }

  /** Exited only on positive evidence: no such pid, or a different process born under it. */
  private async provenProcessState(proof: ReadyProof): Promise<"running" | "exited" | "unknown"> {
    try { process.kill(proof.pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return "exited";
      if ((error as NodeJS.ErrnoException).code !== "EPERM") return "unknown";
    }
    const birth = await this.startProcessReader?.readBirth(proof.pid);
    if (birth === undefined) return "unknown";
    return birth.startedAtMs === proof.startedAtMs ? "running" : "exited";
  }

  private async proveStartForeground(entry: PendingAction, { paneId, terminalId, workspaceId }: WorkspaceCreateActionResult,
    sample: NonNullable<ReturnType<StartAttempts["verifiedSample"]>>, snapshot?: ReturnType<ActionExecutor["captureLaunchSnapshot"]>) {
    const matches = async () => (await this.readPaneTerminalId(entry, paneId, snapshot?.pane)) === terminalId
      && sameLaunchProcess(await this.readMarkedProcess(entry, paneId, sample.marker), sample.process);
    try {
      if (!await matches()) return undefined;
      const agents = (await this.listStartAgents(entry)).filter(agent =>
        agent.pane_id === paneId || agent.terminal_id === terminalId);
      const agent = agents.length === 1 ? agents[0] : undefined;
      if (agent?.pane_id !== paneId || agent.terminal_id !== terminalId || agent.workspace_id !== workspaceId) return undefined;
      const foreground = managedStartForeground(agent);
      if (foreground === undefined || !await matches()) return undefined;
      if (foreground.kind === sample.marker.runtime?.kind) snapshot?.anchor(foreground, sample);
      return foreground;
    } catch (error) {
      this.onDiagnostic("Managed launch foreground unavailable", error);
      return undefined;
    }
  }

  private async executeStartAttempt(
    entry: PendingAction,
    request: Extract<ConnectorActionRequestFrame, { action: "workspace.create" | "agent.start" }>,
  ): Promise<WorkspaceCreateActionResult | AgentStartActionResult> {
    const create = request.action === "workspace.create";
    const run = () => create ? this.executeWorkspaceCreate(entry) : this.executeAgentStart(entry);
    const attempt = create ? undefined : request.payload.attempt;
    const attemptId = create ? request.payload.attemptId : attempt?.id;
    if (attemptId === undefined) return await this.executeWithoutHostAttempt<WorkspaceCreateActionResult | AgentStartActionResult>(entry, run);
    const attempts = this.requireStartAttempts(entry);
    const allowed = create ? attempts.canCreate(attemptId)
      : attempts.canStart(attemptId, request.daemonGeneration, request.payload.paneId, attempt!.terminalId);
    const claim = `${request.action}:${attemptId}`;
    if (!allowed || this.claimedStartAttempts.has(claim)) {
      throw new ActionRefusalError("not-authorized", "Attempt is unavailable");
    }
    const launch = request.action === "agent.start" ? request.payload : undefined;
    const releaseLaunch = launch === undefined ? undefined : this.claimManagedLaunch(entry, launch.paneId, launch.name);
    const releaseStore = this.claimStartStore(claim);
    try {
      const result = await run().catch(error => {
        if (entry.fallbackBusy === undefined) this.recordStartRefusal(entry, attempts, attemptId, create, error);
        throw error;
      });
      settleFinalStart(attempts, attemptId, result);
      return result;
    } finally {
      releaseLaunch?.();
      releaseStore();
      const finish = entry.finishAfterFallbackCleanup;
      finish?.();
    }
  }

  /** Settles the refusal and the claims of an attempt a gateway start made for itself. */
  private async executeWithoutHostAttempt<Result>(entry: PendingAction, run: () => Promise<Result>): Promise<Result> {
    try {
      const result = await run().catch(error => {
        this.recordMadeStartRefusal(entry, error);
        throw error;
      });
      this.recordMadeStartResult(entry, result);
      return result;
    } finally {
      entry.madeStart?.release();
    }
  }

  /** The agent runs, so a changed link or fence cannot refuse it now, and a failed write only loses the record. */
  private recordMadeStartResult(entry: PendingAction, result: unknown): void {
    const made = entry.madeStart;
    if (made?.bound !== true || this.startAttempts === undefined) return;
    try { settleFinalStart(this.startAttempts, made.id, result); }
    catch (error: unknown) { this.onDiagnostic("Could not record the started agent", error); }
  }

  /** A failure to record never replaces the error that caused it. */
  private recordMadeStartRefusal(entry: PendingAction, error: unknown): void {
    const made = entry.madeStart;
    if (made?.bound !== true || entry.fallbackBusy !== undefined || this.startAttempts === undefined) return;
    try { this.recordStartRefusal(entry, this.startAttempts, made.id, false, error); }
    catch (writeError: unknown) { this.onDiagnostic("Could not record managed launch refusal", writeError); }
  }

  /** A gateway start the host sent no attempt for gets the same full record, under its request ID. */
  private async withStartAttempt(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    gemini: Extract<LaunchRouteOutcome, { accepted: true }> | undefined) {
    if (gemini?.childEnv === undefined || request.payload.attempt !== undefined) return request;
    const attempts = this.requireStartAttempts(entry);
    const { paneId, name } = request.payload;
    const { target } = await this.readGeminiPane(entry, paneId);
    const id = request.requestId;
    const releaseLaunch = this.claimManagedLaunch(entry, paneId, name);
    const releaseStore = this.claimStartStore(`agent.start:${id}`);
    const claimed = { id, bound: false, release: () => { releaseLaunch(); releaseStore(); } };
    // Held from here, so every way out releases both claims.
    entry.madeStart = claimed;
    if (!attempts.consumeCreate(id, request.daemonGeneration)) {
      throw new ActionRefusalError("not-authorized", "Attempt is unavailable");
    }
    attempts.bind(id, request.daemonGeneration, target);
    claimed.bound = true;
    const made = { ...request, payload: { ...request.payload, attempt: { id, terminalId: target.terminalId } } };
    entry.request = made;
    return made;
  }

  private earlierStarts(entry: PendingAction): Promise<void>[] {
    const start = entry.request;
    if (start.action !== "agent.start") return [];
    const { paneId, resumeSessionId } = start.payload;
    // An earlier start that has not replied is still refused by the claims below; only its undo is waited for.
    return [...this.runningStarts].flatMap(([{ request, settled }, ended]) => settled && request.action === "agent.start"
      && (request.payload.paneId === paneId || (resumeSessionId !== undefined && request.payload.resumeSessionId === resumeSessionId))
      ? [ended] : []);
  }

  private async waitForEarlierStarts(entry: PendingAction, earlier: readonly Promise<void>[]): Promise<void> {
    const waited = await new Promise<boolean>((resolve) => {
      const cancel = this.timer(() => resolve(false),
        Math.max(0, Math.floor(entry.deadline.remainingMs() - LAUNCH_ROUTE_REPLY_RESERVE_MS)));
      const end = () => { cancel(); resolve(true); };
      entry.abort.signal.addEventListener("abort", end, { once: true });
      void Promise.allSettled(earlier).then(end);
    });
    if (!waited) throw new ActionRefusalError("busy", "An earlier launch for this pane or session has not ended");
    this.assertRunnable(entry);
  }

  private claimStartStore(claim: string): () => void {
    this.claimedStartAttempts.add(claim);
    return () => {
      this.claimedStartAttempts.delete(claim);
      if (!this.accepting && this.claimedStartAttempts.size === 0) this.startAttempts?.close();
    };
  }

  private claimManagedLaunch(entry: PendingAction, paneId: string, name: string): () => void {
    if (this.managedLaunchPanes.has(paneId) || this.managedLaunchNames.has(name)) {
      throw new ActionRefusalError("busy", "Managed launch is pending");
    }
    this.managedLaunchPanes.set(paneId, entry);
    this.managedLaunchNames.set(name, entry);
    return () => {
      this.managedLaunchPanes.delete(paneId);
      this.managedLaunchNames.delete(name);
    };
  }

  private recordStartRefusal(entry: PendingAction, attempts: StartAttempts, id: string, create: boolean, error: unknown): void {
    const disposition = failureDisposition(entry.request.action, error);
    const provenRefusal = entry.sent ? create && startRefusedWithoutEffect(error) && this.isCurrentLink(entry.link)
      : this.admit(entry).kind === "ok";
    if (disposition.kind !== "refused" || !provenRefusal
      || !["invalid-name", "invalid-payload", "mcp-list-unavailable", "profile-unverified", "agent-cli-resolved-to-script", "session-not-found", "resume-model-unknown", "unsupported-action"].includes(disposition.code)) return;
    // Older connectors replay durable refusal codes verbatim after a rollback.
    const storedCode = disposition.code === "mcp-list-unavailable" || disposition.code === "resume-model-unknown" ? "invalid-payload" : disposition.code;
    try { attempts.refuse(id, entry.request.daemonGeneration, create, storedCode, create ? undefined : entry.request.requestId); }
    catch (writeError) { this.onDiagnostic("Could not record managed launch refusal", writeError); }
  }

  private sampleStart(request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>, current = () => true): void {
    const { attempt, paneId } = request.payload;
    if (attempt === undefined) return;
    // The foreground can change before this read, so the sample carries no launch identity.
    setImmediate(() => {
      if (!current()) return;
      void this.readStartSample(request.daemonGeneration, paneId, attempt.terminalId).then(process => {
        if (current()) this.startAttempts?.sampleStart(attempt.id, request.daemonGeneration, paneId, process);
      }).catch(error => this.onDiagnostic("Could not record managed launch sample", error));
    });
  }

  private readStartForeground(request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>, method: string, result: string) {
    return this.client.request(this.nodeId, method, { pane_id: request.payload.paneId }, result, {
      expectedGeneration: request.daemonGeneration, deadline: Deadline.after(2_000, this.clock),
    });
  }

  private async readMarkedProcess(entry: PendingAction, paneId: string, marker: LaunchMarker,
    observe?: (reading: MarkedProcessObservation) => void) {
    const read = async () => (await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId },
      "pane_process_info", undefined, { readOnly: true })).process_info;
    const info = await read();
    return this.verifyMarkedProcess(marker, { info, pid: markedProcess(info, marker) }, read, observe);
  }

  private async verifyMarkedProcess(marker: LaunchMarker, first: { info: unknown; pid: number | undefined },
    read: () => Promise<unknown>, observe?: (reading: MarkedProcessObservation) => void, notBeforeMs = -Infinity, bounds?: ProcessReadBounds) {
    const birth = first.pid === undefined ? undefined : await this.startProcessReader?.readBirth(first.pid);
    if (birth === undefined || birth.startedAtMs < notBeforeMs) {
      observe?.({ first: foregroundProcessSummary(first.info), pidBirthMs: birth?.startedAtMs ?? null, reread: "not-attempted",
        reason: first.pid === undefined ? "marker-not-found" : birth === undefined ? "birth-unavailable" : "birth-before-write" });
      return undefined;
    }
    const second = await read().catch((error: unknown) => {
      observe?.({ first: foregroundProcessSummary(first.info), pidBirthMs: birth.startedAtMs, reread: "failed" });
      throw error;
    });
    const matched = markedProcess(second, marker) === first.pid
      && await this.markedEnvironmentMatches(marker, birth, bounds);
    observe?.({ first: foregroundProcessSummary(first.info), pidBirthMs: birth.startedAtMs, reread: matched ? "matched" : "changed",
      second: foregroundProcessSummary(second) });
    return matched ? birth : undefined;
  }

  private async markedEnvironmentMatches(marker: LaunchMarker, agent: ProcessIdentity, bounds?: ProcessReadBounds): Promise<boolean> {
    const { childEnv } = marker;
    if (childEnv === undefined) return true;
    try {
      return await isMarkedGeminiAgent({ ...marker, childEnv }, agent, {
        platform: this.platform, readEnvironment: this.hasGeminiChildEnvironment, windowsPrivacy: this.windowsPrivacy,
        onDiagnostic: this.onDiagnostic,
        bounds: this.platform !== "win32" ? bounds
          : { signal: bounds?.signal, timeoutMs: Math.min(bounds?.timeoutMs ?? WINDOWS_GEMINI_PROOF_MS, WINDOWS_GEMINI_PROOF_MS) },
      }) === true;
    } catch (error) {
      this.onDiagnostic("Gemini launch owner could not be read", error);
      return false;
    }
  }

  /** Windows: read once for each daemon generation. A failed read is no identity and is tried again. */
  private async readWindowsHerdrIdentity(generation: number, paneId: string, deadline: Deadline,
    signal = new AbortController().signal): Promise<string | undefined> {
    if (this.herdrIdentity?.generation === generation) return this.herdrIdentity.identity;
    const table = this.processTable;
    if (table === undefined) return undefined;
    try {
      const reply = await this.client.request(this.nodeId, "pane.process_info", { pane_id: paneId }, "pane_process_info",
        { expectedGeneration: generation, deadline });
      const shellPid = asOptionalRecord(reply.process_info)?.shell_pid;
      const read = await this.readTableRows(table, deadline.remainingMs(), signal);
      const identity = read.kind === "ok" && typeof shellPid === "number" ? windowsHerdrIdentity(read.rows, shellPid) : undefined;
      if (identity !== undefined) this.herdrIdentity = { generation, identity };
      return identity;
    } catch (error) {
      this.onDiagnostic("Gemini could not identify the running Herdr", error);
      return undefined;
    }
  }

  /** For the unrouted check, which on Windows learns the running Herdr from one pane's shell. */
  public async readGeminiDaemonIdentity(generation: number, paneId: string, deadline: Deadline): Promise<void> {
    if (this.platform === "win32") await this.readWindowsHerdrIdentity(generation, paneId, deadline);
  }

  /** Gemini's reading of which Herdr is running; the Codex checks keep `daemonSocketIdentity`. */
  public geminiDaemonIdentity(generation: number): string | undefined {
    if (this.platform !== "win32") return this.daemonSocketIdentity();
    return this.herdrIdentity?.generation === generation ? this.herdrIdentity.identity : undefined;
  }

  private async sampleMarkedStart(request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    launcher: PreparedManagedLauncher, expectedTerminal: string, notBeforeMs: number, deadline: Deadline, actionDeadline: Deadline) {
    const { attempt, paneId } = request.payload;
    let process: ProcessIdentity | undefined;
    let reading: MarkedProcessObservation | "terminal-unread" | "terminal-mismatch" | "read-failed" = "terminal-unread";
    let daemonIdentity: string | undefined;
    const captureSocketIdentity = () => {
      if (launcher.kind !== "gemini" || this.platform === "win32") return undefined;
      try { return this.client.readSocketIdentity?.(); }
      catch { this.onDiagnostic("Gemini launch could not read the Herdr socket identity"); return undefined; }
    };
    const initialIdentity = captureSocketIdentity();
    try {
      const pane = await this.readStartForeground(request, "pane.get", "pane_info");
      const terminalId = asOptionalRecord(pane.pane)?.terminal_id;
      if (typeof terminalId === "string" && terminalId.length > 0) reading = "terminal-mismatch";
      if (terminalId === expectedTerminal) {
        reading = "read-failed";
        process = await this.pollMarkedStart(request, launcher, notBeforeMs, deadline, observed => { reading = observed; });
      }
    } catch (error) {
      this.logStartDiagnostic(request.requestId, "sampling", `read_error=${safeErrorName(error)}`);
    }
    // A proof that lands after the window does not count.
    if (this.windowsGemini(launcher) && deadline.expired()) process = undefined;
    if (process === undefined) this.logStartDiagnostic(request.requestId, "sampling", `phase=sample notBeforeMs=${notBeforeMs} observation=${JSON.stringify(reading)}`);
    if (initialIdentity !== undefined && captureSocketIdentity() === initialIdentity) daemonIdentity = initialIdentity;
    if (this.platform === "win32" && launcher.kind === "gemini") {
      daemonIdentity = await this.readWindowsHerdrIdentity(request.daemonGeneration, paneId,
        Deadline.after(Math.min(WINDOWS_GEMINI_PROOF_MS, actionDeadline.remainingMs()), this.clock));
    }
    if (attempt !== undefined) {
      this.startAttempts?.sampleStart(attempt.id, request.daemonGeneration, paneId, process, process !== undefined, this.clock(), daemonIdentity);
    }
    return process;
  }

  /** Reads the pane until the launched process is proven, gone or out of time. */
  private async pollMarkedStart(request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    launcher: PreparedManagedLauncher, notBeforeMs: number, deadline: Deadline,
    observe: (reading: MarkedProcessObservation) => void): Promise<ProcessIdentity | undefined> {
    const read = async () => (await this.readStartForeground(request, "pane.process_info", "pane_process_info")).process_info;
    do {
      // Asked before the reading: unclaimed then, so whatever it shows was still on the way to the script.
      const unclaimed = launcher.marker.record === undefined && await launcher.armed();
      const info = await read();
      const pid = markedProcess(info, launcher.marker);
      const recordPending = pid !== undefined && await geminiRecordPending(launcher.marker, this.onDiagnostic);
      if (pid !== undefined && !recordPending) {
        const { proven, again } = await this.proveMarkedStart(launcher, { info, pid }, read, observe, notBeforeMs, deadline);
        if (!again) return proven;
      } else {
        observe({ first: foregroundProcessSummary(info), pidBirthMs: null, reread: "not-attempted",
          reason: recordPending ? "record-pending" : "marker-not-found" });
        const pending = launcher.marker.record !== undefined ? await windowsLaunchPending(launcher)
          : unclaimed || startingMarkedProcess(info, launcher.marker) || await launcherInFront(info, launcher);
        if (!pending) break;
      }
      await this.waitForLaunchPoll(deadline);
    } while (!deadline.expired());
    return undefined;
  }

  /** One proof of the process the pane shows; `again` when a slow read on Windows says nothing about the launch. */
  private async proveMarkedStart(launcher: PreparedManagedLauncher, first: { info: unknown; pid: number },
    read: () => Promise<unknown>, observe: (reading: MarkedProcessObservation) => void, notBeforeMs: number, deadline: Deadline) {
    let reason: MarkedProcessObservation["reason"];
    const proven = await this.verifyMarkedProcess(launcher.marker, first, read,
      reading => { reason = reading.reason; observe(reading); }, notBeforeMs,
      // The launch's own time left, which the Windows proof limit never lengthens.
      this.platform === "win32" ? { timeoutMs: deadline.remainingMs() } : undefined);
    return { proven, again: proven === undefined && this.windowsGemini(launcher) && reason === "birth-unavailable" };
  }

  private async listStartAgents(entry: PendingAction, deadline?: Deadline): Promise<readonly RawAgentSnapshot[]> {
    const result = await this.requestDaemon(entry, "agent.list", {}, "agent_list", deadline, { readOnly: true });
    const list = parseRawFeedEvent({ event: "agent.list", agents: result.agents });
    if (list.event !== "agent.list") throw new Error("Managed launch inventory is unavailable");
    return list.agents;
  }

  private async executeHarnessEnd(entry: PendingAction, payload: HarnessEndPayload): Promise<HarnessEndResult> {
    const { identities, startProcessReader } = this;
    const update = identities?.updateHarnessEnd;
    if (identities === undefined || update === undefined || startProcessReader === undefined) {
      throw new ActionRefusalError("unsupported-action", "This connector saves no harness end.");
    }
    const refuse = (words: string) => new ActionRefusalError("launch-precondition-failed", words, words);
    const deadline = Deadline.at(entry.deadline.atMs - CLOSE_REPLY_RESERVE_MS, this.clock);
    const bounds = () => ({ timeoutMs: deadline.remainingMs(), signal: entry.abort.signal });
    return await endHarnessAgent(payload, {
      read: () => identities.read(), update, processExists, readBirth: pid => startProcessReader.readBirth(pid, bounds()),
      nowMs: () => this.wallClock().getTime(),
      listAgents: () => this.listStartAgents(entry, deadline), onError: this.onDiagnostic, refuse,
      assertWanted: () => this.assertRunnable(entry),
      refusedClose: error => isDaemonNotFound(error, "confirmation_required")
        ? new ActionRefusalError("daemon-refused", END_WORDS.confirmation, END_WORDS.confirmation)
        : undefined,
      close: async (owner, reserve, written) => {
        const { paneId, terminalId, process } = payload;
        await this.closePane(entry, { paneId, expectedTerminalId: terminalId }, {
          process, reserve, written, deadline, check: async () => {
            await this.harnessEndRead("process", async () => {
              const birth = await startProcessReader.readHarnessProcess(paneId, owner.agentKind,
                async () => (await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId }, "pane_process_info",
                  deadline, { readOnly: true })).process_info, bounds());
              if (birth?.pid !== process.pid || birth.startedAtMs !== process.startedAtMs) throw new Error(END_WORDS.process);
            });
            const row = asOptionalRecord(await this.harnessEndRead("session",
              () => this.paneAgent(entry, paneId, { readOnly: true }, deadline)));
            if (row?.pane_id !== paneId || row.terminal_id !== terminalId) throw refuse(END_WORDS.pane);
            const session = asOptionalRecord(row?.agent_session);
            if (row.agent !== owner.tuple.agent || session?.agent !== owner.tuple.agent
              || session.source !== owner.tuple.source || session.kind !== owner.tuple.kind || typeof session.value !== "string"
              || providerTupleValue({ ...owner.tuple, value: session.value }) !== payload.sessionId) throw refuse(END_WORDS.session);
          },
        });
      },
    });
  }

  private async harnessEndRead<Result>(check: "session" | "process", read: () => Promise<Result>): Promise<Result> {
    try { return await read(); }
    catch (error: unknown) {
      throw Object.assign(new ActionRefusalError("launch-precondition-failed", END_WORDS[check], END_WORDS[check]), { cause: error });
    }
  }

  /** Run with each complete list, so a switch whose agent never stopped is given up. */
  public async settleSwitches(list: number, newestList: () => number): Promise<void> {
    const { identities, startProcessReader } = this;
    if (identities === undefined || startProcessReader === undefined || this.settlingSwitches) return;
    this.settlingSwitches = true;
    try {
      await settleAgentSwitches({
        identities,
        lastReads: this.switchReads,
        seenDead: this.switchSeenDead,
        endWrites: this.switchEndWrites,
        list,
        newestList,
        onError: (message, error) => this.onDiagnostic(message, error),
        log: this.onDiagnostic,
        readBirth: async (pid) => await startProcessReader.readBirth(pid),
        processExists,
        nowMs: () => this.wallClock().getTime(),
      });
    } catch (error: unknown) {
      this.onDiagnostic("Could not settle saved switches", error);
    } finally {
      this.settlingSwitches = false;
    }
  }

  private async executeAgentSwitch(entry: PendingAction, payload: AgentSwitchActionPayload): Promise<AgentSwitchActionResult> {
    const { identities, startProcessReader } = this;
    if (identities === undefined || startProcessReader === undefined) {
      throw new ActionRefusalError("unsupported-action", "This connector saves no switch");
    }
    return await runAgentSwitch(payload, {
      identities,
      model: {
        refusal: async (paneId, status) => await this.readModelSwitchRefusal(entry, paneId, status),
        newestAnswer: async (sessionId) => await this.geminiAnswer?.(sessionId),
      },
      end: {
        preflight: async (owner, saved) => await this.checkSwitchResume(entry, owner, saved),
        send: async (saved, dispatch) => await this.sendSwitchEnd(entry, saved, dispatch),
        writes: this.switchEndWrites,
      },
      onError: this.onDiagnostic,
      log: this.onDiagnostic,
      listAgents: async () => await this.listStartAgents(entry),
      processInfo: async (paneId) => (await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId }, "pane_process_info",
        undefined, { readOnly: true })).process_info,
      readBirth: async (pid) => await startProcessReader.readBirth(pid),
      nowMs: () => this.wallClock().getTime(),
      newAgentId: () => randomUUID(),
      allowBypass: this.allowBypass,
      readMode: async (sessionId, startedAt) => await this.claudePermissionMode?.(sessionId, startedAt),
      readCodexMode: async (sessionId) => await this.codexPermissionMode?.(sessionId),
      codexSpeed: {
        read: (sessionId, startedAtMs) => this.readSwitchSpeed(sessionId, startedAtMs),
        refusal: (paneId, status) => this.codexSpeedRefusal(entry, paneId, status),
      },
      ...(this.servesMuseSwitch()
        ? { muse: { mode: (sessionId: string) => this.committedMuseSwitchMode(sessionId) } } : {}),
      geminiRoute: (paneId, sessionId) => this.geminiSwitchRoute(paneId, sessionId),
      settingsBypass: async (argv, cwd) => await this.claudeSettingsBypass?.(argv, cwd) ?? "unread",
      // The words go as the cause too, which is what reaches the caller.
      refuse: (code, words) => new ActionRefusalError(code, words, words),
      assertWanted: () => this.assertRunnable(entry),
      ...(this.cancelMissingSwitch === undefined ? {} : { cancelMissing: this.cancelMissingSwitch }),
    });
  }

  private async readModelSwitchRefusal(entry: PendingAction, paneId: string, status: unknown): Promise<ModelSwitchRefusal | undefined> {
    try {
      const reply = await this.requestDaemon(entry, "pane.read",
        { pane_id: paneId, source: "visible", lines: maxPaneReadLines("visible"), format: "ansi" }, "pane_read", undefined, { readOnly: true });
      return modelSwitchRefusal(status, requireText(requireRecord(reply.read, "pane.read read"), "text", "pane.read read"));
    } catch (error: unknown) {
      this.onDiagnostic("Switch check failed: input", safeErrorName(error));
      return "screen-unread";
    }
  }

  private async readSwitchSpeed(sessionId: string, sinceMs: number): Promise<CodexSpeed | undefined> {
    if (this.ownSignIn?.() !== true) return undefined;
    return await this.switchCheck("speedUnread", async () => await this.codexSpeed?.(sessionId, sinceMs));
  }

  private async codexSpeedRefusal(entry: PendingAction, paneId: string, status: unknown): Promise<keyof typeof SWITCH_WORDS | undefined> {
    if (status === "blocked") return "question";
    if (status !== "idle" && status !== "done") return "busy";
    const screen = await this.readSwitchScreen(entry, paneId, undefined, "ansi");
    const reading = screen === undefined ? "unconfirmed" : idleCodexComposerReading(screen);
    switch (reading) {
      case "ready": return undefined;
      case "menu": return "question";
      case "draft": case "queued": case "busy": return reading;
      default: return "input";
    }
  }

  /** The model is one the agent's route serves, and the command line would name it. Nothing has ended yet. */
  private async checkGeminiSwitchModel({ model, effort }: ModelPair, gateway: boolean): Promise<void> {
    const built = buildLaunchFlags({ kind: "gemini", model, ...(effort === null ? {} : { effort }) });
    if (!built.accepted || !built.flags.includes("--model")) throw switchRefusal("modelNotPassed");
    const named = built.flags[built.flags.indexOf("--model") + 1]!;
    if (gateway) {
      try { requireGatewayModel(true, built.flags); }
      catch (error: unknown) {
        this.onDiagnostic("Switch check failed: modelNotServed", safeErrorName(error));
        throw switchRefusal("modelNotServed");
      }
      await this.requireInstalledGatewayModel(named);
      return;
    }
    const listed = await this.switchCheck("modelsUnread", async () => await this.geminiModels?.());
    if (listed === undefined) throw switchRefusal("modelsUnread");
    if (!listed.includes(named) && (effort === null || !listed.includes(`${model}-${effort}`))) throw switchRefusal("modelNotServed");
  }

  private async requireStartGatewayModel(asksGateway: boolean, flags: readonly string[], local: LocalResume | undefined): Promise<void> {
    if (local?.returningModel === true) return;
    await this.requireInstalledGatewayModel(requireGatewayModel(asksGateway, flags));
  }

  private async requireInstalledGatewayModel(model: string | undefined): Promise<void> {
    if (model === undefined) return;
    const listed = await this.geminiModels?.().catch((error: unknown) => {
      this.onDiagnostic("Could not read the installed agy models", safeErrorName(error));
      return undefined;
    });
    if (listed === undefined) {
      this.onDiagnostic(`agy models unavailable; checking ${model} against the Gemini gateway list only`);
      return;
    }
    if (!gatewayGeminiModelListed(model, listed)) throw geminiLaunchRefused(geminiModelUnlistedCause(model));
  }

  private geminiSwitchRoute(paneId: string, sessionId: string): ManagedRoute | undefined {
    const conversation = this.geminiConversation(paneId, sessionId);
    if (conversation === "own-login") return undefined;
    const route = conversation === "gateway" ? this.switchGeminiRoute?.() : undefined;
    if (route === undefined) throw new Error(`Gemini conversation route: ${conversation}`);
    // A saved gateway conversation still needs that route while the live report falls back to own sign-in.
    return { ...route, label: GEMINI_GATEWAY_ROUTE_LABEL };
  }

  private async checkSwitchResume(entry: PendingAction, owner: AgentIdentityRecord, saved: SavedSwitch): Promise<void> {
    const { home, sessionId, permissionMode } = saved;
    await this.refuseOverSwitch(home.paneId, sessionId, saved.id);
    const cwd = home.agentFolder ?? home.cwd;
    const { lastName: name } = owner;
    if (name === undefined || !isValidAgentName(name)) throw switchRefusal("unnamed");
    if (permissionMode === "bypass" && !this.allowBypass) throw switchRefusal("bypass");
    if (!isAbsolute(cwd)) throw switchRefusal("folderUnavailable");
    await this.switchCheck("folderUnavailable", async () => {
      await access(cwd, fsConstants.X_OK);
      if (!(await stat(cwd)).isDirectory()) throw switchRefusal("folderUnavailable");
    });
    const agents = await this.switchCheck("gone", () => this.listStartAgents(entry));
    const source = agents.find((row) => row.terminal_id === home.terminalId && row.pane_id === home.paneId);
    const others = agents.filter((row) => row !== source);
    const gemini = owner.agentKind === "gemini";
    const codex = owner.agentKind === "codex";
    const listed = gemini ? "agy" : owner.agentKind;
    if (others.some((row) => row.name === name)) throw switchRefusal("nameTaken");
    if (others.some((row) => row.agent_session?.agent === listed && row.agent_session.value === sessionId)) throw switchRefusal("twoPanes");
    if (gemini) await this.checkGeminiSwitch(entry, saved, cwd, name, owner.launchSettings);
    else if (codex) await this.checkCodexSwitch(entry, saved, cwd, name, owner);
    else if (owner.agentKind === "muse") await this.checkMuseSwitch(entry, saved, cwd, name);
    else await this.checkSwitchRoute(entry, saved, cwd);
    // Outside the check below, so a refusal keeps its own reason before the session ends.
    if (owner.githubRepo === undefined) await this.githubWorktreeStep(() => this.withoutRepository());
    else await this.switchCheck("github", async () => {
      this.requireGitHubLaneReady();
      if (this.githubLaneCommands === undefined) throw switchRefusal("github");
      await probeGitHubWorktree(cwd, this.githubLaneCommands, entry.abort.signal, owner.githubRepo, this.environment, true);
    });
    // agy's and Codex's own checks answer for their folder trust.
    if (gemini || codex || owner.agentKind === "muse") return;
    const trust = await this.switchCheck("trust", async () => await this.seedTrust?.({
      kind: "claude", workingDirectory: cwd, permissionMode, checkOnly: true,
    }));
    if (trust !== "already-trusted" && trust !== "seeded") throw switchRefusal("trust");
  }

  private async checkMuseSwitch(entry: PendingAction, saved: SavedSwitch, workingDirectory: string, name: string): Promise<void> {
    const { sessionId, permissionMode, home: { paneId } } = saved;
    const proof = this.museProof;
    if (!this.servesMuseSwitch() || proof?.back === undefined || saved.forRole === true || saved.launch !== undefined) {
      throw switchRefusal("unsupported");
    }
    if (await this.committedMuseSwitchMode(sessionId) === permissionMode) throw switchRefusal("sameMode");
    this.checkMuseStart({ kind: "muse", name, paneId, workingDirectory, permissionMode, args: [] });
    const payload: AgentStartActionPayload = { kind: "muse", name, paneId, workingDirectory, resumeSessionId: sessionId,
      permissionMode, args: [] };
    const resolved = await this.switchCheck("signIn", async () => await this.resolveStartRoute(null, entry, payload, true, false));
    try {
      const route = await this.switchCheck("signIn", () => this.museStartRoute(payload, true, () => resolved));
      const verify = museLaunchCheck(route);
      if (verify === undefined || route.muse === undefined) throw switchRefusal("signIn");
      await this.switchCheck("signIn", async () => {
        this.requireMusePaneSetup(route);
        await this.checkAgentPresence(entry, "muse");
        await verify();
      });
      const available = await this.switchCheck("conversationUnreadable", () => this.checkResume(entry,
        { kind: "muse", sessionId, workingDirectory, gatewayRoute: undefined, muse: route.muse }));
      if (!available) throw switchRefusal("conversationUnavailable");
      const trust = await this.switchCheck("museTrust", async () => await this.seedTrust?.({
        kind: "muse", workingDirectory, permissionMode, checkOnly: true,
      }));
      if (trust !== "already-trusted" && trust !== "seeded") throw switchRefusal("museTrust");
      const endpoint = museGatewayEndpoint(route.muse);
      const info = await this.switchCheck("process", async () => (await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId },
        "pane_process_info", undefined, { readOnly: true })).process_info);
      const matches = await this.switchCheck("process", async () => await proof.back?.(info, endpoint, museSwitchBudget(entry), entry.abort.signal));
      if (matches === undefined) throw switchRefusal("process");
      if (matches !== sessionId) throw switchRefusal("processChanged");
      const held = await this.switchCheck("process", () => proof.held(sessionId));
      if (held === undefined) throw switchRefusal("process");
      if (!held) throw switchRefusal("processChanged");
    } finally {
      if (resolved.accepted) resolved.release?.();
    }
  }

  private async committedMuseSwitchMode(sessionId: string): Promise<AgentPermissionMode> {
    const { mode, cutOff, missing } = await this.switchCheck("modeUnread", () => this.readMuseMode({ sessionId }));
    if (cutOff || missing || (mode !== "default" && mode !== "bypass")) throw switchRefusal("modeUnread");
    return mode;
  }

  private async checkSwitchRoute(entry: PendingAction, saved: SavedSwitch, cwd: string): Promise<void> {
    const { sessionId, expectedRoute } = saved;
    const { conversation } = await this.switchCheck("conversationUnreadable", () => this.answerResume(entry, sessionId, cwd));
    if (conversation !== "held") throw switchRefusal(conversation === "profile-unverified" ? "profile"
      : conversation === "saved-twice" ? "twice" : conversation === "unreadable" ? "conversationUnreadable" : "conversationUnavailable");
    const account = this.switchPaidAccount(saved);
    const route = await this.switchCheck("signIn", () => Promise.resolve(this.switchRoute?.("claude")));
    if (route?.current?.route === "unusable") throw switchRefusal("signIn");
    if (expectedRoute === undefined ? route?.current?.route === "configured" : !sameWayIn(route?.managed, expectedRoute)) {
      throw switchRefusal("routeChanged");
    }
    if (expectedRoute === undefined && this.ownSignIn?.() !== true) throw switchRefusal("signIn");
    if (account !== null && route?.managed?.label !== GATEWAY_ROUTE_LABEL) throw switchRefusal("signIn");
    if (expectedRoute?.label === GATEWAY_ROUTE_LABEL
      && !await this.switchCheck("signIn", () => this.switchGatewayReady?.(Math.floor(entry.deadline.remainingMs() / 2)) ?? Promise.resolve(false))) {
      throw switchRefusal("signIn");
    }
    await this.switchCheck("signIn", () => this.checkAgentPresence(entry, "claude"));
  }

  /** What an unasked Codex resume would refuse on, asked while the agent still runs. */
  private async checkCodexSwitch(entry: PendingAction, saved: SavedSwitch, cwd: string, name: string,
    owner: AgentIdentityRecord): Promise<void> {
    const { sessionId, permissionMode, home: { paneId } } = saved;
    if (saved.codexSpeed !== undefined) {
      if (this.ownSignIn?.() !== true) throw switchRefusal("routeChanged");
      requireSavedOwnLogin("codex", true, this.switchRoute);
    }
    const resume = { kind: "codex" as const, sessionId };
    const held = await this.switchCheck("conversationUnreadable", () => this.checkResume(entry,
      { ...resume, workingDirectory: cwd, gatewayRoute: undefined }));
    if (!held) throw switchRefusal("conversationUnavailable");
    await this.switchCheck("signIn", () => this.checkAgentPresence(entry, "codex"));
    const trust = await this.switchCheck("codexTrust", async () => await this.seedTrust?.({ kind: "codex", workingDirectory: cwd, checkOnly: true }));
    if (trust !== "already-trusted" && trust !== "seeded") throw switchRefusal("codexTrust");
    const account = this.switchPaidAccount(saved);
    const sinceMs = currentLaunchAtMs(undefined, owner);
    const changed = await this.sessionChange(entry, resume, sinceMs);
    const { model, effort: resumedEffort } = resumedModelAndEffort("codex", {}, owner.launchSettings, { ...changed, newer: sinceMs !== undefined });
    const grokChecked = isGrokAccount(account) ? grokCodexLaunch(model, resumedEffort, true) : undefined;
    if (grokChecked !== undefined && !grokChecked.ok) throw startRefusal(grokChecked.cause);
    const effort = grokChecked === undefined ? resumedEffort : grokChecked.effort;
    const payload: AgentStartActionPayload = { kind: "codex", name, paneId, workingDirectory: cwd, resumeSessionId: sessionId,
      permissionMode, args: [], ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }),
      ...(saved.agentRole === undefined ? {} : { agentRole: saved.agentRole }) };
    await this.placeRole(entry, payload, resume);
    const route = await this.codexSwitchLaunchRoute(entry, account, payload);
    try {
      const args = await this.codexSwitchLaunchArgs(entry, payload, account, route, owner);
      if (saved.codexSpeed !== undefined && route.managedRoute !== undefined) throw switchRefusal("routeChanged");
      await this.requirePaidModel(entry, account, payload, true);
      const speed = resumedCodexSpeed(saved.codexSpeed, owner.launchSettings, changed, sinceMs);
      await this.checkCodexSwitchHooks(entry, saved, cwd, [...args, ...codexSpeedFlags(speed)]);
    } finally {
      route.release?.();
    }
  }

  private async codexSwitchLaunchRoute(entry: PendingAction, account: LaunchAccount, payload: AgentStartActionPayload) {
    const needsGateway = this.ownSignIn?.() !== true;
    const route = await this.resolveStartRoute(account, entry, payload, needsGateway, false);
    // A paid resume opens its session marker only when it actually starts.
    this.requirePaidRoute(account, route, entry.request.requestId, false);
    if (!route.accepted) {
      if (route.reason === GATEWAYS_MOVING) throw launchRouteRefusal(route, needsGateway);
      throw switchRefusal("signIn");
    }
    if (needsGateway && route.managedRoute === undefined) {
      route.release?.();
      throw switchRefusal("signIn");
    }
    return route;
  }

  private async codexSwitchLaunchArgs(entry: PendingAction, payload: AgentStartActionPayload, account: LaunchAccount,
    route: Extract<LaunchRouteOutcome, { accepted: true }>, owner: AgentIdentityRecord): Promise<readonly string[]> {
    const launch = buildLaunchFlags(payload);
    if (!launch.accepted) throw new ActionRefusalError("invalid-payload", launch.reason);
    const started = this.withPaidCodex(account, payload, { pinned: false, resumed: true }, route, launch.flags);
    const corpus = await this.corpusMcpFlags?.("codex") ?? { accepted: true, flags: [] };
    if (!corpus.accepted) throw new ActionRefusalError(corpus.code ?? "invalid-payload", corpus.reason, corpus.startCause);
    const corpusFlags = [...corpus.flags, ...setupCheckToolFlags("codex", payload.name)];
    const ownPane = codexOwnPaneFlags(corpusFlags, payload.paneId, false);
    const permission = payload.permissionMode === "bypass" ? bypassLaunchFlags("codex") ?? [] : [];
    const hidden = this.startEnvironment(entry, payload).CAIRN_AGENT_KIND === "lane" ? owner.hiddenSkills : undefined;
    return [...started.route.flags, ...started.launchFlags, ...permission, ...corpusFlags,
      ...(owner.githubRepo === undefined ? [] : ["-c", "allow_login_shell=false"]),
      ...codexLaunchExtraFlags("codex", hidden), ...ownPane.pane];
  }

  private async checkCodexSwitchHooks(entry: PendingAction, saved: SavedSwitch, cwd: string, args: readonly string[]): Promise<void> {
    const check = this.identities?.codexHookTrust;
    const context = await this.codexSwitchHookContext(entry, saved, cwd).catch((error: unknown) => {
      this.onDiagnostic("Codex hook trust context unread", safeErrorName(error));
      return undefined;
    });
    if (check === undefined || context === undefined) throw switchRefusal("codexHooksUnread");
    const verdict = await this.switchCheck("codexHooksUnread", () =>
      check(context, args, entry.abort.signal, entry.deadline.remainingMs() - LAUNCH_ROUTE_REPLY_RESERVE_MS, this.clock));
    this.onDiagnostic(verdict.message);
    if (verdict.unread === true) throw switchRefusal("codexHooksUnread");
    if (verdict.reviewNotNeeded !== true) throw switchRefusal("codexHooksReview");
  }

  private async codexSwitchHookContext(entry: PendingAction, { home, process: target, sessionId }: SavedSwitch, cwd: string): Promise<CodexHookLaunchContext | undefined> {
    const { process_info: info } = await this.requestDaemon(entry, "pane.process_info", { pane_id: home.paneId },
      "pane_process_info", undefined, { readOnly: true });
    if (agentProcessId(info) !== target.pid) return undefined;
    const environment = this.platform === "win32"
      ? await this.codexSwitchWindowsEnvironment(entry, info)
      : await this.codexSwitchPosixEnvironment(entry, target.pid);
    const userHome = environment?.HOME ?? environment?.USERPROFILE;
    if (environment === undefined || userHome === undefined) return undefined;
    const executable = await this.codexSwitchExecutable(harnessArgv(info), environment, cwd);
    if (executable === undefined) return undefined;
    const codexHome = resolveCodexHome(undefined, environment, userHome).path;
    if (!isAbsolute(codexHome)) return undefined;
    if (this.platform === "win32" && await this.codexSessionRoute?.(sessionId, entry.abort.signal, codexHome) === "unreadable") return undefined;
    return { executable, cwd, environment: { ...environment, CODEX_HOME: codexHome } };
  }

  private async codexSwitchExecutable(argv: readonly string[] | undefined, environment: NodeJS.ProcessEnv, cwd: string): Promise<string | undefined> {
    const program = argv?.[0];
    if (program === undefined) return undefined;
    const node = programName(program) === "node";
    const executable = node ? argv?.[1] : program;
    if (executable === undefined) return undefined;
    if (isAbsolute(executable) && !node) return executable;
    const lookup = executable === "codex" && this.platform !== "win32"
      ? inspectAgentEnvironment({ environment, workingDirectory: cwd }).codex : undefined;
    const path = lookup?.status === "found" ? lookup.path : executable;
    const target = await nativeLaunchTarget(path, true);
    return target?.kind === "native" ? target.executable : undefined;
  }

  private async codexSwitchWindowsEnvironment(entry: PendingAction, info: unknown): Promise<NodeJS.ProcessEnv | undefined> {
    const table = await this.readTable(entry, this.requireProcessTable());
    const shellPid = asOptionalRecord(info)?.shell_pid;
    const shell = table.kind === "ok" ? table.rows.find(row => row.pid === shellPid) : undefined;
    // The supported Windows launch inherits the connector's environment.
    // The resume hook check cannot read through cmd.
    if (shell?.kind !== "valid" || classifyPaneCliShell("win32", shell.basename) !== "ps") return undefined;
    return this.environment;
  }

  private async codexSwitchPosixEnvironment(entry: PendingAction, pid: number): Promise<NodeJS.ProcessEnv> {
    const read = this.readSwitchProcessEnvironment ?? readProcessEnvironment;
    const entries = await read(pid, entry.deadline.remainingMs(), entry.abort.signal);
    const environment: NodeJS.ProcessEnv = {};
    for (const key of ["HOME", "PATH", "CODEX_HOME", "CODEX_SQLITE_HOME", "XDG_CONFIG_HOME"]) {
      const prefix = `${key}=`;
      environment[key] = entries.findLast(value => value.startsWith(prefix))?.slice(prefix.length);
    }
    return environment;
  }

  /** The route the start will take, asked while the agent still runs. */
  private async checkGeminiSwitch(entry: PendingAction, saved: SavedSwitch, cwd: string, name: string,
    settings: SavedLaunchSettings | undefined): Promise<void> {
    this.checkGeminiSwitchRoute(saved);
    await this.checkGeminiSwitchStart(entry, saved, cwd, name, settings);
  }

  private checkGeminiSwitchRoute({ home, sessionId, expectedRoute }: SavedSwitch): void {
    let now: ManagedRoute | undefined;
    try { now = this.geminiSwitchRoute(home.paneId, sessionId); }
    catch (error: unknown) {
      this.onDiagnostic("Switch check failed: conversationUnreadable", safeErrorName(error));
      throw switchRefusal("conversationUnreadable");
    }
    if (expectedRoute === undefined ? now !== undefined : !sameWayIn(now, expectedRoute)) throw switchRefusal("routeChanged");
  }

  /** The start would wait or refuse over another agy, so nothing is ended while one may hold the conversation. */
  private async refuseOtherAgy(entry: PendingAction, { home, sessionId, process: target }: SavedSwitch): Promise<void> {
    if (this.platform !== "win32") return;
    const stored = await this.identities?.read();
    if (stored?.kind !== "ok") throw switchRefusal("unreadable");
    const holder = await this.switchCheck("process", async () => await geminiElsewhereOnWindows({
      conversation: sessionId,
      own: target.pid,
      otherSaved: new Set(stored.records.filter((record) => record.agentKind === "gemini" && record.tuple.value !== sessionId)
        .map((record) => record.tuple.value)),
      processes: await this.agyProcesses?.(),
      panes: async () => (await this.listStartAgents(entry)).flatMap((row) => {
        const conversation = row.pane_id === home.paneId ? undefined : geminiSessionOf(row.agent_session);
        return conversation === undefined ? [] : [{ paneId: row.pane_id, conversation }];
      }),
      processInfo: async (paneId) => (await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId },
        "pane_process_info", undefined, { readOnly: true })).process_info,
      table: async () => await this.readTable(entry, this.requireProcessTable()),
      onUnread: (error) => this.onDiagnostic("Could not read the other agy panes", error),
    }));
    if (holder === undefined) throw switchRefusal("process");
    if (holder === "this") throw switchRefusal("twoPanes");
    if (holder === "another") throw switchRefusal("geminiElsewhere");
  }

  /** Asks what a Gemini start would refuse on, so that nothing ends which could not be started again. */
  private async checkGeminiSwitchStart(entry: PendingAction, saved: SavedSwitch, cwd: string, name: string,
    settings: SavedLaunchSettings | undefined): Promise<void> {
    const { home: { paneId }, sessionId, permissionMode } = saved;
    const payload: AgentStartActionPayload = { kind: "gemini", name, paneId, resumeSessionId: sessionId, workingDirectory: cwd,
      permissionMode, args: [] };
    const folder = await this.switchCheck("folderUnavailable", async () => await this.geminiResumeFolder(entry, payload)) ?? cwd;
    const route = await this.switchCheck("signIn", async () => {
      const asksGateway = this.asksGeminiGateway(payload, folder);
      return await this.geminiStartRoute(payload, true, asksGateway,
        () => this.resolveStartRoute(null, entry, payload, true, asksGateway));
    });
    try {
      await this.switchCheck("signIn", async () => await this.checkGeminiProgram(entry, route));
      if (saved.launch !== undefined) await this.checkGeminiSwitchModel(saved.launch.to, route.childEnv !== undefined);
      else if (route.childEnv !== undefined) {
        const effective = resumedModelAndEffort("gemini", replayedSettings(settings), settings, { newer: false });
        if (effective.model !== undefined) await this.checkGeminiSwitchModel({ model: effective.model, effort: effective.effort ?? null }, true);
      }
      // A separate agy answers this, which takes seconds: the last look at the screen comes after.
      const held = await this.switchCheck("conversationUnreadable", async () => await this.checkResume(entry, { kind: "gemini",
        sessionId, workingDirectory: folder, gatewayRoute: route.childEnv === undefined ? undefined : route }));
      if (!held) throw switchRefusal("conversationUnavailable");
      await this.checkGeminiSwitchTrust(folder, permissionMode);
    } finally {
      route.release?.();
    }
    // Last, so that the answer is as fresh as it can be after the slow questions.
    await this.refuseOtherAgy(entry, saved);
  }

  /** The start of a saved switch is unasked, so it needs a folder agy already trusts. */
  private async checkGeminiSwitchTrust(workingDirectory: string, permissionMode: SavedSwitch["permissionMode"]): Promise<void> {
    const trust = await this.switchCheck("geminiTrust", async () => await this.seedTrust?.({ kind: "gemini", workingDirectory,
      readTrusted: true, ...(permissionMode === "bypass" ? { permissionMode } : {}) }));
    if (trust !== "seeded" && trust !== "already-trusted") throw switchRefusal("geminiTrust");
  }

  private async checkGeminiProgram(entry: PendingAction, route: Extract<LaunchRouteOutcome, { accepted: true }>): Promise<void> {
    if (route.childEnv === undefined) await this.checkAgentPresence(entry, "gemini");
    else await this.geminiExecutable();
    const corpus = await this.corpusMcpFlags?.("gemini");
    if (corpus?.accepted === false) throw new ActionRefusalError("launch-precondition-failed", corpus.reason);
  }

  private switchPaidAccount(saved: SavedSwitch): LaunchAccount {
    try {
      return paidStartAccount(this.paidConversationsPath, saved.sessionId, saved.paidKey);
    } catch (error: unknown) {
      if (!(error instanceof PaidStartRefusal)) throw error;
      const grok = isGrokAccount(saved.paidKey) || isGrokAccount(error.recorded);
      throw switchRefusal(error.recorded === undefined ? (grok ? "grokUnreadable" : "paidUnreadable") : (grok ? "grokChanged" : "paidChanged"));
    }
  }

  private async switchCheck<Result>(reason: keyof typeof SWITCH_WORDS, run: () => Promise<Result>): Promise<Result> {
    try {
      return await run();
    } catch (error: unknown) {
      this.onDiagnostic(`Switch check failed: ${reason}`, safeErrorName(error));
      throw switchRefusal(reason);
    }
  }

  private async sendSwitchEnd(entry: PendingAction, saved: SavedSwitch, dispatch: (deadlineAtMs?: number) => void): Promise<boolean | "endLate"> {
    const { home, process: target } = saved;
    const { paneId } = home;
    const kind = await this.switchedKind(saved);
    const windows = this.platform === "win32";
    if (kind === "muse" ? this.platform !== "darwin" : !windows && this.platform !== "darwin" && this.platform !== "linux") {
      throw switchRefusal("unsupported");
    }
    const readInfo = async () => (await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId },
      "pane_process_info", undefined, { readOnly: true })).process_info;
    const tree = windows ? await this.switchWindowsTree(entry, target, await this.switchCheck("tree", readInfo)) : undefined;
    await this.checkSwitchEndTarget(entry, saved, kind, readInfo, tree);
    const lastLookAtMs = await this.requireSwitchIdleAndEmpty(entry, saved, kind);
    if (this.admit(entry).kind !== "ok") throw switchRefusal("waiting");
    const deadlineAtMs = Math.min(lastLookAtMs + SWITCH_END_MAX_SCREEN_AGE_MS,
      this.wallClock().getTime() + entry.deadline.remainingMs(), saved.deadlineAtMs);
    const latestWriteAtMs = Math.min(this.wallClock().getTime() + entry.deadline.remainingMs() + SWITCH_END_MAX_SCREEN_AGE_MS,
      saved.deadlineAtMs);
    dispatch(tree === undefined && kind !== "codex" ? undefined : latestWriteAtMs);
    entry.sent = true;
    if (tree !== undefined && kind !== "muse") return this.endSwitchTreeOnWindows(entry, saved, tree.targets, deadlineAtMs, kind, latestWriteAtMs);
    return kind === "codex" ? this.endSwitchByExit(entry, saved, kind, latestWriteAtMs)
      : this.signalSwitchProcess(entry, target.pid, kind === "muse" ? "Muse" : "Claude");
  }

  private async checkSwitchEndTarget(entry: PendingAction, saved: SavedSwitch, kind: SwitchedKind,
    readInfo: () => Promise<unknown>, tree: Awaited<ReturnType<ActionExecutor["switchWindowsTree"]>> | undefined): Promise<void> {
    const { home, process: target, sessionId } = saved;
    const { paneId, terminalId } = home;
    await this.resizesSettled(entry, paneId);
    const pane = asOptionalRecord((await this.switchCheck("paneUnread", () => this.requestDaemon(entry, "pane.get", { pane_id: paneId },
      "pane_info", undefined, { readOnly: true }))).pane);
    if (pane?.terminal_id !== terminalId) throw this.switchChanged(saved, "pane terminal other");
    if (pane.cwd !== home.cwd) throw this.switchChanged(saved, "pane folder other");
    const museInfo = kind === "muse" ? await this.switchCheck("process", readInfo) : undefined;
    const sessions = await this.switchCheck("process", () => this.switchSessions(entry, kind, saved, pane, museInfo));
    const running = sessions?.get(target.pid);
    // Not read is not changed: only another session that was read is another conversation.
    if (sessions === undefined || running === undefined) throw switchRefusal("process");
    if (running !== sessionId) throw this.switchChanged(saved, `process conversation ${conversationKind(running, sessionId)}`);
    if ([...sessions].some(([pid, session]) => pid !== target.pid
      && (session === sessionId || tree?.targets.some((member) => member.pid === pid)))) throw switchRefusal("twoPanes");
    const info = kind === "muse" ? museInfo : await this.switchCheck("process", readInfo);
    await this.checkSwitchPaidProcess(saved, kind, info);
    const birth = await this.switchCheck("process", async () => await this.startProcessReader?.readBirth(target.pid,
      { timeoutMs: entry.deadline.remainingMs(), signal: entry.abort.signal }));
    if (birth === undefined) throw switchRefusal("process");
    if (birth.startedAtMs !== target.startedAtMs) throw switchRefusal("processChanged");
    const finalInfo = await this.switchCheck("process", readInfo);
    const finalPid = kind === "muse" ? await this.switchCheck("process", () => museInFront(finalInfo, {
      signal: entry.abort.signal, timeoutMs: museSwitchBudget(entry),
    })) : agentProcessId(finalInfo);
    if (finalPid !== target.pid || (tree !== undefined && asOptionalRecord(finalInfo)?.shell_pid !== tree.shellPid)) {
      throw switchRefusal("processChanged");
    }
    if (kind === "muse" && await this.committedMuseSwitchMode(sessionId) === saved.permissionMode) throw switchRefusal("sameMode");
  }

  private async checkSwitchPaidProcess(saved: SavedSwitch, kind: SwitchedKind, info: unknown): Promise<void> {
    const account = this.switchPaidAccount(saved);
    const grok = isGrokAccount(account);
    const seenKey = kind === "gemini" || kind === "muse" ? null
      : await this.switchCheck(grok ? "grokUnreadable" : "paidUnreadable", () => Promise.resolve((kind === "codex" ? codexPaidKey : claudePaidKey)(info)));
    if (seenKey === undefined) throw switchRefusal(kind === "codex" ? "codexLaunchUnreadable" : "launchUnreadable");
    if (seenKey !== account) throw switchRefusal(grok || isGrokAccount(seenKey) ? "grokChanged" : "paidChanged");
  }

  private async endSwitchTreeOnWindows(entry: PendingAction, saved: SavedSwitch,
    targets: readonly WindowsProcessIdentity[], deadlineAtMs: number, kind: Exclude<SwitchedKind, "muse">, latestWriteAtMs: number): Promise<boolean | "endLate"> {
    const { process: target } = saved;
    // A killed Claude leaves the pane's terminal in its own input modes, so on Windows it is first asked to leave.
    if (this.wallClock().getTime() >= deadlineAtMs) {
      entry.sent = false;
      return "endLate";
    }
    // A hard end leaves the pane's keys broken for good, so an agy or Codex that stays is left alone.
    if (kind !== "claude") {
      const ended = await this.endSwitchByExit(entry, saved, kind, latestWriteAtMs);
      return ended === "endLate" ? ended : await this.endLeftBySwitchClaude(entry, targets, target.pid);
    }
    await this.askSwitchClaudeToLeave(entry, saved);
    const lookedAtMs = this.processAlive(target.pid) ? await this.switchClaudeStillIdle(entry, saved) : undefined;
    // A Claude that stays and is not idle may be asking about its background work.
    if (lookedAtMs === undefined) await this.answerBackgroundWorkDialog(entry, saved);
    if (!this.processAlive(target.pid)) return this.endLeftBySwitchClaude(entry, targets, target.pid);
    const hardDeadlineAtMs = Math.min((lookedAtMs ?? 0) + SWITCH_END_MAX_SCREEN_AGE_MS, saved.deadlineAtMs);
    // From the first key on, a Claude that stays now may still leave: never a refusal, and the mark stays.
    if (lookedAtMs === undefined || this.wallClock().getTime() >= hardDeadlineAtMs) {
      await this.noteBackgroundWorkDialog(entry, saved);
      throw switchRefusal("endUnconfirmed");
    }
    const outcome = await this.endCapturedProcesses(targets, { deadlineAtMs: hardDeadlineAtMs, connectorPid: process.pid });
    // It may have left by itself meanwhile.
    if (!outcome.ended.includes(target.pid) && !this.processAlive(target.pid)) {
      return this.endLeftBySwitchClaude(entry, targets.filter(({ pid }) => !outcome.ended.includes(pid)), target.pid);
    }
    if (!outcome.ended.includes(target.pid)) throw switchRefusal("endUnconfirmed");
    const unconfirmed = targets.filter(({ pid }) => !outcome.ended.includes(pid)).map(({ pid }) => pid);
    if (unconfirmed.length > 0) this.onDiagnostic(`Claude end left descendants unconfirmed: ${unconfirmed.join(", ")}`);
    return true;
  }

  private async endSwitchByExit(entry: PendingAction, saved: SavedSwitch, kind: "codex" | "gemini",
    latestWriteAtMs: number): Promise<true | "endLate"> {
    if (await this.askSwitchToExit(entry, { paneId: saved.home.paneId, pid: saved.process.pid }, kind, latestWriteAtMs) === "endLate") return "endLate";
    if (this.processAlive(saved.process.pid)) throw switchRefusal("endUnconfirmed");
    return true;
  }

  /** Claude is gone: what it left running is ended, within what the action has left. */
  private async endLeftBySwitchClaude(entry: PendingAction, targets: readonly WindowsProcessIdentity[], gone: number): Promise<true> {
    const left = targets.filter(({ pid }) => pid !== gone);
    if (left.length > 0 && await this.withinCloseReserve(entry, () => this.endCapturedProcesses(left)) === undefined) {
      this.onDiagnostic("What Claude left running was not ended in time");
    }
    return true;
  }

  /** Ctrl+C twice, as a person leaves an idle Claude; only the process being gone says that it worked. */
  private async askSwitchClaudeToLeave(entry: PendingAction, { home, process: target }: SavedSwitch): Promise<void> {
    const pressCtrlCForExit = async () => {
      try {
        await this.requestDaemon(entry, "pane.send_keys", { pane_id: home.paneId, keys: ["ctrl+c"] }, "ok", undefined, { readOnly: true });
      } catch (error: unknown) {
        this.onDiagnostic("Could not ask Claude to leave", safeErrorName(error));
      }
    };
    await pressCtrlCForExit();
    // Both waits leave the action what a hard end needs.
    const hint = Deadline.after(Math.max(0, Math.min(SWITCH_EXIT_HINT_MS, entry.deadline.remainingMs() - SWITCH_END_MAX_SCREEN_AGE_MS)), this.clock);
    let hinted = false;
    while (this.processAlive(target.pid) && !(hinted = await this.showsExitHint(entry, home.paneId, hint)) && !hint.expired()) {
      await this.waitForLaunchPoll(hint);
    }
    // Without the hint a second key could reach whatever holds the pane by now.
    if (!hinted || !this.processAlive(target.pid)) return;
    await pressCtrlCForExit();
    const gone = Deadline.after(Math.max(0, Math.min(SWITCH_EXIT_WAIT_MS, entry.deadline.remainingMs() - SWITCH_END_MAX_SCREEN_AGE_MS)), this.clock);
    while (this.processAlive(target.pid) && !gone.expired()) await this.waitForLaunchPoll(gone);
  }

  /** /exit, and Enter only once the box is read holding exactly that. Shared by switch and wrong-model Gemini start. */
  private async askSwitchToExit(entry: PendingAction, { paneId, pid }: Readonly<{ paneId: string; pid: number }>,
    kind: "codex" | "gemini", latestWriteAtMs: number): Promise<"endLate" | undefined> {
    const late = () => this.wallClock().getTime() >= latestWriteAtMs;
    const wait = () => Deadline.after(Math.max(0, Math.min(SWITCH_EXIT_WAIT_MS, entry.deadline.remainingMs() - SWITCH_END_MAX_SCREEN_AGE_MS)), this.clock);
    try {
      if (late()) return "endLate";
      await this.requestDaemon(entry, "pane.send_text", { pane_id: paneId, text: "/exit" }, "ok", undefined, { readOnly: true });
      const typed = wait();
      let entered = false;
      while (this.processAlive(pid) && !(entered = await this.holdsExitText(entry, paneId, kind, typed)) && !typed.expired()) {
        await this.waitForLaunchPoll(typed);
      }
      if (!entered || !this.processAlive(pid)) return undefined;
      if (late()) return "endLate";
      await this.requestDaemon(entry, "pane.send_keys", { pane_id: paneId, keys: ["enter"] }, "ok", undefined, { readOnly: true });
    } catch (error: unknown) {
      this.onDiagnostic(`Could not ask ${kind} to leave`, safeErrorName(error));
      return undefined;
    }
    const gone = wait();
    while (this.processAlive(pid) && !gone.expired()) await this.waitForLaunchPoll(gone);
    return undefined;
  }

  private async holdsExitText(entry: PendingAction, paneId: string, kind: "codex" | "gemini", deadline: Deadline): Promise<boolean> {
    const screen = await this.readSwitchScreen(entry, paneId, deadline, "ansi");
    if (screen === undefined) return false;
    if (kind === "gemini") {
      const agy = parseAgyScreen(screen);
      return agy.kind === "draft" && agy.draft.kind === "plain" && agy.draft.rows.join("\n").trim() === "/exit";
    }
    const read = readDeliveryScreen(kind, screen);
    return read.state === "draft" && read.rows.join("").replace(/^\s*>/u, "").trim() === "/exit";
  }

  /** The conversation the checked agy holds. Windows names no lock, so what Herdr lists in the pane stands for it. */
  private async geminiSwitchSessions({ process: target }: SavedSwitch,
    readPane: () => Promise<Record<string, unknown> | undefined>): Promise<ReadonlyMap<number, string> | undefined> {
    const held = await this.switchGeminiConversation?.(target.pid);
    if (held !== undefined) return new Map([[target.pid, held]]);
    if (this.platform !== "win32") return undefined;
    const listed = geminiSessionOf((await readPane())?.agent_session);
    return listed === undefined ? undefined : new Map([[target.pid, listed]]);
  }

  private async switchedKind({ id }: SavedSwitch): Promise<SwitchedKind> {
    const stored = await this.identities?.read();
    if (stored?.kind !== "ok") throw switchRefusal("unreadable");
    const kind = stored.records.find((record) => record.switch?.id === id)?.agentKind;
    if (kind === "claude" || kind === "codex" || kind === "gemini" || kind === "muse") return kind;
    throw switchRefusal("unsupported");
  }

  /** The conversation the checked process holds. Codex names none, so what Herdr lists in the pane stands for it. */
  private async switchSessions(entry: PendingAction, kind: SwitchedKind, saved: SavedSwitch,
    pane: Record<string, unknown>, info: unknown): Promise<ReadonlyMap<number, string> | undefined> {
    if (kind === "muse") {
      if (this.platform !== "darwin" || this.museProof?.back === undefined) throw switchRefusal("unsupported");
      const bounds = { timeoutMs: museSwitchBudget(entry), signal: entry.abort.signal };
      const pid = await museInFront(info, bounds);
      const held = await this.museProof.back(info, undefined, bounds.timeoutMs, bounds.signal);
      return pid !== undefined && typeof held === "string" ? new Map([[pid, held]]) : undefined;
    }
    if (kind === "gemini") return await this.geminiSwitchSessions(saved, () => Promise.resolve(pane));
    if (kind === "claude") return await this.switchClaudeSessions?.();
    const listed = asOptionalRecord(pane.agent_session)?.value;
    return typeof listed === "string" ? new Map([[saved.process.pid, listed]]) : undefined;
  }

  /** With background work Claude asks before it leaves. The person was told that the work stops. */
  private async answerBackgroundWorkDialog(entry: PendingAction, { home, process: target }: SavedSwitch): Promise<void> {
    const lookedAtMs = this.wallClock().getTime();
    if (!this.processAlive(target.pid) || await this.backgroundWorkQuestion(entry, home.paneId) !== "marked") return;
    if (!this.processAlive(target.pid) || this.wallClock().getTime() - lookedAtMs > SWITCH_END_MAX_SCREEN_AGE_MS) return;
    try {
      await this.requestDaemon(entry, "pane.send_keys", { pane_id: home.paneId, keys: ["enter"] }, "ok", undefined, { readOnly: true });
    } catch (error: unknown) {
      this.onDiagnostic("Could not answer Claude's question about background work", safeErrorName(error));
      return;
    }
    const gone = Deadline.after(Math.max(0, Math.min(SWITCH_EXIT_WAIT_MS, entry.deadline.remainingMs() - SWITCH_END_MAX_SCREEN_AGE_MS)), this.clock);
    while (this.processAlive(target.pid) && !gone.expired()) await this.waitForLaunchPoll(gone);
  }

  /** A question left open blocks the pane, so the row of an open switch says that it is there. */
  private async noteBackgroundWorkDialog(entry: PendingAction, { id, home }: SavedSwitch): Promise<void> {
    if (await this.backgroundWorkQuestion(entry, home.paneId) === undefined) return;
    try {
      await this.identities?.updateSwitch?.(id, (current) => current.state === "waiting"
        ? { ...current, detail: SWITCH_ASKS_ABOUT_BACKGROUND_WORK } : undefined);
    } catch (error: unknown) {
      this.onDiagnostic("Could not record Claude's open question", safeErrorName(error));
    }
  }

  private async backgroundWorkQuestion(entry: PendingAction, paneId: string): Promise<"marked" | "open" | undefined> {
    const screen = await this.readSwitchScreen(entry, paneId);
    return screen === undefined ? undefined : readBackgroundWorkQuestion(screen);
  }

  private async readSwitchScreen(entry: PendingAction, paneId: string, deadline?: Deadline,
    format: "text" | "ansi" = "text"): Promise<string | undefined> {
    try {
      const reply = await this.requestDaemon(entry, "pane.read", { pane_id: paneId, source: "visible", lines: maxPaneReadLines("visible"), format },
        "pane_read", deadline, { readOnly: true });
      return requireText(requireRecord(reply.read, "pane.read read"), "text", "pane.read read");
    } catch (error: unknown) {
      this.onDiagnostic("Could not read Claude's screen", safeErrorName(error));
      return undefined;
    }
  }

  private async showsExitHint(entry: PendingAction, paneId: string, deadline: Deadline): Promise<boolean> {
    return /again to exit/iu.test(await this.readSwitchScreen(entry, paneId, deadline) ?? "");
  }

  /** When a look that showed this Claude idle and empty was begun, as a leaving one also reads; else undefined. */
  private async switchClaudeStillIdle(entry: PendingAction, saved: SavedSwitch): Promise<number | undefined> {
    try {
      // The screen is as old as the request for it, however late the answer comes.
      const lookedAtMs = this.wallClock().getTime();
      await this.requireSwitchIdleAndEmpty(entry, saved, "claude");
      return this.admit(entry).kind === "ok" ? lookedAtMs : undefined;
    } catch (error: unknown) {
      this.onDiagnostic("Claude did not leave", error instanceof ActionRefusalError ? error.message : safeErrorName(error));
      return undefined;
    }
  }

  private signalProcessTerm(pid: number, label: string): "sent" | "exited" | "failed" {
    try {
      process.kill(pid, "SIGTERM");
      return "sent";
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return "exited";
      this.onDiagnostic(`Could not signal ${label}`, safeErrorName(error));
      return "failed";
    }
  }

  private signalSwitchProcess(entry: PendingAction, pid: number, label: "Claude" | "Muse"): boolean {
    if (this.signalProcessTerm(pid, label) === "sent") return true;
    entry.sent = false;
    return false;
  }

  /** The refusal every comparison shares, with a line naming which one it was. */
  private switchChanged(saved: SavedSwitch, difference: string): Error {
    this.onDiagnostic(`switch ${saved.id}: conversation changed from ${saved.sessionId.slice(0, 8)}: ${difference}`);
    return switchRefusal("changed");
  }

  private async requireSwitchIdleAndEmpty(entry: PendingAction, saved: SavedSwitch, kind: SwitchedKind): Promise<number> {
    const { home, sessionId } = saved;
    const { paneId, terminalId } = home;
    const current = await this.switchCheck("paneUnread", () => this.paneAgent(entry, paneId, { readOnly: true }));
    const agy = asOptionalRecord(current);
    const same = kind !== "claude" ? agy?.terminal_id === terminalId && asOptionalRecord(agy.agent_session)?.value === sessionId
      : sameClaudeOccupant(current, { sessionId, terminalId, paneId });
    if (!same) {
      const listed = asOptionalRecord(asOptionalRecord(current)?.agent_session)?.value;
      throw this.switchChanged(saved, `pane conversation ${conversationKind(listed, sessionId)}, terminal ${
        asOptionalRecord(current)?.terminal_id === terminalId ? "same" : "other"}`);
    }
    const status = asOptionalRecord(current)?.agent_status;
    if (saved.codexSpeed !== undefined) {
      const speed = await this.readSwitchSpeed(sessionId, saved.process.startedAtMs);
      if (speed === undefined) throw switchRefusal("speedUnread");
      if (speed === saved.codexSpeed) throw switchRefusal("sameSpeed");
      const refused = await this.codexSpeedRefusal(entry, paneId, status);
      if (refused !== undefined) throw switchRefusal(refused);
      return this.wallClock().getTime();
    }
    if (saved.launch !== undefined) {
      const refusal = await this.readModelSwitchRefusal(entry, paneId, status);
      if (refusal !== undefined) throw new ActionRefusalError("busy", modelRefusalWords(refusal), modelRefusalWords(refusal));
      return this.wallClock().getTime();
    }
    if (status !== "idle" && status !== "done") throw switchRefusal("busy");
    const screen = await this.switchCheck("input", async () => {
      const reply = await this.requestDaemon(entry, "pane.read",
        { pane_id: paneId, source: "visible", lines: maxPaneReadLines("visible"), format: "ansi" }, "pane_read", undefined, { readOnly: true });
      const text = requireText(requireRecord(reply.read, "pane.read read"), "text", "pane.read read");
      if (kind === "muse") {
        const state = readMuseScreen(text);
        return state === "empty" ? "ready" : state === "working" ? "busy" : "input";
      }
      if (kind === "codex") return readCodexSwitchScreen(text);
      return kind === "gemini" ? readGeminiSwitchScreen(text) : readIdleEmptyComposer(text);
    });
    if (screen !== "ready") throw switchRefusal(lookRefusal(screen));
    return this.wallClock().getTime();
  }

  private endCapturedProcesses(targets: readonly WindowsProcessIdentity[], options?: WindowsEndOptions): Promise<WindowsProcessEnding> {
    return this.endProcesses(targets, options);
  }

  private async switchWindowsTree(entry: PendingAction, target: ProcessIdentity, info: unknown) {
    const capturedAtMs = this.wallClock().getTime();
    const port = this.requireProcessTable();
    const table = await this.switchCheck("tree", () => this.readTable(entry, port));
    if (table.kind !== "ok") throw switchRefusal("tree");
    const processInfo = paneProcessInfoFrom(requireRecord(info, "switch process info"));
    const tree = captureProcessTree({ processInfo, rows: table.rows, agentKind: "unknown", platform: "windows",
      capturedAtMs, startResolutionMs: START_TIME_RESOLUTION_MS.windows, maxProcesses: DEFAULT_KILL_MAX_CAPTURED_PROCESSES });
    if (tree.status !== "observed") throw switchRefusal("tree");
    if (!tree.processes.some((member) => member.pid === target.pid)) throw switchRefusal("processChanged");
    const branch = switchWindowsBranch(tree, target.pid);
    if (branch === "outside") throw switchRefusal("outsideChild");
    if (branch === undefined) throw switchRefusal("tree");
    return { shellPid: tree.shellPid, targets: [target, ...branch] };
  }

  private waitForLaunchPoll(deadline: Deadline): Promise<void> {
    return new Promise(resolve => { this.timer(resolve, Math.min(50, deadline.remainingMs())); });
  }

  public async readLaunchProof(target: LaunchProofTarget): Promise<(LaunchProofTarget & { attemptId: string }) | undefined> {
    const proof = await this.readMarkedLaunchProof(target);
    return proof === undefined ? undefined : { ...target, attemptId: proof.attemptId };
  }

  private async readMarkedLaunchProof(target: LaunchProofTarget, capture?: { deadline: Deadline; entry: PendingAction; signal: AbortSignal }):
    Promise<{ attemptId: string; pid: number; script: string } | undefined> {
    if (this.platform !== "darwin" && this.platform !== "linux" && this.platform !== "win32") return undefined;
    const { workspaceId, paneId, terminalId } = target;
    if (![workspaceId, paneId, terminalId].every(id => typeof id === "string" && id.length > 0)) {
      return undefined;
    }
    const connection = this.currentLaunchConnection?.();
    if (connection === undefined) return undefined;
    const { link, generation } = connection;
    const exact = { workspaceId, paneId, terminalId };
    const params = { pane_id: exact.paneId };
    const options = { expectedGeneration: generation,
      deadline: capture?.deadline ?? Deadline.after(this.platform === "win32" ? WINDOWS_GEMINI_PROOF_MS : 2_000, this.clock) };
    const paneMatches = async () => {
      const reply = await this.client.request(this.nodeId, "pane.get", params, "pane_info", options);
      const pane = asOptionalRecord(reply.pane);
      return pane?.terminal_id === exact.terminalId && pane.workspace_id === exact.workspaceId
        && (pane.pane_id === undefined || pane.pane_id === exact.paneId);
    };
    const readInfo = async () => (await this.client.request(this.nodeId, "pane.process_info", params,
      "pane_process_info", options)).process_info;
    try {
      if (this.platform === "win32" && capture !== undefined) {
        await this.readWindowsHerdrIdentity(generation, exact.paneId, capture.deadline, capture.signal);
      }
      const scope = this.markedProofScope(exact, link, generation, capture);
      if (scope === undefined) return undefined;
      const { candidates, currentScope } = scope;
      const before = candidates();
      if (!before?.length || options.deadline.expired() || !await paneMatches()) return undefined;
      const first = await readInfo();
      const pid = agentProcessId(first);
      if (pid === undefined) return undefined;
      const live = await this.matchLiveCandidate(candidates, before, { first, pid, readInfo, paneMatches }, options.deadline, capture);
      if (live === undefined) return undefined;
      const { matched, birth, bounds } = live;
      // Claude and Codex have no marked launch on Windows.
      if (this.platform === "win32" && matched.marker.childEnv === undefined) return undefined;
      // A Windows proof is slow enough to outlast its limit, so it gets the time left and a late answer counts for nothing.
      const windows = this.platform === "win32";
      const left = windows ? { timeoutMs: options.deadline.remainingMs(), signal: capture?.signal } : bounds();
      if (!await this.markedEnvironmentMatches(matched.marker, birth, left) || (windows && options.deadline.expired())) return undefined;
      const current = this.currentLaunchConnection?.();
      if (current?.link !== link || current.generation !== generation || !currentScope()) return undefined;
      return { attemptId: matched.id, pid, script: matched.marker.script };
    } catch {
      this.onDiagnostic(capture === undefined ? "Launch recovery proof could not be read" : "Gemini capture proof could not be read");
      return undefined;
    }
  }

  /** The one recorded launch whose process is the pane's, the same before and after the second read. */
  private async matchLiveCandidate<Candidate extends Readonly<{ id: string; marker: LaunchMarker; process: ProcessIdentity }>>(
    candidates: () => readonly Candidate[] | undefined, before: readonly Candidate[],
    pane: Readonly<{ first: unknown; pid: number; readInfo: () => Promise<unknown>; paneMatches: () => Promise<boolean> }>,
    deadline: Deadline, capture: { deadline: Deadline; signal: AbortSignal } | undefined) {
    const { first, pid, readInfo, paneMatches } = pane;
    const bounds = () => capture === undefined ? undefined : { timeoutMs: capture.deadline.remainingMs(), signal: capture.signal };
    const birth = await this.startProcessReader?.readBirth(pid, bounds());
    if (birth?.pid !== pid || (capture !== undefined && deadline.expired())) return undefined;
    const last = await readInfo();
    if (!await paneMatches() || deadline.expired()) return undefined;
    const matchesLive = ({ marker, process }: Candidate) =>
      sameLaunchProcess(birth, process) && markedProcess(first, marker) === pid && markedProcess(last, marker) === pid;
    const initial = before.filter(matchesLive);
    const matches = candidates()?.filter(matchesLive);
    if (initial.length !== 1 || matches?.length !== 1 || matches[0]!.id !== initial[0]!.id) return undefined;
    return { matched: matches[0]!, birth, bounds };
  }

  private markedProofScope(target: LaunchProofTarget, link: ActionControlLink, generation: number,
    capture: { deadline: Deadline; entry: PendingAction } | undefined) {
    const attempts = this.startAttempts;
    if (attempts === undefined) return undefined;
    if (capture === undefined) {
      const leg = this.managedLaunchLegs.get(link);
      if (leg === undefined) return undefined;
      return { candidates: () => attempts.launchCandidates(target, generation, leg),
        currentScope: () => this.managedLaunchLegs.get(link) === leg };
    }
    const { entry, deadline } = capture;
    if (entry.link !== link || entry.request.daemonGeneration !== generation) return undefined;
    const daemonIdentity = this.geminiDaemonIdentity(generation);
    if (daemonIdentity === undefined) return undefined;
    return { candidates: () => attempts.geminiCaptureCandidates(target, daemonIdentity),
      currentScope: () => !deadline.expired() && !entry.abort.signal.aborted && this.geminiDaemonIdentity(generation) === daemonIdentity };
  }

  private async readStartSample(generation: number, paneId: string, terminalId: string) {
    if (this.startProcessReader === undefined) return undefined;
    try {
      const reply = await this.client.request(this.nodeId, "pane.get", { pane_id: paneId }, "pane_info", {
        expectedGeneration: generation, deadline: Deadline.after(2_000, this.clock),
      });
      if (asOptionalRecord(reply.pane)?.terminal_id === terminalId) return await this.startProcessReader.readProcess(paneId);
    } catch (error) {
      this.onDiagnostic("Managed launch process sample unavailable", error);
    }
    return undefined;
  }

  private async executeWorkspaceCreate(entry: PendingAction): Promise<WorkspaceCreateActionResult> {
    const request = entry.request;
    if (request.action !== "workspace.create") {
      throw new ActionRefusalError("internal", "workspace.create received the wrong action");
    }
    this.requireCopyAvailable(request.payload.workingDirectory);
    const { attemptId, claudeResume } = request.payload;
    if (this.githubLaneReady?.() === false) {
      await this.requireGitHubLaneForStart(entry, request.payload.workingDirectory, claudeResume?.sessionId ?? request.payload.resumeSessionId,
        claudeResume === undefined ? "codex" : "claude");
    }
    const resumeIdentity = claudeResume === undefined ? undefined : await this.verifyClaudeWorkspace(entry, request);
    const profile = await this.workspaceProfileLaunch(entry, request);
    const profileEnvironment = profile?.launch.environment;
    const bindings = this.profileBindings(entry);
    if (profile !== undefined) await this.reserveProfileCreate(entry, bindings);
    try {
      const preparedEnvironment = await this.prepareWorkspaceEnvironment(entry, request.payload.workingDirectory, request.payload.label);
      const env = profileEnvironment === undefined ? preparedEnvironment : { ...preparedEnvironment, ...profileEnvironment };
      await this.requireWorkspaceProfileGrant(entry, profile?.launch);
      const result = await this.requestDaemon(
        entry,
        "workspace.create",
        {
          cwd: request.payload.workingDirectory,
          label: request.payload.label,
          focus: false,
          ...(env === undefined ? {} : { env }),
        },
        "workspace_created",
        undefined,
        {
          admitProfile: profile === undefined ? undefined : () => this.verifyProfileAtWrite(entry, profile.launch),
          consumeAttempt: attemptId === undefined ? undefined
            : () => this.startAttempts!.consumeCreate(attemptId, request.daemonGeneration),
        },
      );
      const workspace = requireRecord(result.workspace, "workspace.create workspace");
      const rootPane = requireRecord(result.root_pane, "workspace.create root_pane");
      const pane = {
        workspaceId: requireString(workspace, "workspace_id", "workspace.create workspace"),
        paneId: requireString(rootPane, "pane_id", "workspace.create root_pane"),
        terminalId: requireString(rootPane, "terminal_id", "workspace.create root_pane"),
        ...(resumeIdentity === undefined ? {} : { claudeProfilePinned: true as const }),
      };
      return this.bindCreatedWorkspace(entry, request, pane, profile, bindings, resumeIdentity);
    } finally {
      if (profile !== undefined) this.pendingManagedCreates -= 1;
    }
  }

  private bindCreatedWorkspace(
    entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "workspace.create" }>,
    pane: WorkspaceCreateActionResult, profile: { source: ProfileLaunchSource; launch: CodexProfileLaunch } | undefined,
    bindings: StartAttempts | undefined, identity: AgentProfileIdentity | undefined,
  ): WorkspaceCreateActionResult {
    const { attemptId, claudeResume, label, workingDirectory: cwd } = request.payload;
    const binding = { link: entry.link, generation: request.daemonGeneration, terminalId: pane.terminalId, cwd };
    if (attemptId !== undefined) this.startAttempts!.bind(attemptId, request.daemonGeneration, pane);
    if (claudeResume !== undefined) this.claudeResumePanes.set(pane.paneId, {
      ...binding, ...claudeResume, identity, expiresAt: this.clock() + 180_000,
    });
    if (request.payload.resumeSessionId !== undefined) this.resumePanes.add(pane.paneId);
    this.unstartedPanes.add(pane.paneId);
    if (profile === undefined) return pane;
    const profileReceipt = bindings?.bindProfile(pane, label, cwd, profile.source, this.wallClock().getTime() + 300_000);
    this.codexLaunches.set(pane.paneId, { ...binding, launch: profile.launch, used: false });
    return profileReceipt === undefined ? pane : { ...pane, profileReceipt };
  }

  private async verifyClaudeWorkspace(
    entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "workspace.create" }>,
  ): Promise<AgentProfileIdentity | undefined> {
    const { claudeResume, profile, workingDirectory } = request.payload;
    if (claudeResume === undefined) return undefined;
    if (this.claudeResume === undefined || profile !== null || request.payload.resumeSessionId !== undefined) {
      throw new ActionRefusalError("profile-unverified", "Claude resume cannot be verified.");
    }
    if (claudeResume.permissionMode === "bypass" && !this.allowBypass) {
      throw new ActionRefusalError("bypass-not-allowed", "this machine's config does not allow bypass");
    }
    for (const [paneId, pending] of this.claudeResumePanes) {
      if (pending.generation !== request.daemonGeneration || pending.link !== entry.link || pending.expiresAt <= this.clock()) {
        this.claudeResumePanes.delete(paneId);
      }
    }
    if (this.claudeResumePanes.size + this.pending.size >= 128) {
      throw new ActionRefusalError("profile-unverified", "Claude resume capacity reached.");
    }
    try {
      return await this.claudeResume.verify(claudeResume.sessionId, workingDirectory, entry.abort.signal);
    } catch (error) {
      this.onDiagnostic("Claude resume verification refused.", error);
      throw new ActionRefusalError("profile-unverified", "Claude session or its pinned profile is unavailable.");
    }
  }

  private supportsProfileHandoff(entry: PendingAction): boolean {
    return this.isAdmittedLink?.(entry.link) === true;
  }

  private profileBindings(entry: PendingAction): StartAttempts | undefined {
    return this.platform === "darwin" && this.supportsProfileHandoff(entry) ? this.startAttempts : undefined;
  }

  private async reserveProfileCreate(entry: PendingAction, bindings: StartAttempts | undefined): Promise<void> {
    if (this.supportsProfileHandoff(entry) && bindings === undefined) {
      throw new ActionRefusalError("profile-unverified", "Codex workspace receipts are unavailable.");
    }
    const panes = () => bindings?.profilePanes() ?? [...this.codexLaunches.keys()];
    if (panes().length + this.pendingManagedCreates >= PROFILE_BINDING_LIMIT) {
      const candidates = panes().map(paneId => [paneId, this.codexLaunches.get(paneId), bindings?.profileBinding(paneId)?.receipt] as const);
      const listed = await this.requestDaemon(entry, "pane.list", {}, "pane_list", undefined, { readOnly: true });
      if (!Array.isArray(listed.panes)) throw new ActionRefusalError("profile-unverified", "Codex workspace capacity is unknown.");
      const live = new Set(listed.panes.map(value => requireString(requireRecord(value, "pane.list"), "pane_id", "pane.list")));
      const closed = candidates.flatMap(([paneId, cached, receipt]) => !live.has(paneId)
        && this.codexLaunches.get(paneId) === cached && bindings?.profileBinding(paneId)?.receipt === receipt ? [paneId] : []);
      bindings?.forgetProfiles(closed);
      for (const paneId of closed) this.codexLaunches.delete(paneId);
    }
    if (panes().length + this.pendingManagedCreates >= PROFILE_BINDING_LIMIT) {
      throw new ActionRefusalError("profile-unverified", "Codex pin launch capacity reached.");
    }
    this.pendingManagedCreates += 1;
  }

  private async requireWorkspaceProfileGrant(entry: PendingAction, launch: CodexProfileLaunch | undefined): Promise<void> {
    if (launch === undefined || launch.resumeFlags !== undefined) return;
    this.assertRunnable(entry);
    if (await this.authorizeSpawnProfile?.(entry.link, entry.request.requestId, launch.identity, entry.abort.signal) !== true) {
      throw new ActionRefusalError("profile-unverified", "Host could not authorize the managed profile.");
    }
  }

  private async prepareWorkspaceEnvironment(entry: PendingAction, cwd: string, lane: string): Promise<Record<string, string> | undefined> {
    const prepared = await this.workspaceEnvironment(cwd, entry.abort.signal);
    if (prepared.kind === "refused") {
      if (prepared.reason !== undefined) {
        this.onDiagnostic(`workspace.create refused: ${prepared.reason}`);
        throw new ActionRefusalError("daemon-refused", prepared.reason);
      }
      const version = prepared.requiredNodeVersion;
      const reason = version === undefined ? "Repository Node pin is unavailable" : `Node ${version} is not installed`;
      this.onDiagnostic(`workspace.create refused: ${reason}`);
      if (this.isAdmittedLink?.(entry.link) === true) {
        if (version === undefined) throw new ActionRefusalError("node-pin-unavailable", reason);
        throw new NodeVersionRefusalError(version);
      }
      throw new ActionRefusalError("daemon-refused", reason);
    }
    if (prepared.warning !== undefined) this.onDiagnostic(`Warning [${lane.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "")}] ${prepared.warning}`);
    return this.platform === "win32" && this.githubLaneCommands !== undefined
      ? { ...prepared.environment, CAIRN_LANE_NODE_WARNING: prepared.warning ?? "" }
      : prepared.environment;
  }

  private async workspaceProfileLaunch(
    entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "workspace.create" }>,
  ): Promise<{ source: ProfileLaunchSource; launch: CodexProfileLaunch } | undefined> {
    const { profile, workingDirectory, resumeSessionId } = request.payload;
    if (resumeSessionId !== undefined) {
      if (!this.supportsProfileHandoff(entry) || profile !== null) {
        throw new ActionRefusalError("profile-unsupported", "Codex resume preflight is unavailable.");
      }
      const digest = await this.codexResumeDigest(entry, resumeSessionId);
      if (digest === undefined) return undefined;
      if (this.platform !== "darwin") throw new ActionRefusalError("profile-unsupported", "Pinned Codex resume is unsupported.");
      const source = { sessionId: resumeSessionId, digest };
      return { source, launch: await this.verifyCodexProfile(entry, source, workingDirectory) };
    }
    if (profile === null) return undefined;
    if (profile === undefined) {
      if (this.isAdmittedLink === undefined) return undefined;
      if (!this.isAdmittedLink(entry.link)) throw new ActionRefusalError("stale-leg", "Workspace control link is unadmitted.");
      throw new ActionRefusalError("profile-missing", "Workspace profile admission is missing.");
    }
    const refusal = spawnProfileRefusal(profile);
    if (refusal !== undefined || profile.identity === undefined || profile.identity === "malformed") {
      throw new ActionRefusalError(refusal ?? "profile-malformed", "Workspace profile identity is invalid.");
    }
    if (profile.harness !== "codex" || this.platform !== "darwin"
      || !this.isAdmittedLink?.(entry.link)) {
      throw new ActionRefusalError("profile-unsupported", "Managed profile harness is unsupported.");
    }
    return { source: profile.identity, launch: await this.verifyCodexProfile(entry, profile.identity, workingDirectory) };
  }

  private async verifyCodexProfile(entry: PendingAction, source: ProfileLaunchSource, cwd: string): Promise<CodexProfileLaunch> {
    this.assertRunnable(entry);
    const checkBudget = Math.floor(entry.deadline.remainingMs() / 2);
    if (checkBudget > 0 && this.verifySpawnProfile !== undefined) {
      const limit = new AbortController();
      const cancelTimer = this.timer(() => limit.abort(), checkBudget);
      const signal = AbortSignal.any([entry.abort.signal, limit.signal]);
      try {
        const verify = async () => {
          if ("sessionId" in source && await this.refreshProfileEpoch?.(entry.link, signal) !== true) return undefined;
          return await this.verifySpawnProfile?.(source, cwd, signal);
        };
        const launch = await Promise.race([
          verify(),
          abortedOrSettled(entry.abort.signal, limit.signal).then(() => undefined),
        ]);
        if (launch !== undefined && !signal.aborted && this.matchesLaunchProfile(entry, source, launch)
          && launch.environment.CODEX_HOME && launch.environment.CODEX_SQLITE_HOME
          && launch.environment.CODEX_HOME !== launch.environment.CODEX_SQLITE_HOME) return launch;
      } catch (error) {
        this.onDiagnostic(error instanceof CodexProfileFileTooLargeError
          ? `Managed profile verification failed: ${error.message}` : "Managed profile verification failed.");
      } finally {
        cancelTimer();
      }
    }
    throw new ActionRefusalError("profile-unverified", "Managed profile could not be verified.");
  }

  private matchesLaunchProfile(entry: PendingAction, source: ProfileLaunchSource, launch: CodexProfileLaunch): boolean {
    return "sessionId" in source
      ? launch.resumeFlags !== undefined && this.observesProfileEpoch?.(entry.link, launch.identity) === true
      : launch.resumeFlags === undefined && sameAgentProfileIdentity(source, launch.identity);
  }

  private verifyProfileAtWrite(entry: PendingAction, profile: CodexProfileLaunch): boolean {
    try {
      profile.verify();
      return profile.resumeFlags === undefined || this.observesProfileEpoch?.(entry.link, profile.identity) === true;
    } catch (error: unknown) {
      this.onDiagnostic("Codex profile changed before its socket write.", error);
      return false;
    }
  }

  private async checkAgentPresence(entry: PendingAction, kind: string): Promise<void> {
    if (kind !== "claude" && kind !== "codex" && kind !== "muse" && kind !== "gemini") {
      throw new ActionRefusalError("invalid-payload", "unsupported agent kind");
    }
    const presence = this.agentCliPresence?.();
    const optionalPresence = kind === "muse" || kind === "gemini";
    const reading = presence?.[kind] ?? (this.probeAgentCliPresence === undefined && presence !== undefined && !optionalPresence
      ? "missing" : await this.probeAgentCliPresence?.(kind));
    if (reading === "present") {
      await this.checkAgentSignedOut(entry, kind);
      return;
    }
    const reason = reading === undefined ? "agent CLI presence is unavailable" : `${kind} is not installed`;
    this.onDiagnostic(`agent.start refused: ${reason}`);
    const code = reading === undefined ? "agent-presence-unavailable" : `${kind}-cli-missing` as const;
    throw new ActionRefusalError(code, reason);
  }

  private async checkAgentSignedOut(entry: PendingAction, kind: "claude" | "codex" | "muse" | "gemini"): Promise<void> {
    if (kind === "gemini" || kind === "muse" || this.isAdmittedLink?.(entry.link) !== true) return;
    if (await this.probeAgentSignedOut?.(kind, Math.floor(entry.deadline.remainingMs() / 2)) === true) {
      this.onDiagnostic(`agent.start refused: ${kind} is not signed in`);
      throw new ActionRefusalError(`${kind}-signed-out`, `${kind} is not signed in`);
    }
    if (kind === "claude" && await this.probeClaudeNeverOpened?.() === true) {
      this.onDiagnostic("agent.start refused: claude was never opened");
      throw new ActionRefusalError("claude-never-opened", "claude was never opened");
    }
  }

  /**
   * A shell an ended agent left unable to read Cairn's lines gets them back before the start types any. A mode that
   * cannot be read twice starts as before.
   */
  private async resetLeftTerminal(entry: PendingAction, paneId: string,
    held: Readonly<{ terminalId: string }> | undefined, attempt: Readonly<{ terminalId: string }> | undefined): Promise<void> {
    if (this.platform !== "win32" || this.terminalReset === undefined) return;
    const deadline = Deadline.after(Math.min(TERMINAL_RESET_CEILING_MS, entry.deadline.remainingMs()), this.clock);
    if (await this.findShellState(entry, paneId, deadline) !== "left") return;
    const bound = this.localResumes.get(entry.request.requestId)?.target.terminalId ?? held?.terminalId ?? attempt?.terminalId;
    await this.typeTerminalReset(entry, paneId, bound ?? await this.readPaneTerminalId(entry, paneId, undefined, false, deadline), deadline);
  }

  /** A pane that cannot be read starts as before. */
  private async findShellState(entry: PendingAction, paneId: string, deadline: Deadline) {
    try {
      const info = await this.readShellInfo(entry, paneId, deadline);
      const state = await this.readShellState(info);
      return state === "unread" ? await this.readShellState(info) : state;
    } catch (error) {
      if (error instanceof ActionRefusalError || entry.cancelled) throw error;
      this.onDiagnostic("Could not read the pane's terminal before typing", error);
      return "unread";
    }
  }

  private async readShellInfo(entry: PendingAction, paneId: string, deadline: Deadline): Promise<Record<string, unknown> | undefined> {
    const { process_info } = await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId }, "pane_process_info", deadline, { readOnly: true });
    return asOptionalRecord(process_info);
  }

  private async readShellState(info: unknown) {
    return await shellPrompt(info, this.platform, undefined, this.onDiagnostic, this.terminalReset?.readMode);
  }

  /** Ctrl+C drops what stands in the input line, twice because PowerShell's first only copies a selection. */
  private async typeTerminalReset(entry: PendingAction, paneId: string, terminalId: string, deadline: Deadline): Promise<void> {
    let typed = false;
    try {
      await this.requestDaemon(entry, "pane.send_text", { pane_id: paneId, text: `\u0003\u0003${LEFT_TERMINAL_RESET_LINE}\r` }, "ok", deadline, {
        readOnly: true,
        onWritten: () => { typed = true; },
        beforeWrite: async () => await this.checkBeforeReset(entry, paneId, terminalId, deadline),
      });
      while (await this.readShellState(await this.readShellInfo(entry, paneId, deadline)) !== "prompt") {
        if (deadline.expired()) throw new Error("The prompt did not come back");
        await this.waitForLaunchPoll(deadline);
      }
      this.onDiagnostic(`Reset the terminal an ended agent left in pane ${paneId}`);
    } catch (error) {
      // What refused before anything was typed keeps its own reason.
      if (!typed) throw error;
      this.onDiagnostic("Could not reset a terminal an ended agent left", error);
      throw Object.assign(new ActionRefusalError("daemon-refused", TERMINAL_NOT_RESET, TERMINAL_NOT_RESET), { cause: error });
    }
  }

  /** The mode is read last, because the process table takes long enough for a command to begin. */
  private async checkBeforeReset(entry: PendingAction, paneId: string, terminalId: string, deadline: Deadline): Promise<void> {
    if (await this.readPaneTerminalId(entry, paneId, undefined, false, deadline) !== terminalId) {
      throw new ActionRefusalError("not-authorized", "The pane holds another terminal.");
    }
    const local = this.localResumes.get(entry.request.requestId)?.target;
    if (local !== undefined) await this.checkLocalResumePane(entry, local);
    const info = await this.readShellInfo(entry, paneId, deadline);
    const shell = windowsPaneShell(info);
    if (shell === undefined) throw new ActionRefusalError("busy", "Lane shell changed.");
    await this.requireIdleWindowsGitHubPane(entry, shell, deadline);
    if (await this.readShellState(info) !== "left") throw new ActionRefusalError("busy", "Lane shell changed.");
  }

  public hasStartInCopy(root: string): boolean {
    for (const { request } of this.runningStarts.keys()) {
      if (request.action === "agent.start" || request.action === "workspace.create") {
        const folder = request.payload.workingDirectory;
        if (folder === undefined || isInsideRoot(root, folder)) return true;
      }
    }
    return false;
  }

  private requireCopyAvailable(folder: string | undefined): void {
    const refusal = folder === undefined ? undefined : this.laneCopies?.startRefusal(folder);
    if (refusal !== undefined) throw new ActionRefusalError("source-held", refusal, refusal);
  }

  private checkMuseStart(payload: AgentStartActionPayload): void {
    if (payload.kind !== "muse") return;
    // Ahead of the first Herdr call: a Muse whose conversation is not read here would run with no Bypass mark.
    if (payload.permissionMode === "bypass" && !this.museRead) {
      throw new ActionRefusalError("bypass-unrecorded", `agent.start ${payload.name} refused: Muse can't run in bypass on this machine yet`);
    }
    if (this.platform === "win32" && payload.resumeSessionId !== undefined) {
      throw new ActionRefusalError("unsupported-action", "Muse conversation resume is unavailable on Windows", MUSE_UNCHECKED_REFUSALS.resume);
    }
  }

  private async executeAgentStart(entry: PendingAction): Promise<AgentStartActionResult> {
    if (entry.request.action !== "agent.start") {
      throw new ActionRefusalError("internal", "agent.start received the wrong action");
    }
    let request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }> = entry.request;
    this.requireCopyAvailable(request.payload.workingDirectory);
    this.checkMuseStart(request.payload);
    await this.checkAgentStartLane(entry, request.payload);
    const { attempt, paneId } = request.payload;
    const newResumePane = this.resumePanes.delete(paneId);
    const unstartedPane = this.unstartedPanes.delete(paneId);
    const local = this.localResumes.get(request.requestId)?.target;
    if (local !== undefined) await this.checkLocalResumePane(entry, local);
    if (attempt !== undefined && await this.readPaneTerminalId(entry, paneId) !== attempt.terminalId) {
      throw new ActionRefusalError("not-authorized", "Attempt pane changed");
    }
    const account = this.noteStartAccount(entry, request.payload);
    // Ahead of every step that can leave a file, an identity or Git config behind.
    await this.checkExpectedRepository(entry, request.payload);
    await this.refuseOverSwitch(paneId, request.payload.resumeSessionId, local?.switchId);
    const kind = request.payload.kind;
    const needsGateway = this.resumeNeedsGateway(local, kind);
    const folder = await this.geminiResumeFolder(entry, request.payload);
    const asksGateway = this.asksGeminiGateway(request.payload, folder);
    const resolveRoute = () => this.resolveStartRoute(account, entry, request.payload, needsGateway, asksGateway);
    const early = await this.checkStartRoute(entry, request.payload, needsGateway, asksGateway, resolveRoute);
    const gemini = geminiStartOutcome(kind, early);
    const permissionFlags = this.agentPermissionFlags(request);
    const settingsFlags = gemini?.childEnv === undefined ? geminiSettingsFlags(kind, this.agentProfileStateRoot)
      : { accepted: true, flags: [] } as const;
    if (!settingsFlags.accepted) {
      this.onDiagnostic(`agent.start ${request.payload.name} refused: ${settingsFlags.reason}`);
      throw new ActionRefusalError("launch-precondition-failed", settingsFlags.reason, settingsFlags.reason);
    }
    const corpusMcpFlags = await this.corpusMcpFlags?.(kind) ?? { accepted: true, flags: [] };
    if (!corpusMcpFlags.accepted) {
      this.onDiagnostic(`agent.start ${request.payload.name} refused: ${corpusMcpFlags.reason}`);
      throw new ActionRefusalError(corpusMcpFlags.code ?? "invalid-payload", corpusMcpFlags.reason, corpusMcpFlags.startCause);
    }
    requireSavedOwnLogin(kind, local?.ownLogin, this.switchRoute);
    const held = this.takeClaudeResume(entry, request, account);
    const pinned = held === undefined ? await this.checkCodexLaunch(entry, request) : undefined;
    const resume = held === undefined ? await this.resumeTarget(entry, pinned?.launch.resumeFlags !== undefined, early, unstartedPane)
      : { kind: "claude" as const, sessionId: held.sessionId };
    // After the Claude workspace check above, which compares what was sent with what was verified.
    request = entry.request = await this.withSavedLaunch(entry, request, resume, { newResumePane, local, pinned });
    request = entry.request = this.withGrokLaunch(entry, request, account, resume);
    const launchFlags = buildLaunchFlags(request.payload);
    if (!launchFlags.accepted) throw new ActionRefusalError("invalid-payload", launchFlags.reason);
    await this.requireStartGatewayModel(asksGateway, launchFlags.flags, local);
    await this.placeRole(entry, request.payload, resume);
    const github = await this.githubLaneDecision(entry, request.payload.workingDirectory, resume);
    requireSameRepository(request.payload.expectedRepository, github);
    this.noteMachineLogin(entry, github);
    const hiddenSkillPlan = await this.resolveHiddenSkills(entry, request.payload, resume, github);
    const hiddenSkills = hiddenSkillPlan.hiddenSkills;
    this.noteClaudeColonSkills(request.payload.kind, hiddenSkills);
    await this.resetLeftTerminal(entry, paneId, held, attempt);
    if (held !== undefined) {
      this.onDiagnostic(noHookTrustBypass("Claude launch").message);
      return await this.startPinnedClaude(entry, request, github, {
        ...held, flags: [...request.payload.args, ...launchFlags.flags, ...corpusMcpFlags.flags], ...hiddenSkillPlan,
      });
    }
    // Last of the checks, because a route may leave a file behind that only a launch should keep.
    const route = early ?? await this.resolveStartRoute(account, entry, request.payload, needsGateway, asksGateway,
      claudeSkillOverrideSettings(hiddenSkills ?? []));
    this.requirePaidRoute(account, route, request.requestId, resume !== undefined);
    if (!route.accepted) throw launchRouteRefusal(route, needsGateway);
    const started = this.withPaidCodex(account, request.payload, { pinned: pinned !== undefined, resumed: resume !== undefined },
      route, launchFlags.flags);
    const launch: LaunchProgress = { recorded: false, written: false };
    let mayHaveStarted = false;
    let releaseProfile: (() => void) | undefined;
    try {
      if (needsGateway && route.managedRoute === undefined) {
        throw new ActionRefusalError("gateway-unreachable", GATEWAY_CONFIGURATION_CAUSE, GATEWAY_CONFIGURATION_CAUSE);
      }
      assertManagedRoute(route.managedRoute, request.payload.expectedRoute, local?.expectedRoute !== undefined);
      refuseManagedOwnLogin(local, account, route.managedRoute);
      await this.requirePaidModel(entry, account, request.payload);
      request = await this.withStartAttempt(entry, request, gemini);
      releaseProfile = pinned?.claim();
      const result = await this.launchWithIdentity(entry, launch, started.route, [...started.launchFlags, ...codexSpeedFlags(entry.codexSpeed), ...permissionFlags,
        ...settingsFlags.flags], [...corpusMcpFlags.flags, ...setupCheckToolFlags(kind, request.payload.name, resume !== undefined)], resume, github, pinned, hiddenSkillPlan);
      mayHaveStarted = true;
      return result;
    } catch (error: unknown) {
      mayHaveStarted = launchMayHaveStarted(launch, error);
      throw error;
    } finally {
      if (mayHaveStarted) route.settle?.();
      else {
        this.releaseUnwrittenProfile(releaseProfile);
        route.release?.();
      }
      if (launch.threadId !== undefined && !(launch.recorded && launch.written)) this.archiveUnlaunchedThread(launch.threadId);
    }
  }

  private async checkExpectedRepository(entry: PendingAction,
    { expectedRepository, workingDirectory }: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"]): Promise<void> {
    if (expectedRepository === undefined) return;
    await this.githubWorktreeStep(() => requireExpectedRepository(workingDirectory, this.githubLaneCommands,
      expectedRepository, entry.abort.signal));
  }

  /** A resume in a pane takes the gateway, except on a machine known to use its own logins; an upgrade always does. */
  private resumeNeedsGateway(local: LocalResume | undefined, kind: string): boolean {
    if (local === undefined) return false;
    return local.duringUpgrade === true || kind === "gemini" || kind === "muse" || this.ownSignIn?.() !== true;
  }

  private async checkStartRoute(entry: PendingAction, payload: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"],
    restoring: boolean, asksGateway: boolean, resolveRoute: () => LaunchRouteOutcome | Promise<LaunchRouteOutcome>) {
    if (payload.kind === "gemini") await this.releaseGatewayTerminal(entry, payload.paneId);
    // The route answers first, so a gateway conversation is refused by its cause, not the pane guard.
    const gemini = payload.kind === "gemini" ? await this.geminiStartRoute(payload, restoring, asksGateway, resolveRoute) : undefined;
    if (gemini !== undefined && this.unroutedGemini?.tracks(payload.paneId)) await this.requireRoutedGemini(entry, payload.paneId);
    if (gemini?.childEnv === undefined) await this.checkAgentPresence(entry, payload.kind);
    // A Muse route answers here too, since the look for a saved conversation runs through it.
    return payload.kind === "muse" ? await this.museStartRoute(payload, restoring, resolveRoute) : gemini;
  }

  /** The paid key of this start; a Codex resume with none is noted, so that its file is looked at. */
  private noteStartAccount(entry: PendingAction, payload: AgentStartActionPayload): LaunchAccount {
    const account = this.startAccount(entry.request.requestId, payload);
    const session = payload.resumeSessionId;
    if (payload.kind === "codex" && session !== undefined && (account === null || recordedPaidKey(this.paidConversationsPath, session) === null)) {
      entry.codexSession = { sessionId: session, ...(account === null ? {} : { named: account }) };
    }
    if (account !== null) entry.paidKey = account;
    return account;
  }

  private unreadCodexFile(kind: string): "unread" | undefined {
    return kind === "codex" && this.codexSessionRoute !== undefined ? "unread" : undefined;
  }

  private withGrokLaunch(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    account: LaunchAccount, resume: ResumeTarget | undefined): Extract<ConnectorActionRequestFrame, { action: "agent.start" }> {
    if (!isGrokAccount(account) || request.payload.kind !== "codex") return request;
    const checked = grokCodexLaunch(request.payload.model, request.payload.effort, resume !== undefined);
    if (!checked.ok) throw startRefusal(checked.cause);
    entry.effortAuto = undefined;
    return { ...request, payload: { ...request.payload, effort: checked.effort } };
  }

  private startAccount(requestId: string, payload: AgentStartActionPayload): LaunchAccount {
    const { kind, resumeSessionId, paidKey, relayed, expectedRoute } = payload;
    const resumed = resumeSessionId !== undefined;
    this.refusePaidStartKind(payload, resumed);
    const local = this.localResumes.get(requestId);
    // A resume Cairn makes by itself has no person choosing: it names the key of this agent's own last launch.
    const named = local === undefined ? paidKey : resumedPaidKey(local);
    let account: LaunchAccount;
    try {
      account = paidStartAccount(this.paidConversationsPath, resumeSessionId, named, this.unreadCodexFile(kind));
    } catch (error: unknown) {
      throw this.paidStartFailure(error, local, named, resumeSessionId, relayed);
    }
    if (resumed && relayed === true && account !== null) throw startRefusal("Resume it in Cairn Web");
    if (kind === "codex" && paidKey !== undefined && expectedRoute === undefined) {
      throw startRefusal(isGrokAccount(paidKey) ? GROK_START_UNROUTED : PAID_START_UNROUTED);
    }
    return account;
  }

  private refusePaidStartKind({ kind, paidKey, relayed }: AgentStartActionPayload, resumed: boolean): void {
    if (paidKey === undefined) return;
    if (!resumed && relayed === true) throw startRefusal("Launch it in Cairn Web");
    if (isGrokAccount(paidKey) && kind !== "codex") {
      throw startRefusal(resumed ? "This conversation does not run on the Grok account." : GROK_CODEX_ONLY);
    }
    if (resumed && kind !== "claude" && kind !== "codex") {
      throw startRefusal("This conversation does not run on that paid key.");
    }
  }

  private paidStartFailure(error: unknown, local: LocalResumeAttempt | undefined, named: string | undefined,
    resumeSessionId: string | undefined, relayed: true | undefined): unknown {
    if (!(error instanceof PaidStartRefusal)) return error;
    if (error.recorded === undefined) this.onDiagnostic(`paid record unreadable for ${resumeSessionId ?? ""}`, error);
    else if (local !== undefined) {
      local.paidRefused = true;
      return startRefusal(isGrokAccount(named) || isGrokAccount(error.recorded) ? GROK_NOT_THIS_AGENT : PAID_NOT_THIS_AGENT);
    } else if (relayed === true && error.recorded !== null) return startRefusal("Resume it in Cairn Web");
    return startRefusal(error.refusal);
  }

  /**
   * Before the first write of a Codex resume with no paid record. Refused when the file says it ran on a
   * paid key. Runs once, with the first home given.
   */
  private async checkCodexSession(entry: PendingAction, codexHome: string | undefined): Promise<void> {
    const session = entry.codexSession;
    if (session === undefined || this.codexSessionRoute === undefined) return;
    delete entry.codexSession;
    const route = await this.codexSessionRoute(session.sessionId, entry.abort.signal, codexHome);
    const { sessionId, named } = session;
    try {
      paidStartAccount(this.paidConversationsPath, sessionId, named, route);
    } catch (error: unknown) {
      if (!(error instanceof PaidStartRefusal)) throw error;
      const local = this.localResumes.get(entry.request.requestId);
      if (local === undefined) throw startRefusal(error.refusal);
      local.paidRefused = true;
      const grokRefusal = isGrokAccount(named) || isGrokAccount(error.recorded)
        || (typeof route === "object" && isGrokAccount(route.paidKey));
      throw startRefusal(grokRefusal ? GROK_NOT_THIS_AGENT : PAID_NOT_THIS_AGENT);
    }
    if (named !== undefined) this.recordCodexSession(sessionId, named);
  }

  private recordCodexSession(sessionId: string, account: string): void {
    try {
      recordPaidSession(this.paidConversationsPath!, sessionId, account);
    } catch (error: unknown) {
      this.onDiagnostic(`paid record not written for ${sessionId}`, error);
      throw startRefusal(isGrokAccount(account) ? "This Grok agent's session could not be recorded." : "This paid agent's session could not be recorded.");
    }
  }

  /** For a paid Codex start: the model under the key's prefix, and the record a new agent needs before its pane. */
  private withPaidCodex(account: LaunchAccount, payload: AgentStartActionPayload,
    { pinned, resumed }: Readonly<{ pinned: boolean; resumed: boolean }>,
    route: Extract<LaunchRouteOutcome, { accepted: true }>, launchFlags: readonly string[]) {
    if (account === null || payload.kind !== "codex") return { route, launchFlags };
    const grok = isGrokAccount(account);
    if (pinned || payload.profileHandoff !== undefined) {
      throw startRefusal(grok ? "A Grok agent cannot use a pinned profile." : "A paid Codex agent cannot use a pinned profile.");
    }
    const grokLaunch = grok ? grokCodexLaunch(payload.model, payload.effort, resumed) : undefined;
    if (grokLaunch !== undefined && !grokLaunch.ok) throw startRefusal(grokLaunch.cause);
    const folder = this.paidConversationsPath;
    const model = payload.model === undefined ? undefined : paidModel(account, payload.model);
    const effort = grokLaunch === undefined ? payload.effort : grokLaunch.effort;
    const launch = buildLaunchFlags(model === undefined ? payload : { ...payload, model, ...(effort === undefined ? {} : { effort }) });
    if (model === undefined || model.includes("'") || !launch.accepted || folder === undefined
      || !resumed && (payload.cairnAgentId === undefined || this.identities === undefined)) {
      throw startRefusal(grok ? "A Grok agent needs a model and a recorded session." : "A paid Codex agent needs a model and a recorded session.");
    }
    const recordSession = (sessionId: string): void => this.recordCodexSession(sessionId, account);
    const grokFlags = grokLaunch === undefined ? [] : codexGrokRouteFlags(grokLaunch.limits);
    // A Codex start is never on the Gemini route, whose outcome is the other kind.
    return { route: { ...route as StandardLaunchRoute, flags: [...route.flags, ...grokFlags, "-c", `model='${model}'`], recordSession },
      launchFlags: launch.flags };
  }

  private requirePaidRoute(account: LaunchAccount, route: LaunchRouteOutcome, requestId: string, resumed: boolean): void {
    if (account === null) return;
    if (route.accepted && route.gateway === true) {
      try {
        if (resumed && "resumesRecorded" in route) route.resumesRecorded?.();
      } catch (error: unknown) {
        route.release?.();
        this.onDiagnostic("paid marker", error);
        throw startRefusal(isGrokAccount(account) ? "Cairn could not open the Grok account's port." : "Cairn could not open the paid key's port.");
      }
      return;
    }
    if (route.accepted) route.release?.();
    throw this.paidRefusal(account, requestId, route.accepted ? undefined : route);
  }

  private paidRefusal(account: string, requestId: string, route?: Extract<LaunchRouteOutcome, { accepted: false }>): ActionRefusalError {
    const local = this.localResumes.get(requestId);
    if (local !== undefined && route?.gatewayFailure !== "unavailable") local.paidRefused = true;
    if (route !== undefined) return launchRouteRefusal(route, false);
    const cause = isGrokAccount(account) ? GROK_ROUTE_REFUSAL : PAID_ROUTE_REFUSAL;
    return new ActionRefusalError("launch-precondition-failed", cause, cause);
  }

  private resolveStartRoute(account: LaunchAccount, entry: PendingAction, payload: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"],
    restoring: boolean, asksGateway: boolean, extraSettings?: Readonly<Record<string, unknown>>): LaunchRouteOutcome | Promise<LaunchRouteOutcome> {
    const { kind, paneId, workingDirectory, expectedRoute } = payload;
    return this.launchRoute?.(account, kind, paneId, entry.deadline.remainingMs() - LAUNCH_ROUTE_REPLY_RESERVE_MS,
      workingDirectory, expectedRoute !== undefined || restoring,
      kind === "gemini" ? asksGateway : restoring, extraSettings)
      ?? (account === null ? { accepted: true, flags: [] } satisfies StandardLaunchRoute
        : { accepted: false, reason: isGrokAccount(account) ? GROK_ROUTE_REFUSAL : PAID_ROUTE_REFUSAL, gatewayFailure: "configuration" });
  }

  private asksGeminiGateway(payload: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"],
    folder: string | undefined): boolean {
    if (payload.kind !== "gemini") return false;
    const requested = payload.expectedRoute?.label === GEMINI_GATEWAY_ROUTE_LABEL;
    if (payload.resumeSessionId === undefined) {
      const start = this.newGeminiStart?.();
      if (start === undefined) return requested;
      if (start.route === "refused") throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS[start.reason]);
      if (start.route === "own-sign-in") return requested;
      if (payload.expectedRoute !== undefined && !requested) throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["route-changed"]);
      return true;
    }
    const conversation = this.geminiConversation(payload.paneId, payload.resumeSessionId, folder);
    if (conversation === "unreadable") throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["conversations-unreadable"]);
    if (conversation === "unrecorded") throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["conversation-unrecorded"]);
    if (conversation === "gateway" && payload.expectedRoute !== undefined && !requested) {
      throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["conversation-on-gateway"]);
    }
    if (conversation === "own-login" && requested) throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["conversation-on-own-sign-in"]);
    return conversation === "gateway";
  }

  /** Read only for an unknown conversation an unsaved gateway start could match, on half the time left. */
  private async geminiPaneFolder(entry: PendingAction, paneId: string, sessionId: string): Promise<string | undefined> {
    let decides = false;
    try { decides = this.startAttempts?.geminiFolderDecides(sessionId) === true; }
    catch (error: unknown) { this.onDiagnostic("Gemini conversation records could not be read.", error); }
    if (!decides) return undefined;
    const deadline = Deadline.after(Math.floor(entry.deadline.remainingMs() / 2), this.clock);
    const reply = await this.requestDaemon(entry, "pane.get", { pane_id: paneId }, "pane_info", deadline, { readOnly: true });
    const cwd = asOptionalRecord(reply.pane)?.cwd;
    return typeof cwd === "string" ? cwd : undefined;
  }

  private async geminiResumeFolder(entry: PendingAction,
    { kind, paneId, resumeSessionId, workingDirectory }: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"]) {
    if (kind !== "gemini" || resumeSessionId === undefined) return workingDirectory;
    // The launcher records the pane's folder, so a resume compares that one too.
    try { return await this.geminiPaneFolder(entry, paneId, resumeSessionId) ?? workingDirectory; }
    catch (error: unknown) {
      if (error instanceof ActionRefusalError) throw error;
      this.onDiagnostic("Gemini resume could not read the pane's folder", error);
      throw new ActionRefusalError("not-authorized", "The pane could not be read.");
    }
  }

  private async capturedGeminiConversation(entry: PendingAction, paneId: string, sessionId: string) {
    let folder: string | undefined;
    try { folder = await this.geminiPaneFolder(entry, paneId, sessionId); }
    catch (error: unknown) {
      this.onDiagnostic("Gemini capture could not read the pane's folder", error);
      return "unreadable";
    }
    return this.geminiConversation(paneId, sessionId, folder);
  }

  private geminiConversation(paneId: string, sessionId: string, folder?: string): "gateway" | "own-login" | "unrecorded" | "unreadable" {
    try {
      return this.startAttempts?.geminiConversationRoute(sessionId, paneId, folder) ?? "own-login";
    } catch (error: unknown) {
      this.onDiagnostic("Gemini conversation records could not be read.", error);
      return "unreadable";
    }
  }

  private async readGeminiPane(entry: PendingAction, paneId: string): Promise<{ target: LaunchProofTarget; agent: unknown }> {
    const reply = await this.requestDaemon(entry, "pane.get", { pane_id: paneId }, "pane_info", undefined, { readOnly: true });
    const pane = asOptionalRecord(reply.pane);
    if (typeof pane?.workspace_id !== "string" || typeof pane.terminal_id !== "string") throw new Error("Unreadable pane");
    return { target: { paneId, workspaceId: pane.workspace_id, terminalId: pane.terminal_id }, agent: pane.agent };
  }

  /** An own-login start takes a former gateway terminal back, only once the agy in it has ended. */
  private async releaseGatewayTerminal(entry: PendingAction, paneId: string): Promise<void> {
    const attempts = this.startAttempts;
    if (attempts === undefined || !this.gatewayRecords(() => attempts.hasGeminiGatewayLane(paneId))) return;
    const { target, agent } = await this.readGeminiPane(entry, paneId);
    if (agent === "agy" || !await this.agyHasEnded(entry, paneId)) return;
    this.gatewayRecords(() => { attempts.releaseGeminiTerminal(target); });
  }

  /** A suspended agy leaves the shell in front, so the shell's children are read as well. */
  private async agyHasEnded(entry: PendingAction, paneId: string): Promise<boolean> {
    const info = asOptionalRecord((await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId },
      "pane_process_info", undefined, { readOnly: true })).process_info);
    if (this.platform === "win32") {
      // The shell's own children are enough: Node puts agy in a job that ends with its starter, so agy never outlives it.
      const shellPid = info?.shell_pid;
      return typeof shellPid === "number" && this.processTable !== undefined
        && windowsShellState(await this.readTable(entry, this.processTable), shellPid).kind === "idle";
    }
    if (foregroundShellVerdict(info) !== "qualified" || this.processTable === undefined) return false;
    return noAgyUnderShell(info, await this.readTable(entry, this.processTable));
  }

  private gatewayRecords<Result>(operation: () => Result): Result {
    try {
      return operation();
    } catch (error: unknown) {
      this.onDiagnostic("Gemini conversation records could not be read.", error);
      throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["conversations-unreadable"]);
    }
  }

  private async geminiStartRoute(payload: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"], restoring: boolean,
    asksGateway: boolean, resolveRoute: () => LaunchRouteOutcome | Promise<LaunchRouteOutcome>): Promise<Extract<LaunchRouteOutcome, { accepted: true }>> {
    const route = await resolveRoute();
    if (!route.accepted) throw launchRouteRefusal(route, restoring);
    if (route.childEnv === undefined && asksGateway) throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["route-missing"]);
    assertManagedRoute(route.managedRoute, payload.expectedRoute);
    return route;
  }

  private async museStartRoute(payload: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"], restoring: boolean,
    resolveRoute: () => LaunchRouteOutcome | Promise<LaunchRouteOutcome>) {
    const route = await resolveRoute();
    if (!route.accepted) throw launchRouteRefusal(route, restoring);
    // Without its settings Muse would start on whatever sign-in the machine holds.
    if (route.muse === undefined || route.childEnv !== undefined || (restoring && museLaunchCheck(route) === undefined)) {
      throw geminiLaunchRefused(MUSE_GATEWAY_REFUSALS["route-missing"]);
    }
    assertManagedRoute(route.managedRoute, payload.expectedRoute);
    return route;
  }

  private async githubLaneDecision(entry: PendingAction, cwd: string | undefined, resume: ResumeTarget | undefined): Promise<GitHubLaneDecision> {
    const directory = this.githubLaneCommands;
    if (directory === undefined) return await this.githubWorktreeStep(() => this.withoutRepository());
    const stored = resume === undefined ? undefined : await this.identities?.read();
    const unreadable = stored?.kind === "unreadable" && resume !== undefined;
    if (unreadable) this.onDiagnostic(`GitHub lane repository unreadable for ${resume.kind} session ${resume.sessionId}.`);
    const repo = stored?.kind !== "ok" || resume === undefined ? undefined
      : stored.records.find(({ tuple }) => tuple.agent === herdrAgentKindFor(resume.kind)
        && tuple.source === herdrSessionSourceFor(resume.kind)
        && tuple.kind === "id" && tuple.value === resume.sessionId)?.githubRepo;
    if (resume !== undefined && !unreadable && repo === undefined) return await this.githubWorktreeStep(() => this.withoutRepository());
    const worktree = await this.githubWorktreeStep(async () => {
      if (cwd !== undefined) return await probeGitHubWorktree(cwd, directory, entry.abort.signal, repo);
      if (repo !== undefined) throw new GitHubWorktreeRefusal(`Git checkout does not match recorded GitHub repo ${repo}.`);
      return undefined;
    });
    if (unreadable) return { kind: "unreadable", worktree };
    return worktree === undefined ? await this.githubWorktreeStep(() => this.withoutRepository())
      : { kind: "recorded", repo: repo ?? worktree.repo, worktree };
  }

  /** What a start without a repository gets. "cairn" needs lane commands that work, or the start is refused. */
  private async withoutRepository(): Promise<Extract<GitHubLaneDecision, { kind: "none" | "cairn" }>> {
    if (await githubWithoutRepository(this.readGithubWithoutRepository) === "machine") return { kind: "none" };
    const directory = this.githubLaneCommands;
    if (directory === undefined) throw new GitHubWorktreeRefusal(EXPECTED_REPOSITORY_REFUSALS.noLaneSetup);
    this.requireGitHubLaneReady();
    if (this.githubCommandMissing !== undefined) throw new GitHubWorktreeRefusal(this.githubCommandMissing);
    const laneBin = this.platform === "win32" ? win32.dirname(directory) : directory;
    const route = await readGitRelayRoute(join(laneBin, "gitconfig")).catch((cause: unknown) => {
      throw new GitHubWorktreeRefusal(GITHUB_GIT_RELAY_UNAVAILABLE, { cause });
    });
    if (typeof route !== "number") throw new GitHubWorktreeRefusal(GITHUB_GIT_RELAY_UNAVAILABLE);
    return { kind: "cairn" };
  }

  private async checkAgentStartLane(entry: PendingAction,
    { workingDirectory, resumeSessionId, kind }: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"]): Promise<void> {
    if (this.githubLaneReady?.() === false) {
      await this.requireGitHubLaneForStart(entry, workingDirectory, resumeSessionId, kind as ResumeTarget["kind"]);
    }
  }

  /** The machine's own login needs no relay, so one that dies from here on doesn't stop this start. */
  private noteMachineLogin(entry: PendingAction, github: Readonly<{ kind: string }>): void {
    if (github.kind === "none" && this.githubLaneCommands !== undefined) entry.githubLaneNotNeeded = true;
  }

  /**
   * A broken Windows relay stops every start but one without a repository on the machine's own login,
   * which is the way back from "cairn".
   */
  private async requireGitHubLaneForStart(entry: PendingAction, cwd: string | undefined, sessionId: string | undefined,
    kind: ResumeTarget["kind"]): Promise<void> {
    const directory = this.githubLaneCommands;
    if (directory === undefined || await this.githubWorktreeStep(() => githubWithoutRepository(this.readGithubWithoutRepository)) !== "machine") {
      this.requireGitHubLaneReady();
      return;
    }
    if (sessionId === undefined) {
      // A GitHub checkout fails this probe or returns its repository, and both need the relay.
      const found = cwd === undefined ? undefined : await probeGitHubWorktree(cwd, directory, entry.abort.signal, undefined, this.environment, true)
        .catch((error: unknown) => {
          this.onDiagnostic("Could not read whether the agent has a GitHub repository", error);
          return "unknown" as const;
        });
      if (found !== undefined) this.requireGitHubLaneReady();
    } else {
      const stored = await this.identities?.read();
      const recorded = stored?.kind !== "ok" || stored.records.some(({ tuple, githubRepo }) => githubRepo !== undefined
        && tuple.kind === "id" && providerTupleValue(tuple) === sessionId && tuple.agent === herdrAgentKindFor(kind)
        && tuple.source === herdrSessionSourceFor(kind));
      if (recorded) this.requireGitHubLaneReady();
    }
    entry.githubLaneNotNeeded = true;
  }

  private async githubWorktreeStep<TResult>(run: () => Promise<TResult>): Promise<TResult> {
    try { return await run(); }
    catch (error) {
      if (!(error instanceof GitHubWorktreeRefusal)) throw error;
      this.onDiagnostic(error.message, error.cause);
      throw new ActionRefusalError("launch-precondition-failed", error.message, error.message);
    }
  }

  private releaseUnwrittenProfile(release: (() => void) | undefined): void {
    try { release?.(); }
    catch (error) { this.onDiagnostic("Could not release an unwritten Codex profile claim", error); }
  }

  private async readRecordedLaunch(local: LocalResumeAttempt): Promise<void> {
    const stored = await this.identities?.read();
    if (stored?.kind === "unreadable") this.onDiagnostic(`Launch settings unreadable for ${local.target.name}: ${stored.reason}`);
    const matches = stored?.kind === "ok" ? sessionRecords(stored.records, local.target) : [];
    const record = matches.length === 1 ? matches[0] : undefined;
    if (record === undefined) return;
    // The launch writes only over the record its settings came from.
    local.priorLaunch = record;
    local.choseDefault = record.defaultModeSession === local.target.sessionId;
    local.ranHere = ranInPane(record, stored, local.target.paneId, this.identities?.herdrSession);
    if (record.launchSettings !== undefined) local.settings = record.launchSettings;
  }

  private async readMuseResumeMode(target: PlacedResume): Promise<AgentPermissionMode> {
    const reading = await this.readMuseMode(target).catch((error: unknown) => {
      this.onDiagnostic("Muse permission mode unreadable.", error);
      throw new ActionRefusalError("launch-precondition-failed", "Muse permission mode is unreadable.");
    });
    if (reading.missing) throw new ActionRefusalError("session-not-found", "Muse session log is missing.");
    if (reading.cutOff) throw new ActionRefusalError("busy", "Muse permission check is still running.", "mode change pending");
    if (reading.mode === "unread") throw new ActionRefusalError("launch-precondition-failed", "Muse permission mode is unreadable.");
    if (reading.mode === undefined) throw new ActionRefusalError("launch-precondition-failed", "Muse has no saved permission mode.");
    if (reading.mode === "bypass" && target.permissionMode === "default" && target.switchId === undefined) {
      throw new ActionRefusalError("launch-precondition-failed", "Change this conversation to Ask-me in Muse before resuming it in that mode.");
    }
    return target.permissionMode ?? reading.mode;
  }

  private async readUpgradeLaunch(local: LocalResumeAttempt): Promise<void> {
    const { target } = local;
    const identities = this.identities;
    const stored = await identities?.read();
    const matches = stored?.kind === "ok" && target.priorTerminalId !== undefined ? sessionRecords(stored.records, target) : [];
    const record = matches.length === 1 ? matches[0] : undefined;
    // Kept even where the settings below come from the old daemon's own reading.
    local.choseDefault = record !== undefined && record.defaultModeSession === target.sessionId;
    if (record?.launchSettings !== undefined && record.launchTerminalId !== undefined) {
      if (record.herdrSession === identities?.herdrSession && record.launchPaneId === target.paneId
        && record.launchTerminalId === target.priorTerminalId && record.launchId !== undefined) {
        local.priorLaunch = record;
        local.ranHere = ranInPane(record, stored, target.paneId, identities.herdrSession);
        const observed = target.priorProcess;
        const matchesProcess = (target.legacySettings?.permissionMode === "bypass"
          || (this.platform === "win32" && target.legacySettings === undefined))
          && observed !== undefined && record.launchProcess?.pid === observed.pid
          && record.launchProcess.startedAtMs === observed.startedAtMs;
        local.settings = record.launchSettings;
        if (local.settings.permissionMode === "bypass" && (!matchesProcess || !this.allowBypass)) {
          local.settings = { ...local.settings, permissionMode: "default" };
          local.permissionNotice = matchesProcess ? "bypass-denied" : "permission-defaulted";
        }
        return;
      }
    } else if (target.priorTerminalId !== undefined && target.legacySettings !== undefined) {
      local.settings = { ...target.legacySettings, permissionMode: "default" };
      local.permissionNotice = "permission-defaulted";
      return;
    }
    this.onDiagnostic(`Launch settings unavailable for ${target.name}. Resuming with default settings.`);
    return undefined;
  }

  /** Each of model and effort: the one typed, else the session's change if it is newer than the launch, else the known one. */
  private async withSavedLaunch(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    resume: ResumeTarget | undefined, start: Readonly<{ newResumePane: boolean; local: LocalResume | undefined; pinned: CheckedCodexLaunch | undefined }>,
  ): Promise<Extract<ConnectorActionRequestFrame, { action: "agent.start" }>> {
    if (resume === undefined) return request;
    // A permission switch read them before it closed the session.
    if (request.payload.settingsFinal === true) {
      entry.effortAuto = request.payload.effortAuto;
      return request;
    }
    const stored = await this.identities?.read();
    if (stored?.kind === "unreadable") this.onDiagnostic(`Saved model unreadable for ${resume.kind} session ${resume.sessionId}.`);
    const record = stored?.kind === "ok" ? sessionRecords(stored.records, resume)[0] : undefined;
    // A member upgrade saves its own settings: the record may describe an earlier launch.
    const upgrade = start.local?.duringUpgrade === true ? this.localResumes.get(request.requestId) : undefined;
    const saved = start.local?.duringUpgrade === true ? upgrade?.settings : record?.launchSettings;
    const launchedAtMs = currentLaunchAtMs(upgrade, record);
    // A pinned session's flags are compared in full, so nothing may change them.
    const changed = start.pinned?.launch.resumeFlags === undefined
      ? await this.sessionChange(entry, resume, launchedAtMs) : {};
    if (resume.kind === "codex" && start.pinned?.launch.resumeFlags === undefined) {
      const speed = resumedCodexSpeed(start.local?.codexSpeed, saved, changed, launchedAtMs);
      if (speed !== undefined) entry.codexSpeed = speed;
    }
    const { effortAuto, ...launched } = resumedModelAndEffort(resume.kind, request.payload, saved,
      { ...changed, newer: launchedAtMs !== undefined });
    entry.effortAuto = effortAuto;
    // Only a pane made for this resume has no agent to lose; a pinned session's flags are fixed by its pin.
    const refusable = start.newResumePane && start.local === undefined && start.pinned?.launch.resumeFlags === undefined;
    if (refusable && resume.kind === "codex" && launched.model === undefined) {
      throw new ActionRefusalError("resume-model-unknown", "No saved model for this Codex session. Give a model.");
    }
    const payload = { ...request.payload } as { model?: string; effort?: AgentEffortLevel; settingsAreFallback?: boolean };
    delete payload.model;
    delete payload.effort;
    delete payload.settingsAreFallback;
    return { ...request, payload: { ...payload as typeof request.payload, ...launched } };
  }

  /** What a resume with these values would launch. It answers only when sure, and refuses otherwise. */
  private async readResumedSettings(entry: PendingAction, { kind, sessionId, model, effort }:
    Extract<ConnectorActionRequestFrame, { action: "agent.settings.read" }>["payload"]): Promise<AgentSettingsReadResult> {
    const resume = { kind, sessionId };
    const stored = await this.identities?.read();
    if (stored?.kind === "unreadable") throw new ActionRefusalError("resume-model-unknown", "The saved launch settings are unreadable.");
    const record = stored?.kind === "ok" ? sessionRecords(stored.records, resume)[0] : undefined;
    const launchedAtMs = currentLaunchAtMs(undefined, record);
    if (this.sessionSettings === undefined) throw new ActionRefusalError("unsupported-action", "This connector reads no session settings");
    const limit = new AbortController();
    const cancelTimer = this.timer(() => limit.abort(), Math.floor(entry.deadline.remainingMs()));
    let changed: SessionSettings;
    let unnamed = false;
    try {
      changed = await readSessionSettingsWithin(this.sessionSettings,
        { kind, sessionId, sinceMs: launchedAtMs, onUnnamedModel: () => { unnamed = true; } },
        AbortSignal.any([entry.abort.signal, limit.signal]), reason => { throw reason; });
    } finally {
      cancelTimer();
    }
    if (unnamed) throw new ActionRefusalError("resume-model-unknown", "The model picked last is not named yet.");
    const { effortAuto, ...launched } = resumedModelAndEffort(kind, { ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }), settingsAreFallback: true }, record?.launchSettings,
    { ...changed, newer: launchedAtMs !== undefined });
    return { ...launched, ...(effortAuto === true ? { effortAuto } : {}) };
  }

  private async paidModelReading(entry: PendingAction, name: string, model: string,
    waitMs = Math.floor(entry.deadline.remainingMs() / 2)): Promise<AgentPaidModelReadResult> {
    if (this.readPaidModel === undefined) throw new ActionRefusalError("unsupported-action", "This connector reads no paid model list");
    const limit = new AbortController();
    const cancelTimer = this.timer(() => limit.abort(), waitMs);
    try {
      return await this.readPaidModel(name, model, waitMs, AbortSignal.any([entry.abort.signal, limit.signal]));
    } finally {
      cancelTimer();
    }
  }

  private async requestedPaidModel(entry: PendingAction, { name, model, sessionId }: AgentPaidModelReadActionPayload): Promise<AgentPaidModelReadResult> {
    const saved = model ?? await this.savedCodexModel(entry, sessionId);
    return saved === undefined ? { answer: "unreadable" } : await this.paidModelReading(entry, name, saved);
  }

  /** The model a resume of this session would take: its file's, or else the one its last launch saved. */
  private async savedCodexModel(entry: PendingAction, sessionId: string): Promise<string | undefined> {
    const resume = { kind: "codex" as const, sessionId };
    const stored = await this.identities?.read();
    if (stored?.kind === "unreadable") this.onDiagnostic(`Saved model unreadable for codex session ${sessionId}.`);
    const record = stored?.kind === "ok" ? sessionRecords(stored.records, resume)[0] : undefined;
    const launchedAtMs = currentLaunchAtMs(undefined, record);
    const changed = await this.sessionChange(entry, resume, launchedAtMs);
    return resumedModelAndEffort("codex", { settingsAreFallback: true }, record?.launchSettings,
      { ...changed, newer: launchedAtMs !== undefined }).model;
  }

  /** A key or a model can go between the host's question and the start, so the start asks again. */
  private async requirePaidModel(entry: PendingAction, account: LaunchAccount, { kind, model, expectedRoute }: AgentStartActionPayload, preflight = false): Promise<void> {
    if (typeof account !== "string" || kind !== "codex" || model === undefined) return;
    const own = this.localResumes.get(entry.request.requestId);
    if (expectedRoute === undefined && own === undefined && !preflight) return;
    // The same half of the start's time that one reading may take.
    const askAgainAboveMs = entry.deadline.remainingMs() / 2;
    // Cairn's own start asks again, so one stalled read gets only part of the time there is for asking.
    const ask = () => this.paidModelReading(entry, account, model,
      own === undefined ? undefined : Math.floor((entry.deadline.remainingMs() - askAgainAboveMs) / 2));
    let { answer } = await ask();
    // Right after an update or a Herdr restart the gateway's port may not answer yet.
    while (own !== undefined && answer === "unreadable" && entry.deadline.remainingMs() > askAgainAboveMs) {
      await this.pause(COMMAND_PROOF_POLL_MILLISECONDS, entry.abort.signal);
      ({ answer } = await ask());
    }
    if (answer === "served") return;
    if (own !== undefined) {
      const cause = paidModelCause(account, answer);
      // Only "not served" is final: an unreadable list is a passing refusal, which the restart sweep tries again.
      if (answer === "unreadable") throw new ActionRefusalError("gateway-unreachable", cause, cause);
      own.paidRefused = true;
      throw startRefusal(cause);
    }
    throw startRefusal(answer === "not-served" ? `${paidAccountLabel(account)} does not serve that model.`
      : isGrokAccount(account) ? "The Grok account's model list could not be read." : "The paid key's model list could not be read.");
  }

  /** An unreadable or slow session never holds up a resume: the saved values apply. */
  private async sessionChange(entry: PendingAction, { kind, sessionId }: ResumeTarget, sinceMs: number | undefined): Promise<SessionSettings> {
    if (this.sessionSettings === undefined || kind === "gemini") return {};
    const limit = new AbortController();
    const cancelTimer = this.timer(() => limit.abort(), Math.floor(entry.deadline.remainingMs() / 2));
    const signal = AbortSignal.any([entry.abort.signal, limit.signal]);
    try {
      return await readSessionSettingsWithin(this.sessionSettings, { kind, sessionId, sinceMs }, signal,
        reason => this.onDiagnostic(`Session settings read cut off for ${kind} session ${sessionId}; using what it found.`, reason));
    } catch (error: unknown) {
      this.onDiagnostic(`Session settings unreadable for ${kind} session ${sessionId}.`, error);
      return {};
    } finally {
      cancelTimer();
    }
  }

  /** A resume takes the role set for its conversation's agent; then the wire role, the saved role and the name rule. */
  private async placeRole(entry: PendingAction, payload: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"],
    resume: ResumeTarget | undefined): Promise<void> {
    entry.startRole = payload.agentRole;
    if (resume === undefined || (payload.agentRole !== undefined && payload.resumeRoles === undefined)) return;
    const saved = await this.savedRole(resume);
    if (payload.resumeRoles !== undefined && saved.cairnAgentId !== undefined) {
      // The roles were read, so none for this agent means it was never set or was taken back.
      entry.startRole = payload.resumeRoles[saved.cairnAgentId] ?? payload.agentRole ?? null;
      return;
    }
    if (payload.agentRole !== undefined) return;
    if (saved.kind === "role") entry.startRole = saved.agentRole;
    const missing = saved.kind === "unknown" ? `Saved role unavailable for ${payload.name} (${saved.reason})`
      : saved.agentRole === null ? `No role was recorded for ${payload.name} at launch` : undefined;
    if (missing !== undefined) this.onDiagnostic(`${missing}. Using the role its name implies.`);
  }

  private async resolveHiddenSkills(
    entry: PendingAction,
    payload: Readonly<{ kind: string; name: string; parentAgentId?: string | null | undefined }>,
    resume: ResumeTarget | undefined,
    github: GitHubLaneDecision,
  ): Promise<Readonly<{ hiddenSkills?: readonly string[]; preserveSavedHiddenSkills?: true }>> {
    if (payload.kind !== "claude" && payload.kind !== "codex") return {};
    if (this.startEnvironment(entry, payload).CAIRN_AGENT_KIND !== "lane") {
      return resume !== undefined ? { preserveSavedHiddenSkills: true } : {};
    }
    if (resume !== undefined) return await this.readResumedHiddenSkills(resume, payload.name);
    if (payload.parentAgentId === null) return {};
    const hidden = resolveLaneHiddenSkills(this.laneHiddenSkills, "lane", payload.kind, githubRepoForLaunch(github));
    return hidden.length === 0 ? {} : { hiddenSkills: hidden };
  }

  private async readResumedHiddenSkills(resume: ResumeTarget, name: string): Promise<Readonly<{ hiddenSkills?: readonly string[]; preserveSavedHiddenSkills?: true }>> {
    if (this.identities === undefined) return {};
    const stored = await this.identities.read();
    if (stored.kind !== "ok") {
      this.onDiagnostic(`Hidden skills unavailable for ${name} (${stored.reason}). Keeping all skills.`);
      return { preserveSavedHiddenSkills: true };
    }
    const [record, ...others] = sessionRecords(stored.records, resume);
    if (record === undefined || others.length > 0) return {};
    return record.hiddenSkills !== undefined && record.hiddenSkills.length > 0 ? { hiddenSkills: record.hiddenSkills } : {};
  }

  private noteClaudeColonSkills(kind: string, hiddenSkills: readonly string[] | undefined): void {
    if (kind !== "claude" || hiddenSkills === undefined) return;
    const colonSkills = hiddenSkills.filter((skill) => skill.includes(":"));
    if (colonSkills.length === 0) return;
    this.onDiagnostic(`laneHiddenSkills: Claude Code skillOverrides does not hide plugin skills (${colonSkills.join(", ")}).`);
  }

  private async savedRole(resume: ResumeTarget): Promise<Readonly<{ cairnAgentId?: string }>
    & (Readonly<{ kind: "role"; agentRole: AgentRole | null }> | Readonly<{ kind: "unknown"; reason: string }>)> {
    if (this.identities === undefined) return { kind: "unknown", reason: "no identity store" };
    const stored = await this.identities.read();
    if (stored.kind !== "ok") return { kind: "unknown", reason: "store unreadable" };
    const [record, ...others] = sessionRecords(stored.records, resume);
    if (record === undefined) return { kind: "unknown", reason: "unrecorded" };
    if (others.length > 0) return { kind: "unknown", reason: "ambiguous record" };
    const { cairnAgentId } = record;
    const agentRole = record.launchSettings?.agentRole;
    if (agentRole === undefined) return { cairnAgentId, kind: "unknown", reason: record.launchSettings === undefined ? "no settings" : "not saved" };
    return { cairnAgentId, kind: "role", agentRole };
  }

  private startEnvironment(entry: PendingAction, payload: Readonly<{ name: string; kind?: string }>): AgentStartEnvironment {
    const environment = agentStartEnvironment({ name: payload.name, kind: payload.kind, agentRole: entry.startRole });
    return entry.request.action === "agent.start" && entry.request.payload.waitingStart !== undefined
      ? { ...environment, CAIRN_AGENT_KIND: undefined } : environment;
  }

  private startedRole(entry: PendingAction, payload: Readonly<{ name: string }>): Pick<SavedLaunchSettings, "startedRole"> {
    const role = this.startEnvironment(entry, payload).CAIRN_AGENT_KIND;
    return role === undefined ? {} : { startedRole: role };
  }

  /** The folder a resume runs in when its command names none: the one the pane's shell is in. */
  private async paneFolder(paneId: string): Promise<string> {
    const generation = this.currentLaunchConnection?.()?.generation;
    if (generation === undefined) throw new LocalResumeRefusal("Session resume refused: the pane could not be read.", "not-authorized", true);
    const reply = await this.client.request(this.nodeId, "pane.get", { pane_id: paneId }, "pane_info",
      { expectedGeneration: generation, deadline: Deadline.after(PANE_FOLDER_MILLISECONDS, this.clock) });
    const cwd = asOptionalRecord(reply.pane)?.cwd;
    if (typeof cwd === "string" && (this.platform === "win32" ? win32 : posix).isAbsolute(cwd)) return cwd;
    throw new LocalResumeRefusal("Session resume refused: the pane has no folder.", "not-authorized", true);
  }

  private async checkLocalResumePane(entry: PendingAction, local: PlacedResume): Promise<void> {
    let cwd: unknown;
    const terminal = await this.readPaneTerminalId(entry, local.paneId, pane => { cwd = pane.cwd; });
    const named = local.readyLine === undefined ? (path: string) => path : withoutClosingSeparator;
    const directory = (path: string) => this.platform === "win32" && local.duringUpgrade === true
      ? win32.resolve(path).toLowerCase() : this.platform === "win32" ? win32.normalize(named(path)).toLowerCase() : normalize(path);
    const absolute = this.platform !== "win32" || local.duringUpgrade !== true || typeof cwd === "string" && win32.isAbsolute(cwd);
    if (terminal !== local.terminalId || typeof cwd !== "string" || !absolute || directory(cwd) !== directory(local.cwd)) {
      throw new ActionRefusalError("not-authorized", "Resume pane changed.");
    }
  }

  /**
   * A saved switch checks the prompt immediately before clearing the input line and again before typing.
   */
  private async readyPaneLine(entry: PendingAction, local: PlacedResume, callerDeadline?: Deadline): Promise<void> {
    if (local.readyLine === undefined) return;
    const shellDeadline = this.resumeShellDeadline(entry);
    const deadline = callerDeadline === undefined ? shellDeadline : shellDeadline.earliest(callerDeadline);
    if (await this.awaitReadyLine(entry, local.readyLine, deadline) === "unproved") return;
    await this.clearPaneLine(entry, local, deadline);
    if (this.platform === "win32") {
      await this.awaitReadyLine(entry, local.readyLine, deadline);
      return;
    }
    await this.confirmPosixPromptClear(entry, local.paneId, local.readyLine, deadline);
  }

  private resumeShellDeadline(entry: PendingAction): Deadline {
    // A slow prompt hook can run during this wait. Leave the agent its own share of the start budget.
    return Deadline.at(entry.deadline.atMs - RESUME_AFTER_SHELL_RESERVE_MS, this.clock);
  }

  private async awaitReadyLine(entry: PendingAction, readyLine: NonNullable<PlacedResume["readyLine"]>,
    deadline: Deadline): Promise<"ready" | "unproved"> {
    for (;;) {
      this.requireShellTime(entry, deadline);
      const state = await readyLine();
      this.requireShellTime(entry, deadline);
      if (state === "ready" || state === "unproved") return state;
      if (state !== "busy") throw new ActionRefusalError("source-held", "The shell is not ready for the line.");
      await this.waitForLaunchPoll(deadline);
    }
  }

  private requireShellTime(entry: PendingAction, deadline: Deadline): void {
    if (deadline.expired() || entry.abort.signal.aborted) {
      throw new ActionRefusalError("source-held", "The shell is not ready for the line.");
    }
  }

  private async clearPaneLine(entry: PendingAction, local: PlacedResume, deadline: Deadline): Promise<void> {
    const params = { pane_id: local.paneId };
    this.requireShellTime(entry, deadline);
    await this.requestDaemon(entry, "pane.send_text", { ...params, text: "\u001b[201~" }, "ok", deadline, { readOnly: true });
    // PowerShell's first Ctrl+C only copies when text is selected.
    const presses = this.platform === "win32" ? 2 : 1;
    for (let press = 0; press < presses; press += 1) {
      this.requireShellTime(entry, deadline);
      await this.requestDaemon(entry, "pane.send_keys", { ...params, keys: ["ctrl+c"] }, "ok", deadline, { readOnly: true });
    }
  }

  private async confirmPosixPromptClear(entry: PendingAction, paneId: string,
    readyLine: NonNullable<PlacedResume["readyLine"]>, deadline: Deadline): Promise<void> {
    const params = { pane_id: paneId };
    const sent = new Set<string>();
    while (!deadline.expired() && !entry.abort.signal.aborted) {
      if (await this.awaitReadyLine(entry, readyLine, deadline) !== "ready") break;
      const nonce = randomUUID().replaceAll("-", "");
      sent.add(`cairn-ready:${nonce}`);
      // The screen can echo the probe before it runs, so print the marker from separate arguments.
      const text = ` printf \\\\n%s:%s\\\\n cairn-ready ${nonce}`;
      this.requireShellTime(entry, deadline);
      await this.requestDaemon(entry, "pane.send_input", { ...params, text, keys: ["Enter"] },
        "ok", deadline, { readOnly: true, onWritten: () => { entry.shellTyped = true; } });
      const attempt = deadline.earliest(Deadline.after(POSIX_CLEAR_PROBE_WINDOW_MS, this.clock));
      while (!attempt.expired()) {
        this.requireShellTime(entry, deadline);
        const result = await this.requestDaemon(entry, "pane.read", { ...params, source: "recent_unwrapped", lines: 20, format: "text" },
          "pane_read", deadline, { readOnly: true });
        const screen = requireText(requireRecord(result.read, "Clear prompt probe"), "text", "Clear prompt probe");
        if (screen.split(/\r?\n/u).some(line => sent.has(line.trim()))) {
          if (await this.awaitReadyLine(entry, readyLine, deadline) === "ready") return;
          throw new ActionRefusalError("source-held", "The shell is not ready for the line.");
        }
        if (!attempt.expired()) await this.waitForLaunchPoll(attempt);
      }
    }
    throw new ActionRefusalError("source-held", "The shell is not ready for the line.");
  }

  private agentPermissionFlags(request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>): readonly string[] {
    const permissionMode = request.payload.permissionMode ?? "default";
    if (permissionMode === "bypass" && !this.allowBypass) {
      this.onDiagnostic(`agent.start ${request.payload.name} refused: connector.allowBypass is not true`);
      throw new ActionRefusalError("bypass-not-allowed", "this machine's config does not allow bypass");
    }
    const launchArgs = checkAgentLaunchArgs(request.payload.kind, request.payload.args, permissionMode);
    if (!launchArgs.accepted) {
      this.onDiagnostic(`agent.start ${request.payload.name} refused: ${launchArgs.reason}`);
      throw new ActionRefusalError("invalid-payload", launchArgs.reason);
    }
    if (request.payload.waitingStart !== undefined && permissionMode === "default") {
      if (request.payload.kind === "codex") return ["--sandbox", "read-only", "--ask-for-approval", "on-request"];
      if (request.payload.kind === "claude") return ["--permission-mode", "manual"];
      if (request.payload.kind === "muse") return ["--permission-profile", ":ask-me"];
    }
    // Claude's option: agy prints its usage and exits on it.
    const named = request.payload.kind === "claude" ? namedClaudeMode(this.localResumes.get(request.requestId)) : undefined;
    const local = this.localResumes.get(request.requestId)?.target;
    const museDefault = local?.kind === "muse" && local.switchId !== undefined && local.permissionMode === "default";
    const defaultFlags = museDefault ? ["--permission-profile", ":ask-me"]
      : named === undefined ? [] : ["--permission-mode", claudeModeArgument(named)];
    // Muse 1.5.5 reopens a conversation with its committed mode.
    const musePlain = local?.kind === "muse" && local.permissionMode === undefined;
    const permissionFlags = permissionMode === "bypass" && !musePlain ? bypassLaunchFlags(request.payload.kind) : defaultFlags;
    if (permissionFlags === undefined) {
      throw new ActionRefusalError("invalid-payload", `harness ${request.payload.kind} has no bypass mode`);
    }
    return permissionFlags;
  }

  private takeClaudeResume(
    entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>, account: LaunchAccount,
  ) {
    const { paneId, kind, resumeSessionId, workingDirectory, model, effort, permissionMode = "default" } = request.payload;
    const held = this.claudeResumePanes.get(paneId);
    if (held === undefined) return undefined;
    if (held.link !== entry.link || held.generation !== request.daemonGeneration || held.expiresAt <= this.clock()
      || kind !== "claude" || resumeSessionId !== held.sessionId || workingDirectory !== held.cwd
      || permissionMode !== held.permissionMode || model !== held.model || effort !== held.effort) {
      throw new ActionRefusalError("profile-unverified", "Claude resume does not match its workspace.");
    }
    this.claudeResumePanes.delete(paneId);
    if (held.identity === undefined) return undefined;
    // A pinned profile launches on its own login, never on the gateway.
    if (account !== null) throw this.paidRefusal(account, request.requestId);
    return { ...held, identity: held.identity };
  }

  private async startPinnedClaude(
    entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    github: GitHubLaneDecision, held: { sessionId: string; terminalId: string; cwd: string; permissionMode: AgentPermissionMode;
      identity: AgentProfileIdentity; flags: readonly string[]; hiddenSkills?: readonly string[] | undefined;
      preserveSavedHiddenSkills?: true | undefined },
  ): Promise<AgentStartActionResult> {
    const { paneId, name } = request.payload;
    const restoring = this.localResumes.has(request.requestId);
    const launch = this.claudeResume;
    if (launch === undefined || this.startingClaudeSessions.has(held.sessionId)
      || await this.readPaneTerminalId(entry, paneId) !== held.terminalId || this.startingClaudeSessions.has(held.sessionId)) {
      throw new ActionRefusalError("profile-unverified", "Claude resume workspace or session is unavailable.");
    }
    this.startingClaudeSessions.add(held.sessionId);
    let written = false;
    let marked = false;
    let identity: LaunchIdentity | undefined;
    let finishGit: FinishGitHubWorktree | undefined;
    try {
      identity = await this.prepareResumeIdentity(entry, { kind: "claude", sessionId: held.sessionId }, github, undefined, held);
      const cairnAgentId = verifiedCairnAgentId(request.payload, identity);
      const repo = githubRepoForLaunch(github);
      const baseResult = { agentId: held.terminalId, paneId, ...identity.result, ...repositoryField(repo), ...resumedLaunchReply(request.payload) };
      let trustSeeded: TrustSeedOutcome | undefined;
      const result = (sessionId: string | null) => ({
        ...baseResult, sessionId, ...(trustSeeded === undefined ? {} : { trustSeeded }),
      });
      const verifiedResult = () => ({ ...result(held.sessionId), verifiedClaudeResume: true as const });
      finishGit = await this.githubWorktreeStep(async () => await github.worktree?.install());
      await this.prepareGitHubLaneShell(entry, paneId, repo, held.terminalId);
      const skillOverrides = claudeSkillOverrideSettings(held.hiddenSkills ?? [])?.skillOverrides;
      await launch.launch({ ...held, paneId, signal: entry.abort.signal,
        ...(skillOverrides === undefined ? {} : { skillOverrides }),
        seedTrust: async (cwd, environment) => {
          trustSeeded = await this.seedWorkspaceTrust(request, { cwd, environment });
        },
        invoke: async invocation =>
        await launch.launchInPane(withStartEnvironment(this.pinnedClaudeGitHubEnvironment(invocation, repo), this.startEnvironment(entry, request.payload)), {
          paneId, name, terminalId: held.terminalId, sessionId: held.sessionId,
          sequence: () => herdrHookSequence(process.platform, Date.now()),
          read: (method, params, result) => this.requestDaemon(entry, method, params, result, undefined, { readOnly: true }),
          send: (method, params, result) => this.requestDaemon(entry, method, params, result),
          recoveryRead: (method, params, result) => this.client.request(this.nodeId, method, params, result, {
            expectedGeneration: request.daemonGeneration, deadline: Deadline.after(2_000, this.clock),
          }),
          marked: request.payload.attempt !== undefined && this.supportsMarkedStart(entry),
          launcherRoot: this.launcherRoot(entry),
          finishMarked: async (launcher, pid, ready) => {
            if (ready) this.startAttempts?.settleLaunch(request.requestId, "ready");
            await this.finishMarkedLaunch(request, launcher, written, pid);
          },
          recordVerification: () => {
            if (marked && request.payload.attempt !== undefined) {
              this.startAttempts!.settleStart(request.payload.attempt.id, verifiedResult());
            }
          },
          write: async (text, launcher) => {
            const receipt = { result: result(null), expectedSessionId: held.sessionId, ...(cairnAgentId === undefined ? {} : { cairnAgentId }) };
            const admitProfile = () => {
              try { invocation.verify(); return true; }
              catch { return false; }
            };
            if (launcher !== undefined) {
              marked = true;
              await this.submitMarkedLaunch(entry, request, launcher, receipt, admitProfile, false, observed => {
                written = true;
                void observed.catch(error => this.onDiagnostic("Could not record managed launch sample", error));
              });
              return;
            }
            await this.writeManagedStart(entry, request, "pane.send_input", {
              params: { pane_id: paneId, text, keys: ["Enter"] }, terminalId: held.terminalId,
              admitProfile, receipt,
              onWritten: () => { written = true; this.sampleStart(request); },
            });
          },
        }),
      });
      if (!marked) this.startAttempts?.settleLaunch(request.requestId, "ready");
      const grouping = await this.updateDispatchRoster(request, paneId, cairnAgentId, restoring);
      return { ...verifiedResult(), ...grouping };
    } catch (error) {
      if (!written) {
        if (identity !== undefined) await this.restoreUnwrittenStart(entry, identity);
      }
      if (error instanceof ActionRefusalError) throw error;
      this.onDiagnostic("Pinned Claude resume failed.", error);
      if (written && error instanceof AggregateError) throw error;
      throw pinnedResumeRefusal(error, written);
    } finally {
      await this.finishGitHubWorktree(finishGit, written);
      this.startingClaudeSessions.delete(held.sessionId);
    }
  }

  private pinnedClaudeGitHubEnvironment(invocation: ClaudeInvocation, repo: string | undefined): ClaudeInvocation {
    const directory = this.githubLaneCommands;
    if (directory === undefined) return invocation;
    const env = Object.fromEntries(Object.entries(invocation.env).filter(([name]) => repo === undefined || !githubLaneGitOverride.test(name)));
    const { delimiter } = this.platform === "win32" ? win32 : posix;
    const path = env.PATH?.split(delimiter).filter(segment => segment !== "" && segment !== directory) ?? [];
    env.PATH = (repo === undefined ? path : [directory, ...path]).join(delimiter);
    env.CAIRN_GITHUB_REPO = repo;
    const hook = join(directory, "claude-env");
    if (repo !== undefined) env.CLAUDE_ENV_FILE = hook;
    else if (env.CLAUDE_ENV_FILE === hook) delete env.CLAUDE_ENV_FILE;
    return { ...invocation, env };
  }

  private async finishGitHubWorktree(finish: FinishGitHubWorktree | undefined, keep: boolean): Promise<void> {
    await finish?.(keep).catch((error: unknown) => this.onDiagnostic("Could not remove an unlaunched GitHub worktree include", error));
  }

  private async checkCodexLaunch(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>): Promise<CheckedCodexLaunch | undefined> {
    const { paneId, workingDirectory, kind, resumeSessionId, args, profileHandoff } = request.payload;
    const pinned = this.codexLaunches.get(paneId);
    const bindings = this.profileBindings(entry);
    const binding = bindings?.profileBinding(paneId);
    if (profileHandoff === undefined && binding !== undefined && await this.readPaneTerminalId(entry, paneId) !== binding.terminal) {
      if (bindings?.profileBinding(paneId)?.receipt !== binding.receipt) throw new ActionRefusalError("profile-unverified", "Codex workspace receipt changed.");
      bindings?.forgetProfiles([paneId]);
      this.codexLaunches.delete(paneId);
      return undefined;
    }
    if (profileHandoff !== undefined || binding !== undefined) {
      this.assertRunnable(entry);
      if (binding === undefined || profileHandoff?.receipt !== binding.receipt || profileHandoff.marker !== binding.marker
        || kind !== "codex" || workingDirectory !== binding.cwd || args.length !== 0 || binding.expires <= this.wallClock().getTime()) {
        throw new ActionRefusalError("profile-unverified", "Codex workspace receipt did not match.");
      }
      const source = JSON.parse(binding.source) as ProfileLaunchSource;
      if (("sessionId" in source ? source.sessionId : undefined) !== resumeSessionId
        || (resumeSessionId !== undefined && await this.codexResumeDigest(entry, resumeSessionId) !== ("digest" in source ? source.digest : undefined))
        || binding.claimed !== 0) {
        throw new ActionRefusalError("profile-unverified", "Codex workspace receipt is unavailable.");
      }
      const launch = pinned?.terminalId === binding.terminal ? pinned.launch : await this.verifyCodexProfile(entry, source, binding.cwd);
      const claim = () => {
        this.assertRunnable(entry);
        if (!bindings?.setProfileClaim(binding.receipt, true)) {
          throw new ActionRefusalError("profile-unverified", "Codex workspace receipt is unavailable.");
        }
        return () => { bindings.setProfileClaim(binding.receipt, false); };
      };
      return { launch, terminalId: binding.terminal, binding, claim, ...("digest" in source ? { resumeDigest: source.digest } : {}) };
    }
    if (pinned === undefined) return undefined;
    if (pinned.used || pinned.link !== entry.link || pinned.generation !== request.daemonGeneration || pinned.cwd !== workingDirectory
      || kind !== "codex" || resumeSessionId !== undefined || args.length !== 0) {
      throw new ActionRefusalError("profile-unverified", "Codex pin launch does not match the workspace.");
    }
    const claim = () => {
      this.assertRunnable(entry);
      if (pinned.used || this.codexLaunches.get(paneId) !== pinned) {
        throw new ActionRefusalError("profile-unverified", "Codex pin launch does not match the workspace.");
      }
      pinned.used = true;
      return () => { pinned.used = false; };
    };
    return { launch: pinned.launch, terminalId: pinned.terminalId, claim };
  }

  // Only the marked launcher can give Codex its pinned HOME, so refuse before a thread or session pin exists.
  private async codexPinFlags(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    pinned: CheckedCodexLaunch | undefined, effectiveFlags: readonly string[]): Promise<readonly string[]> {
    if (pinned === undefined) return [];
    if (request.payload.attempt === undefined || !this.supportsMarkedStart(entry)
      || await this.managedLaunchTarget(entry, request.payload.paneId, "codex", { pinned }) === undefined) {
      throw new ActionRefusalError("profile-unverified", "A pinned Codex launch needs the marked launcher.");
    }
    try { return pinned.launch.pinFlags(effectiveFlags); }
    catch (error: unknown) {
      this.onDiagnostic("Codex pin flags refused.", error);
      throw new ActionRefusalError("profile-unverified", "Codex launch settings are unqualified.");
    }
  }

  private async verifyCodexPane(entry: PendingAction, paneId: string, pinned: CheckedCodexLaunch): Promise<void> {
    const { terminalId, launch: profile, binding } = pinned;
    const deadline = Deadline.after(Math.floor(entry.deadline.remainingMs() / 2), this.clock);
    const call = (method: string, params: Readonly<Record<string, unknown>>, result: string) =>
      this.requestDaemon(entry, method, params, result, deadline, { readOnly: true });
    const paneParams = { pane_id: paneId };
    const checkPane = async () => {
      const pane = requireRecord((await call("pane.get", paneParams, "pane_info")).pane, "pane.get pane");
      if (pane.terminal_id !== terminalId || (binding !== undefined && pane.workspace_id !== binding.workspace)) {
        throw new Error("Codex launch pane changed.");
      }
    };
    try {
      if (binding !== undefined) {
        const listed = await call("workspace.list", {}, "workspace_list");
        if (!Array.isArray(listed.workspaces) || !listed.workspaces.some(value => {
          const workspace = asOptionalRecord(value);
          return workspace?.workspace_id === binding.workspace && workspace.label === binding.marker;
        })) throw new Error("Codex workspace marker changed.");
      }
      await checkPane();
      const process = await call("pane.process_info", paneParams, "pane_process_info");
      if (foregroundShellVerdict(process.process_info) !== "qualified") throw new Error("Codex launch shell is unavailable.");
      const nonce = randomUUID().replaceAll("-", "");
      await this.requestDaemon(entry, "pane.send_input", { ...paneParams, text: codexPaneProbe(nonce, profile.probeDigest), keys: ["Enter"] },
        "ok", deadline, { readOnly: true, onWritten: () => { entry.shellTyped = true; } });
      while (!deadline.expired()) {
        const result = await call("pane.read", { ...paneParams, source: "recent", lines: 20, format: "text" }, "pane_read");
        const lines = requireString(requireRecord(result.read, "Codex probe"), "text", "Codex probe").split(/\r?\n/u);
        if (lines.some(line => line.trim() === `${nonce}:refused`)) throw new Error("Codex shell environment changed.");
        if (lines.some(line => line.trim() === `${nonce}:verified`)) {
          if (binding !== undefined) await checkPane();
          return;
        }
        await new Promise<void>(resolve => { this.timer(resolve, Math.min(25, deadline.remainingMs())); });
      }
      throw new Error("Codex pane probe timed out.");
    } catch (error: unknown) {
      this.onDiagnostic("Codex pane verification refused.", error);
      throw new ActionRefusalError("profile-unverified", "Codex pane could not be verified.");
    }
  }

  private async launchWithIdentity(
    entry: PendingAction,
    launch: LaunchProgress,
    route: Extract<LaunchRouteOutcome, { accepted: true }>,
    harnessFlags: readonly string[],
    corpusFlags: readonly string[],
    resume: ResumeTarget | undefined,
    github: GitHubLaneDecision,
    pinned?: CheckedCodexLaunch,
    hiddenSkillPlan: Readonly<{ hiddenSkills?: readonly string[] | undefined; preserveSavedHiddenSkills?: true | undefined }> = {},
  ): Promise<AgentStartActionResult> {
    const request = entry.request;
    if (request.action !== "agent.start") {
      throw new ActionRefusalError("internal", "agent.start received the wrong action");
    }
    const hiddenSkills = hiddenSkillPlan.hiddenSkills;
    const local = this.localResumes.get(request.requestId)?.target;
    const restoring = local !== undefined;
    const profile = pinned?.launch;
    const routeFlags = route.flags;
    const repo = githubRepoForLaunch(github);
    const shellFlags = request.payload.kind === "codex" && repo !== undefined ? ["-c", "allow_login_shell=false"] : [];
    const skillFlags = codexLaunchExtraFlags(request.payload.kind, hiddenSkills);
    // A profile start always gets --no-daemon (saved with the profile). The pane changes on each resume, so it is never saved.
    const ownPane = codexOwnPaneFlags(corpusFlags, request.payload.paneId, profile !== undefined);
    const profileFlags = [...routeFlags, ...request.payload.args, ...harnessFlags, ...corpusFlags];
    verifyCodexInvocation(profile, routeFlags, profileFlags, resume);
    if (pinned !== undefined && resume === undefined) await this.verifyCodexPane(entry, request.payload.paneId, pinned);
    const pinFlags = await this.codexPinFlags(entry, request, pinned, profileFlags);
    const waitingTrust = await this.checkWaitingTrust(entry, request);
    const identity = resume === undefined
      // The identity store takes no empty repository: one would make the whole store unreadable.
      ? await this.prepareLaunchIdentity(entry, launch, route, profile, profileFlags, repo || undefined, hiddenSkills)
      : await this.prepareResumeIdentity(entry, resume, github, pinned?.resumeDigest, hiddenSkillPlan);
    launch.recorded = identity.recordedId !== undefined;
    let trustSeeded: AgentStartActionResult["trustSeeded"];
    let start: { result: Readonly<Record<string, unknown>>; unmarked: boolean };
    let finishGit: FinishGitHubWorktree | undefined;
    let keepGit = false;
    try {
      trustSeeded = await this.launchTrust(request, profile, waitingTrust);
      if ((request.payload.kind === "claude" || request.payload.kind === "gemini") && trustSeeded === "not-applicable") {
        this.refuseHomeFolder(entry, request.payload.kind);
      }
      // Ahead of the gate below, which must see a copy that could not be made.
      const flags = [...routeFlags, ...request.payload.args, ...harnessFlags];
      const run = this.carryGeminiTrust(request, withCheckRule(request.payload, flags, resume), trustSeeded);
      trustSeeded = run.trustSeeded;
      if ((local?.duringUpgrade === true || local?.unasked === true) && trustSeeded !== "seeded" && trustSeeded !== "already-trusted") {
        this.noteAsks(request.requestId);
        throw new ActionRefusalError("not-authorized", "Resume workspace trust could not be confirmed.");
      }
      if (pinned !== undefined && resume !== undefined) await this.verifyCodexPane(entry, request.payload.paneId, pinned);
      finishGit = await this.githubWorktreeStep(async () => await github.worktree?.install());
      start = await this.writeAgentStart(entry, request, launch, [
        ...ownPane.process, ...identity.prefixArgs,
        ...run.flags, ...museTrustFlags(request.payload.kind, trustSeeded),
        ...identity.launchFlags, ...corpusFlags, ...pinFlags, ...shellFlags, ...skillFlags, ...ownPane.pane,
      ], resume?.sessionId, identity, trustSeeded, repo, route, pinned);
      keepGit = true;
    } catch (error: unknown) {
      keepGit = launchMayHaveStarted(launch, error);
      await this.restoreRefusedLaunch(entry, launch, identity, pinned !== undefined || resume !== undefined, keepGit);
      throw error;
    } finally {
      await this.finishGitHubWorktree(finishGit, keepGit);
    }
    const { result, unmarked } = start;
    const agent = requireRecord(result.agent, "agent.start agent");
    const paneId = requireString(agent, "pane_id", "agent.start agent");
    const startResult: AgentStartActionResult = {
      agentId: requireString(agent, "terminal_id", "agent.start agent"), paneId,
      sessionId: optionalSessionId(agent, result) ?? managedSessionId(request.payload, agent, restoring),
      ...(trustSeeded === undefined ? {} : { trustSeeded }),
      ...resumedLaunchReply(request.payload),
      ...identity.result,
      ...repositoryField(repo),
      ...startedRouteField(request.payload.kind, route),
      ...modelUncheckedField(result),
    };
    if (request.payload.attempt !== undefined) {
      this.startAttempts!.settleStart(request.payload.attempt.id, startResult);
      if (unmarked) this.startAttempts!.settleUnmarkedStart(request.requestId, request.payload.attempt.id);
    }
    const sessionId = startResult.sessionId
      ?? await this.reportLaunchedSession(entry, paneId, agent, request.payload.kind, identity.reportSession, launch.stillForeground);
    // The attempt made here is not the caller's, so it never decides what kind of start this was.
    if (isCanaryStart(request.payload, restoring, entry.madeStart === undefined ? request.payload.attempt : undefined)) {
      await this.observeCanaryStart(entry, request, startResult);
      return { ...startResult, sessionId };
    }
    const grouping = await this.updateDispatchRoster(request, paneId, verifiedCairnAgentId(request.payload, identity), restoring);
    return { ...startResult, sessionId, ...grouping };
  }

  private async observeCanaryStart(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    result: AgentStartActionResult): Promise<void> {
    const deadline = Deadline.at(entry.deadline.atMs - LAUNCH_ROUTE_REPLY_RESERVE_MS, this.clock);
    while (!deadline.expired()) {
      const agent = (await this.listStartAgents(entry)).find(row => row.pane_id === result.paneId
        && row.terminal_id === result.agentId && row.name === request.payload.name);
      if (agent?.agent_status === "blocked") throw new ActionRefusalError("daemon-refused", "Canary startup blocked");
      if (agent?.interactive_ready === true) {
        // The sidecar's local feed is independent of the connector's launch journal.
        this.observeManagedStarts(request.daemonGeneration, [agent]);
        if (this.startAttempts?.canRetireLauncher(request.requestId) !== false) return;
      }
      await this.waitForLaunchPoll(deadline);
    }
    throw new ActionRefusalError("budget-expired", "Canary readiness unconfirmed");
  }

  private async writeAgentStart(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    launch: LaunchProgress, args: readonly string[], resumeSessionId: string | undefined, identity: LaunchIdentity,
    trustSeeded: AgentStartActionResult["trustSeeded"], repo: string | undefined,
    route: Extract<LaunchRouteOutcome, { accepted: true }>, pinned?: CheckedCodexLaunch) {
    const { name, kind, paneId, attempt } = request.payload;
    this.requireMusePaneSetup(route);
    const verifyMuse = museLaunchCheck(route);
    this.noteMuseEndpoint(request.requestId, route.muse);
    const startEnvironment = { ...this.startEnvironment(entry, request.payload), ...route.muse?.env };
    const announce = resumeSessionId === undefined && request.payload.waitingStart === undefined;
    const receipt = managedStartReceipt(request.payload, identity, resumeSessionId, trustSeeded, repo);
    if (route.childEnv !== undefined) {
      const gateway = await this.gatewayReceipt(request, receipt);
      return { result: await this.writeGeminiStart(entry, request, launch, args, gateway, route, repo, announce), unmarked: false };
    }
    const useManagedProbe = attempt !== undefined && (kind === "codex" || kind === "claude")
      && this.supportsMarkedStart(entry);
    const setupBeforeTarget = repo === undefined || (useManagedProbe && pinned === undefined);
    // A start that is already refused types nothing.
    await verifyMuse?.();
    if (setupBeforeTarget) await this.prepareGitHubLaneShell(entry, paneId, repo, attempt?.terminalId, kind === "claude", announce, startEnvironment);
    const daemonIdentity = this.daemonSocketIdentity();
    const target = useManagedProbe
      ? await this.managedLaunchTarget(entry, paneId, kind, { pinned, gateway: route.gateway })
      : undefined;
    if (target !== undefined && attempt !== undefined && receipt !== undefined && (kind === "codex" || kind === "claude")) {
      await this.checkCodexSession(entry, pinned?.launch.environment.CODEX_HOME ?? target.context?.environment.CODEX_HOME);
      const result = await this.writeResolvedMarkedStart(entry, request, launch, args, target, {
        kind, paneId, terminalId: attempt.terminalId, receipt, trustSeeded, repo, announce, pinned, daemonIdentity,
      });
      return { result, unmarked: false };
    }
    if (pinned !== undefined) throw new ActionRefusalError("profile-unverified", "A pinned Codex launch needs the marked launcher.");
    // Herdr's own agent.start inherits the pane shell, so an unmarked start carries its environment there.
    if (!setupBeforeTarget) await this.prepareGitHubLaneShell(entry, paneId, repo, attempt?.terminalId, kind === "claude", announce, startEnvironment);
    const local = this.localResumes.get(request.requestId)?.target;
    const { probe, checked } = await this.checkFallbackVersion(entry, local, args,
      { kind, pinned, paneId, terminalId: attempt?.terminalId, daemonIdentity });
    // A second listing could fail and drop the switch-off the first one passed with, and Codex would ask.
    const unaskedArgs = local?.unasked === true && checked !== undefined ? [...args, ...checked] : undefined;
    const launchArgs = unaskedArgs ?? (kind === "codex" ? await this.checkFallbackHookTrust(entry, probe, args, trustSeeded) : args);
    await this.checkCodexSession(entry, probe?.reading.cliHome || undefined);
    const fallback = attempt === undefined || receipt === undefined ? undefined : {
      requestId: request.requestId, attemptId: attempt.id, generation: request.daemonGeneration,
      paneId, terminalId: attempt.terminalId, name, receipt,
    };
    await this.settleTypedShell(entry, paneId);
    const verifyRoute = verifyMuse ?? probe?.verify;
    const beforeWrite = request.payload.waitingStart === undefined ? verifyRoute : async () => {
      await verifyRoute?.();
      if (kind === "codex") await this.checkWaitingHookTrust(entry, probe, args, launchArgs);
      else await this.checkWaitingTrust(entry, request);
    };
    const result = await this.writeFallbackStart(entry, request, launch, { args: unaskedArgs ?? args, firstArgs: launchArgs }, resumeSessionId, fallback, beforeWrite);
    if (kind === "claude") this.onDiagnostic(noHookTrustBypass("Claude launch").message);
    return { result, unmarked: true };
  }

  private noteMuseEndpoint(requestId: string, muse: MuseLaunch | undefined): void {
    const resume = this.localResumes.get(requestId);
    if (resume?.target.kind !== "muse" || muse === undefined) return;
    resume.museEndpoint = museGatewayEndpoint(muse);
  }

  /** A Muse start's settings reach it through the pane's shell, which only the lane setup can type. */
  private requireMusePaneSetup(route: Extract<LaunchRouteOutcome, { accepted: true }>): void {
    if (route.muse === undefined || this.githubLaneCommands !== undefined) return;
    throw geminiLaunchRefused(MUSE_GATEWAY_REFUSALS["pane-shell-unsupported"]);
  }

  private async writeResolvedMarkedStart(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    launch: LaunchProgress, args: readonly string[], target: NonNullable<Awaited<ReturnType<ActionExecutor["managedLaunchTarget"]>>>,
    input: Readonly<{ kind: "codex" | "claude"; paneId: string; terminalId: string; receipt: AttemptReceipt;
      trustSeeded: AgentStartActionResult["trustSeeded"]; repo: string | undefined; announce: boolean;
      pinned: CheckedCodexLaunch | undefined; daemonIdentity: string | undefined }>) {
    const { kind, paneId, terminalId, receipt, trustSeeded, repo, announce, pinned, daemonIdentity } = input;
    const { launchArgs, context: bypassContext } = await this.checkLaunchHookTrust(entry, kind, target, args, trustSeeded, pinned);
    const versionProbe = await this.checkCodexVersion(entry, { kind, pinned, paneId, terminalId,
      executable: target.executable, prior: target.probe, daemonIdentity });
    const verify = versionProbe?.verify ?? (target.probe === undefined ? undefined
      : this.paneCliBinding(entry, paneId, terminalId, daemonIdentity, target.probe.reading.cwd));
    const directory = this.githubLaneCommands;
    const githubSetup = pinned === undefined || directory === undefined ? [] : repo === undefined ? [skipGitHubLaneSetup(directory)]
      : [githubLaneLaunchSetup(directory, repo, kind === "claude", announce), `${githubLaneProof(directory)} || exit 1`];
    const launcher = await prepareManagedLauncher(kind, target.executable, paneId, launchArgs, (marker, environment) => [
      `export CAIRN_START_ATTEMPT=${shellArguments([environment])}`,
      posixAgentStartEnvironment(this.startEnvironment(entry, request.payload)),
      ...githubSetup,
      ...(pinned === undefined ? [] : [`export HOME=${shellArguments([pinned.launch.processHome])}`]),
      ...(bypassContext === undefined ? [] : [
        `cd ${shellArguments([bypassContext.cwd])} || exit 1`,
        `export CODEX_HOME=${shellArguments([bypassContext.environment.CODEX_HOME])}`,
      ]),
      ...(kind === "claude" && target.probe?.pastShim ? [unsetStep(CLAUDE_SHIM_REMOVES)] : []),
      `exec ${shellArguments([marker.link, ...launchArgs])}`,
    ].join("\n"), this.launcherRoot(entry));
    return this.writeMarkedLaunch(entry, request, launch, receipt, launcher, pinned, verify);
  }

  /** An unreadable identity is no identity: the read must never end a start as internal. CAI-6259. */
  private daemonSocketIdentity(): string | undefined {
    try { return this.client.readSocketIdentity?.(); }
    catch (error) { this.onDiagnostic("Could not read the Herdr socket identity", error); return undefined; }
  }

  private async gatewayReceipt(request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    receipt: AttemptReceipt | undefined): Promise<AttemptReceipt | undefined> {
    const daemonIdentity = this.platform !== "win32" ? this.daemonSocketIdentity()
      : await this.readWindowsHerdrIdentity(request.daemonGeneration, request.payload.paneId,
        Deadline.after(WINDOWS_GEMINI_PROOF_MS, this.clock));
    return receipt === undefined || daemonIdentity === undefined ? receipt : { ...receipt, daemonIdentity };
  }

  private async writeGeminiStart(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    launch: LaunchProgress, args: readonly string[], receipt: AttemptReceipt | undefined, route: GeminiGatewayLaunchRoute,
    repo: string | undefined, announce: boolean) {
    const { paneId } = request.payload;
    if (receipt === undefined) throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["receipt-unavailable"]);
    if (!this.supportsGeminiMarkedStart(entry)) throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["marked-launch-unavailable"]);
    const executable = await this.geminiExecutable();
    const verifyRoute = () => verifyGeminiRoute(route);
    if (this.platform === "win32") {
      const windows = await this.prepareWindowsGeminiStart(entry, request, args, route, executable, repo, announce);
      // The table is read again as the line is written, so a command begun since the first look keeps the pane.
      return await this.writeMarkedLaunch(entry, request, launch, receipt, windows.launcher, undefined, async () => {
        await verifyRoute();
        await this.requireIdleWindowsGeminiShell(entry, windows.info);
      });
    }
    // Windows leaves this check to the one as the line is typed, where each check starts PowerShell.
    await verifyRoute();
    const directory = this.githubLaneCommands;
    // This script sets its own PATH, so it also proves it, or undoes what an earlier start left in the pane.
    const setup = directory === undefined ? [] : repo === undefined ? [skipGitHubLaneSetup(directory)]
      : [githubLaneLaunchSetup(directory, repo, false, announce), `${githubLaneProof(directory)} || exit 1`];
    const launcher = await prepareManagedLauncher("gemini", executable, paneId, args,
      (_marker, environment) => [`export CAIRN_START_ATTEMPT=${shellArguments([environment])}`,
        posixAgentStartEnvironment(this.startEnvironment(entry, request.payload)), ...setup].join("\n"),
      this.launcherRoot(entry), route.childEnv);
    return await this.writeMarkedLaunch(entry, request, launch, receipt, launcher, undefined, verifyRoute);
  }

  private async geminiExecutable(): Promise<string> {
    const registered = process.env[AGY_PATH_KEY];
    if (this.platform === "win32") {
      const found = await windowsAgyExecutable(registered, this.resolveWindowsAgy);
      if (found === "elsewhere") throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["agy-location-unsupported"]);
      if (found === "unavailable") throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["agy-unavailable"]);
      return found.executable;
    }
    const target = registered === undefined ? undefined : await nativeLaunchTarget(registered);
    if (target?.kind === "script") throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["agy-script"]);
    if (target === undefined) throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["agy-unavailable"]);
    return target.executable;
  }

  private async requireIdleWindowsGeminiShell(entry: PendingAction, info: unknown): Promise<WindowsPaneShell> {
    const record = asOptionalRecord(info);
    const shell = windowsPaneShell(record);
    const front = record?.foreground_processes;
    if (shell === undefined && Array.isArray(front) && front.some(item => asOptionalRecord(item)?.pid !== record?.shell_pid)) {
      throw new ActionRefusalError("busy", "Pane is running a program.");
    }
    if (shell === undefined) throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["pane-shell-unsupported"]);
    await this.requireIdleWindowsGitHubPane(entry, shell, entry.deadline);
    return shell;
  }

  /** The Windows half of `writeGeminiStart`: the lane setup, then an idle pane, then the starter's files. */
  private async prepareWindowsGeminiStart(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    args: readonly string[], route: GeminiGatewayLaunchRoute, executable: string, repo: string | undefined, announce: boolean) {
    const { paneId, attempt } = request.payload;
    const environment = this.startEnvironment(entry, request.payload);
    const attempts = this.requireStartAttempts(entry);
    const readShell = async () => {
      const { process_info: info } = await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId },
        "pane_process_info", undefined, { readOnly: true });
      return { info, shell: await this.requireIdleWindowsGeminiShell(entry, info) };
    };
    // Before the lane setup types anything: a shell or a path that can't take the line refuses with a clean pane.
    if (!geminiLaunchQuotable((await readShell()).shell.kind, dirname(attempts.launcherRoot))) {
      throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["pane-shell-unsupported"]);
    }
    await this.prepareGitHubLaneShell(entry, paneId, repo, attempt?.terminalId, false, announce, environment);
    const { info, shell } = await readShell();
    const root = route.launchRoot;
    if (root === undefined) throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["marked-launch-unavailable"]);
    const variables = Object.entries(environment);
    let launcher: ReturnType<typeof prepareGeminiWindowsLauncher>;
    try {
      await expireGeminiLaunches(root, STALE_GEMINI_LAUNCH_MS, this.wallClock().getTime(),
        error => this.onDiagnostic("An old Gemini launch could not be swept", error));
      launcher = prepareGeminiWindowsLauncher({ root, shell: shell.kind, executable, args, childEnv: route.childEnv,
        onError: error => this.onDiagnostic("A Gemini launch could not be cancelled cleanly", error),
        variables: Object.fromEntries(variables.flatMap(([name, value]) => typeof value === "string" ? [[name, value] as const] : [])),
        unset: variables.filter(([, value]) => value === undefined).map(([name]) => name) });
    } catch (error: unknown) {
      this.onDiagnostic("The files of a Gemini launch could not be prepared", error);
      throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["marked-launch-unavailable"]);
    }
    if (launcher === undefined) throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["pane-shell-unsupported"]);
    return { launcher, info };
  }

  /** The version reading, and for an unattended or upgrade Codex resume the hook check on the side of it that has the program. */
  private async checkFallbackVersion(entry: PendingAction, local: PlacedResume | undefined, args: readonly string[],
    start: Parameters<ActionExecutor["checkCodexVersion"]>[1]) {
    const resume = (local?.duringUpgrade === true || local?.unasked === true) && start.kind === "codex" ? local : undefined;
    // Windows gets the pane's program from the version reading, so there the reading comes first.
    const before = resume !== undefined && this.platform !== "win32" ? await this.confirmResumeHookTrust(entry, resume, args) : undefined;
    const probe = await this.checkCodexVersion(entry, start);
    const checked = resume !== undefined && this.platform === "win32" ? await this.confirmResumeHookTrust(entry, resume, args, probe) : before;
    return { probe, checked };
  }

  /** The flags the passing verdict needs, which never include the trust bypass. */
  private async confirmResumeHookTrust(entry: PendingAction, local: PlacedResume, args: readonly string[],
    probe?: Awaited<ReturnType<ActionExecutor["checkCodexVersion"]>>): Promise<readonly string[]> {
    const check = this.identities?.codexHookTrust;
    await this.checkLocalResumePane(entry, local);
    let unread = false;
    const onUnread = () => { unread = true; };
    const target = this.platform === "win32" ? await this.paneReadingTarget(probe, onUnread)
      : await this.resolvePaneExecutable(entry, local.paneId, "codex", { onUnread });
    const context = target?.context;
    await this.checkCodexSession(entry, context?.environment.CODEX_HOME);
    // Leave the session in its shell when the installed hooks need approval.
    if (check !== undefined && target !== undefined && context !== undefined && await sameCodexHome(context.cwd, local.cwd, this.platform)) {
      const verdict = await check({ ...context, executable: target.executable }, args, entry.abort.signal,
        entry.deadline.remainingMs() - LAUNCH_ROUTE_REPLY_RESERVE_MS, this.clock);
      this.onDiagnostic(verdict.message);
      unread = verdict.unread === true;
      if (verdict.reviewNotNeeded === true && !this.shimStripsQuotes(probe?.reading.path, verdict.flags, args)) return verdict.flags;
    }
    // What was not read is tried again; it is no question for a person.
    if (unread) throw new ActionRefusalError("budget-expired", "Resume hook trust was not read.");
    this.noteAsks(entry.request.requestId);
    throw new ActionRefusalError("launch-precondition-failed", "Resume hook trust could not be confirmed.");
  }

  /** The program and launch context of a pane reading; undefined where either did not read. */
  private async paneReadingTarget(probe: Awaited<ReturnType<ActionExecutor["checkCodexVersion"]>>, onUnread?: () => void) {
    // A cmd pane can never be read and a script program is an answer; anything missing was not read.
    if (probe !== undefined && this.platform === "win32" && probe.family !== "ps") return undefined;
    const context = probe === undefined ? undefined : codexPaneContext(probe.reading);
    const target = context === undefined ? undefined : await nativeLaunchTarget(probe!.reading.path, true);
    // A script that was read is an answer for a person, as a shebang script is.
    if (target === undefined && !(context !== undefined && await isForeignWindowsScript(probe!.reading.path))) onUnread?.();
    return context === undefined || target?.kind !== "native" ? undefined
      : { executable: target.executable, context: { executable: target.executable, ...context } };
  }

  /** Herdr runs a script through Windows PowerShell 5.1, which strips embedded double quotes; a native .exe keeps them. */
  private shimStripsQuotes(path: string | undefined, launchArgs: readonly string[], args: readonly string[]): boolean {
    return this.platform === "win32" && path !== undefined && !path.toLowerCase().endsWith(".exe")
      && launchArgs.some(arg => arg.includes("\"") && !args.includes(arg));
  }

  private noteAsks(requestId: string): void {
    const attempt = this.localResumes.get(requestId);
    if (attempt !== undefined) attempt.asks = true;
  }

  private async checkFallbackHookTrust(
    entry: PendingAction, probe: Awaited<ReturnType<ActionExecutor["checkCodexVersion"]>>,
    args: readonly string[], trustSeeded: AgentStartActionResult["trustSeeded"],
  ): Promise<readonly string[]> {
    if (entry.request.action === "agent.start" && entry.request.payload.waitingStart !== undefined) {
      return await this.checkWaitingHookTrust(entry, probe, args);
    }
    if (this.platform !== "win32" && this.platform !== "darwin") {
      this.onDiagnostic(noHookTrustBypass("Herdr agent.start lookup probe unrecorded").message);
      return args;
    }
    if (this.platform === "win32" && probe !== undefined && probe.family !== "ps") {
      this.onDiagnostic(noHookTrustBypass("cmd and other Windows shells have no matching Herdr lookup probe").message);
      return args;
    }
    const target = await this.paneReadingTarget(probe);
    if (probe === undefined || target === undefined) {
      this.onDiagnostic(noHookTrustBypass("pane CLI launch context incomplete").message);
      return args;
    }
    const { launchArgs } = await this.checkLaunchHookTrust(entry, "codex", target, args, trustSeeded);
    const { path } = probe.reading;
    if (this.shimStripsQuotes(path, launchArgs, args)) {
      this.onDiagnostic(noHookTrustBypass(`the script shim ${win32.basename(path)} may strip the plugin hook switch-off quotes`).message);
      return args;
    }
    return launchArgs;
  }

  private async checkWaitingHookTrust(entry: PendingAction, probe: Awaited<ReturnType<ActionExecutor["checkCodexVersion"]>>,
    args: readonly string[], expected?: readonly string[]): Promise<readonly string[]> {
    const target = this.platform === "win32" ? await this.paneReadingTarget(probe)
      : entry.request.action === "agent.start" ? await this.resolvePaneExecutable(entry, entry.request.payload.paneId, "codex") : undefined;
    const check = this.identities?.codexHookTrust;
    if (target?.context === undefined || check === undefined) throw switchRefusal("codexHooksReview");
    if (entry.request.action === "agent.start") await this.checkWaitingTrust(entry, entry.request, target.context.environment.CODEX_HOME);
    const decision = await check({ ...target.context, executable: target.executable }, args, entry.abort.signal,
      entry.deadline.remainingMs() - LAUNCH_ROUTE_REPLY_RESERVE_MS, this.clock);
    if (decision.reviewNotNeeded !== true || decision.flags.includes(CODEX_HOOK_TRUST_BYPASS_FLAG)
      || this.shimStripsQuotes(probe?.reading.path, decision.flags, args)) throw switchRefusal("codexHooksReview");
    const launchArgs = [...args, ...decision.flags];
    if (expected !== undefined && (expected.length !== launchArgs.length || expected.some((flag, index) => flag !== launchArgs[index]))) throw switchRefusal("codexHooksReview");
    return launchArgs;
  }

  private async checkLaunchHookTrust(
    entry: PendingAction, kind: "codex" | "claude", target: { executable: string; context?: CodexHookLaunchContext | undefined },
    args: readonly string[], trustSeeded: AgentStartActionResult["trustSeeded"], pinned?: CheckedCodexLaunch,
  ): Promise<{ launchArgs: readonly string[]; context?: CodexHookLaunchContext }> {
    if (kind !== "codex" || entry.request.action !== "agent.start") {
      this.onDiagnostic(noHookTrustBypass("Claude launch").message);
      return { launchArgs: args };
    }
    const cwd = entry.request.payload.workingDirectory;
    const context = pinned !== undefined && cwd !== undefined
      ? { executable: target.executable, cwd, environment: { ...process.env, ...pinned.launch.environment, HOME: pinned.launch.processHome } }
      : target.context;
    let decision = noHookTrustBypass("launch context unavailable");
    const check = this.identities?.codexHookTrust;
    if (context !== undefined && cwd !== undefined && isAbsolute(cwd) && check !== undefined
      && await sameCodexHome(context.cwd, cwd, this.platform)) {
      decision = await check(context, args, entry.abort.signal, entry.deadline.remainingMs() - LAUNCH_ROUTE_REPLY_RESERVE_MS, this.clock);
      // Trust can also surface hooks from the root checkout outside a linked worktree.
      if (decision.flags.includes(CODEX_HOOK_TRUST_BYPASS_FLAG) && pinned === undefined && (!(trustSeeded === "seeded" || trustSeeded === "already-trusted")
        || !await sameCodexHome(context.environment.CODEX_HOME, dirname(codexConfigurationPath(homedir())), this.platform))) {
        decision = noHookTrustBypass("workspace trust unverified");
      }
    }
    this.onDiagnostic(decision.message);
    // The saved invocation checked by pinned resumes excludes the launch-only hook trust flag.
    return decision.flags.length === 0 || context === undefined ? { launchArgs: args }
      : { launchArgs: [...args, ...decision.flags], context };
  }

  private async prepareGitHubLaneShell(entry: PendingAction, paneId: string, repo: string | undefined,
    terminalId?: string, claude = true, announce = false, environment?: AgentStartEnvironment): Promise<void> {
    if (this.githubLaneCommands === undefined) return;
    const startedAtMs = this.clock();
    const elapsed = () => Math.round(this.clock() - startedAtMs);
    try {
      await this.runGitHubLaneShellSetup(entry, paneId, repo, terminalId, claude, announce, environment);
      this.onDiagnostic(`GitHub lane shell setup confirmed after ${elapsed()} ms`);
      entry.shellTyped = true;
    } catch (error) {
      this.onDiagnostic(`GitHub lane shell setup refused after ${elapsed()} ms: ${(error as Error).message}${failureTag((error as Error).cause)}`);
      throw error;
    }
  }

  private async runGitHubLaneShellSetup(entry: PendingAction, paneId: string, repo: string | undefined,
    terminalId?: string, claude = true, announce = false, environment?: AgentStartEnvironment): Promise<void> {
    const commands = this.githubLaneCommands;
    if (commands === undefined) return;
    const resuming = this.localResumes.has(entry.request.requestId);
    const deadline = this.laneShellDeadline(entry, resuming);
    let directory: string | undefined;
    // A shell that has the setup but has not confirmed may still write the marker, so its folder must outlive a refusal.
    let awaitingMarker = false;
    let cause = LANE_SHELL_UNIDENTIFIED;
    try {
      const shell = await this.readGitHubLaneShell(entry, paneId, deadline);
      cause = LANE_SHELL_UNPREPARED;
      directory = await mkdtemp(shell?.kind === "cmd" ? join(commands, "setup-") : join(tmpdir(), "cairn-gh-path-"));
      const ready = join(directory, "ready");
      const check = `: > ${shellArguments([ready])}`;
      const posixEnvironment = `${startFolderLine(this.localResumes.get(entry.request.requestId)?.target)}${environment === undefined ? "" : `${posixAgentStartEnvironment(environment)}; `}`;
      const text = shell !== undefined ? await prepareWindowsGitHubShell(commands, ready, shell.kind, repo, claude, announce, environment)
        : repo === undefined ? `${posixEnvironment}${skipGitHubLaneSetup(commands)}; ${check}`
          : `${posixEnvironment}${githubLaneLaunchSetup(commands, repo, claude, announce)}; ${githubLaneProof(commands)} && ${check}`;
      cause = LANE_SHELL_UNSENT;
      await this.sendGitHubLaneSetup(entry, paneId, terminalId, shell, text, deadline);
      cause = LANE_SHELL_UNCONFIRMED;
      awaitingMarker = true;
      const readyDeadline = shell === undefined || resuming ? deadline
        : Deadline.after(Math.min(GITHUB_LANE_SHELL_CEILING_MS, entry.deadline.remainingMs()), this.clock);
      while (!readyDeadline.expired() && !entry.abort.signal.aborted) {
        if (await stat(ready).then(() => true, () => false)) { awaitingMarker = false; return; }
        await this.waitForLaunchPoll(readyDeadline);
      }
      throw new ActionRefusalError("daemon-refused", cause, cause);
    } catch (error) {
      if (error instanceof ActionRefusalError) throw error;
      if (error instanceof HerdrDaemonClientError && refusalCodeFromAdmission(error) === "daemon-refused") {
        cause = GITHUB_LANE_UNAVAILABLE;
      }
      // Kept for the log line, which names it; the person still reads only the sentence.
      throw Object.assign(new ActionRefusalError("daemon-refused", cause, cause), { cause: error });
    } finally {
      if (directory !== undefined && awaitingMarker) this.onDiagnostic("GitHub lane shell setup unconfirmed; its temp folder was kept");
      else if (directory !== undefined) await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
        .catch((error: unknown) => this.onDiagnostic("GitHub lane shell setup cleanup failed", error));
    }
  }

  /** A resume has this one end for the whole setup: its budget but for the reserve, and never under the ceiling. */
  private laneShellDeadline(entry: PendingAction, resuming: boolean): Deadline {
    const remaining = entry.deadline.remainingMs();
    const spare = resuming ? remaining - RESUME_AFTER_SHELL_RESERVE_MS : 0;
    return Deadline.after(Math.min(remaining, Math.max(GITHUB_LANE_SHELL_CEILING_MS, spare)), this.clock);
  }

  private requireGitHubLaneReady(): void {
    if (this.githubLaneReady?.() === false) throw new ActionRefusalError("daemon-refused", GITHUB_LANE_UNAVAILABLE, GITHUB_LANE_UNAVAILABLE);
  }

  private async sendGitHubLaneSetup(entry: PendingAction, paneId: string, terminalId: string | undefined,
    shell: WindowsPaneShell | undefined, text: string, deadline: Deadline): Promise<void> {
    const params = { pane_id: paneId };
    const local = this.localResumes.get(entry.request.requestId)?.target;
    const expectedTerminal = local?.terminalId ?? terminalId ?? (shell === undefined ? undefined : await this.readPaneTerminalId(entry, paneId));
    const verifyWindowsShell = shell === undefined || expectedTerminal === undefined ? undefined : async () => {
      if (entry.githubLaneNotNeeded !== true) this.requireGitHubLaneReady();
      await this.readBoundLaunchPane(entry, paneId, expectedTerminal);
      const { process_info } = await this.requestDaemon(entry, "pane.process_info", params, "pane_process_info", deadline, { readOnly: true });
      const current = windowsPaneShell(asOptionalRecord(process_info));
      if (current?.pid !== shell.pid || current.name !== shell.name) throw new ActionRefusalError("busy", "Lane shell changed.");
      await this.requireIdleWindowsGitHubPane(entry, shell, deadline);
    };
    const beforeWrite = local === undefined ? verifyWindowsShell : async () => {
      await verifyWindowsShell?.();
      await this.checkLocalResumePane(entry, local);
    };
    if (local?.readyLine !== undefined) {
      await beforeWrite?.();
      await this.readyPaneLine(entry, local, deadline);
    }
    if (local === undefined && shell === undefined && expectedTerminal !== undefined) await this.readBoundLaunchPane(entry, paneId, expectedTerminal);
    await this.requestDaemon(entry, "pane.send_input", { ...params, text, keys: ["Enter"] }, "ok", deadline, {
      readOnly: true, ...(beforeWrite === undefined ? {} : { beforeWrite, requireGitHubLane: entry.githubLaneNotNeeded !== true }),
    });
  }

  private async readGitHubLaneShell(entry: PendingAction, paneId: string, deadline: Deadline): Promise<WindowsPaneShell | undefined> {
    const params = { pane_id: paneId };
    while (!deadline.expired()) {
      const { process_info } = await this.requestDaemon(entry, "pane.process_info", params, "pane_process_info", deadline, { readOnly: true });
      if (this.platform === "win32") {
        const shell = windowsPaneShell(asOptionalRecord(process_info));
        if (shell !== undefined) return shell;
      } else {
        const verdict = foregroundShellVerdict(process_info);
        if (verdict === "qualified") return undefined;
        if (verdict === "not-qualified") break;
      }
      await this.waitForLaunchPoll(deadline);
    }
    throw new Error("Lane shell unavailable");
  }

  private async requireIdleWindowsGitHubPane(entry: PendingAction, shell: WindowsPaneShell, deadline: Deadline) {
    const processTable = this.requireProcessTable();
    const result = await this.readTable(entry, processTable, Math.floor(deadline.remainingMs()));
    const state = windowsShellState(result, shell.pid);
    if (state.kind === "unread") {
      throw new ActionRefusalError("daemon-refused", LANE_SHELL_PROCESSES_UNREAD, LANE_SHELL_PROCESSES_UNREAD);
    }
    if (state.kind !== "idle" || programName(state.basename) !== shell.name) {
      throw new ActionRefusalError("busy", "Lane shell is busy or changed.");
    }
  }

  private async waitForFallbackRetry(entry: PendingAction, write: FallbackStartWrite, cutoff: Deadline, retryWindow: () => number) {
    const verdict = this.admit(entry);
    if (verdict.kind !== "ok") throw new ActionRefusalError(refusalCodeForAdmission(verdict.kind), "Retry admission refused");
    if (retryWindow() <= READINESS_SAMPLE_INTERVAL_MS) return false;
    await this.waitForReadinessSample(entry, cutoff);
    this.assertRunnable(entry);
    if (retryWindow() <= 0) return false;
    const pane = requireRecord((await this.requestDaemon(entry, "pane.get", { pane_id: write.paneId }, "pane_info", cutoff,
      { readOnly: true })).pane, "pane.get pane");
    if (pane.terminal_id !== write.terminalId) throw new ActionRefusalError("not-authorized", "Attempt pane changed");
    return retryWindow() > 0;
  }

  private async writeFallbackStart(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    launch: LaunchProgress, invocation: Readonly<{ args: readonly string[]; firstArgs: readonly string[] }>,
    resumeSessionId: string | undefined, fallback: FallbackStartWrite | undefined, beforeWrite?: () => Promise<void>) {
    const { name, kind, paneId } = request.payload;
    const supportedKind = supportedAgentKindFor(kind);
    const daemonKind = supportedKind === undefined ? kind : herdrAgentKindFor(supportedKind);
    const cutoff = Deadline.at(entry.deadline.atMs - LAUNCH_ROUTE_REPLY_RESERVE_MS, this.clock);
    const retryWindow = () => cutoff.remainingMs() - (resumeSessionId === undefined ? 0 : RESUME_REPLY_MARGIN_MS + HERDR_MIN_READINESS_TIMEOUT_MS);
    try {
      for (let retries = 0; ; retries++) {
        const retry = entry.fallbackBusy;
        if (retry !== undefined && (retries > 3 || !await this.waitForFallbackRetry(entry, retry, cutoff, retryWindow))) break;
        const args = retry === undefined ? invocation.firstArgs : invocation.args;
        const result = await this.tryFallbackWrite(entry, request, launch, fallback, {
          name, kind: daemonKind, pane_id: paneId, args,
          ...(resumeSessionId === undefined ? {} : { timeout_ms: resumeReadinessTimeoutMs((retry === undefined ? entry.deadline : cutoff).remainingMs()) }),
        }, retry === undefined ? undefined : { fallback: retry, expired: () => retryWindow() <= 0, cutoff }, beforeWrite);
        if (result !== undefined) return await this.checkFallbackGeminiModel(entry, request, result);
      }
      throw new ActionRefusalError("busy", "Agent pane remained busy");
    } catch (error) {
      if (entry.fallbackBusy !== undefined && !entry.settled) this.settleFailure(entry, error);
      throw error;
    }
  }

  private async tryFallbackWrite(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    launch: LaunchProgress, fallback: FallbackStartWrite | undefined, params: Readonly<Record<string, unknown>>,
    retry: Readonly<{ fallback: FallbackStartWrite; expired(): boolean; cutoff: Deadline }> | undefined, beforeWrite?: () => Promise<void>) {
    let written = false;
    try {
      return await this.writeManagedStart(entry, request, "agent.start", {
        params, terminalId: fallback?.terminalId ?? request.payload.waitingStart?.terminalId
          ?? this.localResumes.get(request.requestId)?.target.terminalId, receipt: fallback?.receipt, retry, beforeWrite,
        ...(retry === undefined ? {} : { deadline: retry.cutoff }),
        onWritten: () => {
          entry.fallbackBusy = undefined;
          written = launch.written = true;
          this.sampleStart(request, () => written);
        },
      });
    } catch (error) {
      if (fallback === undefined || !written || !isStartBusy(error) || entry.settled) throw error;
      written = launch.written = entry.sent = false;
      entry.fallbackBusy = fallback;
      this.fence?.outstandingChanged();
      if (entry.settled) throw error;
      return undefined;
    }
  }

  private supportsMarkedStart(entry: PendingAction): boolean {
    return (this.platform === "darwin" || this.platform === "linux") && this.startProcessReader !== undefined
      && this.isAdmittedLink?.(entry.link) === true;
  }

  /** Apart from Claude's and Codex's, so that opening Windows for Gemini opens nothing for them. */
  private supportsGeminiMarkedStart(entry: PendingAction): boolean {
    return (this.platform === "darwin" || this.platform === "linux" || this.platform === "win32") && this.startProcessReader !== undefined
      && this.isAdmittedLink?.(entry.link) === true;
  }

  private launcherRoot(entry: PendingAction): string | undefined {
    return this.isAdmittedLink?.(entry.link) === true
      ? this.startAttempts?.launcherRoot : undefined;
  }

  private async managedLaunchTarget(entry: PendingAction, paneId: string,
    kind: "codex" | "claude", options: Readonly<{ pinned: CheckedCodexLaunch | undefined; gateway?: true | undefined }>) {
    const { pinned, gateway } = options;
    const pane = pinned === undefined ? await this.resolvePaneExecutable(entry, paneId, kind, { gateway }) : undefined;
    const executable = pinned?.launch.executable ?? pane?.executable;
    const target = executable === undefined ? undefined : await nativeLaunchTarget(executable, kind === "codex" && pinned === undefined);
    if (target?.kind === "script") {
      const admitted = this.isAdmittedLink?.(entry.link) === true;
      const message = `Agent CLI resolved to a script: ${executable}`;
      // The reply carries only the code, so this line is where the path can be read.
      this.onDiagnostic(message);
      throw new ActionRefusalError(scriptCliRefusalCode(admitted), message);
    }
    if (pinned !== undefined && target !== undefined && target.executable !== pinned.launch.executable) {
      throw new ActionRefusalError("profile-unverified", "Codex executable changed");
    }
    if (target === undefined) return undefined;
    const context = pane?.context;
    return { executable: target.executable, context: context === undefined ? undefined : { executable: target.executable, ...context }, probe: pane?.probe };
  }

  private async resolvePaneExecutable(entry: PendingAction, paneId: string, kind: "codex" | "claude",
    { gateway, onUnread }: Readonly<{ gateway?: true | undefined; onUnread?: () => void }> = {}) {
    const params = { pane_id: paneId };
    const local = this.localResumes.get(entry.request.requestId)?.target;
    if (local?.readyLine !== undefined) {
      await this.checkLocalResumePane(entry, local);
      await this.readyPaneLine(entry, local);
    }
    const deadline = Deadline.after(Math.min(2_000, entry.deadline.remainingMs()), this.clock);
    let directory: string | undefined;
    try {
      let info = await this.requestDaemon(entry, "pane.process_info", params, "pane_process_info", deadline, { readOnly: true });
      // A prompt hook of the setup line just typed may still be in front; the first idle reading is enough to type.
      while (entry.shellTyped === true && this.platform !== "win32" && foregroundShellVerdict(info.process_info) !== "qualified"
        && !deadline.expired()) {
        await this.waitForLaunchPoll(deadline);
        info = await this.requestDaemon(entry, "pane.process_info", params, "pane_process_info", deadline, { readOnly: true });
      }
      const family = paneCliFamily(this.platform, info.process_info);
      // "not-yet" means something else is in front of the shell, so nothing was read.
      if (foregroundShellVerdict(info.process_info) === "not-yet") onUnread?.();
      if (family !== "posix" || foregroundShellVerdict(info.process_info) !== "qualified") return undefined;
      directory = await mkdtemp(join(tmpdir(), "cairn-command-"));
      const output = join(directory, "path");
      const probe = buildPaneCliProbe(family, kind, output)!;
      await this.requestDaemon(entry, "pane.send_input", {
        ...params, text: probe.text, keys: ["Enter"],
      }, "ok", deadline, { readOnly: true, onWritten: () => { entry.shellTyped = true; },
        ...(local === undefined ? {} : { beforeWrite: () => this.checkLocalResumePane(entry, local) }) });
      while (!deadline.expired()) {
        const reading = readPaneCliProbe(family, kind, await readPaneProbeFile(output, "utf8"));
        if (reading !== undefined) {
          return await this.paneProgram(family, kind, reading, gateway, onUnread);
        }
        await this.waitForLaunchPoll(deadline);
      }
    } catch (error) {
      this.onDiagnostic("Managed launch executable unavailable", error);
      onUnread?.();
    } finally {
      if (deadline.expired()) onUnread?.();
      if (directory !== undefined) await rm(directory, { recursive: true, force: true });
    }
    return undefined;
  }

  private async paneProgram(family: PaneShellFamily, kind: "codex" | "claude", reading: PaneCliReading,
    gateway: true | undefined, onUnread: (() => void) | undefined) {
    if (reading.kind !== "file") return undefined;
    // Only the gateway route stands in for the shim: it supplies the account, and the launcher unsets what the shim removes.
    const program = readingPastLaunchShim(kind, reading, gateway);
    const { path: executable } = program;
    const copy = await paneCliCopyIdentity(family, executable).catch(() => undefined);
    const context = kind === "codex" ? codexPaneContext(program) : undefined;
    if (copy === undefined || (kind === "codex" && context === undefined)) onUnread?.();
    if (copy === undefined) return undefined;
    return { executable, context, probe: { reading: program, copy, pastShim: program !== reading } };
  }

  private async checkCodexVersion(entry: PendingAction, start: Readonly<{ kind: string; pinned: CheckedCodexLaunch | undefined; paneId: string;
    terminalId: string | undefined; executable?: string; prior?: { reading: Extract<PaneCliReading, { kind: "file" }>; copy: string; pastShim: boolean } | undefined;
    daemonIdentity: string | undefined }>) {
    const { paneId, terminalId, executable, prior, daemonIdentity } = start;
    if (start.kind !== "codex" || start.pinned !== undefined
      || !this.isAdmittedLink?.(entry.link)) return;
    const local = this.localResumes.get(entry.request.requestId)?.target;
    const terminal = terminalId ?? local?.terminalId ?? await this.readPaneTerminalId(entry, paneId);
    const params = { pane_id: paneId };
    const { process_info } = await this.requestDaemon(entry, "pane.process_info", params, "pane_process_info", undefined, { readOnly: true });
    if (unrecognizedPaneCliShell(this.platform, process_info)) this.refuseUnknownShell(entry, local?.unasked);
    const shell = await this.waitForIdleCodexShell(entry, paneId, terminal);
    const family = shell.kind;
    const directory = await mkdtemp(join(tmpdir(), "cairn-codex-version-"));
    let reading: PaneCliReading | undefined;
    try {
      const output = join(directory, "version");
      const deadline = Deadline.after(Math.min(CODEX_VERSION_PROBE_MS, entry.deadline.remainingMs() - LAUNCH_ROUTE_REPLY_RESERVE_MS), this.clock);
      const probe = buildPaneCliProbe(family, "codex", output, { version: true, ...(executable === undefined ? {} : { executable }) });
      if (probe === undefined) throw new CodexVersionRefusalError(CODEX_VERSION_UNREADABLE);
      if (probe.script !== undefined) await writeFile(probe.script.path, probe.script.body, { flag: "wx" });
      await this.requestDaemon(entry, "pane.send_input", { ...params, text: probe.text, keys: ["Enter"] }, "ok", deadline, {
        readOnly: true,
        beforeWrite: async () => {
          await this.readBoundLaunchPane(entry, paneId, terminal);
          if (local !== undefined) await this.checkLocalResumePane(entry, local);
          await this.verifyPaneCliShell(entry, paneId, shell, deadline);
        },
      });
      while (!deadline.expired()) {
        const frame = await readPaneProbeFile(output, family === "cmd" ? "utf16le" : "utf8");
        const stdout = family === "cmd" && frame.endsWith("END\r\n") ? await readPaneProbeFile(output + ".stdout", "utf8") : undefined;
        reading = readPaneCliProbe(family, "codex", frame, stdout);
        if (reading !== undefined) break;
        await this.waitForLaunchPoll(deadline);
      }
      if (reading === undefined) await this.requestDaemon(entry, "pane.send_keys", { ...params, keys: ["ctrl+c"] }, "ok", undefined, { readOnly: true });
      const readyShell = await this.waitForIdleCodexShell(entry, paneId, terminal);
      if (shell.pid !== readyShell.pid || shell.name !== readyShell.name) throw new ActionRefusalError("busy", "Lane shell changed.");
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 })
        .catch((error: unknown) => this.onDiagnostic("Codex version probe cleanup failed", error));
    }
    reading = readingPastLaunchShim("codex", reading, prior?.pastShim);
    if (prior !== undefined && reading?.kind === "file" && (reading.path !== prior.reading.path
      || reading.cwd !== prior.reading.cwd || reading.cliHome !== prior.reading.cliHome
      || await paneCliCopyIdentity(family, reading.path).catch(() => undefined) !== prior.copy)) {
      throw new CodexVersionRefusalError(CODEX_VERSION_UNREADABLE);
    }
    const found = codexProbeRefusalValue(reading);
    this.onDiagnostic(`Codex version probe: ${reading?.kind === "file" ? `${reading.path} answered ${found}` : reading?.kind ?? "timed out"}`);
    if (local?.unasked === true) refuseUnreadVersion(reading);
    if (reading?.kind !== "file" || !isSupportedManagedCodexVersion(found)) throw new CodexVersionRefusalError(found);
    return { family, reading, verify: this.paneCliBinding(entry, paneId, terminal, daemonIdentity, reading.cwd, shell) };
  }

  /** No later read of this shell can succeed, so an unattended resume leaves it to a person. */
  private refuseUnknownShell(entry: PendingAction, unasked: boolean | undefined): never {
    if (unasked !== true) throw new CodexVersionRefusalError(CODEX_VERSION_UNREADABLE);
    this.noteAsks(entry.request.requestId);
    throw new ActionRefusalError("launch-precondition-failed", "Codex version cannot be read in this shell.");
  }

  private paneCliBinding(entry: PendingAction, paneId: string, terminal: string, daemonIdentity: string | undefined, cwd: string, shell?: PaneCliShell) {
    return async () => {
      const pane = await this.readBoundLaunchPane(entry, paneId, terminal);
      const cwdChanged = typeof pane.cwd === "string" && pane.cwd !== cwd && !await sameCodexHome(pane.cwd, cwd, this.platform);
      if (shell !== undefined) await this.verifyPaneCliShell(entry, paneId, shell);
      if (cwdChanged || this.daemonSocketIdentity() !== daemonIdentity) {
        throw new ActionRefusalError("launch-precondition-failed", "Lane changed after the CLI probe.");
      }
    };
  }

  private async verifyPaneCliShell(entry: PendingAction, paneId: string, shell: PaneCliShell, deadline?: Deadline): Promise<void> {
    const { process_info } = await this.requestDaemon(entry, "pane.process_info", { pane_id: paneId }, "pane_process_info", deadline, { readOnly: true });
    const current = idlePaneCliShell(this.platform, asOptionalRecord(process_info));
    if (current?.pid !== shell.pid || current.name !== shell.name) throw new ActionRefusalError("busy", "Lane shell changed.");
  }

  private async waitForIdleCodexShell(entry: PendingAction, paneId: string, terminalId: string): Promise<PaneCliShell> {
    const deadline = Deadline.after(Math.min(CODEX_VERSION_PROBE_MS, entry.deadline.remainingMs() - LAUNCH_ROUTE_REPLY_RESERVE_MS), this.clock);
    try {
      return await this.waitForFallbackShell(entry, paneId, terminalId, deadline);
    } catch (error: unknown) {
      if (deadline.expired() && !entry.deadline.expired()) throw new ActionRefusalError("busy", "Agent pane remained busy");
      throw error;
    }
  }

  /** With `quiet`, the shell must stay alone for that long only, and the pane is checked once, at the end. */
  private async waitForFallbackShell(entry: PendingAction, paneId: string, terminalId: string | undefined, deadline = entry.deadline,
    quiet?: Readonly<{ windowMs: number }>): Promise<PaneCliShell> {
    const windowMs = quiet?.windowMs ?? READINESS_STABLE_WINDOW_MS;
    const params = { pane_id: paneId };
    let stable: { shellPid: number; sinceMs: number } | undefined;
    while (!deadline.expired()) {
      const result = await this.requestDaemon(
        entry, "pane.process_info", params, "pane_process_info", quiet === undefined ? undefined : deadline, { readOnly: true },
      );
      const observedAtMs = this.clock();
      if (quiet === undefined) await this.readBoundLaunchPane(entry, paneId, terminalId!);
      const info = asOptionalRecord(result.process_info);
      const shell = idlePaneCliShell(this.platform, info);
      const shellPid = shell?.pid;
      if (shell === undefined || shellPid === undefined || this.clock() - observedAtMs > READINESS_STABLE_WINDOW_MS) {
        stable = undefined;
      } else {
        if (stable?.shellPid !== shellPid) {
          stable = { shellPid, sinceMs: observedAtMs };
        } else if (observedAtMs - stable.sinceMs >= windowMs) {
          if (quiet !== undefined && terminalId !== undefined) await this.readBoundLaunchPane(entry, paneId, terminalId, deadline);
          entry.shellTyped = false;
          return shell;
        }
      }
      await this.waitForReadinessSample(entry, deadline);
    }
    throw readinessDeadlineExceeded();
  }

  /**
   * Herdr refuses a start while a prompt hook is in front of the shell. A shell never seen alone is left to
   * Herdr's own answer, so no start that works today is refused here. Not on Windows, where Herdr counts
   * every child of the shell, which this sample does not show.
   */
  private async settleTypedShell(entry: PendingAction, paneId: string): Promise<void> {
    if (entry.shellTyped !== true || this.platform === "win32") return;
    const local = this.localResumes.get(entry.request.requestId)?.target;
    const attempt = entry.request.action === "agent.start" ? entry.request.payload.attempt : undefined;
    // A plain start names no terminal, so it has none to be held to.
    const terminal = local?.terminalId ?? attempt?.terminalId;
    // A resume keeps what its start needs: Herdr's shortest readiness wait, or the whole restart-sweep reserve.
    const resumes = entry.request.action === "agent.start" && entry.request.payload.resumeSessionId !== undefined;
    const reserve = local !== undefined ? RESUME_AFTER_SHELL_RESERVE_MS
      : LAUNCH_ROUTE_REPLY_RESERVE_MS + (resumes ? RESUME_REPLY_MARGIN_MS + HERDR_MIN_READINESS_TIMEOUT_MS : 0);
    const spare = entry.deadline.remainingMs() - reserve;
    if (spare <= 0) {
      this.onDiagnostic("No time to wait for the lane shell after Cairn typed into it; starting anyway");
      return;
    }
    const deadline = Deadline.after(Math.min(TYPED_SHELL_SETTLE_CEILING_MS, spare), this.clock);
    try {
      await this.waitForFallbackShell(entry, paneId, terminal, deadline, { windowMs: TYPED_SHELL_QUIET_WINDOW_MS });
    } catch (error) {
      // A failed reading says nothing about the shell, so Herdr gives the answer, as with no wait.
      if (error instanceof ActionRefusalError || entry.cancelled) throw error;
      this.onDiagnostic(deadline.expired() ? "The lane shell was not seen alone in front after Cairn typed into it; starting anyway"
        : "The lane shell could not be read after Cairn typed into it; starting anyway", error);
    }
  }

  private async checkMarkedLaunchPane(entry: PendingAction, paneId: string, terminalId: string, name: string) {
    const listed = await this.listStartAgents(entry);
    if (listed.some(agent => agent.pane_id === paneId && agent.agent !== undefined)) {
      throw new ActionRefusalError("busy", "Pane is busy");
    }
    if (listed.some(agent => agent.name === name)) {
      throw new ActionRefusalError("name-taken", "Agent name is taken");
    }
    await this.settleTypedShell(entry, paneId);
    const rows = listed.filter(agent => agent.pane_id === paneId || agent.terminal_id === terminalId);
    const baseline = rows.length === 0 ? null : rows.length === 1 ? rows[0]!.state_change_seq : undefined;
    const runtime = await this.readLaunchRuntime(entry, paneId, terminalId);
    if (this.platform === "win32") await this.requireIdleWindowsGeminiShell(entry, runtime.info);
    else if (foregroundShellVerdict(runtime.info) !== "qualified") {
      throw new ActionRefusalError("busy", "Managed launch shell changed");
    }
    return { ...runtime, baseline };
  }

  private async readBoundLaunchPane(entry: PendingAction, paneId: string, terminalId: string, deadline?: Deadline) {
    const params = { pane_id: paneId };
    const pane = asOptionalRecord((await this.requestDaemon(entry, "pane.get", params, "pane_info", deadline, { readOnly: true })).pane);
    if (pane?.terminal_id !== terminalId || (typeof pane.pane_id === "string" && pane.pane_id !== paneId)) {
      throw new ActionRefusalError("launch-precondition-failed", "Managed launch terminal changed", "Managed launch terminal changed");
    }
    return pane;
  }

  private async readLaunchRuntime(entry: PendingAction, paneId: string, terminalId: string) {
    const pane = await this.readBoundLaunchPane(entry, paneId, terminalId);
    const info = (await this.requestDaemon(
      entry, "pane.process_info", { pane_id: paneId }, "pane_process_info", undefined, { readOnly: true },
    )).process_info;
    const shellPid = asOptionalRecord(info)?.shell_pid;
    const shell = typeof shellPid === "number" && shellPid > 0 ? await this.startProcessReader?.readBirth(shellPid) : undefined;
    return { workspaceId: pane.workspace_id, info, shell, folder: typeof pane.cwd === "string" ? pane.cwd : undefined };
  }

  private async writeMarkedLaunch(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    launch: LaunchProgress, receipt: AttemptReceipt, launcher: PreparedManagedLauncher, pinned?: CheckedCodexLaunch,
    beforeWrite?: () => Promise<void>) {
    const { paneId, name } = request.payload;
    const daemonKind = herdrAgentKindFor(launcher.kind);
    const terminalId = receipt.result.agentId;
    let sample: Promise<ProcessIdentity | undefined> | undefined;
    let process: ProcessIdentity | undefined;
    let foreground: ReturnType<ActionExecutor["markedLaunchForeground"]> | undefined;
    try {
      await this.submitMarkedLaunch(entry, request, launcher, receipt,
        pinned === undefined ? undefined : () => this.checkProfileBindingAtWrite(entry, paneId, pinned), true,
        observed => {
          launch.written = true;
          sample = observed.catch(error => {
            this.onDiagnostic("Could not record managed launch sample", error);
            return undefined;
          });
        }, beforeWrite);
      process = await sample;
      if (process === undefined) throw new ManagedLaunchObservationError("Managed launch foreground is unverified");
      foreground = this.markedLaunchForeground(entry, paneId, terminalId, launcher.marker, process);
      const { matches } = foreground;
      launch.stillForeground = matches;
      await this.proveForTheList(entry, launcher, paneId, terminalId);
      let renamed = false;
      const attemptId = request.payload.attempt?.id;
      const readySample = attemptId === undefined ? undefined
        : this.startAttempts?.verifiedSample(attemptId, request.daemonGeneration, this.managedLaunchLegs.get(entry.link) ?? "");
      while (!entry.deadline.expired() && await matches()) {
        const listed = await this.listStartAgents(entry);
        const agent = listed.find(row => row.pane_id === paneId && row.terminal_id === terminalId && row.agent === daemonKind);
        const confirmed = await this.confirmMarkedAgent(entry, request, listed, agent, readySample, matches, launcher.marker, process);
        if (confirmed !== undefined) return confirmed;
        if (agent !== undefined && agent.name !== name && !renamed && await matches()) {
          renamed = true;
          await this.requestDaemon(entry, "agent.rename", { target: paneId, name }, "agent_info").catch(error =>
            this.onDiagnostic("Managed launch name acknowledgement unavailable", error));
        }
        await this.waitForLaunchPoll(entry.deadline);
      }
      throw new ManagedLaunchObservationError("Managed launch could not be confirmed");
    } catch (error) {
      if (foreground !== undefined) {
        this.logStartDiagnostic(request.requestId, "sampling", `phase=confirm observation=${JSON.stringify(foreground.observation())}`);
      }
      throw error;
    } finally {
      await this.finishMarkedLaunch(request, launcher, launch.written, process?.pid, entry.madeStart !== undefined);
    }
  }

  private markedLaunchForeground(entry: PendingAction, paneId: string, terminalId: string, marker: LaunchMarker,
    process: ProcessIdentity) {
    let reading: MarkedProcessObservation | undefined;
    let outcome = "not-attempted";
    const matches = async () => {
      reading = undefined;
      outcome = "terminal-mismatch";
      if (await this.readPaneTerminalId(entry, paneId) !== terminalId) return false;
      outcome = "read-failed";
      const current = await this.readMarkedProcess(entry, paneId, marker, observed => { reading = observed; });
      const matched = sameLaunchProcess(current, process);
      outcome = matched ? "matched" : current === undefined ? "process-unverified" : "process-changed";
      return matched;
    };
    return { matches, observation: () => ({ outcome, expectedPid: process.pid, expectedBirthMs: process.startedAtMs, reading }) };
  }

  /** Checks own-sign-in Gemini starts once ready; without a proven process nothing is ended. */
  private async checkFallbackGeminiModel(
    entry: PendingAction,
    request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    result: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const { kind, model, effort, paneId } = request.payload;
    if (kind !== "gemini" || model === undefined) return result;
    const terminalId = requireString(requireRecord(result.agent, "agent.start agent"), "terminal_id", "agent.start agent");
    const outcome = await this.checkGeminiStartModel(entry, {
      paneId,
      terminalId,
      target: "own-sign-in",
      requested: { model, ...(effort === undefined ? {} : { effort }) },
    });
    if (outcome.kind === "mismatch") {
      throw new GeminiModelMismatchError(outcome.requestedModel, outcome.actualModel, false);
    }
    return outcome.kind === "unread" || outcome.kind === "unproven" ? { ...result, modelUnchecked: true } : result;
  }

  private async assertGeminiStartModel(
    entry: PendingAction,
    request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    terminalId: string,
    marker: LaunchMarker,
    launched: ProcessIdentity,
  ): Promise<Readonly<{ kind: "ok" | "unread" | "exited" | "unproven" | "already-settled" }>> {
    const { paneId, attempt, kind, model, effort } = request.payload;
    if (kind !== "gemini" || model === undefined) return { kind: "ok" };
    const outcome = await this.checkGeminiStartModel(entry, {
      paneId,
      terminalId,
      target: { marker, launched },
      ...(attempt === undefined ? {} : { attemptId: attempt.id, attempts: this.startAttempts }),
      requested: { model, ...(effort === undefined ? {} : { effort }) },
    });
    if (outcome.kind === "mismatch") {
      throw new GeminiModelMismatchError(outcome.requestedModel, outcome.actualModel, outcome.agentEnded);
    }
    return { kind: outcome.kind };
  }

  private async confirmMarkedAgent(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    listed: readonly RawAgentSnapshot[], agent: RawAgentSnapshot | undefined,
    readySample: ReturnType<StartAttempts["verifiedSample"]>, matches: () => Promise<boolean>,
    marker: LaunchMarker, launched: ProcessIdentity): Promise<Readonly<{ agent: RawAgentSnapshot; modelUnchecked?: true }> | undefined> {
    const { paneId, name, attempt } = request.payload;
    if (readySample?.marker.ready !== undefined && attempt !== undefined) {
      const pane = { paneId, terminalId: attempt.terminalId, workspaceId: readySample.marker.runtime?.workspaceId ?? "" };
      const ready = this.readyAgent(listed, readySample, pane, false);
      if (ready === undefined || !await matches()) return undefined;
      const checked = await this.assertGeminiStartModel(entry, request, attempt.terminalId, readySample.marker, readySample.process);
      if (checked.kind === "exited" || checked.kind === "unproven" || checked.kind === "already-settled") return undefined;
      return this.startAttempts?.settleReadyLaunch(attempt.id, readySample.marker, ready.proof, checked.kind === "unread") !== undefined
        ? { agent: ready.agent, ...(checked.kind === "unread" ? { modelUnchecked: true as const } : {}) } : undefined;
    }
    // Without a ready marker (an older peer or an unreadable baseline) only Herdr's own flag confirms.
    if (agent?.name !== name || agent.interactive_ready !== true || !await matches()) return undefined;
    const checked = await this.assertGeminiStartModel(entry, request, agent.terminal_id, marker, launched);
    if (checked.kind === "exited" || checked.kind === "unproven" || checked.kind === "already-settled") return undefined;
    this.startAttempts?.settleLaunch(request.requestId, "ready");
    return { agent, ...(checked.kind === "unread" ? { modelUnchecked: true as const } : {}) };
  }

  /** Proves terminal/process first, waits for warning or footer, saves refusal before ending, then updates agentEnded. */
  private async checkGeminiStartModel(
    entry: PendingAction,
    context: Readonly<{
      paneId: string;
      terminalId: string;
      target: Readonly<{ marker: LaunchMarker; launched: ProcessIdentity }> | "own-sign-in";
      attemptId?: string | undefined;
      attempts?: StartAttempts | undefined;
      requested: Readonly<{ model: string; effort?: AgentEffortLevel | undefined }>;
    }>,
  ): Promise<
    | Readonly<{ kind: "ok" | "unread" | "exited" | "unproven" | "already-settled" }>
    | Readonly<{ kind: "mismatch"; requestedModel: string; actualModel: string; agentEnded: boolean }>
  > {
    const proven = await this.proveGeminiBeforeScreenRead(entry, context.paneId, context.terminalId, context.target);
    if (proven !== "proven") return { kind: proven };
    const screenOutcome = await this.waitForGeminiStartupScreen(entry, context.paneId, context.target);
    if (screenOutcome.kind !== "screen") return { kind: screenOutcome.kind };
    const mismatch = geminiModelMismatch(screenOutcome.screen, context.requested);
    if (mismatch === undefined) return { kind: "ok" };
    if (context.target === "own-sign-in") return { kind: "mismatch", ...mismatch, agentEnded: false };
    if (context.attemptId !== undefined && context.attempts !== undefined) {
      const saved = context.attempts.settleModelMismatch(context.attemptId, context.target.marker, { ...mismatch, agentEnded: false });
      if (!saved) return { kind: "already-settled" };
    }
    const agentEnded = await this.endProvenGeminiStart(entry, context.paneId, context.terminalId, context.target.marker, context.target.launched);
    if (agentEnded && context.attemptId !== undefined && context.attempts !== undefined) {
      context.attempts.markModelMismatchEnded(context.attemptId);
    }
    return { kind: "mismatch", ...mismatch, agentEnded };
  }

  private async proveGeminiBeforeScreenRead(
    entry: PendingAction,
    paneId: string,
    terminalId: string,
    target: Readonly<{ marker: LaunchMarker; launched: ProcessIdentity }> | "own-sign-in",
  ): Promise<"proven" | "exited" | "unproven"> {
    if (target !== "own-sign-in") {
      const state = await this.provenProcessState({ ...target.launched, sequence: 0, argvDigest: target.marker.argvDigest });
      if (state === "exited") return "exited";
    }
    try {
      if (await this.readPaneTerminalId(entry, paneId) !== terminalId) return "unproven";
      if (target !== "own-sign-in") {
        const current = await this.readMarkedProcess(entry, paneId, target.marker);
        if (!sameLaunchProcess(current, target.launched)) return "unproven";
      }
      return "proven";
    } catch (error: unknown) {
      this.onDiagnostic("Could not prove Gemini process before screen read", safeErrorName(error));
      return "unproven";
    }
  }

  private async waitForGeminiStartupScreen(
    entry: PendingAction,
    paneId: string,
    target: Readonly<{ marker: LaunchMarker; launched: ProcessIdentity }> | "own-sign-in",
  ): Promise<Readonly<{ kind: "screen"; screen: string }> | Readonly<{ kind: "unread" | "exited" }>> {
    const waitDeadline = Deadline.after(Math.max(0, Math.min(5_000, Math.floor(entry.deadline.remainingMs() / 2))), this.clock);
    while (!waitDeadline.expired()) {
      const screen = await this.readGeminiStartupScreen(entry, paneId);
      if (screen === undefined) return { kind: "unread" };
      if (readGeminiSubstitutedModel(screen) !== undefined || hasGeminiStartupFooter(screen)) {
        return { kind: "screen", screen };
      }
      if (target !== "own-sign-in") {
        const state = await this.provenProcessState({ ...target.launched, sequence: 0, argvDigest: target.marker.argvDigest });
        if (state === "exited") return { kind: "exited" };
      }
      await this.waitForLaunchPoll(waitDeadline);
    }
    return { kind: "unread" };
  }

  private async readGeminiStartupScreen(entry: PendingAction, paneId: string): Promise<string | undefined> {
    try {
      const reply = await this.requestDaemon(entry, "pane.read", {
        pane_id: paneId, source: "visible", lines: maxPaneReadLines("visible"), format: "text",
      }, "pane_read", undefined, { readOnly: true });
      return requireText(requireRecord(reply.read, "pane.read read"), "text", "pane.read read");
    } catch (error: unknown) {
      this.onDiagnostic("Could not read Gemini startup screen", safeErrorName(error));
      return undefined;
    }
  }

  private async readEmptyGeminiBox(entry: PendingAction, paneId: string): Promise<number | undefined> {
    try {
      const reply = await this.requestDaemon(entry, "pane.read", {
        pane_id: paneId, source: "visible", lines: maxPaneReadLines("visible"), format: "ansi",
      }, "pane_read", undefined, { readOnly: true });
      const text = requireText(requireRecord(reply.read, "pane.read read"), "text", "pane.read read");
      return readGeminiSwitchScreen(text) === "ready" ? this.wallClock().getTime() : undefined;
    } catch (error: unknown) {
      this.onDiagnostic("Could not confirm empty Gemini input box before exit", safeErrorName(error));
      return undefined;
    }
  }

  /** Ends only the process this start created, after proving both terminal and process identity. */
  private async endProvenGeminiStart(
    entry: PendingAction,
    paneId: string,
    terminalId: string,
    marker: LaunchMarker,
    target: ProcessIdentity,
  ): Promise<boolean> {
    if (this.platform !== "darwin" && this.platform !== "linux" && this.platform !== "win32") return false;
    try {
      if (await this.readPaneTerminalId(entry, paneId) !== terminalId) return false;
      const current = await this.readMarkedProcess(entry, paneId, marker);
      if (!sameLaunchProcess(current, target)) return false;
    } catch (error: unknown) {
      this.onDiagnostic("Could not prove Gemini process before ending", safeErrorName(error));
      return false;
    }
    const proof: ReadyProof = { ...target, sequence: 0, argvDigest: marker.argvDigest };
    if (this.platform === "win32") {
      const lastLookAtMs = await this.readEmptyGeminiBox(entry, paneId);
      if (lastLookAtMs === undefined) return false;
      const latestWriteAtMs = Math.min(lastLookAtMs + SWITCH_END_MAX_SCREEN_AGE_MS,
        this.wallClock().getTime() + entry.deadline.remainingMs());
      await this.askSwitchToExit(entry, { paneId, pid: target.pid }, "gemini", latestWriteAtMs);
      return await this.provenProcessState(proof) === "exited";
    }
    const signaled = this.signalProcessTerm(target.pid, "Gemini process");
    if (signaled === "exited") return true;
    if (signaled === "failed") return false;
    const endDeadline = Deadline.after(Math.min(2_000, Math.max(0, entry.deadline.remainingMs())), this.clock);
    while (!endDeadline.expired()) {
      if (await this.provenProcessState(proof) === "exited") return true;
      await this.waitForLaunchPoll(endDeadline);
    }
    return await this.provenProcessState(proof) === "exited";
  }

  private async finishMarkedLaunch(request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    launcher: PreparedManagedLauncher, sent: boolean, pid?: number, onlyOurs = false) {
    const store = this.startAttempts;
    const requestId = request.requestId;
    const attemptId = request.payload.attempt?.id;
    try {
      const onError = (error: unknown) => this.onDiagnostic("Managed launch claim retirement failed", error);
      if (onlyOurs && sent && store !== undefined) {
        // No host reads this attempt back, so its end is settled here, now or when the process exits.
        const ended = (ran = true) => {
          try { store.settleEndedLaunch(requestId, ran); }
          catch (error) { onError(error); }
        };
        await launcher.finish(pid, fenced => {
          if (fenced) ended(false);
          return true;
        }, onError, ended);
      } else {
        await launcher.finish(pid, !launcher.durable || store === undefined || attemptId === undefined ? undefined : fenced =>
          !sent || (fenced && store.settleFencedLaunch(requestId, attemptId, launcher.marker))
            || store.canRetireLauncher(requestId), onError);
      }
    } catch (error) {
      this.onDiagnostic("Managed launch cleanup unverified", error);
    }
  }

  private async submitMarkedLaunch(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    launcher: PreparedManagedLauncher, receipt: AttemptReceipt, admitProfile: (() => boolean) | undefined,
    readiness: boolean, onWritten: (sample: Promise<ProcessIdentity | undefined>) => void, beforeWrite?: () => Promise<void>): Promise<void> {
    let sent = false;
    const { paneId, kind, name, attempt } = request.payload;
    const current = await this.checkMarkedLaunchPane(entry, paneId, receipt.result.agentId, name);
    let runtime: { workspaceId: string; shell: ProcessIdentity; kind: MarkedAgentKind } | undefined;
    if (launcher.durable) {
      const bound = attempt === undefined ? undefined : this.startAttempts?.read(attempt.id, false, request.daemonGeneration);
      if ((kind !== "codex" && kind !== "claude" && kind !== "gemini") || bound?.kind !== "bound"
        || current.workspaceId !== bound.pane.workspaceId || current.shell === undefined) {
        throw new ActionRefusalError("launch-precondition-failed", "Managed launch runtime unverified", "Managed launch runtime unverified");
      }
      runtime = { workspaceId: bound.pane.workspaceId, shell: current.shell, kind };
    }
    // The launcher runs in the pane's folder, so that is where agy runs.
    const folder = current.folder ?? request.payload.workingDirectory;
    const notBeforeMs = await this.readLaunchProcessClockMs();
    if (notBeforeMs === undefined) throw new ActionRefusalError("launch-precondition-failed", "Managed launch process clock unavailable", "Managed launch process clock unavailable");
    const leg = this.managedLaunchLegs.get(entry.link) ?? randomUUID();
    this.managedLaunchLegs.set(entry.link, leg);
    try {
      await this.writeManagedStart(entry, request, "pane.send_input", {
        params: { pane_id: receipt.result.paneId, text: launcher.command, keys: ["Enter"] },
        terminalId: receipt.result.agentId, receipt: { ...receipt, launch: { ...launcher.marker, notBeforeMs, leg,
          ...(launcher.marker.childEnv === undefined || folder === undefined ? {} : { folder }),
          ...(kind === "gemini" && request.payload.model !== undefined ? { requestedModel: request.payload.model,
            ...(request.payload.effort === undefined ? {} : { requestedEffort: request.payload.effort }),
            deadlineAtMs: this.wallClock().getTime() + Math.max(0, entry.deadline.remainingMs()) } : {}),
          ...(runtime === undefined ? {} : { runtime }),
          ...(!readiness || runtime === undefined || current.baseline === undefined ? {} : { ready: { name, baseline: current.baseline } }) } },
        admitProfile, beforeWrite,
        // The Windows check before the write reads the process table, which gets the time the lane setup gives that read.
        writeDeadline: () => this.windowsGemini(launcher) ? this.laneShellDeadline(entry, this.localResumes.has(request.requestId))
          : Deadline.after(Math.min(2_000, entry.deadline.remainingMs()), this.clock),
        onWritten: () => {
          sent = true;
          const sample = this.sampleMarkedStart(request, launcher, receipt.result.agentId, notBeforeMs,
            Deadline.after(Math.min(this.windowsGemini(launcher) ? WINDOWS_GEMINI_SAMPLE_MS : 5_000, entry.deadline.remainingMs()), this.clock), entry.deadline);
          onWritten(sample.then(process => {
            if (process !== undefined) this.recordCopyUse(folder);
            return process;
          }));
        },
      });
    } catch (error) {
      if (!sent) throw error;
      this.onDiagnostic("Managed launch input acknowledgement unavailable", error);
    }
  }

  /**
   * Leaves the unrouted check's proof made before a Windows start answers or reports ready: its brief follows at once, and a
   * write has no time for a full proof. The start itself does not depend on the answer.
   */
  private async proveForTheList(entry: PendingAction, launcher: PreparedManagedLauncher, paneId: string, terminalId: string): Promise<void> {
    if (!this.windowsGemini(launcher)) return;
    const limit = Math.min(WINDOWS_GEMINI_LIST_PROOF_MS, Math.max(0, entry.deadline.remainingMs() - LAUNCH_ROUTE_REPLY_RESERVE_MS));
    await this.unroutedGemini?.refusal(paneId, entry.request.daemonGeneration, Deadline.after(limit, this.clock), entry.abort.signal,
      undefined, terminalId, true);
  }

  private windowsGemini(launcher: PreparedManagedLauncher): boolean {
    return this.platform === "win32" && launcher.kind === "gemini";
  }

  private startAttemptsFor(requestId: string): StartAttempts | undefined {
    return this.localResumes.get(requestId)?.target.kind === "muse" ? undefined : this.startAttempts;
  }

  private async writeManagedStart(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    method: "agent.start" | "pane.send_input", write: Readonly<{ params: Readonly<Record<string, unknown>>;
      terminalId?: string | undefined; receipt?: Parameters<StartAttempts["consumeStart"]>[4] | undefined;
      deadline?: Deadline; writeDeadline?: () => Deadline; admitProfile?: (() => boolean) | undefined; beforeWrite?: (() => Promise<void>) | undefined;
      retry?: Readonly<{ fallback: FallbackStartWrite; expired(): boolean }> | undefined; onWritten(): void }>) {
    const { name, paneId, attempt } = request.payload;
    const { requestId, daemonGeneration } = request;
    const store = this.startAttemptsFor(requestId);
    const consume = attempt === undefined ? undefined
      : () => store!.consumeStart(attempt.id, daemonGeneration, paneId, attempt.terminalId, write.receipt!);
    // Read before this start is journaled, so it can never read itself as the earlier launch.
    const ticket = this.laneTicketFor(store, request);
    let journaled = false;
    let sent = false;
    let terminal: string | undefined;
    const expected = method === "agent.start" ? "agent_started" : "ok";
    try {
      const local = this.localResumes.get(requestId)?.target;
      const beforeWrite = this.managedWriteCheck(entry, write.beforeWrite);
      if (local?.readyLine !== undefined) {
        await this.checkLocalResumePane(entry, local);
        await this.requireConversationFree(local);
        await this.readyPaneLine(entry, local, write.deadline);
      }
      const result = await this.requestDaemon(entry, method, write.params, expected, write.deadline ?? write.writeDeadline?.(), {
        admitProfile: write.admitProfile,
        ...beforeWrite,
        requireGitHubLane: true,
        admitLaunch: store === undefined ? undefined : () => {
          const verdict = write.retry === undefined
            ? store.journalLaunch(requestId, daemonGeneration, paneId, name, consume, attempt?.id, request.payload.workingDirectory)
            : store.rearmFallbackWrite(write.retry.fallback, write.retry.expired);
          journaled = verdict === "ok";
          return journaled && write.retry?.expired() === true ? "budget-expired" : verdict;
        },
        onWritten: () => {
          sent = true;
          write.onWritten();
          if (journaled && attempt !== undefined) this.recordLaneTicket(store!, attempt.id, ticket);
        },
      });
      if (journaled) store!.acknowledgeLaunch(requestId);
      if (expected === "agent_started") {
        terminal = acknowledgedTerminal(result, paneId, write.terminalId);
        this.recordCopyUse(request.payload.workingDirectory);
      }
      else if (write.receipt?.launch === undefined) terminal = write.terminalId;
      return result;
    } catch (error) {
      throw startWriteError(error);
    } finally {
      if (journaled) finishJournaledStartWrite(store!, requestId, write.retry !== undefined, sent, terminal);
    }
  }

  private recordCopyUse(folder: string | undefined): void {
    if (folder === undefined || this.laneCopies === undefined) return;
    try { this.laneCopies.markUsed(folder); }
    catch (error) { this.onDiagnostic("Could not record the lane copy's use", error); }
  }

  private managedWriteCheck(entry: PendingAction, verifyRoute?: () => Promise<void>) {
    const local = this.localResumes.get(entry.request.requestId)?.target;
    if (local === undefined) return verifyRoute === undefined ? {} : { beforeWrite: verifyRoute };
    return { beforeWrite: async () => {
      await this.checkLocalResumePane(entry, local);
      await verifyRoute?.();
      await this.requireConversationFree(local);
      if (local.kind === "muse" && entry.request.action === "agent.start") {
        await this.requireSameMuseMode(local, entry.request.payload.permissionMode);
      }
    } };
  }

  private async requireSameMuseMode(local: PlacedResume, planned: AgentPermissionMode | undefined): Promise<void> {
    const current = await this.readMuseResumeMode(local);
    if (current === "bypass" && !this.allowBypass) {
      throw new ActionRefusalError("bypass-not-allowed", "This machine's config does not allow bypass.");
    }
    if (current !== planned) throw new ActionRefusalError("busy", "Muse permission mode changed before launch.", "mode change pending");
  }

  private async requireConversationFree(local: PlacedResume): Promise<void> {
    if (local.kind === "muse") {
      const free = local.stillFree === undefined
        ? await this.museProof?.held(local.sessionId).then((held) => held === undefined ? undefined : !held)
        : await local.stillFree();
      if (free === undefined) throw new ActionRefusalError("session-live", MUSE_UNCHECKED_REFUSALS.resume, MUSE_UNCHECKED_REFUSALS.resume);
      if (!free) throw new ActionRefusalError("session-live", "The Muse conversation is already running.");
      return;
    }
    if (local.stillFree !== undefined && await local.stillFree() !== true) {
      throw new ActionRefusalError("source-held", "The conversation is open in another agy.");
    }
  }

  /** A resume that names no ticket keeps the one its gateway conversation has now. */
  private laneTicketFor(store: StartAttempts | undefined,
    { payload }: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>): string | undefined {
    const { kind, ticket, resumeSessionId } = payload;
    if (ticket !== undefined || store === undefined || kind !== "gemini" || resumeSessionId === undefined) return ticket;
    try { return store.geminiConversationTicket(resumeSessionId); }
    catch (error: unknown) {
      this.onDiagnostic("Lane ticket not recorded; the lane reads Ticket unknown", error);
      return undefined;
    }
  }

  /** After the write and off the reply path, so the ticket never refuses, delays or fails a launch. */
  private recordLaneTicket(store: StartAttempts, attemptId: string, ticket: string | undefined): void {
    if (ticket === undefined) return;
    setImmediate(() => {
      try { store.recordTicket(attemptId, ticket); }
      catch (error: unknown) { this.onDiagnostic("Lane ticket not recorded; the lane reads Ticket unknown", error); }
    });
  }

  private checkProfileBindingAtWrite(entry: PendingAction, paneId: string, pinned: CheckedCodexLaunch): boolean {
    const { binding } = pinned;
    if (binding !== undefined) {
      const current = this.startAttempts?.profileBinding(paneId);
      if (current?.receipt !== binding.receipt || current.claimed !== 1 || current.expires <= this.wallClock().getTime()) return false;
    }
    return this.verifyProfileAtWrite(entry, pinned.launch);
  }

  /**
   * herdr returns ok even when it keeps an earlier report, so the pane is read back. If herdr does
   * not list the session, the agent is left sessionless; the start itself still succeeded.
   */
  private async reportLaunchedSession(
    entry: PendingAction,
    paneId: string,
    agent: Readonly<Record<string, unknown>>,
    kind: string,
    launchedSession: string | undefined,
    stillForeground?: () => Promise<boolean>,
  ): Promise<string | null> {
    if (launchedSession === undefined || asOptionalRecord(agent.agent_session) !== undefined) {
      return null;
    }
    const name = entry.request.action === "agent.start" ? entry.request.payload.name : paneId;
    try {
      if (stillForeground !== undefined && !await stillForeground()) return null;
      const supportedKind = supportedAgentKindFor(kind);
      if (supportedKind === undefined) return null;
      await this.requestDaemon(entry, "pane.report_agent_session", {
        pane_id: paneId,
        source: herdrSessionSourceFor(supportedKind),
        agent: herdrAgentKindFor(supportedKind),
        agent_session_id: launchedSession,
        seq: herdrHookSequence(process.platform, Date.now()),
      }, "ok");
      const read = await this.requestDaemon(entry, "pane.get", { pane_id: paneId }, "pane_info", undefined, { readOnly: true });
      const listed = asOptionalRecord(asOptionalRecord(read.pane)?.agent_session)?.value;
      if (listed === launchedSession && (stillForeground === undefined || await stillForeground())) {
        return launchedSession;
      }
      this.onDiagnostic(`agent.start ${name} reported session ${launchedSession}, but herdr lists ${typeof listed === "string" ? listed : "none"}`);
      return null;
    } catch (error: unknown) {
      this.onDiagnostic(`agent.start ${name} left without session ${launchedSession}`, error);
      return null;
    }
  }

  private async prepareLaunchIdentity(entry: PendingAction, launch: LaunchProgress, route: Extract<LaunchRouteOutcome, { accepted: true }>,
    profile: CodexProfileLaunch | undefined, effectiveFlags: readonly string[], githubRepo: string | undefined,
    hiddenSkills?: readonly string[],
  ): Promise<LaunchIdentity> {
    const request = entry.request;
    if (request.action !== "agent.start") {
      throw new ActionRefusalError("internal", "agent.start received the wrong action");
    }
    const identities = this.identities;
    const { kind, model, effort, permissionMode = "default", attempt } = request.payload;
    const role = entry.startRole === undefined ? {} : { agentRole: entry.startRole };
    return await prepareLaunchIdentity({
      cairnAgentId: request.payload.cairnAgentId,
      kind: request.payload.kind,
      name: request.payload.name,
      paneId: request.payload.paneId,
      ...(request.payload.workingDirectory === undefined ? {} : { workingDirectory: request.payload.workingDirectory }),
      ...(request.payload.permissionMode === "bypass"
        ? { bypass: { paneTerminalId: async () => await this.readPaneTerminalId(entry, request.payload.paneId) } }
        : {}),
      // A paid key is brought back only for the agent's own terminal, so a paid start always records one.
      ...(attempt !== undefined ? { attemptTerminalId: attempt.terminalId }
        : entry.paidKey === undefined ? {} : { attemptTerminalId: await this.readPaneTerminalId(entry, request.payload.paneId) }),
      ...(kind !== "claude" && kind !== "codex" && kind !== "muse" && kind !== "gemini" ? {} : { settings: {
        permissionMode, ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }), ...role,
        ...this.startedRole(entry, request.payload),
        ...(entry.paidKey === undefined ? {} : { paidKey: entry.paidKey }),
      } }),
      identities,
      progress: launch,
      ...(githubRepo === undefined ? {} : { githubRepo }),
      ...(hiddenSkills === undefined ? {} : { hiddenSkills }),
      ...(profile === undefined ? {} : { journalCodexProfile: (sessionId: string) =>
        profile.journal(sessionId, request.payload.attempt?.id ?? request.requestId, effectiveFlags) }),
      ...(route.recordSession === undefined ? {} : { listThread: route.recordSession,
        unrecordedRefusal: () => startRefusal("This paid agent's session could not be recorded.") }),
      openThread: async (workingDirectory) => await this.openThread(entry, identities, workingDirectory, route.flags, profile),
      threadRefusal: (error) => {
        const refusal = codexThreadRefusal(error, this.isAdmittedLink?.(entry.link) === true, entry.deadline);
        if (refusal.code === "codex-app-server-start-timeout") {
          this.onDiagnostic(`agent.start ${request.requestId}: ${refusal.message}`);
        }
        return refusal;
      },
      openMuseSession: async (workingDirectory) => await this.openServeSession(entry, identities, workingDirectory, "muse",
        undefined, route.muse),
      museSessionRefusal: (error) => {
        if (route.childEnv !== undefined && error instanceof MuseSessionError) {
          this.onDiagnostic(`Gemini gateway session refused: ${error.reason} ${error.rpcCode ?? ""}`.trimEnd());
        }
        return museSessionRefusal(error, kind === "gemini" ? "gemini" : "muse", route.childEnv !== undefined);
      },
      openGeminiSession: async (workingDirectory) => await this.openServeSession(entry, identities, workingDirectory, "gemini",
        route.childEnv === undefined ? undefined : route),
      listTuples: async () => await this.readListedTuples(entry),
      assertRunnable: () => this.assertRunnable(entry),
      refuse: (code, message) => new ActionRefusalError(code, message),
      onDiagnostic: (message) => this.onDiagnostic(message),
    });
  }

  private async openServeSession(
    entry: PendingAction,
    identities: AgentIdentityPort | undefined,
    workingDirectory: string,
    kind: "muse" | "gemini",
    gatewayRoute?: GeminiGatewayLaunchRoute,
    muse?: MuseLaunch,
  ): Promise<OpenMuseSession> {
    const open = kind === "muse" ? identities?.openMuseSession : identities?.openGeminiSession;
    if (open === undefined) {
      throw new ActionRefusalError("internal", `a ${kind} session was requested with no identity store`);
    }
    if (gatewayRoute !== undefined) await verifyGeminiRoute(gatewayRoute);
    this.assertRunnable(entry);
    const startedAtMs = this.clock();
    try {
      const request = {
        cwd: workingDirectory,
        remainingMs: () => entry.deadline.remainingMs(),
        signal: entry.abort.signal,
        gatewayRoute,
        muse,
      };
      return await open(request);
    } finally {
      entry.executionDurationMs += Math.max(0, this.clock() - startedAtMs);
    }
  }

  private async openThread(
    entry: PendingAction,
    identities: AgentIdentityPort | undefined,
    workingDirectory: string,
    routeFlags: readonly string[],
    profile?: CodexProfileLaunch,
  ): Promise<OpenCodexThread> {
    if (identities === undefined) {
      throw new ActionRefusalError("internal", "a Codex thread was requested with no identity store");
    }
    this.assertRunnable(entry);
    const startedAtMs = this.clock();
    try {
      return await identities.openCodexThread({
        cwd: workingDirectory,
        configArgs: profile === undefined ? routeFlags : [...routeFlags, ...profile.pinFlags(routeFlags)],
        ...(profile === undefined ? {} : { invocation: { executable: profile.executable, cwd: workingDirectory,
          environment: { ...process.env, ...profile.environment, HOME: profile.processHome } } }),
        remainingMs: () => entry.deadline.remainingMs(),
        signal: entry.abort.signal,
      });
    } finally {
      entry.executionDurationMs += Math.max(0, this.clock() - startedAtMs);
    }
  }

  /** The guard's own complete list, taken in this action; a failure refuses the write. */
  private async readListedTuples(entry: PendingAction): Promise<readonly ProviderTuple[]> {
    return (await this.readListedLaunches(entry)).flatMap((listed) => listed.tuple === undefined ? [] : [listed.tuple]);
  }

  private async readListedLaunches(entry: PendingAction): Promise<readonly ListedLaunch[]> {
    const listing = await this.requestDaemon(entry, "agent.list", {}, "agent_list", undefined, { readOnly: true });
    if (!Array.isArray(listing.agents)) {
      throw new HerdrDaemonClientError("malformed-response", "agent.list agents was not an array");
    }
    return listing.agents.map((agent: unknown) => {
      const listed = requireRecord(agent, "agent.list agent");
      return {
        terminalId: typeof listed.terminal_id === "string" ? listed.terminal_id : "",
        agentKind: typeof listed.agent === "string" ? listed.agent : undefined,
        tuple: listedTupleOfAgentRecord(listed),
      };
    });
  }

  private async resumeTarget(entry: PendingAction, verifiedCodex: boolean,
    route?: Extract<LaunchRouteOutcome, { accepted: true }>, unstartedPane = false): Promise<ResumeTarget | undefined> {
    const request = entry.request;
    if (request.action !== "agent.start" || request.payload.resumeSessionId === undefined) {
      return undefined;
    }
    const { kind, resumeSessionId: sessionId, workingDirectory } = request.payload;
    if (!isResumeSessionId(sessionId)) {
      throw new ActionRefusalError("invalid-payload", "a resume names its conversation by a lowercase UUID");
    }
    if ((kind !== "claude" && kind !== "codex" && kind !== "muse" && kind !== "gemini") || workingDirectory === undefined) {
      throw new ActionRefusalError("invalid-payload", "a resume needs a Claude Code, Codex, muse or gemini kind and a working directory");
    }
    // In a pane nothing was started in, and not one of this connector's own resumes: a person picked it.
    if (kind === "gemini" && unstartedPane && !this.localResumes.has(request.requestId)) await this.refuseMaybeOpenGemini(entry, workingDirectory);
    let found: boolean;
    try {
      const gatewayRoute = route?.childEnv === undefined ? undefined : route;
      const muse = route?.muse;
      found = await this.checkResume(entry, { kind, sessionId, workingDirectory, gatewayRoute, muse }, verifiedCodex);
    } catch (error: unknown) {
      throw error instanceof ActionRefusalError ? error : sessionFindFailure(error);
    }
    if (!found) {
      throw new ActionRefusalError("session-not-found", `${kind} conversation ${sessionId} is not held for ${workingDirectory}`);
    }
    this.assertRunnable(entry);
    return { kind, sessionId };
  }

  /**
   * On Windows nothing tells which conversation a running agy holds after `/resume` or `/clear`, so none
   * of the folder's is free while one runs there.
   */
  private async refuseMaybeOpenGemini(entry: PendingAction, workingDirectory: string): Promise<void> {
    if (this.platform !== "win32") return;
    const listing = await this.requestDaemon(entry, "agent.list", {}, "agent_list", undefined, { readOnly: true });
    if (!Array.isArray(listing.agents)) {
      throw new HerdrDaemonClientError("malformed-response", "agent.list agents was not an array");
    }
    const here = (path: unknown) => typeof path === "string" && samePath(path, workingDirectory, this.platform);
    const running = listing.agents.map(asOptionalRecord)
      .find((agent) => agent?.agent === "agy" && (here(agent.foreground_cwd) || here(agent.cwd)));
    if (running === undefined) return;
    const name = typeof running.name === "string" && running.name !== "" ? running.name : String(running.pane_id);
    throw geminiLaunchRefused(mayBeOpenCause(name.replace(/[^A-Za-z0-9._:-]/gu, "-").slice(0, 64)));
  }

  /** Shared by a start and the question a switch asks before it closes the agent. */
  private async checkResume(entry: PendingAction,
    { kind, sessionId, workingDirectory, gatewayRoute, muse }: Pick<SessionFindRequest, "kind" | "sessionId" | "gatewayRoute" | "muse"> & { workingDirectory: string },
    verifiedCodex = false): Promise<boolean> {
    if (!verifiedCodex) await this.assertProfileCanResume(entry, kind, sessionId);
    const sessionLister = this.sessionLister;
    if (sessionLister === undefined) {
      throw new ActionRefusalError("unsupported-action", "This connector cannot resume a conversation");
    }
    if (gatewayRoute !== undefined) {
      await verifyGeminiRoute(gatewayRoute);
      this.assertRunnable(entry);
    }
    return await sessionLister.find({
      kind,
      sessionId,
      aliases: directoryAliases(workingDirectory, workingDirectory, process.platform),
      resolvedDirectory: workingDirectory,
      signal: entry.abort.signal,
      remainingMs: () => entry.deadline.remainingMs(),
      gatewayRoute,
      muse,
    });
  }

  /** Answers a switch before it closes the agent, so every refusal of the start must show here. */
  private async answerResume(entry: PendingAction, sessionId: string,
    workingDirectory: string): Promise<AgentSessionsListActionResult> {
    let conversation: ConversationCheck;
    try {
      conversation = isResumeSessionId(sessionId) && await this.checkResume(entry,
        { kind: "claude", sessionId, workingDirectory, gatewayRoute: undefined }) ? "held" : "not-held";
    } catch (error: unknown) {
      if (error instanceof SessionSavedTwice) conversation = "saved-twice";
      else if (error instanceof SessionListRefusal) conversation = "unreadable";
      else if (error instanceof ActionRefusalError && error.code === "unsupported-action") conversation = "profile-unverified";
      else throw error;
      this.onDiagnostic("Claude conversation could not be resumed.", error);
    }
    return { entries: [], olderCount: 0, complete: false, unreadable: 0, conversation };
  }

  private async assertProfileCanResume(entry: PendingAction, kind: ResumeTarget["kind"], sessionId: string): Promise<void> {
    if (kind === "claude" && this.agentProfileStateRoot !== undefined) {
      try {
        await refuseClaudeProfileResume(this.agentProfileStateRoot, this.nodeId, sessionId);
      } catch (error) {
        this.onDiagnostic("Claude profile resume refused.", error);
        throw new ActionRefusalError("unsupported-action", "Claude profile relaunch needs a verified invocation.");
      }
    }
    if (kind === "codex" && await this.codexResumeDigest(entry, sessionId) !== undefined) {
      throw new ActionRefusalError("profile-unverified", "Codex session needs its workspace receipt.");
    }
  }

  private async codexResumeDigest(entry: PendingAction, sessionId: string): Promise<string | undefined> {
    try {
      if (!isResumeSessionId(sessionId)) throw new Error("Codex session ID is invalid.");
      if (this.codexResumeIsLegacy === undefined) return undefined;
      const stored = await this.identities?.read();
      if (stored === undefined) throw new Error("Codex session identity store unavailable.");
      if (stored.kind === "unreadable") throw new Error("Codex session identity store unreadable.");
      const digests = new Set(stored.records.flatMap(record => record.tuple.agent === "codex"
        && record.tuple.value === sessionId && record.codexProfileDigest !== undefined ? [record.codexProfileDigest] : []));
      this.assertRunnable(entry);
      if (digests.size === 1) return [...digests][0];
      if (digests.size === 0 && await this.codexResumeIsLegacy(sessionId, entry.abort.signal, () => entry.deadline.remainingMs())) return undefined;
      throw new Error("Codex session has no verified resume.");
    } catch (error: unknown) {
      this.onDiagnostic("Codex profile resume refused.", error);
      throw new ActionRefusalError("profile-unverified", "Codex session has no verified resume.");
    }
  }

  private async prepareResumeIdentity(entry: PendingAction, resume: ResumeTarget, github: GitHubLaneDecision,
    expectedDigest?: string,
    hiddenSkillPlan: Readonly<{ hiddenSkills?: readonly string[] | undefined; preserveSavedHiddenSkills?: true | undefined }> = {}): Promise<LaunchIdentity> {
    const request = entry.request;
    if (request.action !== "agent.start") {
      throw new ActionRefusalError("internal", "agent.start received the wrong action");
    }
    const paneId = request.payload.paneId;
    const local = this.localResumes.get(request.requestId);
    const { hiddenSkills, preserveSavedHiddenSkills } = hiddenSkillPlan;
    return await prepareResumeIdentity({
      cairnAgentId: request.payload.cairnAgentId,
      kind: resume.kind,
      name: request.payload.name,
      paneId,
      sessionId: resume.sessionId,
      ...(github.kind === "unreadable" ? { storeUnreadable: true } : {}),
      ...(github.kind === "recorded" ? { repoVerified: true as const } : {}),
      ...(expectedDigest === undefined ? {} : { expectedCodexProfileDigest: expectedDigest }),
      bypass: request.payload.permissionMode === "bypass",
      ...(local?.priorLaunch === undefined ? {} : { priorLaunch: local.priorLaunch }),
      resumeSettings: { ...resumeSettingsOf(recordedPayload(request.payload, local), entry.startRole), ...this.startedRole(entry, request.payload), ...(entry.effortAuto === true ? { effortAuto: true } : {}),
        ...(entry.codexSpeed === undefined ? {} : { codexSpeed: entry.codexSpeed }),
        ...(entry.paidKey === undefined ? {} : { paidKey: entry.paidKey }) },
      ...(hiddenSkills === undefined ? {} : { hiddenSkills }),
      ...(preserveSavedHiddenSkills === undefined ? {} : { preserveSavedHiddenSkills }),
      identities: this.identities,
      listLaunches: async () => await this.readListedLaunches(entry),
      ...(this.museProof === undefined ? {} : { museHeld: this.museProof.held }),
      paneTerminalId: async () => await this.readPaneTerminalId(entry, paneId),
      assertRunnable: () => this.assertRunnable(entry),
      refuse: (code, message) => new ActionRefusalError(code, message,
        message === MUSE_UNCHECKED_REFUSALS.resume ? message : undefined),
      ...(local === undefined ? {} : { onStoreWriteFailure: () => { local.identityWriteFailed = true; } }),
      onDiagnostic: (message) => this.onDiagnostic(message),
    });
  }

  private async readPaneTerminalId(entry: PendingAction, paneId: string, observe?: (pane: Record<string, unknown>) => void,
    writeWithConnect = false, deadline?: Deadline): Promise<string> {
    const result = await this.requestDaemon(entry, "pane.get", { pane_id: paneId }, "pane_info", deadline, { readOnly: true, writeWithConnect });
    const pane = requireRecord(result.pane, "pane.get pane");
    observe?.(pane);
    return requireString(pane, "terminal_id", "pane.get pane");
  }

  /** Not awaited, so the reply never waits on it; a stopping connector starts no child at all. */
  private archiveUnlaunchedThread(threadId: string): void {
    if (this.backgroundWork.signal.aborted) {
      this.onDiagnostic(`codex thread ${threadId} left unarchived: connector stopping`);
      return;
    }
    void this.identities?.archiveCodexThread({ threadId, signal: this.backgroundWork.signal }).catch(() => {
      this.onDiagnostic(`could not archive unlaunched codex thread ${threadId}`);
    });
  }

  private async restoreRefusedLaunch(entry: PendingAction, launch: LaunchProgress, identity: LaunchIdentity,
    undoable: boolean, mayHaveStarted: boolean): Promise<void> {
    // A pinned or resumed start that had no effect puts back what it wrote.
    if (undoable && !mayHaveStarted) {
      const local = this.localResumes.get(entry.request.requestId);
      if (local !== undefined && launch.written) local.startRefused = true;
      launch.written = false;
    }
    if (!launch.written) await this.restoreUnwrittenStart(entry, identity);
  }

  private async restoreUnwrittenStart(entry: PendingAction, identity: LaunchIdentity): Promise<void> {
    if (identity.restoreUnlaunched === undefined) {
      if (identity.recordedId !== undefined) await this.forgetUnlaunchedIdentity(identity.recordedId, identity.recordedLaunchId);
      return;
    }
    try {
      await identity.restoreUnlaunched();
    } catch (error: unknown) {
      const local = this.localResumes.get(entry.request.requestId);
      if (local !== undefined) local.identityRestoreFailed = true;
      this.onDiagnostic("could not clear an unlaunched resume identity", error);
    }
  }

  private async forgetUnlaunchedIdentity(cairnAgentId: string, launchId: string | undefined): Promise<void> {
    try {
      await this.identities?.forget(cairnAgentId, launchId);
    } catch (error: unknown) {
      this.onDiagnostic(`could not drop the record of unlaunched Cairn agent ID ${cairnAgentId}`, error);
    }
  }

  /** The launch owns the trust decision, so seeding failures are returned as outcomes. */
  /** For Claude and Gemini, not-applicable means home or above without saved trust, so the start would stall. */
  private refuseHomeFolder(entry: PendingAction, kind: "claude" | "gemini"): never {
    const reason = `${kind === "gemini" ? "Gemini" : "Claude"} lanes refuse the home folder`;
    this.onDiagnostic(`agent.start refused: ${reason}`);
    throw this.isAdmittedLink?.(entry.link) === true
      ? new ActionRefusalError("claude-home-folder", reason)
      : new ActionRefusalError("launch-precondition-failed", reason);
  }

  private carryGeminiTrust(request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    flags: readonly string[], trustSeeded: AgentStartActionResult["trustSeeded"]) {
    const { kind, name, workingDirectory } = request.payload;
    if (kind !== "gemini" || trustSeeded !== "seeded" || workingDirectory === undefined) return { flags, trustSeeded };
    const carried = geminiTrustFlags(flags, workingDirectory);
    if (carried.accepted) return { flags: carried.flags, trustSeeded };
    this.onDiagnostic(`agent ${name} workspace trust: failed for ${workingDirectory}: ${carried.reason}`);
    return { flags, trustSeeded: "failed" as const };
  }

  private async launchTrust(request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    profile: CodexProfileLaunch | undefined, waitingTrust: "already-trusted" | undefined): Promise<TrustSeedOutcome | undefined> {
    return waitingTrust ?? (profile === undefined ? await this.seedWorkspaceTrust(request) : "already-trusted");
  }

  private async checkWaitingTrust(entry: PendingAction, request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    codexHome?: string): Promise<"already-trusted" | undefined> {
    const { kind, paneId, workingDirectory, permissionMode, waitingStart } = request.payload;
    if (waitingStart === undefined) return undefined;
    let folder: unknown;
    const terminalId = await this.readPaneTerminalId(entry, paneId, pane => { folder = pane.cwd; });
    if (terminalId !== waitingStart.terminalId || workingDirectory === undefined || workingDirectory !== folder) throw switchRefusal("folderUnavailable");
    const reason = kind === "codex" ? "codexTrust" : kind === "muse" ? "museTrust" : "trust";
    if (kind === "codex") {
      codexHome ??= await this.readWaitingCodexHome(entry, paneId, terminalId);
      this.assertRunnable(entry);
      const sameHome = await this.switchCheck("codexHomeUnread", () =>
        sameReadableCodexDirectory(codexHome, this.codexThreadHome, this.platform));
      if (!sameHome) throw switchRefusal("codexHomeMismatch");
    }
    const outcome = await this.switchCheck(reason, async () => await this.seedTrust?.({
      kind, workingDirectory, checkOnly: true, readTrusted: true, ...(codexHome === undefined ? {} : { codexHome }),
      ...(permissionMode === undefined ? {} : { permissionMode }),
    }));
    if (outcome !== "already-trusted") throw switchRefusal(reason);
    return outcome;
  }

  private async readWaitingCodexHome(entry: PendingAction, paneId: string, terminalId: string): Promise<string | undefined> {
    const target = this.platform === "win32"
      ? await this.paneReadingTarget(await this.checkCodexVersion(entry, { kind: "codex", pinned: undefined, paneId,
        terminalId, daemonIdentity: this.daemonSocketIdentity() }))
      : await this.resolvePaneExecutable(entry, paneId, "codex");
    return target?.context?.environment.CODEX_HOME;
  }

  private async seedWorkspaceTrust(
    request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    pinnedClaude?: Readonly<{ cwd: string; environment: NodeJS.ProcessEnv }>,
  ): Promise<TrustSeedOutcome | undefined> {
    const workingDirectory = pinnedClaude?.cwd ?? request.payload.workingDirectory;
    if (this.seedTrust === undefined || workingDirectory === undefined) {
      return undefined;
    }
    try {
      const local = this.localResumes.get(request.requestId)?.target;
      const outcome = await this.seedTrust({ kind: request.payload.kind, workingDirectory,
        ...(request.payload.permissionMode === "bypass" ? { permissionMode: "bypass" } : {}),
        ...(pinnedClaude === undefined ? {} : { pinnedClaudeEnvironment: pinnedClaude.environment }),
        // agy's own list may already trust an upgraded Gemini lane's folder outside the spawn root.
        ...(local?.unasked === true || (local?.duringUpgrade === true && request.payload.kind === "gemini") ? { readTrusted: true as const } : {}) });
      if (outcome !== "seeded" && outcome !== "already-trusted") {
        this.onDiagnostic(`agent ${request.payload.name} workspace trust: ${outcome} for ${workingDirectory}`);
      }
      return outcome;
    } catch (error: unknown) {
      this.onDiagnostic(
        `agent ${request.payload.name} workspace trust: failed for ${workingDirectory}`,
        error,
      );
      return "failed";
    }
  }

  private async updateDispatchRoster(
    request: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>,
    paneId: string,
    cairnAgentId: string | undefined,
    restoring = false,
  ): Promise<Pick<AgentStartActionResult, "groupingStatus" | "groupingReason">> {
    if (this.rosterMutation === undefined || request.payload.waitingStart !== undefined) {
      return {};
    }
    try {
      if (restoring) {
        const kept = await this.rosterMutation.restoreParent?.({
          agentName: request.payload.name, pane: paneId, ...(cairnAgentId === undefined ? {} : { cairnAgentId }),
        });
        return kept === undefined ? {} : { groupingStatus: kept ? "grouped" : "standalone" };
      }
      if (request.payload.parentName === undefined) {
        await this.rosterMutation.clearParent({ agentName: request.payload.name, pane: paneId });
        return { groupingStatus: "standalone" };
      }
      await this.rosterMutation.setParent({
        agentName: request.payload.name,
        parentName: request.payload.parentName,
        ...(request.payload.parentNode === undefined
          ? {}
          : { parentNode: request.payload.parentNode }),
        pane: paneId,
        parentLabel: request.payload.parentName,
        ...(cairnAgentId === undefined
          ? {}
          : { cairnAgentId }),
      });
      return { groupingStatus: "grouped" };
    } catch (error: unknown) {
      this.onDiagnostic(
        `agent ${request.payload.name} started, not grouped: dispatch roster mutation failed`,
        error,
      );
      return {
        groupingStatus: "ungrouped",
        groupingReason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async readPaneOccupancy(entry: PendingAction, paneId: string,
    hooks?: Readonly<{ readOnly: true }>,
  ): Promise<PaneOccupancyActionResult> {
    try {
      await this.requestDaemon(
        entry,
        "agent.get",
        { target: paneId },
        "agent_info",
        undefined,
        hooks,
      );
      return { status: "occupied", agentRecord: "present" };
    } catch (error: unknown) {
      if (!isDaemonNotFound(error, "agent_not_found")) {
        throw error;
      }
    }
    const processResult = await this.requestDaemon(
      entry,
      "pane.process_info",
      { pane_id: paneId },
      "pane_process_info",
      undefined,
      hooks,
    );
    const processInfo = requireRecord(processResult.process_info, "pane.process_info process_info");
    if (isShellAlone(processInfo)) {
      return { status: "empty", agentRecord: "absent" };
    }
    if (hasNonShellForeground(processInfo)) {
      return { status: "occupied", agentRecord: "absent" };
    }
    return {
      status: "unknown",
      detail: "pane.process_info did not identify a shell or foreground process",
      agentRecord: "absent",
    };
  }

  private async executePaneReadiness(entry: PendingAction): Promise<PaneReadinessActionResult> {
    const request = entry.request;
    if (request.action !== "pane.readiness") {
      throw new ActionRefusalError("internal", "pane.readiness received the wrong action");
    }
    let windowStartedAtMs: number | undefined;
    for (let sampleCount = 0; sampleCount < MAX_WINDOW_SAMPLES; sampleCount += 1) {
      if (windowStartedAtMs !== undefined) {
        await this.waitForReadinessSample(entry);
      }
      if (!await this.readShellAlone(entry)) {
        return { ready: false };
      }
      const observedAtMs = this.clock();
      windowStartedAtMs ??= observedAtMs;
      if (observedAtMs - windowStartedAtMs >= READINESS_STABLE_WINDOW_MS) {
        return { ready: true };
      }
    }
    return { ready: false };
  }

  private async executePaneRead(entry: PendingAction): Promise<PaneReadActionResult> {
    const request = entry.request;
    if (request.action !== "pane.read") {
      throw new ActionRefusalError("internal", "pane.read received the wrong action");
    }
    const { paneId, source, lines, expectedTerminalId } = request.payload;
    if (expectedTerminalId !== undefined) await this.requireExpectedTerminal(entry, paneId, expectedTerminalId);
    if (source === "recent") {
      return await this.readRecentRows(entry, paneId, lines);
    }
    const read = await this.readPaneOnce(entry, paneId, source, lines);
    return capToNewestRows(read.text, maxPaneReadLines(source)) ?? read;
  }

  private async readPaneOnce(
    entry: PendingAction,
    paneId: string,
    source: "visible" | "recent",
    lines: number,
    deadline?: Deadline,
  ): Promise<PaneReadActionResult> {
    const result = await this.requestDaemon(
      entry,
      "pane.read",
      {
        pane_id: paneId,
        source,
        lines,
        // A visible read stays ansi for the answer engine's syntax-highlighting signal; herdr 0.9.1
        // returns only the visible screen for an agent pane in ansi, so a recent read asks for text.
        format: source === "visible" ? "ansi" : "text",
      },
      "pane_read",
      deadline,
    );
    const read = requireRecord(result.read, "pane.read read");
    // No default for a missing flag: reading it as false would present a cut history as complete.
    const truncated = read.truncated;
    if (typeof truncated !== "boolean") {
      throw new HerdrDaemonClientError("malformed-response", "pane.read read had no truncated flag");
    }
    return { text: requireText(read, "text", "pane.read read"), truncated };
  }

  // herdr 0.9.1 answers a recent read of an agent pane with only its visible screen at random, at
  // any size above the screen (CAI-2134), so a short reply is the whole history only when it is taller
  // than the screen measured on both sides of the read. A screen-high reply is read again.
  private async readRecentRows(entry: PendingAction, paneId: string, lines: number): Promise<PaneReadActionResult> {
    const tail = Deadline.at(
      Math.max(this.clock(), entry.deadline.atMs - RECENT_READ_REPLY_RESERVE_MS),
      this.clock,
    );
    let resizesBefore = this.resizeMark(paneId);
    let screenBefore = await this.untilTail(entry, tail, () => this.paneScreen(entry, paneId, tail));
    if (screenBefore === undefined) {
      throw recentReadBudgetExpired(paneId);
    }
    let longest: Readonly<{ text: string; rows: number }> | undefined;
    let tallestScreenRows: number | undefined;
    let slowestReadMs = 0;
    while (true) {
      const startedAtMs = this.clock();
      const read = await this.untilTail(entry, tail, () => this.readPaneOnce(entry, paneId, "recent", lines, tail));
      if (read === undefined) {
        break;
      }
      entry.recentReads += 1;
      slowestReadMs = Math.max(slowestReadMs, this.clock() - startedAtMs);
      const rows = paneReadRowCount(read.text);
      if (rows >= lines) {
        // Filling the request proves only that the pane holds at least that many rows.
        return { ...capToNewestRows(read.text, maxPaneReadLines("recent")) ?? { text: read.text }, truncated: true, coverage: "limit-reached" };
      }
      if (longest === undefined || rows > longest.rows) {
        longest = { text: read.text, rows };
      }
      const resizesAtAfterSample = this.resizeMark(paneId);
      const screenAfter = await this.untilTail(entry, tail, () => this.paneScreen(entry, paneId, tail));
      tallestScreenRows = tallestKnownRows([tallestScreenRows, screenBefore?.rows, screenAfter?.rows]);
      const steadyScreenRows = screenBefore?.rows === screenAfter?.rows ? screenAfter?.rows : undefined;
      if (steadyScreenRows !== undefined && rows > steadyScreenRows && this.noResizeSince(paneId, resizesBefore)) {
        return { text: read.text, truncated: false, coverage: "complete" };
      }
      if (!this.mayReadTallerReply(entry, screenAfter, lines, tail, slowestReadMs)) {
        break;
      }
      resizesBefore = resizesAtAfterSample;
      screenBefore = screenAfter;
    }
    if (longest === undefined) {
      throw recentReadBudgetExpired(paneId);
    }
    const screenHigh = tallestScreenRows !== undefined && longest.rows <= tallestScreenRows;
    return { text: longest.text, truncated: true, coverage: screenHigh ? "screen-only" : "unconfirmed" };
  }

  // Only an agent pane collapses, and only a request taller than its screen can come back taller.
  private mayReadTallerReply(
    entry: PendingAction,
    screen: PaneScreen | undefined,
    lines: number,
    tail: Deadline,
    slowestReadMs: number,
  ): boolean {
    return screen?.agent === true
      && screen.rows !== undefined
      && lines > screen.rows
      && entry.recentReads < MAX_RECENT_READS
      && tail.remainingMs() >= slowestReadMs * RECENT_REREAD_TIME_FACTOR;
  }

  // A Cairn resize can grow the screen and have herdr restore it inside one read, which the two
  // screen samples cannot see. Out of this model: a local herdr client resizing the pane on its own
  // and restoring it within one read.
  private resizeMark(paneId: string): ResizeMark {
    const resizes = this.resizesByPane.get(paneId);
    return { running: resizes?.running.size ?? 0, latestStart: resizes?.latestStart ?? 0 };
  }

  private noResizeSince(paneId: string, mark: ResizeMark): boolean {
    const now = this.resizeMark(paneId);
    return mark.running === 0 && now.running === 0 && now.latestStart === mark.latestStart;
  }

  /** The call's result, or undefined when it ran past the recent read's own deadline. */
  private async untilTail<T>(entry: PendingAction, tail: Deadline, call: () => Promise<T>): Promise<T | undefined> {
    try {
      return await call();
    } catch (error: unknown) {
      if (
        error instanceof HerdrDaemonClientError
        && error.kind === "deadline-exceeded"
        && tail.atMs < entry.deadline.atMs
      ) {
        return undefined;
      }
      throw error;
    }
  }

  private async paneScreen(entry: PendingAction, paneId: string, deadline: Deadline): Promise<PaneScreen> {
    const result = await this.requestDaemon(entry, "pane.get", { pane_id: paneId }, "pane_info", deadline);
    const pane = asOptionalRecord(result.pane);
    const rows = asOptionalRecord(pane?.scroll)?.viewport_rows;
    return {
      rows: typeof rows === "number" && Number.isInteger(rows) && rows > 0 ? rows : undefined,
      agent: typeof pane?.agent === "string" || asOptionalRecord(pane?.agent_session) !== undefined,
    };
  }

  private async readShellAlone(entry: PendingAction): Promise<boolean> {
    if (entry.request.action !== "pane.readiness") {
      throw new ActionRefusalError("internal", "pane.readiness received the wrong action");
    }
    try {
      const processResult = await this.requestDaemon(
        entry,
        "pane.process_info",
        { pane_id: entry.request.payload.paneId },
        "pane_process_info",
      );
      const paneId = entry.request.payload.paneId;
      if (this.unroutedGemini?.tracks(paneId, processResult.process_info)) await this.requireRoutedGemini(entry, paneId, processResult.process_info, true);
      return isShellAlone(asOptionalRecord(processResult.process_info));
    } catch (error: unknown) {
      if (error instanceof ActionRefusalError || error instanceof HerdrDaemonGenerationError
        || error instanceof HerdrDaemonClientError
        && ["admission-refused", "deadline-exceeded", "feed-unavailable", "version-mismatch"]
          .includes(error.kind)) {
        throw error;
      }
      this.onDiagnostic(
        `pane.readiness sample failed with ${errorClassName(error)}; treating it as not ready`,
      );
      return false;
    }
  }

  private waitForReadinessSample(entry: PendingAction, deadline = entry.deadline): Promise<void> {
    if (deadline.expired()) {
      return Promise.reject(readinessDeadlineExceeded());
    }
    const delayMs = Math.ceil(deadline.capWait(READINESS_SAMPLE_INTERVAL_MS));
    if (delayMs <= 0) {
      return Promise.reject(readinessDeadlineExceeded());
    }
    // Early timer callbacks must not use up the fixed samples before the shell's stable window.
    const sampleAtMs = this.clock() + delayMs;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let cancelTimer = (): void => undefined;
      const finish = (failure?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        cancelTimer();
        entry.readinessWaitCancel = undefined;
        if (deadline.expired()) {
          reject(readinessDeadlineExceeded());
          return;
        }
        if (failure === undefined) {
          resolve();
        } else {
          reject(failure);
        }
      };
      const waitForSample = (): void => {
        if (settled) return;
        const remainingMs = sampleAtMs - this.clock();
        if (remainingMs <= 0 || deadline.expired()) {
          finish();
          return;
        }
        try {
          cancelTimer = this.timer(waitForSample, Math.ceil(remainingMs));
        } catch (error: unknown) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      };
      entry.readinessWaitCancel = () => {
        if (settled) {
          return;
        }
        finish(new ActionRefusalError(
          "cancelled",
          "The action settled before the next shell sample",
        ));
      };
      waitForSample();
      if (entry.settled) {
        finish(new ActionRefusalError(
          "cancelled",
          "The action settled before the next shell sample",
        ));
      }
    });
  }

  private async executeDirectoryList(entry: PendingAction): Promise<DirectoryListActionResult> {
    const request = entry.request;
    if (request.action !== "directory.list") {
      throw new ActionRefusalError("internal", "directory.list received the wrong action");
    }
    const directoryListing = this.directoryListing;
    if (directoryListing === undefined || directoryListing.hasConfiguredRoot?.() !== true) {
      throw new ActionRefusalError(
        "no-root-configured",
        "directory.list has no configured root",
      );
    }
    this.assertRunnable(entry);
    const message: DirectoryListMessage = {
      type: "directory.list",
      requestId: request.requestId,
      nodeId: request.nodeId,
      relativePath: request.payload.relativePath,
    };
    const response = await directoryListing.list(message);
    if (response.type === "directory.listing" && "absolutePath" in response) {
      return {
        relativePath: response.relativePath,
        absolutePath: response.absolutePath,
        directories: response.directories.map((directory) => ({
          name: directory.name,
          relativePath: directory.relativePath,
        })),
        truncated: response.truncated,
      };
    }
    if (response.type === "error") {
      throw new ActionRefusalError(directoryErrorCode(response), response.message);
    }
    throw new HerdrDaemonClientError(
      "malformed-response",
      "directory.list returned an unsupported response",
    );
  }

  private async executeDirectoryResolve(entry: PendingAction): Promise<DirectoryResolveActionResult> {
    const request = entry.request;
    if (request.action !== "directory.resolve") {
      throw new ActionRefusalError("internal", "directory.resolve received the wrong action");
    }
    this.requireCopyAvailable(request.payload.path);
    return await this.resolveDirectory(entry, request.payload.path);
  }

  private async resolveDirectory(entry: PendingAction, path: string): Promise<DirectoryResolveActionResult> {
    const request = entry.request;
    const directoryResolver = this.directoryResolver;
    if (directoryResolver === undefined || directoryResolver.hasConfiguredRoot?.() !== true) {
      throw new ActionRefusalError("no-root-configured", "directory.resolve has no configured root");
    }
    this.assertRunnable(entry);
    const message: DirectoryResolveMessage = {
      type: "directory.resolve",
      requestId: request.requestId,
      nodeId: request.nodeId,
      path,
    };
    const response = await directoryResolver.resolve(message);
    if (response.type === "directory.resolved" && "absolutePath" in response && "relativePath" in response) {
      return { relativePath: response.relativePath, absolutePath: response.absolutePath };
    }
    if (response.type === "directory.resolved" && "reason" in response) {
      const refusalCode = response.reason === "outside_root"
        ? "path-outside-root"
        : response.reason === "not_found"
          ? "not-found"
          : response.reason === "not_directory"
            ? "not-directory"
            : "invalid-payload";
      throw new ActionRefusalError(refusalCode, `directory.resolve failed: ${response.reason}`);
    }
    if (response.type === "error") {
      throw new ActionRefusalError(directoryErrorCode(response), response.message);
    }
    throw new HerdrDaemonClientError("malformed-response", "directory.resolve returned an unsupported response");
  }

  private conflictsWithImagePrompt(entry: PendingAction, method: string, pane: unknown): boolean {
    if (MANAGED_LAUNCH_READS.has(method) || typeof pane !== "string") return false;
    const imagePrompt = this.imagePromptPanes.get(pane);
    return imagePrompt !== undefined && imagePrompt !== entry;
  }

  private daemonWriteConflict(entry: PendingAction, method: string, params: Readonly<Record<string, unknown>>): "busy" | "source-held" | undefined {
    const local = this.localResumes.get(entry.request.requestId)?.target;
    if ((method === "agent.start" || method === "pane.send_input") && local?.unasked === true) {
      const stored = this.identities?.peek?.();
      if (stored?.kind === "unreadable" || (stored?.kind === "ok" && sessionRecords(stored.records, local)
        .some(record => holdsHarnessRestart(record, local.switchId === record.switch?.id ? record.switch : undefined)))) return "source-held";
    }
    return !MANAGED_LAUNCH_READS.has(method) && this.conflictsWithManagedLaunch(entry, params) ? "busy" : undefined;
  }

  private async requestDaemon(
    entry: PendingAction,
    method: string,
    params: Readonly<Record<string, unknown>>,
    expectedResultType: string,
    deadline?: Deadline,
    hooks?: Readonly<{
      onWritten?: () => void;
      consumeAttempt?: (() => boolean) | undefined;
      admitProfile?: (() => boolean) | undefined;
      admitLaunch?: (() => string) | undefined;
      beforeWrite?: () => Promise<void>;
      requireGitHubLane?: boolean;
      /** A read the launch depends on, which leaves the action cancellable and unsent. */
      readOnly?: boolean;
      writeWithConnect?: boolean;
    }>,
  ): Promise<Readonly<Record<string, unknown>>> {
    this.assertRunnable(entry);
    let requestStartedAtMs: number | undefined;
    const daemonDeadline = deadline ?? (entry.request.action === "agent.prompt"
      ? Deadline.at(entry.deadline.atMs + (entry.request.lateReplyGraceMs ?? 0), this.clock)
      : entry.deadline);
    const options: DaemonRequestOptions = {
      expectedGeneration: entry.request.daemonGeneration,
      deadline: daemonDeadline,
      ...(hooks?.beforeWrite === undefined ? {} : { beforeWrite: hooks.beforeWrite }),
      ...(hooks?.writeWithConnect === true ? { writeWithConnect: true } : {}),
      admission: {
        admit: () => {
          const verdict = this.admit(entry);
          if (verdict.kind !== "ok") return verdict;
          const pane = params.pane_id ?? params.target;
          if (hooks?.readOnly !== true && this.conflictsWithImagePrompt(entry, method, pane)) return { kind: "busy" };
          try {
            const conflict = this.daemonWriteConflict(entry, method, params);
            if (conflict !== undefined) return { kind: conflict };
            // A plain terminal runs no agent, so neither the relay nor a bulk move holds it.
            const startsAgentPane = method === "workspace.create" && entry.request.action !== "terminal.open";
            if (startsAgentPane && this.startAttempts !== undefined && this.startAttempts.sourceHold() !== null) {
              return { kind: "source-held" };
            }
            if (hooks?.admitProfile?.() === false) return { kind: "profile-unverified" };
            if (entry.deadline.expired()) return { kind: "budget-expired" };
            if ((hooks?.requireGitHubLane === true || startsAgentPane) && entry.githubLaneNotNeeded !== true && this.githubLaneReady?.() === false) {
              return { kind: "daemon-refused" };
            }
            if (hooks?.consumeAttempt?.() === false) return { kind: "not-authorized" };
            if (entry.deadline.expired()) return { kind: "budget-expired" };
            const launchVerdict = hooks?.admitLaunch?.() ?? "ok";
            return { kind: launchVerdict === "ok" && entry.deadline.expired() ? "budget-expired" : launchVerdict };
          } catch (error: unknown) {
            if (entry.request.action === "agent.start") entry.startInternalFailure = redactedStartFailure(error);
            else this.onDiagnostic("Could not record attempt consumption", error);
            return { kind: "internal" };
          }
        },
      },
      onAdmitted: () => {
        hooks?.onWritten?.();
        if (hooks?.readOnly !== true) {
          entry.sent = true;
        }
        requestStartedAtMs = this.clock();
        entry.activeExecutionStartedAtMs = requestStartedAtMs;
      },
    };
    try {
      return await this.client.request(
        this.nodeId,
        method,
        params,
        expectedResultType,
        options,
      );
    } finally {
      if (requestStartedAtMs !== undefined) {
        entry.executionDurationMs += Math.max(0, this.clock() - requestStartedAtMs);
        if (entry.activeExecutionStartedAtMs === requestStartedAtMs) {
          entry.activeExecutionStartedAtMs = undefined;
        }
      }
    }
  }

  private admit(entry: PendingAction): Readonly<{ kind: string }> {
    if (entry.cancelled || entry.settled) {
      return { kind: "cancelled" };
    }
    if (entry.deadline.expired()) {
      return { kind: "budget-expired" };
    }
    if (!this.isCurrentLink(entry.link)) {
      return { kind: "stale-leg" };
    }
    if (FENCE_EXEMPT_ACTIONS.has(entry.request.action)) {
      return { kind: "ok" };
    }
    // Last, and with nothing awaited between here and the socket write: a pre-write admission
    // rather than a check a fence raise in flight can overtake.
    const fenceVerdict = this.fence?.admit(entry.request, entry.link);
    if (fenceVerdict !== undefined && fenceVerdict.kind !== "ok") {
      return fenceVerdict;
    }
    if (fenceVerdict !== undefined && !entry.sent) {
      entry.sidecarIncarnation = fenceVerdict.sidecarIncarnation;
    }
    return { kind: "ok" };
  }

  private conflictsWithManagedLaunch(entry: PendingAction, params: Readonly<Record<string, unknown>>): boolean {
    const pane = params.pane_id ?? params.target;
    const paneOwner = typeof pane === "string" ? this.managedLaunchPanes.get(pane) : undefined;
    const nameOwner = typeof params.name === "string" ? this.managedLaunchNames.get(params.name) : undefined;
    return (paneOwner !== undefined && paneOwner !== entry) || (nameOwner !== undefined && nameOwner !== entry);
  }

  private assertRunnable(entry: PendingAction): void {
    if (entry.cancelled || entry.settled) {
      throw new ActionRefusalError("cancelled", "action was cancelled before execution");
    }
    if (entry.deadline.expired()) {
      throw new ActionRefusalError("budget-expired", "action budget expired before execution");
    }
    if (!this.isCurrentLink(entry.link)) {
      throw new ActionRefusalError("stale-leg", "action link was replaced before execution");
    }
  }

  private settleOk(entry: PendingAction, result: ActionResult): void {
    this.settle(entry, {
      type: "connector.action.reply",
      requestId: entry.request.requestId,
      action: entry.request.action,
      outcome: "ok",
      result,
      ...this.replyTiming(entry),
    } as ConnectorActionReplyFrame);
  }

  private settleRefused(
    entry: PendingAction,
    code: UplinkRefusalCode,
    allowStaleLink = false,
    cause?: string,
    lastFolder?: string,
  ): void {
    const originalCode = code;
    const busy = entry.fallbackBusy;
    if (busy !== undefined && !entry.settled) {
      const authority = this.fence?.admit(entry.request, entry.link)?.kind;
      if (!this.isCurrentLink(entry.link)) code = "stale-leg";
      else if (authority !== undefined && authority !== "ok") code = refusalCodeForAdmission(authority);
      if (code === "budget-expired") code = "busy";
      if (!["stale-fence", "stale-leg", "stale-daemon-generation", "not-authorized", "internal"].includes(code)) {
        try {
          if (this.startAttempts?.sealFallbackWrite(busy, code) !== true) code = "not-authorized";
        } catch (error) {
          delete entry.startFailureDetail;
          entry.startInternalFailure = redactedStartFailure(error);
          code = "internal";
        }
      }
    }
    this.settle(entry, {
      type: "connector.action.reply",
      requestId: entry.request.requestId,
      action: entry.request.action,
      outcome: "refused",
      reason: this.actionRefusalReason(entry.request, entry.link, code, code === originalCode ? cause : undefined,
        code === originalCode ? lastFolder : undefined),
      ...this.replyTiming(entry),
    }, allowStaleLink);
  }

  private settleForExpiry(entry: PendingAction): void {
    entry.failureCause ??= "the action deadline passed";
    if (entry.request.action === "corpus.write" && this.corpusOperations.has(entry)) {
      if (entry.definiteCorpusReply === undefined) this.settleUnknown(entry, CORPUS_DEADLINE_CAUSE);
      else this.settleOk(entry, entry.definiteCorpusReply);
      return;
    }
    if (entry.sent) {
      entry.expiredAfterSend = true;
      this.settleUnknown(entry);
      return;
    }
    this.settleRefused(entry, "budget-expired");
  }

  private settleUnknown(entry: PendingAction, corpusCause?: string): void {
    if (entry.request.action === "agent.harness.end") {
      this.settleOk(entry, { kind: "wait", reason: "close-unconfirmed" });
      return;
    }
    if (entry.request.action === "corpus.write" && isCorpusOperationId(entry.request.payload.operationId)) {
      this.settleOk(entry, ambiguousCorpusWrite(entry.request.payload.operationId, corpusCause));
      return;
    }
    this.settle(entry, {
      type: "connector.action.reply",
      requestId: entry.request.requestId,
      action: entry.request.action,
      outcome: "unknown",
      ...this.replyTiming(entry),
    });
  }

  private sendLatePromptOk(entry: PendingAction, result: ActionResult): void {
    if (entry.request.action !== "agent.prompt" || entry.request.payload.requireIdleEmpty?.sessionCommand === true) {
      return;
    }
    const reply: ConnectorActionReplyFrame = {
      type: "connector.action.reply",
      requestId: entry.request.requestId,
      action: "agent.prompt",
      outcome: "ok",
      result: result as AcceptedActionResult,
      ...this.replyTiming(entry),
    };
    this.logPromptReply(entry.request, reply, this.promptSeen(entry));
    this.sendReply(entry.link, reply);
  }

  private replyTiming(entry: PendingAction): Readonly<{ executionDurationMs?: number }> {
    const activeDurationMs = entry.activeExecutionStartedAtMs === undefined
      ? 0
      : Math.max(0, this.clock() - entry.activeExecutionStartedAtMs);
    const executionDurationMs = entry.executionDurationMs + activeDurationMs;
    return executionDurationMs > 0 ? { executionDurationMs } : {};
  }

  private settleFailure(entry: PendingAction, error: unknown): void {
    entry.failureCause = failureCause(error);
    if (error instanceof ConfigPublicationError && error.outcome === "unconfirmed") {
      this.settleUnknown(entry);
      return;
    }
    if (entry.request.action === "agent.start") {
      if (error instanceof ManagedLaunchObservationError) entry.startFailureDetail = error.message;
      else if (error instanceof HerdrDaemonResponseError) {
        entry.startFailureDetail = loggableId(`HerdrDaemonResponseError:${error.daemonError.code}`);
      } else entry.startInternalFailure ??= redactedStartFailure(error);
    }
    if (error instanceof GeminiModelMismatchError) {
      this.settle(entry, {
        type: "connector.action.reply", requestId: entry.request.requestId, action: entry.request.action,
        outcome: "refused", reason: error.reason,
        ...this.replyTiming(entry),
      });
      return;
    }
    if ((error instanceof NodeVersionRefusalError || error instanceof CodexVersionRefusalError || error instanceof InputLineRefusalError) && !entry.sent) {
      this.settle(entry, {
        type: "connector.action.reply", requestId: entry.request.requestId, action: entry.request.action,
        outcome: "refused", reason: error.reason,
        ...this.replyTiming(entry),
      });
      return;
    }
    const disposition = failureDisposition(entry.request.action, error);
    if (disposition.kind === "expiry") {
      this.settleForExpiry(entry);
    } else if (disposition.kind === "refused") {
      this.settleRefused(entry, disposition.code, disposition.allowStaleLink, startRefusalCause(error),
        error instanceof RecordedFolderRefusalError ? error.lastFolder : undefined);
    } else if (entry.sent) {
      this.settleUnknown(entry);
    } else {
      this.settleRefused(entry, disposition.unsentCode, false, startRefusalCause(error));
    }
  }

  private settle(
    entry: PendingAction,
    reply: ConnectorActionReplyFrame,
    allowStaleLink = false,
  ): void {
    if (entry.settled) {
      return;
    }
    entry.settled = true;
    this.clearDeadline(entry);
    this.clearReadinessTimer(entry);
    entry.abort.abort();
    if (entry.fallbackBusy !== undefined) {
      this.deferFallbackReply(entry, reply, allowStaleLink);
      return;
    }
    if (entry.request.action === "corpus.write" && this.corpusOperations.has(entry)) {
      void this.settleCorpusReply(entry, reply, allowStaleLink);
      return;
    }
    this.finishReply(entry, reply, allowStaleLink);
  }

  private deferFallbackReply(entry: PendingAction, reply: ConnectorActionReplyFrame, allowStaleLink: boolean): void {
    const finish = () => {
      if (entry.finishAfterFallbackCleanup === undefined) return;
      entry.finishAfterFallbackCleanup = undefined;
      this.clearDeadline(entry);
      if (this.accepting) this.finishReply(entry, reply, allowStaleLink);
    };
    entry.finishAfterFallbackCleanup = finish;
    const remaining = Math.max(0, Math.floor(entry.deadline.remainingMs() - LAUNCH_ROUTE_REPLY_RESERVE_MS));
    entry.deadlineTimer = this.timer(finish, remaining);
  }

  private async settleCorpusReply(entry: PendingAction, reply: ConnectorActionReplyFrame, allowStaleLink: boolean): Promise<void> {
    const operation = this.corpusOperations.get(entry);
    if (operation === undefined) throw new Error("corpus reservation is missing");
    let begun: Awaited<typeof operation.reservation>;
    try {
      begun = await operation.reservation;
    } catch (error: unknown) {
      this.onDiagnostic("corpus operation reservation failed", error);
      this.finishReply(entry, reply, allowStaleLink);
      return;
    }
    let finalReply = reply;
    try {
      if (begun.kind === "winner") {
        const outcome: RoutedWriteSettlement = reply.outcome === "ok"
          ? {outcome: "ok", result: reply.result as CorpusWriteActionResult}
          : reply.outcome === "refused" ? {outcome: "refused", code: reply.reason.code}
          : {outcome: "ok", result: ambiguousCorpusWrite(operation.operationId)};
        const recorded = await this.corpusWriteResults.settle(operation.operationId, operation.scope, outcome);
        finalReply = this.corpusRecordedReply(entry, recorded);
      }
    } catch (error: unknown) {
      this.onDiagnostic("corpus operation settlement failed", error);
      finalReply = this.corpusRecordedReply(entry, {outcome: "ok", result: ambiguousCorpusWrite(operation.operationId)});
    }
    this.finishReply(entry, finalReply, allowStaleLink);
  }

  private corpusRecordedReply(entry: PendingAction, recorded: RoutedWriteSettlement): ConnectorActionReplyFrame {
    const common = {type: "connector.action.reply" as const, requestId: entry.request.requestId, action: "corpus.write" as const, ...this.replyTiming(entry)};
    return recorded.outcome === "ok" ? {...common, outcome: "ok", result: recorded.result}
      : {...common, outcome: "refused", reason: codeOnlyRefusalReason(recorded.code)};
  }

  private finishReply(entry: PendingAction, reply: ConnectorActionReplyFrame, allowStaleLink: boolean): void {
    if (this.pending.get(entry.request.requestId) === entry) {
      this.pending.delete(entry.request.requestId);
    }
    this.pruneReplacedLegs();
    this.fence?.outstandingChanged();
    this.logResizeReply(entry.request, reply, this.clock() - entry.receivedAtMs);
    this.logVisibleReadReply(entry.request, reply, entry.failureCause, this.clock() - entry.receivedAtMs);
    this.logRecentReadReply(entry, reply, this.clock() - entry.receivedAtMs);
    this.logPromptReply(entry.request, reply, this.promptSeen(entry));
    this.logStartReply(entry, reply);
    this.sendReply(entry.link, reply, allowStaleLink);
  }

  private logStartReply(entry: PendingAction, reply: ConnectorActionReplyFrame): void {
    if (entry.request.action !== "agent.start" || reply.outcome === "ok") return;
    const internal = reply.outcome === "refused" && reply.reason.code === "internal";
    if (internal || reply.outcome === "unknown" || entry.startFailureDetail !== undefined) {
      const outcome = `outcome=${reply.outcome}${"reason" in reply ? `:${reply.reason.code}` : ""}`;
      const cause = entry.startFailureDetail ?? (internal ? entry.startInternalFailure : undefined)
        ?? loggableId(entry.failureCause?.split(" ", 1)[0] ?? "none");
      this.logStartDiagnostic(entry.request.requestId, "settled", `sent=${entry.sent} ${outcome} cause=${cause}`);
    }
  }

  private logStartDiagnostic(requestId: string, stage: "sampling" | "settled", detail: string): void {
    try {
      this.onDiagnostic(`agent.start ${stage} request=${loggableId(requestId)} ${detail}`);
    } catch {
      // A log sink failure must not change the launch outcome.
    }
  }

  private promptSeen(entry: PendingAction) {
    return {
      composer: entry.composerReading,
      reads: entry.composerReads,
      // The full cause quotes the error message, which can carry daemon text; keep its class and code.
      cause: entry.failureCause?.split(" ", 1)[0],
      sent: entry.sent,
      elapsedMs: this.clock() - entry.receivedAtMs,
      remainingMs: entry.deadline.remainingMs(),
    };
  }

  // One line per agent.prompt outcome, so a prompt that never reached herdr still names its refusal.
  private logPromptReply(
    request: ConnectorActionRequestFrame,
    reply: ConnectorActionReplyFrame,
    seen: Readonly<{ composer: string | undefined; reads: number; cause: string | undefined; sent: boolean; elapsedMs: number; remainingMs: number }>,
  ): void {
    if (request.action !== "agent.prompt") {
      return;
    }
    const guard = seen.composer ?? (request.payload.composerGuard === true || request.payload.requireIdleEmpty !== undefined
      || request.payload.requireFailedTurn !== undefined ? "not-reached" : "unguarded");
    const submission = reply.outcome === "ok" ? asOptionalRecord(reply.result)?.submission : undefined;
    const submissionLabel = submission === "confirmed" ? "submitted"
      : submission === "held" ? "still-in-box" : submission === "unconfirmed" ? "unconfirmed" : "not-checked";
    const verdict = `outcome=${reply.outcome}${"reason" in reply ? `:${reply.reason.code}` : ""}`;
    // A failing log sink never stops the reply it describes.
    try {
      this.onDiagnostic(
        `${this.wallClock().toISOString()} agent.prompt settled request=${loggableId(request.requestId)} pane=${loggableId(request.payload.paneId)} submission=${submissionLabel} guard=${guard} reads=${String(seen.reads)} ${verdict} `
          + `cause=${loggableId(seen.cause ?? "none")} sent=${String(seen.sent)} elapsedMs=${String(Math.max(0, Math.round(seen.elapsedMs)))} `
          + `remainingMs=${String(Math.max(0, Math.round(seen.remainingMs)))} budgetMs=${String(request.budgetMs)}`,
      );
    } catch {
      // Diagnostics are best effort.
    }
  }

  // One wall-clock-stamped line per visible read, so a refused screen read behind an unknown input
  // state shows its refusal code.
  private logVisibleReadReply(
    request: ConnectorActionRequestFrame,
    reply: ConnectorActionReplyFrame,
    cause: string | undefined,
    elapsedMs: number,
  ): void {
    if (request.action !== "pane.read" || request.payload.source !== "visible") {
      return;
    }
    const verdict = reply.outcome === "ok"
      ? "outcome=ok"
      : `outcome=${reply.outcome}${"reason" in reply ? `:${reply.reason.code}` : ""} cause=${loggableId(cause?.split(" ", 1)[0] ?? "none")}`;
    // A failing log sink never stops the reply it describes.
    try {
      this.onDiagnostic(
        `${this.wallClock().toISOString()} pane.read settled pane=${loggableId(request.payload.paneId)} source=visible `
          + `request=${loggableId(request.requestId)} ${verdict} elapsedMs=${String(Math.max(0, Math.round(elapsedMs)))} `
          + `budgetMs=${String(request.budgetMs)}`,
      );
    } catch {
      // Diagnostics are best effort.
    }
  }

  // One wall-clock-stamped line per recent read that did not fill its request in one read, so an
  // operator can see why the history view showed what it did; the input observer's polls fill theirs.
  private logRecentReadReply(entry: PendingAction, reply: ConnectorActionReplyFrame, elapsedMs: number): void {
    const request = entry.request;
    if (request.action !== "pane.read" || request.payload.source !== "recent") {
      return;
    }
    const result = reply.outcome === "ok" ? reply.result as PaneReadActionResult : undefined;
    if (result?.coverage === "limit-reached" && entry.recentReads === 1) {
      return;
    }
    const verdict = result === undefined
      ? `outcome=${reply.outcome}${"reason" in reply ? `:${reply.reason.code}` : ""} cause=${entry.failureCause ?? "none"}`
      : `outcome=ok coverage=${result.coverage ?? "none"}`;
    this.onDiagnostic(
      `${this.wallClock().toISOString()} pane.read settled pane=${request.payload.paneId} source=recent ` +
        `lines=${request.payload.lines} ${verdict} reads=${entry.recentReads} ` +
        `elapsedMs=${Math.max(0, Math.round(elapsedMs))} budgetMs=${request.budgetMs}`,
    );
  }

  // One wall-clock-stamped line per resize verdict, because connector.log carries no timestamps.
  private logResizeReply(
    request: ConnectorActionRequestFrame,
    reply: ConnectorActionReplyFrame,
    elapsedMs: number,
  ): void {
    if (request.action !== "pane.resize") {
      return;
    }
    const { paneId, columns, rows } = request.payload;
    const result = reply.outcome === "ok"
      ? reply.result as PaneResizeActionResult
      : undefined;
    const kind = result === undefined
      ? `${reply.outcome}:${"reason" in reply ? reply.reason.code : "none"}`
      : result.outcome ?? "applied";
    const settledGeometry = result === undefined ? "none" : `${result.columns}x${result.rows}`;
    this.onDiagnostic(
      `${this.wallClock().toISOString()} pane.resize ${result === undefined ? "refused" : "settled"} ` +
        `pane=${paneId} requested=${columns}x${rows} settled=${settledGeometry} kind=${kind} ` +
        `elapsedMs=${Math.max(0, Math.round(elapsedMs))}`,
    );
  }

  private rememberRequestId(link: ActionControlLink, requestId: string): void {
    const existingRequestIds = this.seenRequestIds.get(link);
    const requestIds = existingRequestIds ?? new Set<string>();
    this.seenRequestIds.set(link, requestIds);
    requestIds.add(requestId);
    this.evictRequestIdsIfNeeded(requestIds);
  }

  private evictRequestIdsIfNeeded(requestIds: Set<string>): void {
    if (requestIds.size <= MAX_SEEN_REQUEST_IDS_PER_LEG) {
      return;
    }
    const oldestRequestId = requestIds.values().next().value;
    if (oldestRequestId === undefined) {
      return;
    }
    requestIds.delete(oldestRequestId);
    this.recordReplayEviction(requestIds);
  }

  private recordReplayEviction(requestIds: Set<string>): void {
    const nowMs = this.clock();
    const batch = this.replayEvictions.get(requestIds);
    if (batch === undefined) {
      this.replayEvictions.set(requestIds, { startedAtMs: nowMs, count: 1 });
      return;
    }
    batch.count += 1;
    if (nowMs - batch.startedAtMs < REPLAY_EVICTION_LOG_INTERVAL_MS) {
      return;
    }
    const count = batch.count;
    batch.startedAtMs = nowMs;
    batch.count = 0;
    this.onDiagnostic(
      `action replay horizon dropped ${count} oldest request id${count === 1 ? "" : "s"} for one control leg`,
    );
  }

  private pruneReplacedLegs(): void {
    for (const link of this.seenRequestIds.keys()) {
      if (this.isCurrentLink(link) || this.hasPendingForLink(link)) {
        continue;
      }
      this.seenRequestIds.delete(link);
    }
  }

  private hasPendingForLink(link: ActionControlLink): boolean {
    return [...this.pending.values()].some((entry) => entry.link === link);
  }

  // A transcript read writes nothing, so a raise neither waits for it nor refuses it (CAI-2205).
  private hasEntryBelow(fence: number): boolean {
    return [...this.pending.values()].some((entry) =>
      !FENCE_EXEMPT_ACTIONS.has(entry.request.action) && entry.request.fence < fence,
    );
  }

  private hasEntryFromPreviousIncarnation(incarnation: string): boolean {
    return [...this.pending.values()].some((entry) =>
      entry.sent && !FENCE_EXEMPT_ACTIONS.has(entry.request.action) && entry.sidecarIncarnation !== incarnation,
    );
  }

  private refuseUnissued(fence: number, kind: FenceRefusalKind): number {
    let refused = 0;
    for (const entry of [...this.pending.values()]) {
      if (entry.settled || entry.sent || entry.request.fence >= fence) {
        continue;
      }
      if (kind === "stale-fence" && FENCE_EXEMPT_ACTIONS.has(entry.request.action)) {
        continue;
      }
      entry.cancelled = true;
      this.settleRefused(entry, kind);
      refused += 1;
    }
    return refused;
  }

  private sendRefused(
    request: ConnectorActionRequestFrame,
    link: ActionControlLink,
    code: UplinkRefusalCode,
    allowStaleLink = false,
  ): void {
    const reply: ConnectorActionReplyFrame = {
      type: "connector.action.reply",
      requestId: request.requestId,
      action: request.action,
      outcome: "refused",
      reason: this.actionRefusalReason(request, link, code),
    };
    this.logResizeReply(request, reply, 0);
    this.logVisibleReadReply(request, reply, undefined, 0);
    this.logPromptReply(request, reply, intakeSeen(request));
    this.sendReply(link, reply, allowStaleLink);
  }

  private actionRefusalReason(request: ConnectorActionRequestFrame, link: ActionControlLink, code: UplinkRefusalCode, detail?: string,
    lastFolder?: string) {
    if (code === "mcp-list-unavailable" && !this.localResumes.has(request.requestId)
      && !this.isAdmittedLink?.(link)) {
      code = "invalid-payload";
      detail = undefined;
    }
    const reason = codeOnlyRefusalReason(code);
    if (request.action === "gateway.key.issue" && code === "gateway-update-open") return { code, cause: gatewayMoveOpen("gemini").message };
    // Every sidecar that knows the action reads its words.
    if (request.action === "agent.switch" || request.action === "agent.forget" || request.action === "agent.harness.end") {
      const words = detail !== undefined && isStartRefusalCause(detail) ? detail : undefined;
      return words === undefined ? reason : { ...reason, cause: words };
    }
    if (request.action !== "agent.start") return fixedCopyRefusal(request.action, reason, detail);
    const fixedCause = detail !== undefined && isStartRefusalCause(detail) ? detail : undefined;
    const cause = fixedCause ?? (code === "daemon-refused" ? "Herdr refused the launch."
      : code === "gateway-unreachable" ? GATEWAY_UNAVAILABLE_CAUSE : reason.code);
    const startReason = { ...reason, cause };
    this.onDiagnostic(`agent.start refused: ${JSON.stringify(startReason)}`);
    const sent = this.localResumes.has(request.requestId) || this.supportsStartRefusalCause?.(link) === true ? startReason : reason;
    // Added after the log line, which never holds a path.
    return lastFolder === undefined ? sent : { ...sent, code: "session-not-found" as const, lastFolder };
  }

  private sendUnsupported(request: ConnectorActionRequestFrame, link: ActionControlLink): void {
    const reply: ConnectorActionReplyFrame = {
      type: "connector.action.reply",
      requestId: request.requestId,
      action: request.action,
      outcome: "unsupported",
      reason: this.actionRefusalReason(request, link, "unsupported-action"),
    };
    this.logResizeReply(request, reply, 0);
    this.logPromptReply(request, reply, intakeSeen(request));
    this.sendReply(link, reply);
  }

  private finishLocalResume(reply: ConnectorActionReplyFrame): boolean {
    const local = this.localResumes.get(reply.requestId);
    if (local === undefined) return false;
    local.reply(reply);
    return true;
  }

  private sendReply(
    link: ActionControlLink,
    reply: ConnectorActionReplyFrame,
    allowStaleLink = false,
  ): void {
    if (this.finishLocalResume(reply)) return;
    if (isClosedLink(link)) {
      this.onDiagnostic(`dropping action reply for ${reply.requestId}: the originating link is closed`);
      return;
    }
    if (!allowStaleLink && !this.isCurrentLink(link)) {
      this.onDiagnostic(`dropping action reply for ${reply.requestId}: the originating link is stale`);
      return;
    }
    try {
      link.send(serializeFrame(reply));
    } catch (error: unknown) {
      this.onDiagnostic(`could not send action reply for ${reply.requestId}`, error);
    }
  }

  private armDeadline(entry: PendingAction): void {
    this.clearDeadline(entry);
    const delayMs = Math.max(0, Math.ceil(entry.deadline.remainingMs()));
    entry.deadlineTimer = this.timer(() => {
      entry.deadlineTimer = undefined;
      if (entry.settled) {
        return;
      }
      if (entry.deadline.expired()) {
        this.settleForExpiry(entry);
        return;
      }
      this.armDeadline(entry);
    }, delayMs);
  }

  private clearDeadline(entry: PendingAction): void {
    if (entry.deadlineTimer !== undefined) {
      entry.deadlineTimer();
      entry.deadlineTimer = undefined;
    }
  }

  private clearReadinessTimer(entry: PendingAction): void {
    if (entry.readinessWaitCancel !== undefined) {
      entry.readinessWaitCancel();
    }
  }
}

function harnessEndTree(tree: Extract<ProcessCapture, { status: "observed" }>, target: ProcessIdentity) {
  const root = tree.processes.find(member => member.pid === target.pid);
  if (root?.identity.kind !== "valid" || root.identity.startedAtMs !== target.startedAtMs) return undefined;
  const included = new Set(processSubtree(target.pid, new Map(tree.processes.map(member => [member.pid, member.parentPid]))));
  return { ...tree, processes: tree.processes.filter(member => included.has(member.pid)) };
}

function harnessEndChildren(tree: Extract<ProcessCapture, { status: "observed" }> | undefined, rootPid: number): SavedHarnessEnd["children"] {
  if (tree === undefined) return null;
  const observed = new Map(tree.processes.flatMap(member => member.identity.kind === "valid"
    ? [[member.pid, member.identity] as const] : []));
  const births = new Map([...observed].map(([pid, identity]) => [pid, identity.startedAtMs]));
  const proved = membersStillRunning(tree, births, rootPid);
  if (proved.length !== tree.processes.length) return null;
  return proved.filter(member => member.pid !== rootPid).map(member => ({
    ...member, kind: harnessChildSchema.shape.kind.safeParse(observed.get(member.pid)!.basename).data ?? "process",
  }));
}

function wireCapture(capture: ProcessCapture, sampledAt: string): PaneProcessesActionResult {
  if (capture.status === "unobserved") {
    return { status: "unobserved", sampledAt, reason: capture.reason, diagnostic: capture.diagnostic };
  }
  return {
    status: "observed",
    sampledAt,
    shellPid: capture.shellPid,
    agent: capture.agent,
    processes: capture.processes.map((member) => ({
      pid: member.pid,
      parentPid: member.parentPid,
      ...(member.foregroundName === undefined ? {} : { foregroundName: member.foregroundName }),
      identity: member.identity.kind === "valid"
        ? {
            kind: "valid",
            startedAtMs: member.identity.startedAtMs,
            ...(member.identity.state === undefined ? {} : { state: member.identity.state }),
            basename: member.identity.basename,
          }
        : {
            kind: "unread",
            reason: member.identity.reason,
            ...(member.identity.basename === undefined ? {} : { basename: member.identity.basename }),
          },
      label: member.label,
    })),
  };
}

/** One answer per requested pid; two rows claiming one pid decide nothing, so it reads unread. */
function reReadRow(pid: number, rows: readonly ProcessTableRow[]): ReReadProcessRow {
  const matches = rows.filter((row) => row.pid === pid);
  if (matches.length === 0) {
    return { pid, kind: "absent" };
  }
  const [row] = matches;
  if (matches.length > 1 || row === undefined) {
    return { pid, kind: "unread", reason: "the table holds this pid more than once" };
  }
  if (row.kind === "unread") {
    return { pid, kind: "unread", reason: row.reason };
  }
  return {
    pid,
    kind: "valid",
    parentPid: row.parentPid,
    startedAtMs: row.startedAtMs,
    ...(row.state === undefined ? {} : { state: row.state }),
    basename: row.basename,
  };
}

/** The contract checked type, sizes and encoding at receive, so each decode here is bounded. */
function decodedPromptImages(attachments: readonly Readonly<{ data: string }>[]): PromptImage[] {
  return attachments.map((attachment) => {
    const bytes = Buffer.from(attachment.data, "base64");
    const imageType = promptImageTypeOf(bytes);
    if (imageType === undefined) {
      throw new ActionRefusalError("invalid-payload", "a prompt image is neither PNG nor JPEG");
    }
    return { bytes, imageType };
  });
}

function invalidPayloadCode(request: ConnectorActionRequestFrame): UplinkRefusalCode | undefined {
  if (request.action === "agent.prompt") {
    const { attachments, requireIdleComposer, requireIdleEmpty, requireFailedTurn } = request.payload;
    if (requireIdleComposer !== undefined && (requireIdleComposer !== true || !hasOnlyIdleComposerPromptFields(request.payload))) return "invalid-payload";
    // A retry is one plain text write, and any other field would be dropped unread.
    if (requireFailedTurn !== undefined && Object.keys(request.payload).some((field) => !RETRY_PROMPT_FIELDS.has(field))) return "invalid-payload";
    if (isStrictSend(requireIdleEmpty) && attachments !== undefined) return "invalid-payload";
    return attachments !== undefined && checkEncodedPromptAttachments(attachments) !== undefined
      ? "invalid-payload"
      : undefined;
  }
  return undefined;
}

function failureDisposition(action: UplinkActionName, error: unknown): FailureDisposition {
  if (action === "agent.parent.set" && error instanceof ParentLinksWriteError) {
    return { kind: "refused", code: "parent-write-failed", allowStaleLink: false };
  }
  if (error instanceof ActionRefusalError) {
    return {
      kind: "refused",
      code: error.code,
      allowStaleLink: error.code === "stale-leg",
    };
  }
  if (error instanceof HerdrDaemonResponseError) {
    if (action === "agent.prompt" && isPreEffectAgentNotFound(error)) {
      return { kind: "refused", code: "not-found", allowStaleLink: false };
    }
    const refusalCode = DAEMON_NO_EFFECT_REFUSALS[action].get(error.daemonError.code);
    if (refusalCode !== undefined) {
      return { kind: "refused", code: refusalCode, allowStaleLink: false };
    }
    return { kind: "sent-dependent", unsentCode: "daemon-refused" };
  }
  if (error instanceof HerdrDaemonGenerationError) {
    return { kind: "refused", code: "stale-daemon-generation", allowStaleLink: false };
  }
  if (!(error instanceof HerdrDaemonClientError)) {
    return { kind: "sent-dependent", unsentCode: "internal" };
  }
  if (error.kind === "admission-refused") {
    const admissionCode = refusalCodeFromAdmission(error);
    if (admissionCode !== undefined) {
      return {
        kind: "refused",
        code: admissionCode,
        allowStaleLink: admissionCode === "stale-leg",
      };
    }
  }
  if (error.kind === "deadline-exceeded") {
    return { kind: "expiry" };
  }
  if (error.kind === "feed-unavailable") {
    return { kind: "sent-dependent", unsentCode: "not-connected" };
  }
  if (error.kind === "transport") {
    return { kind: "sent-dependent", unsentCode: "transport-failed" };
  }
  return {
    kind: "sent-dependent",
    unsentCode: error.kind === "foreign-node" ? "not-authorized" : "internal",
  };
}

// The daemon's own reply to the start request, naming a refusal it makes before starting anything.
type GitHubLaneDecision = { kind: "none"; worktree?: never }
  | { kind: "cairn"; worktree?: never }
  | { kind: "unreadable"; worktree: GitHubWorktree | undefined }
  | { kind: "recorded"; repo: string; worktree: GitHubWorktree };

// The lane's access comes from a second read of the checkout, so it has to agree with the first.
function requireSameRepository(expected: string | undefined, github: GitHubLaneDecision): void {
  if (expected === undefined || normalizeRepositoryKey(github.worktree?.repo ?? "") === expected) return;
  const cause = EXPECTED_REPOSITORY_REFUSALS.otherRepository;
  throw new ActionRefusalError("launch-precondition-failed", cause, cause);
}

function managedSessionId(payload: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"],
  agent: Readonly<Record<string, unknown>>, restoring: boolean): string | null {
  const listedSession = asOptionalRecord(agent.agent_session);
  const kind = supportedAgentKindFor(payload.kind);
  return (restoring || payload.attempt !== undefined) && kind !== undefined
    && listedSession?.agent === herdrAgentKindFor(kind)
    && listedSession.source === herdrSessionSourceFor(kind) && listedSession.kind === "id"
    && typeof listedSession.value === "string" && listedSession.value.trim().length > 0 ? listedSession.value : null;
}

function resumeNotice(local: LocalResumeAttempt): LocalResumeNotice | undefined {
  if (local.permissionNotice !== undefined) return local.permissionNotice;
  return local.settings === undefined ? "launch-settings-unavailable" : undefined;
}

/**
 * A conversation's record can outlive its agent, and another agent can open the conversation. So the
 * record must still be attached, in its launch terminal and this pane, with no later launch there.
 */
function ranInPane(record: AgentIdentityRecord, stored: AgentIdentityStoreRead | undefined, paneId: string,
  herdrSession: string | undefined): boolean {
  if (stored?.kind !== "ok") return false;
  const { attached, launchedAtMs, launchTerminalId, lastBoundTerminalId = launchTerminalId } = record;
  const pane = (other: AgentIdentityRecord) => other.lastBoundPaneId ?? other.launchPaneId;
  return record.herdrSession === herdrSession && attached !== undefined && launchedAtMs !== undefined
    && launchTerminalId !== undefined && lastBoundTerminalId === launchTerminalId && pane(record) === paneId
    && stored.records.every((other) => other.cairnAgentId === record.cairnAgentId || other.herdrSession !== herdrSession
      || other.launchPaneId !== paneId && pane(other) !== paneId
      || other.launchedAtMs !== undefined && other.launchedAtMs < launchedAtMs);
}

function sessionRecords(records: readonly AgentIdentityRecord[], target: ResumeTarget): AgentIdentityRecord[] {
  return records.filter(record => record.agentKind === target.kind && record.tuple.agent === herdrAgentKindFor(target.kind)
    && record.tuple.kind === "id" && record.tuple.source === herdrSessionSourceFor(target.kind)
    && providerTupleValue(record.tuple) === target.sessionId);
}

/** An upgrade's record counts only if the upgrade matched it: another one may describe an earlier launch. */
function currentLaunchAtMs(upgrade: LocalResumeAttempt | undefined, record: AgentIdentityRecord | undefined): number | undefined {
  const launch = upgrade === undefined ? record : upgrade.priorLaunch;
  return upgrade?.target.priorProcess?.startedAtMs ?? launch?.launchProcess?.startedAtMs ?? launch?.launchedAtMs;
}

function resumedModelAndEffort(kind: ResumeTarget["kind"],
  sent: Readonly<{ model?: string; effort?: AgentEffortLevel; settingsAreFallback?: boolean }>,
  saved: SavedLaunchSettings | undefined, changed: SessionSettings & Readonly<{ newer: boolean }>): { model?: string; effort?: AgentEffortLevel; effortAuto?: boolean } {
  const typed = sent.settingsAreFallback === true ? {} : sent;
  // A change not known to be newer than the launch only fills an empty field.
  const newer: SessionSettings = changed.newer ? changed : {};
  const model = typed.model ?? newer.model ?? saved?.model ?? sent.model ?? changed.model;
  const chosen = typed.effort ?? newer.effort ?? saved?.effort
    ?? (saved?.effortAuto === true ? "auto" : sent.effort ?? changed.effort);
  const effort = chosen === "auto" ? undefined : chosen;
  if (kind === "gemini") return resumedGeminiLaunch(sent, model, saved?.effort);
  return { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }),
    ...(chosen === "auto" ? { effortAuto: true } : {}) };
}

/** A gemini name can carry its effort: it is split off only where the effort starts apart from the name. */
/** The receipt is saved again with what was learned after the launch, so a replay says what the reply said. */
function settleFinalStart(attempts: StartAttempts, attemptId: string, result: unknown): void {
  if (typeof result === "object" && result !== null && "sessionId" in result) attempts.settleStart(attemptId, result as AgentStartActionResult);
}

function startedRouteField(kind: string, route: Extract<LaunchRouteOutcome, { accepted: true }>): Pick<AgentStartActionResult, "route"> {
  if (kind === "muse") return { route: "gateway" };
  if (kind !== "gemini") return {};
  return { route: route.childEnv === undefined ? "own-login" : "gateway" };
}

function modelUncheckedField(result: Readonly<Record<string, unknown>>): Pick<AgentStartActionResult, "modelUnchecked"> {
  return result.modelUnchecked === true ? { modelUnchecked: true } : {};
}

/**
 * A one-time `claude` function for the command Herdr types next: only the agent goes to the folder, so the pane's shell
 * keeps its own and Herdr can restore the pane after that folder is removed. It acts for this session alone, so one left
 * by a failed start never moves another agent. A person's own alias or function named claude is left as it is.
 */
function startFolderLine(target: Readonly<{ startFolder?: string; sessionId: string }> | undefined): string {
  if (target?.startFolder === undefined) return "";
  const { startFolder: folder, sessionId } = target;
  const enter = `cd ${shellArguments([folder])} || echo 'Cairn: cannot enter that folder; starting here'`;
  const define = `claude() { unset -f claude; case " $* " in *${shellArguments([` ${sessionId} `])}*) (${enter}; exec claude "$@");; *) command claude "$@";; esac; }`;
  return `case "$(command -v claude)" in /*) eval ${shellArguments([define])};; *) echo 'Cairn: claude is an alias or function here; starting in this folder';; esac; `;
}

/** Refused before a session exists: the gateway would fail every turn of a model it lacks. */
function requireGatewayModel(asksGateway: boolean, flags: readonly string[]): string | undefined {
  const named = flags.indexOf("--model");
  if (!asksGateway || named === -1) return;
  const model = flags[named + 1];
  const served: readonly (string | undefined)[] = GEMINI_GATEWAY_MODELS;
  if (served.includes(model)) return model;
  throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["model-not-served"]);
}

function resumedGeminiLaunch(sent: Readonly<{ model?: string; effort?: AgentEffortLevel }>, model: string | undefined,
  savedEffort: AgentEffortLevel | undefined): { model?: string; effort?: AgentEffortLevel } {
  const named = parseGeminiModelAndEffort(model);
  const savedEffortFits = savedEffort !== "minimal" || named.model === GEMINI_HELIUM_MODEL;
  const apart = sent.effort ?? (!savedEffortFits || (sent.model !== undefined && named.effort !== undefined) ? undefined : savedEffort);
  const effort = apart ?? (geminiNamesEffort(named.model) ? named.effort : undefined);
  const launched = effort === undefined ? model : named.model ?? model;
  return { ...(launched === undefined ? {} : { model: launched }), ...(effort === undefined ? {} : { effort }) };
}

/** A model switch's start takes its pair as it is, and nothing from the record. */
function switchedStart({ model, effort }: ModelPair) {
  return { model, ...(effort === null ? {} : { effort }), settingsFinal: true as const };
}

/** Until a model switch's start is confirmed, the record keeps the pair it had. */
function recordedPayload(payload: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"],
  local: LocalResumeAttempt | undefined) {
  if (local?.target.launch === undefined) return payload;
  const rest = { ...payload } as { -readonly [Key in "model" | "effort"]?: (typeof payload)[Key] } & typeof payload;
  delete rest.model;
  delete rest.effort;
  const old = local.settings;
  return { ...rest, ...(old?.model === undefined ? {} : { model: old.model }), ...(old?.effort === undefined ? {} : { effort: old.effort }) };
}

function resumedLaunchReply({ resumeSessionId, model, effort }: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"]):
  Pick<AgentStartActionResult, "model" | "effort"> {
  if (resumeSessionId === undefined) return {};
  return { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) };
}

function resumeSettingsOf(payload: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"],
  agentRole: AgentRole | null | undefined): Omit<SavedLaunchSettings, "permissionMode"> {
  return { ...(payload.model === undefined ? {} : { model: payload.model }), ...(payload.effort === undefined ? {} : { effort: payload.effort }),
    ...(agentRole === undefined ? {} : { agentRole }) };
}

/** An upgrade resume replays model, effort and permission; its role comes from the store read, not the wire. */
function replayedSettings(settings: SavedLaunchSettings | undefined): Partial<Pick<SavedLaunchSettings, "model" | "effort" | "permissionMode">> {
  if (settings === undefined) return {};
  return { permissionMode: settings.permissionMode, ...(settings.model === undefined ? {} : { model: settings.model }),
    ...(settings.effort === undefined ? {} : { effort: settings.effort }) };
}

function withStartEnvironment(invocation: ClaudeInvocation, environment: AgentStartEnvironment): ClaudeInvocation {
  return { ...invocation, env: { ...invocation.env, ...environment } };
}

// Match local lane-start: roster IDs require a recorded or kept launch identity.
function verifiedCairnAgentId(payload: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"],
  identity: LaunchIdentity): string | undefined {
  if (identity.result.identity === "kept") return identity.result.cairnAgentId;
  return identity.result.identity === "recorded" ? payload.cairnAgentId : undefined;
}

function museTrustFlags(kind: string, trustSeeded: AgentStartActionResult["trustSeeded"]): readonly string[] {
  return kind === "muse" && trustSeeded === "seeded" ? ["--trust-workspace"] : [];
}

function managedStartReceipt(payload: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"],
  identity: LaunchIdentity, resumeSessionId: string | undefined, trustSeeded: AgentStartActionResult["trustSeeded"],
  repo: string | undefined): AttemptReceipt | undefined {
  const { paneId } = payload;
  const terminalId = payload.attempt?.terminalId;
  if (terminalId === undefined) return undefined;
  const expectedSessionId = resumeSessionId ?? identity.reportSession;
  const cairnAgentId = verifiedCairnAgentId(payload, identity);
  return {
    result: { agentId: terminalId, paneId, sessionId: null, ...identity.result,
      ...(trustSeeded === undefined ? {} : { trustSeeded }), ...repositoryField(repo) },
    ...(expectedSessionId === undefined ? {} : { expectedSessionId }),
    ...(cairnAgentId === undefined ? {} : { cairnAgentId }),
  };
}

// The unreadable decision's empty repo does not normalize, so only a recorded one reaches the wire.
function repositoryField(repo: string | undefined): Pick<AgentStartActionResult, "repository"> {
  const repository = repo === undefined ? undefined : normalizeRepositoryKey(repo);
  return repository === undefined ? {} : { repository };
}

function githubRepoForLaunch(decision: GitHubLaneDecision): string | undefined {
  if (decision.kind === "recorded") return decision.repo;
  return decision.kind === "unreadable" || decision.kind === "cairn" ? "" : undefined;
}

function isCanaryStart(payload: Extract<ConnectorActionRequestFrame, { action: "agent.start" }>["payload"], restoring: boolean,
  hostAttempt: unknown): boolean {
  return !restoring && payload.name === LANE_CANARY_NAME && payload.cairnAgentId === undefined
    && hostAttempt === undefined && payload.resumeSessionId === undefined;
}

type ResumeTarget = Readonly<{ kind: "claude" | "codex" | "muse" | "gemini"; sessionId: string }>;
type CheckedCodexLaunch = Readonly<{
  launch: CodexProfileLaunch;
  terminalId: string;
  claim(): () => void;
  resumeDigest?: string;
  binding?: NonNullable<ReturnType<StartAttempts["profileBinding"]>>;
}>;

const RESUME_REPLY_MARGIN_MS = 1_000;
const HERDR_MIN_READINESS_TIMEOUT_MS = 3_001;

/** Herdr's readiness wait (3,000 < ms <= 300,000) ends before the action does; a budget too short for it launches nothing. */
function resumeReadinessTimeoutMs(remainingMs: number): number {
  const timeoutMs = Math.floor(remainingMs) - RESUME_REPLY_MARGIN_MS;
  if (timeoutMs < HERDR_MIN_READINESS_TIMEOUT_MS) {
    throw new ActionRefusalError("budget-expired", "too little budget left for herdr's shortest readiness wait");
  }
  return Math.min(300_000, timeoutMs);
}

function geminiLaunchRefused(reason: StartRefusalCause): ActionRefusalError {
  return new ActionRefusalError("launch-precondition-failed", reason, reason);
}

async function verifyGeminiRoute(route: GeminiGatewayLaunchRoute): Promise<void> {
  await verifyGatewayRoute(route.verify);
}

function withCheckRule({ kind, name }: AgentStartActionPayload, flags: readonly string[], resume: ResumeTarget | undefined): readonly string[] {
  if (resume !== undefined) return flags;
  const allowed = geminiCheckFlags(kind, name, flags);
  if (!allowed.accepted) throw new ActionRefusalError("launch-precondition-failed", allowed.reason, allowed.reason);
  return allowed.flags;
}

/** The early route also answers for Muse; only Gemini's own, or a gateway launch, counts for the Gemini steps. */
function geminiStartOutcome<Route extends Readonly<{ childEnv?: unknown }>>(kind: string, early: Route | undefined): Route | undefined {
  return early?.childEnv === undefined && kind !== "gemini" ? undefined : early;
}

function museSwitchBudget(entry: PendingAction): number {
  const timeoutMs = Math.floor(entry.deadline.remainingMs());
  if (timeoutMs < 1 || entry.abort.signal.aborted) throw switchRefusal("process");
  return timeoutMs;
}

function museGatewayEndpoint(muse: MuseLaunch): string {
  const option = muse.flags.indexOf("--base-url");
  const endpoint = option < 0 ? undefined : muse.flags[option + 1];
  if (!endpoint || endpoint.startsWith("-")) throw geminiLaunchRefused(MUSE_GATEWAY_REFUSALS["route-missing"]);
  return endpoint;
}

/** Run before each write of a Muse start, a retry after a busy pane included. */
function museLaunchCheck(route: Extract<LaunchRouteOutcome, { accepted: true }>): (() => Promise<void>) | undefined {
  if (route.muse === undefined || route.verify === undefined) return undefined;
  const { verify } = route;
  return () => verifyGatewayRoute(verify);
}

/** Asked at the launch itself: the port or the key may have changed since the route was chosen. */
async function verifyGatewayRoute(verify: () => Promise<StartRefusalCause | undefined>): Promise<void> {
  const refusal = await verify();
  if (refusal !== undefined) throw geminiLaunchRefused(refusal);
}

function launchRouteRefusal(route: Extract<LaunchRouteOutcome, { accepted: false }>, restoring: boolean): ActionRefusalError {
  // Kept as the cause on every path: a saved switch doesn't count this refusal.
  if (route.reason === GATEWAYS_MOVING && route.code !== undefined) return new ActionRefusalError(route.code, GATEWAYS_MOVING, GATEWAYS_MOVING);
  if (restoring && route.code === "gateway-unreachable" && !route.geminiGateway) {
    const cause = route.gatewayFailure === "configuration" ? GATEWAY_CONFIGURATION_CAUSE : GATEWAY_UNAVAILABLE_CAUSE;
    return new ActionRefusalError(route.code, cause, cause);
  }
  return new ActionRefusalError(route.code ?? "invalid-payload", route.reason, route.startCause ?? route.reason);
}

function pinnedResumeRefusal(error: unknown, written: boolean): ActionRefusalError {
  // The launch's route check throws the refusal's reason.
  const moving = error instanceof Error && error.message === GATEWAYS_MOVING;
  const cause = moving ? GATEWAYS_MOVING : "Claude resume could not be verified.";
  return new ActionRefusalError(moving ? "gateway-unreachable" : written ? "daemon-refused" : "profile-unverified", cause, cause);
}

function readCodexSwitchScreen(screen: string): string {
  const { state } = readDeliveryScreen("codex", screen);
  if (state === "empty") return "ready";
  return state === "blocked" ? "question" : state;
}

function codexSpeedFlags(speed: CodexSpeed | undefined): readonly string[] {
  return speed === undefined ? [] : ["-c", `service_tier=${speed === "priority" ? "fast" : speed}`];
}

function resumedCodexSpeed(selected: CodexSpeed | undefined, saved: SavedLaunchSettings | undefined,
  changed: SessionSettings, launchedAtMs: number | undefined): CodexSpeed | undefined {
  return selected ?? (launchedAtMs === undefined ? undefined : changed.codexSpeed) ?? saved?.codexSpeed ?? changed.codexSpeed;
}

function lookRefusal(look: string): keyof typeof SWITCH_WORDS {
  if (look === "busy" || look === "question") return look;
  return look === "draft" || look === "queued" ? "draft" : "input";
}

function switchRefusal(words: keyof typeof SWITCH_WORDS): ActionRefusalError {
  return startRefusal(SWITCH_WORDS[words]);
}

// Only for such a switch does a missing route mean the machine's own login, never a route configured since its save.
function requireSavedOwnLogin(kind: string, ownLogin: true | undefined, switchRoute: ActionExecutorOptions["switchRoute"]): void {
  if (ownLogin === true && (kind === "claude" || kind === "codex")
    && switchRoute?.(kind).current?.route === "configured") throw switchRefusal("routeChanged");
}

// A paid key always runs through the gateway, whatever the switch was saved on.
function refuseManagedOwnLogin(local: LocalResume | undefined, account: LaunchAccount, selected: ManagedRoute | undefined): void {
  if (local?.ownLogin === true && account === null && selected !== undefined) throw switchRefusal("routeChanged");
}

// A revision is signed with a key each connector process makes anew, so a saved switch is held to the way in itself.
function sameWayIn(selected: ManagedRoute | undefined, saved: ManagedRoute): boolean {
  return selected?.label === saved.label && selected.native === saved.native;
}

// Without the argument, settings naming bypass override the default a person switched to.
function namedClaudeMode(local: LocalResumeAttempt | undefined): KeptClaudeMode | undefined {
  if (local?.target.keptMode !== undefined) return local.target.keptMode;
  return local?.target.sayDefaultMode === true || local?.choseDefault === true ? "default" : undefined;
}

function assertManagedRoute(selected: ManagedRoute | undefined, expected: ManagedRoute | undefined, savedSwitch = false): void {
  if (expected !== undefined && !(savedSwitch ? sameWayIn : sameManagedRoute)(selected, expected)) {
    if (expected.label === GEMINI_GATEWAY_ROUTE_LABEL) throw geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["route-changed"]);
    if (expected.label === "Muse gateway") throw geminiLaunchRefused(MUSE_GATEWAY_REFUSALS["route-changed"]);
    throw new ActionRefusalError("invalid-payload", "Launch route changed");
  }
}

function startRefusedWithoutEffect(error: unknown): boolean {
  return error instanceof HerdrDaemonResponseError && failureDisposition("agent.start", error).kind === "refused";
}

function launchMayHaveStarted(launch: LaunchProgress, error: unknown): boolean {
  return launch.written && !startRefusedWithoutEffect(error);
}

/** None, the same, or another one with no more than its first eight characters. */
function conversationKind(found: unknown, wanted: string): string {
  if (typeof found !== "string") return "none";
  return found === wanted ? "same" : `other ${found.slice(0, 8)}`;
}

function processExists(pid: number): boolean {
  try { return process.kill(pid, 0); }
  catch (error: unknown) {
    // Only "no such process" proves it gone; a refusal to signal still names a live one.
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

function scriptCliRefusalCode(admitted: boolean) {
  return admitted ? "agent-cli-resolved-to-script" : "invalid-payload";
}

function isStartBusy(error: unknown): boolean {
  return error instanceof HerdrDaemonResponseError && error.daemonError.code === "agent_pane_busy";
}

export function verifyCodexInvocation(profile: CodexProfileLaunch | undefined, route: readonly string[], flags: readonly string[], resume: ResumeTarget | undefined): void {
  if (profile !== undefined && JSON.stringify(profile.configArgs) !== JSON.stringify(route)) {
    throw new ActionRefusalError("profile-unverified", "Codex launch route changed.");
  }
  if (profile?.resumeFlags === undefined) return;
  const expected = ["--no-daemon", "resume", resume?.sessionId, ...flags];
  const saved = JSON.stringify(profile.resumeFlags);
  // A pin saved before plugins were turned off lacks that one pair; it still resumes, now with it.
  const [pluginsFlag, pluginsValue] = CODEX_PLUGINS_OFF_FLAGS;
  const at = expected.findIndex((flag, index) => flag === pluginsFlag && expected[index + 1] === pluginsValue);
  const withoutPlugins = at < 0 ? expected : [...expected.slice(0, at), ...expected.slice(at + 2)];
  if (saved !== JSON.stringify(expected) && saved !== JSON.stringify(withoutPlugins)) {
    throw new ActionRefusalError("profile-unverified", "Codex resume flags changed.");
  }
}

function isPreEffectAgentNotFound(error: HerdrDaemonResponseError): boolean {
  return error.daemonError.code === "agent_not_found"
    && /^agent target .+ not found$/u.test(error.daemonError.message);
}

/** The newest `cap` rows as a truncated reply, or undefined when the text is within the cap. */
function capToNewestRows(text: string, cap: number): PaneReadActionResult | undefined {
  // herdr was asked for at most the cap, so a longer reply is cut to the newest rows it holds.
  return paneReadRowCount(text) > cap ? { text: newestPaneReadRows(text, cap), truncated: true } : undefined;
}

function tallestKnownRows(samples: readonly (number | undefined)[]): number | undefined {
  const known = samples.filter((sample): sample is number => sample !== undefined);
  return known.length === 0 ? undefined : Math.max(...known);
}

// A read changes nothing, so running out of time is a refusal the sidecar can name, not unknown.
function recentReadBudgetExpired(paneId: string): ActionRefusalError {
  return new ActionRefusalError("budget-expired", `herdr did not answer the recent read of ${paneId} within its budget`);
}

/** The request ID arrives over the wire; anything not shaped like an ID could forge a line. */
function loggableId(value: string): string {
  return /^[A-Za-z0-9._:-]{1,128}$/u.test(value) ? value : "invalid";
}

function intakeSeen(request: ConnectorActionRequestFrame) {
  return { composer: undefined, reads: 0, cause: undefined, sent: false, elapsedMs: 0, remainingMs: request.budgetMs } as const;
}

function redactedStartFailure(error: unknown): string {
  const fields = [loggableId(errorClassName(error))];
  if (error instanceof Error) {
    for (const key of ["code", "syscall"]) {
      const value: unknown = Object.getOwnPropertyDescriptor(error, key)?.value;
      if (typeof value === "string") fields.push(`${key}=${loggableId(value)}`);
    }
  }
  return fields.join(" ");
}

function failureCause(error: unknown): string {
  const detail = error instanceof HerdrDaemonClientError
    ? `:${error.kind}`
    : error instanceof HerdrDaemonResponseError
      ? `:${error.daemonError.code}`
      : error instanceof ActionRefusalError ? `:${error.code}` : "";
  const message = error instanceof Error ? error.message : String(error);
  return `${errorClassName(error)}${detail} ${JSON.stringify(message)}`;
}

function fixedCopyRefusal(action: UplinkActionName, reason: UplinkRefusalReason, detail: string | undefined): UplinkRefusalReason {
  const cause = reason.code === "source-held" && (action === "directory.resolve" || action === "workspace.create")
    ? Object.values(LANE_COPY_REFUSALS).find(line => line === detail) : undefined;
  return cause === undefined ? reason : { code: "source-held", cause };
}

function startRefusalCause(error: unknown): string | undefined {
  if (error instanceof ActionRefusalError) return error.startCause;
  if (error instanceof HerdrDaemonResponseError) {
    return DAEMON_NO_EFFECT_REFUSALS["agent.start"].has(error.daemonError.code) ? error.daemonError.code : "Herdr refused the launch.";
  }
  if (error instanceof HerdrDaemonClientError && refusalCodeFromAdmission(error) === "daemon-refused") return GITHUB_LANE_UNAVAILABLE;
  return undefined;
}

function acknowledgedTerminal(result: Readonly<Record<string, unknown>>, paneId: string, terminalId?: string): string | undefined {
  const agent = requireRecord(result.agent, "agent.start agent");
  return agent.pane_id === paneId && (terminalId === undefined || agent.terminal_id === terminalId)
    ? requireString(agent, "terminal_id", "agent.start agent") : undefined;
}

function finishJournaledStartWrite(store: StartAttempts, requestId: string, retrying: boolean, sent: boolean, terminal: string | undefined): void {
  if (retrying && !sent) store.releaseFallbackWrite(requestId);
  else store.endLaunchWrite(requestId, sent, terminal);
}

function startWriteError(error: unknown): unknown {
  return error instanceof HerdrDaemonClientError && error.admissionVerdict?.kind === "source-held"
    ? new ActionRefusalError("source-held", "Source held for move") : error;
}

function startingMarkedProcess(info: unknown, marker: LaunchMarker): boolean {
  const argv = harnessArgv(info);
  return (argv?.[0] === "/bin/sh" && argv[1] === marker.script)
    || (argv?.[0] === "/usr/bin/env" && argv.includes(marker.link));
}

async function launcherInFront(info: unknown, launcher: PreparedManagedLauncher): Promise<boolean> {
  const { foregroundPid } = foregroundProcessSummary(info);
  return foregroundPid !== null && await launcher.ownerPid() === foregroundPid;
}

/** Windows: the starter writes its record just after agy appears. */
async function geminiRecordPending(marker: LaunchMarker, onDiagnostic: (message: string, error?: unknown) => void): Promise<boolean> {
  return marker.record !== undefined && await stat(marker.record).then(() => false, (error: NodeJS.ErrnoException) => {
    // A record that can't be looked at yet, as while a scanner holds it, is waited for too.
    if (error.code !== "ENOENT") onDiagnostic("Gemini launch record could not be read", error);
    return true;
  });
}

/** Windows: a launch is still on its way until its claim names a starter that has ended. */
async function windowsLaunchPending(launcher: PreparedManagedLauncher): Promise<boolean> {
  const owner = await launcher.ownerPid();
  return owner === undefined || isRunning(owner);
}

function sameLaunchProcess(first: ProcessIdentity | undefined, second: ProcessIdentity | undefined): boolean {
  return first !== undefined && second !== undefined && first.pid === second.pid && first.startedAtMs === second.startedAtMs;
}

function requireRecord(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HerdrDaemonClientError("malformed-response", `${context} was not an object`);
  }
  return value as Record<string, unknown>;
}

function requireString(record: Record<string, unknown>, key: string, context: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new HerdrDaemonClientError("malformed-response", `${context} had no ${key}`);
  }
  return value;
}

function requireText(record: Record<string, unknown>, key: string, context: string): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw new HerdrDaemonClientError("malformed-response", `${context} had no ${key}`);
  }
  return value;
}

type ClaudeOccupant = Readonly<{ paneId: string; sessionId: string; terminalId?: string }>;
class DeliveryKeyHoldError extends Error {}

type PromptDeliveryTarget = Readonly<{ kind: PromptDeliveryAgentKind; spec: PromptDeliverySpec; initialAgent: unknown;
  pathImage?: true; geminiSettingChecked?: boolean }>;

function needsGeminiQueueCheck(delivery: PromptDeliveryTarget, agent: unknown): boolean {
  return delivery.kind === "gemini" && delivery.pathImage === true && delivery.geminiSettingChecked !== true
    && asOptionalRecord(agent)?.agent_status === "working";
}

type DeliveryDraftStopReason = "aborted" | "deadline-exceeded";
type DeliveryDraftHold = Readonly<{
  kind: "wait" | "abort";
  reason: DeliveryDraftStopReason | AgyDraftMismatchReason | AgyUnclearReason
    | "occupant-changed" | "agent-blocked" | "screen-blocked" | "screen-empty" | "screen-unclear" | "herdr-error" | "queue-setting-changed";
  counts?: Readonly<{ visibleRowCount: number; hiddenAbove: number; hiddenBelow: number }>;
  herdrKind?: HerdrDaemonClientErrorKind | undefined;
}>;
type DeliveryDraftCheck = Readonly<{ kind: "ready" | "rest" }> | DeliveryDraftHold;

function deliveryDraftStopReason(entry: PendingAction, deadline: Deadline): DeliveryDraftStopReason | undefined {
  if (entry.abort.signal.aborted) return "aborted";
  return deadline.expired() ? "deadline-exceeded" : undefined;
}

function deliveryDraftHold(delivery: PromptDeliveryTarget, screen: string, text: string,
  imagePrompt: ClaudeImagePrompt | undefined, allowCodexPartialPaste: boolean): DeliveryDraftHold | undefined {
  const { kind, pathImage } = delivery;
  if (kind !== "gemini") {
    if (readDeliveryScreen(kind, screen).state === "blocked") return { kind: "abort", reason: "screen-blocked" };
    return promptStandsInLine(kind, screen, text, imagePrompt, { pathImage: pathImage === true, allowCodexPartialPaste }) === "held"
      ? undefined : { kind: "wait", reason: "screen-unclear" };
  }
  const agy = parseAgyScreen(screen);
  if (agy.kind === "blocked") return { kind: "abort", reason: "screen-blocked" };
  if (agy.kind === "unclear") return { kind: "wait", reason: agy.reason };
  if (agy.kind === "empty") return { kind: "wait", reason: "screen-empty" };
  const { draft } = agy;
  const match = matchAgyDraft(draft, text, { allowScrolledSuffix: true, boxWidth: agy.borderWidth, pathImage: pathImage === true });
  if (match.matched) return undefined;
  const counts = draft.kind === "scrolled"
    ? { visibleRowCount: draft.visibleRows.length, hiddenAbove: draft.hiddenAbove, hiddenBelow: draft.hiddenBelow }
    : { visibleRowCount: draft.rows.length, hiddenAbove: 0, hiddenBelow: 0 };
  return { kind: match.reason === "scrolled-up" ? "abort" : "wait", reason: match.reason, counts };
}

function isAgentAtRest(agent: unknown): boolean {
  const status = asOptionalRecord(agent)?.agent_status;
  return status === "idle" || status === "done";
}

function shouldVerifyPlainDeliveryFallback(
  verifyText: boolean,
  hasImages: boolean,
  verifySubmission: boolean | undefined,
  deliveryTarget: PromptDeliveryTarget | undefined,
): boolean {
  return !verifyText && !hasImages && verifySubmission === true && deliveryTarget === undefined;
}

function deliveryKindOfAgent(agent: unknown): "claude" | "codex" | "gemini" | undefined {
  const kind = asOptionalRecord(agent)?.agent;
  if (kind === "claude" || kind === "codex") return kind;
  return kind === "agy" ? "gemini" : undefined;
}

function sameDeliveryOccupant(expected: unknown, current: unknown): boolean {
  const first = asOptionalRecord(expected);
  const second = asOptionalRecord(current);
  if (first === undefined || second === undefined) return false;
  const kind = deliveryKindOfAgent(first);
  if (kind !== deliveryKindOfAgent(second)) return false;
  if (first.pane_id !== undefined && second.pane_id !== first.pane_id) return false;
  if (first.terminal_id !== undefined && second.terminal_id !== first.terminal_id) return false;
  const firstSession = asOptionalRecord(first.agent_session)?.value;
  const secondSession = asOptionalRecord(second.agent_session)?.value;
  if (kind === "gemini") return typeof firstSession === "string" && firstSession.trim() !== "" && secondSession === firstSession;
  return firstSession === undefined || secondSession === firstSession;
}

function parseJsonObject(raw: string, onParseError: (error: unknown) => void): Record<string, unknown> | undefined {
  try {
    return asOptionalRecord(JSON.parse(raw) as unknown);
  } catch (error: unknown) {
    onParseError(error);
    return undefined;
  }
}

function geminiQueuedMessagesVerdict(
  record: Record<string, unknown>,
): Readonly<{ ok: true }> | Readonly<{ ok: false; reason: string }> | undefined {
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    if (key !== "queuedMessages" && key !== "queuedMessageDeliveryStrategy" && !/queued.*message/iu.test(key)) continue;
    if (typeof value === "string" && /^(?:queue|QUEUED_MESSAGE_DELIVERY_STRATEGY_QUEUE)$/iu.test(value)) {
      return { ok: true };
    }
    return { ok: false, reason: "Gemini Queued Messages setting is not the default Queue mode" };
  }
  return undefined;
}

function promptImageOccupant(payload: PromptInputActionPayload, agent: unknown): ClaudeOccupant | undefined {
  const occupant = claudeOccupantOf(agent);
  if (payload.attachments !== undefined && payload.verifySubmission === true && occupant === undefined
    && classifyPaneAgent(agent) !== "other") {
    throw new ActionRefusalError("prompt-image-proof-unavailable", "Image submission proof unavailable");
  }
  return occupant;
}

/** A Claude Code agent with a known session; without one, nothing proves the pane still hosts it. */
function claudeOccupantOf(agent: unknown): ClaudeOccupant | undefined {
  const record = asOptionalRecord(agent);
  const sessionId = asOptionalRecord(record?.agent_session)?.value;
  const paneId = record?.pane_id;
  return record?.agent === "claude" && typeof sessionId === "string" && typeof paneId === "string"
    ? { paneId, sessionId, ...(typeof record.terminal_id === "string" ? { terminalId: record.terminal_id } : {}) }
    : undefined;
}

function sameClaudeOccupant(agent: unknown, occupant: ClaudeOccupant): boolean {
  const current = claudeOccupantOf(agent);
  return current?.paneId === occupant.paneId && current.sessionId === occupant.sessionId
    && (occupant.terminalId === undefined || asOptionalRecord(agent)?.terminal_id === occupant.terminalId);
}

function asOptionalRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function museSessionRefusal(error: unknown, kind: "muse" | "gemini" = "muse", gateway = false): ActionRefusalError {
  if (error instanceof ActionRefusalError) {
    return error;
  }
  if (error instanceof GeminiGatewayAcpRefusal) return geminiLaunchRefused(error.refusal);
  // On the gateway there is no Google sign-in to fix, and no failure leaves without its sentence.
  if (gateway) return geminiLaunchRefused(GEMINI_GATEWAY_REFUSALS["start-refused"]);
  // agy has no status command; its "Authentication required" reply to session/new is the signed-out answer.
  if (kind === "gemini" && error instanceof MuseSessionError && error.rpcCode === -32000) {
    return new ActionRefusalError("gemini-signed-out", "gemini is not signed in");
  }
  const reason = error instanceof MuseSessionError ? error.reason : "malformed-reply";
  // Category only: provider and child text never reach the log.
  const message = `${kind} session was not created: ${reason}`;
  if (reason === "deadline") {
    return new ActionRefusalError("budget-expired", message);
  }
  return new ActionRefusalError(reason === "cancelled" ? "cancelled" : "internal", message);
}

function codexThreadRefusal(error: unknown, admitted: boolean, deadline: Deadline): ActionRefusalError {
  if (error instanceof ActionRefusalError) {
    return error;
  }
  const reason = error instanceof CodexThreadError ? error.reason : "malformed-reply";
  if (error instanceof CodexThreadError && error.reason === "start-timeout" && !deadline.expired()) {
    return new ActionRefusalError("codex-app-server-start-timeout", error.message);
  }
  // Category only: provider and child text never reach the log.
  const message = `codex thread was not created: ${reason}`;
  if (reason === "executable-path-required" && admitted) {
    return new ActionRefusalError("codex-path-not-set", "Codex path not set on this machine");
  }
  if (reason === "deadline" || reason === "start-timeout") {
    return new ActionRefusalError("budget-expired", message);
  }
  return new ActionRefusalError(reason === "cancelled" ? "cancelled" : "internal", message);
}

/**
 * herdr keeps the report with the highest seq, and the Claude and Codex hooks later report in their
 * platform's unit: nanoseconds from the POSIX scripts, milliseconds from the Windows ones (CAI-2769, CAI-3227).
 */
export function herdrHookSequence(platform: NodeJS.Platform, nowMs: number): number {
  return platform === "win32" ? nowMs : nowMs * 1_000_000;
}

function optionalSessionId(
  agent: Record<string, unknown>,
  result: Readonly<Record<string, unknown>>,
): string | null {
  const value = Object.hasOwn(agent, "session_id") ? agent.session_id : result.session_id;
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new HerdrDaemonClientError(
      "malformed-response",
      "agent.start acknowledgement session_id must be text or null",
    );
  }
  return value;
}

function hasUsableSession(agent: Readonly<Record<string, unknown>>): boolean {
  const session = agent.agent_session;
  if (typeof session !== "object" || session === null || Array.isArray(session)) {
    return false;
  }
  const value = (session as Readonly<Record<string, unknown>>).value;
  return typeof value === "string" && value.trim().length > 0;
}

function isDaemonNotFound(error: unknown, expectedCode: string): boolean {
  return error instanceof HerdrDaemonResponseError && error.daemonError.code === expectedCode;
}

function readinessDeadlineExceeded(): HerdrDaemonClientError {
  return new HerdrDaemonClientError(
    "deadline-exceeded",
    "The action budget expired before the next shell sample",
  );
}

const CORPUS_DEADLINE_CAUSE = "The action deadline passed before the publisher replied";

/** A transport error's message can quote publisher output, so a stored cause names only its class. */
function safeErrorName(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  return /^[A-Za-z][A-Za-z0-9]{0,63}$/u.test(name) ? name : "Error";
}

function errorClassName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error;
}

function refusalCodeFromAdmission(error: HerdrDaemonClientError): UplinkRefusalCode | undefined {
  const kind = error.admissionVerdict?.kind;
  if (kind === "not-authorized" || kind === "profile-unverified" || kind === "source-held" || kind === "busy" || kind === "daemon-refused") return kind;
  if (kind === "stale-leg") {
    return "stale-leg";
  }
  // The fence's own two codes: a refusal that fell through to a generic one would tell the sidecar
  // the daemon answered, when nothing was written.
  if (kind === "stale-fence") {
    return "stale-fence";
  }
  if (kind === "stale-daemon-generation") {
    return "stale-daemon-generation";
  }
  if (kind === "budget-expired") {
    return "budget-expired";
  }
  if (kind === "cancelled") {
    return "cancelled";
  }
  return undefined;
}

function directoryErrorCode(response: Extract<ServerMessage, { type: "error" }>): UplinkRefusalCode {
  if (response.code === "path-outside-root") {
    return "path-outside-root";
  }
  if (response.code === "not-found" || response.code === "machine-not-local") {
    return "not-found";
  }
  return "internal";
}

function isShellAlone(processInfo: Record<string, unknown> | undefined): boolean {
  const shellPid = processInfo?.shell_pid;
  const foregroundProcesses = processInfo?.foreground_processes;
  if (typeof shellPid !== "number" || !Array.isArray(foregroundProcesses)) {
    return false;
  }
  if (processInfo?.foreground_process_group_id !== shellPid || foregroundProcesses.length !== 1) {
    return false;
  }
  return isShellProcess(foregroundProcesses[0], shellPid);
}

/** The restart list names another version only for a version that was read; anything else is tried again. */
function refuseUnreadVersion(reading: PaneCliReading | undefined): void {
  if (reading === undefined || (reading.kind === "file" && reading.version.kind !== "version")) {
    throw new ActionRefusalError("budget-expired", "Codex version was not read.");
  }
}

function codexPaneContext(reading: Extract<PaneCliReading, { kind: "file" }>) {
  const { cwd, home, cliHome, shellPath, sqliteHome } = reading;
  if (!home || !cliHome || !shellPath) return undefined;
  return { cwd, environment: { ...process.env, HOME: home, PATH: shellPath, CODEX_HOME: cliHome, CODEX_SQLITE_HOME: sqliteHome || undefined } };
}

function paneCliFamily(platform: NodeJS.Platform, processInfo: unknown) {
  const info = asOptionalRecord(processInfo);
  const foreground = info?.foreground_processes;
  const only = Array.isArray(foreground) && foreground.length === 1 ? asOptionalRecord(foreground[0]) : undefined;
  if (only?.pid === undefined || only.pid !== info?.shell_pid || typeof only.name !== "string") return undefined;
  return classifyPaneCliShell(platform, only.name);
}

function unrecognizedPaneCliShell(platform: NodeJS.Platform, processInfo: unknown): boolean {
  if (platform !== "win32") return foregroundShellVerdict(processInfo) === "not-qualified";
  const info = asOptionalRecord(processInfo);
  const foreground = info?.foreground_processes;
  const only = Array.isArray(foreground) && foreground.length === 1 ? asOptionalRecord(foreground[0]) : undefined;
  return only?.pid !== undefined && only.pid === info?.shell_pid && paneCliFamily(platform, processInfo) === undefined;
}

function codexProbeRefusalValue(reading: PaneCliReading | undefined): string {
  if (reading?.kind === "absent") return CODEX_VERSION_NONE;
  return reading?.kind === "file" && reading.version.kind === "version" ? reading.version.value : CODEX_VERSION_UNREADABLE;
}

function readPaneProbeFile(path: string, encoding: BufferEncoding): Promise<string> {
  return readFile(path, encoding).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
}

type PaneCliShell = WindowsPaneShell | Readonly<{ pid: number; name: string; kind: "posix" }>;

function idlePaneCliShell(platform: NodeJS.Platform, info: Record<string, unknown> | undefined): PaneCliShell | undefined {
  const pid = info?.shell_pid;
  const foreground = info?.foreground_processes;
  const only = Array.isArray(foreground) && foreground.length === 1 ? asOptionalRecord(foreground[0]) : undefined;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || only?.pid !== pid || typeof only.name !== "string") return undefined;
  const kind = classifyPaneCliShell(platform, only.name);
  if (kind === undefined || (kind === "posix" && info?.foreground_process_group_id !== pid)) return undefined;
  return { pid, name: only.name, kind };
}

type WindowsPaneShell = Readonly<{ pid: number; name: string; kind: "ps" | "cmd" }>;

function windowsPaneShell(info: Record<string, unknown> | undefined): WindowsPaneShell | undefined {
  const pid = info?.shell_pid;
  const foreground = info?.foreground_processes;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || !Array.isArray(foreground) || foreground.length !== 1) return;
  const first = asOptionalRecord(foreground[0]);
  if (first?.pid !== pid || typeof first.name !== "string") return;
  const name = programName(first.name);
  if (name === "cmd") return { pid, name, kind: "cmd" };
  if (name === "powershell" || name === "pwsh") return { pid, name, kind: "ps" };
  return undefined;
}

function hasNonShellForeground(processInfo: Record<string, unknown>): boolean {
  const foregroundProcesses = processInfo.foreground_processes;
  if (!Array.isArray(foregroundProcesses) || foregroundProcesses.length === 0) {
    return false;
  }
  return foregroundProcesses.some((foregroundProcess) =>
    !isShellProcess(foregroundProcess, processInfo.shell_pid));
}

function isShellProcess(foregroundProcess: unknown, shellPid: unknown): boolean {
  if (typeof foregroundProcess !== "object" || foregroundProcess === null
    || Array.isArray(foregroundProcess)) {
    return false;
  }
  const processRecord = foregroundProcess as Record<string, unknown>;
  const processName = processRecord.name;
  if (typeof processName !== "string" || processName.length === 0) {
    return false;
  }
  const normalizedName = processName.replace(/\.exe$/iu, "").toLowerCase();
  return processRecord.pid === shellPid && RECOGNIZED_SHELL_NAMES.has(normalizedName);
}

function isClosedLink(link: ActionControlLink): boolean {
  return link instanceof OwnedSocket && link.outcome.kind !== "held";
}

/** Resolves once either signal aborts; each entry's signal aborts when that entry settles. */
function abortedOrSettled(first: AbortSignal, second: AbortSignal): Promise<void> {
  if (first.aborted || second.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = (): void => {
      first.removeEventListener("abort", done);
      second.removeEventListener("abort", done);
      resolve();
    };
    first.addEventListener("abort", done, { once: true });
    second.addEventListener("abort", done, { once: true });
  });
}

/** The timer every action runs on unless a test passes its own. */
export function realActionTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

function codexLaunchExtraFlags(kind: string, hiddenSkills: readonly string[] | undefined): readonly string[] {
  return kind === "codex" ? codexHiddenSkillFlags(hiddenSkills ?? []) : [];
}
